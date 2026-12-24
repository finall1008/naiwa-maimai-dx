import { segmentSegmentDistance } from './biomechanics';
import {
  SENSOR_SPECS,
  angleDiff,
  buttonAngleRad,
  cwAngleToDir,
  ringNormPos,
  screenNormToWorld,
  sensorNormPos,
  sensorWorldPos,
} from './cabinetGeometry';
import type { MaimaiJudgeEngine } from './judgeEngine';
import { getOfficialSlideArrows } from './slideBarLookup';
import type {
  ArmOcclusionEvent,
  AuditSeverity,
  ChartNote,
  ParsedChart,
  SkeletonPose,
  Vec2,
  Vec3,
  VisualIssue,
  VisualReadabilityReport,
} from './types';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  };
}

function barAtTime(chart: ParsedChart, t: number): number {
  let bestBar = 0;
  for (const n of chart.notes) {
    if (n.time <= t + 0.02) bestBar = n.bar;
    else break;
  }
  return bestBar;
}

/**
 * 3D first-person sightline occlusion tracker.
 * Runs inside the 120Hz physics simulation loop (sampled at 60Hz) and casts rays from
 * Naiwa's eyes to upcoming notes in the critical [150ms, 480ms] reading window against
 * both forearm and palm capsules.
 */
export class ArmOcclusionTracker {
  private readonly chart: ParsedChart;
  private readonly approachTimeSec: number;
  private scanCursor = 0;
  private frameCounter = 0;
  private accByNote = new Map<
    number,
    { leftSec: number; rightSec: number; note: ChartNote }
  >();

  constructor(chart: ParsedChart, approachTimeSec = 0.58) {
    this.chart = chart;
    this.approachTimeSec = approachTimeSec;
  }

  sample(now: number, dt: number, pose: SkeletonPose, judge: MaimaiJudgeEngine): void {
    this.frameCounter++;
    if (this.frameCounter % 2 !== 0) return; // 60Hz sampling
    const stepDt = dt * 2;

    const notes = this.chart.notes;
    while (
      this.scanCursor < notes.length &&
      (notes[this.scanCursor].kind === 'slide'
        ? (notes[this.scanCursor].slideWaitTime ?? notes[this.scanCursor].time)
        : notes[this.scanCursor].time) <
        now + 0.14
    ) {
      this.scanCursor++;
    }

    // First-person eye position near front of Naiwa's head looking toward screen (-Z)
    const eye: Vec3 = {
      x: pose.head.x,
      y: pose.head.y + 0.025,
      z: pose.head.z - 0.065,
    };

    const FOREARM_R = 0.034;
    const PALM_R = 0.044;

    for (let i = this.scanCursor; i < notes.length; i++) {
      const n = notes[i];
      const targetTime = n.kind === 'slide' ? (n.slideWaitTime ?? n.time) : n.time;
      const dtAhead = targetTime - now;
      if (dtAhead > 0.48) {
        // Because notes are sorted by n.time (slides can have slideWaitTime slightly later),
        // only break once n.time itself is well past the window.
        if (n.time - now > 0.48) break;
        continue;
      }
      if (dtAhead < 0.15) continue;

      const st = judge.getRuntimeState(n.id);
      if (st?.judged || st?.headHit) continue;

      // Compute the note's live 3D visual position on the cabinet screen
      let target3D: Vec3;
      if (n.kind === 'touch' || n.kind === 'touchHold') {
        target3D = sensorWorldPos(n.sensorId!, 0.002);
      } else if (n.kind === 'slide') {
        target3D = sensorWorldPos(`A${n.button}`, 0.002);
      } else {
        const u = clamp(1 - dtAhead / this.approachTimeSec, 0, 1);
        const rNorm = 0.18 + 0.82 * u;
        const dir = cwAngleToDir(buttonAngleRad(n.button));
        target3D = screenNormToWorld({ x: dir.x * rNorm, y: dir.y * rNorm }, 0.002);
      }

      // Trim ray endpoints slightly to ignore eye-proximate or panel-touching false positives
      const rayA = lerp3(eye, target3D, 0.12);
      const rayB = lerp3(eye, target3D, 0.92);

      const dLeftForearm = segmentSegmentDistance(rayA, rayB, pose.leftElbow, pose.leftWrist);
      const dLeftPalm = segmentSegmentDistance(rayA, rayB, pose.leftWrist, pose.leftPalm);
      const leftHit = dLeftForearm < FOREARM_R || dLeftPalm < PALM_R;

      const dRightForearm = segmentSegmentDistance(rayA, rayB, pose.rightElbow, pose.rightWrist);
      const dRightPalm = segmentSegmentDistance(rayA, rayB, pose.rightWrist, pose.rightPalm);
      const rightHit = dRightForearm < FOREARM_R || dRightPalm < PALM_R;

      if (leftHit || rightHit) {
        let entry = this.accByNote.get(n.id);
        if (!entry) {
          entry = { leftSec: 0, rightSec: 0, note: n };
          this.accByNote.set(n.id, entry);
        }
        if (leftHit) entry.leftSec += stepDt;
        if (rightHit) entry.rightSec += stepDt;
      }
    }
  }

  finalize(): ArmOcclusionEvent[] {
    const out: ArmOcclusionEvent[] = [];
    for (const [noteId, rec] of this.accByNote.entries()) {
      const total = Math.max(rec.leftSec, rec.rightSec) + Math.min(rec.leftSec, rec.rightSec) * 0.35;
      if (total < 0.03) continue;
      const occludedBy: ArmOcclusionEvent['occludedBy'] =
        rec.leftSec >= 0.02 && rec.rightSec >= 0.02
          ? 'both'
          : rec.leftSec >= rec.rightSec
            ? 'left'
            : 'right';
      out.push({
        noteId,
        time: round3(rec.note.time),
        bar: rec.note.bar,
        occludedSec: round3(Math.min(0.33, total)),
        occludedBy,
        kind: rec.note.kind,
      });
    }
    out.sort((a, b) => a.time - b.time);
    return out;
  }
}

function segmentsIntersect2D(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const cross = (p: Vec2, q: Vec2, r: Vec2) =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  return ((d1 > 1e-5 && d2 < -1e-5) || (d1 < -1e-5 && d2 > 1e-5)) &&
    ((d3 > 1e-5 && d4 < -1e-5) || (d3 < -1e-5 && d4 > 1e-5));
}

function pointToPolylineDist2D(p: Vec2, poly: Vec2[]): number {
  let best = Infinity;
  for (let i = 1; i < poly.length; i++) {
    const a = poly[i - 1];
    const b = poly[i];
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const lenSq = abx * abx + aby * aby;
    let t = 0;
    if (lenSq > 1e-8) {
      t = clamp(((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq, 0, 1);
    }
    const dx = p.x - (a.x + abx * t);
    const dy = p.y - (a.y + aby * t);
    const d = Math.hypot(dx, dy);
    if (d < best) best = d;
  }
  return best;
}

function extractSlideNormPath(note: ChartNote): Vec2[] {
  const segs = note.slideSegments ?? [];
  const pts: Vec2[] = [];
  for (const seg of segs) {
    // Prefer official slide arrow coordinates normalized to [-1, 1] (y up) when available
    const arrows = getOfficialSlideArrows(seg, 0, 0, 1);
    if (arrows && arrows.length >= 2) {
      for (const a of arrows) {
        pts.push({ x: a.x, y: -a.y });
      }
    } else if (seg.path2D.length >= 2) {
      for (let i = 0; i < seg.path2D.length; i += 2) {
        pts.push(seg.path2D[i]);
      }
      pts.push(seg.path2D[seg.path2D.length - 1]);
    }
  }
  // Subsample to ~16 points for fast geometric overlap & crossing checks
  if (pts.length <= 16) return pts;
  const sampled: Vec2[] = [];
  for (let k = 0; k < 16; k++) {
    const idx = Math.min(pts.length - 1, Math.round((k / 15) * (pts.length - 1)));
    sampled.push(pts[idx]);
  }
  return sampled;
}

function noteVisualPos(n: ChartNote): Vec2 {
  if (n.kind === 'touch' || n.kind === 'touchHold') {
    return sensorNormPos(n.sensorId!);
  }
  return ringNormPos(n.button);
}

const SEVERITY_ORDER: Record<AuditSeverity, number> = { error: 3, warn: 2, info: 1 };

export interface VisualAuditOptions {
  approachTimeSec?: number;
}

/**
 * Compute comprehensive Visual Readability / Sightread audit report covering:
 *  1. On-screen crowding & density spikes (using true approachTimeSec = 0.58s)
 *  2. Slide track visual overlap & multi-crossing interference
 *  3. Visual focus jumps & guidance continuity (exempting symmetric Each & steady alternations)
 *  4. Outer-ring vs inner-Touch (A/B/E) overlap & pseudo-sync (16–60ms) sightread traps
 *  5. 3D first-person arm/palm sightline occlusion
 */
export function auditVisualReadability(
  chart: ParsedChart,
  armOcclusions: ArmOcclusionEvent[],
  options?: VisualAuditOptions
): VisualReadabilityReport {
  const approach = options?.approachTimeSec ?? 0.58;
  const issues: VisualIssue[] = [];
  const notes = chart.notes;

  // ------------------------------------------------------------------
  // 1. On-screen visual crowding & sudden density spikes (50ms grid)
  // ------------------------------------------------------------------
  const stepSec = 0.05;
  const numSteps = Math.max(1, Math.ceil(chart.durationSec / stepSec));
  const counts: number[] = new Array(numSteps).fill(0);
  const activeIdsAtPeak = new Map<number, number[]>();

  // Precompute visibility intervals matching MaimaiScreenRenderer
  const visIntervals = notes.map((n) => {
    if (n.kind === 'slide') {
      return {
        id: n.id,
        bar: n.bar,
        start: Math.max(0, n.time - approach - 0.26),
        end: n.slideEndTime ?? n.time + n.duration,
      };
    }
    return {
      id: n.id,
      bar: n.bar,
      start: Math.max(0, n.time - approach),
      end: n.time + n.duration,
    };
  });

  for (const iv of visIntervals) {
    const i0 = Math.max(0, Math.floor(iv.start / stepSec));
    const i1 = Math.min(numSteps - 1, Math.ceil(iv.end / stepSec));
    for (let k = i0; k <= i1; k++) {
      counts[k]++;
    }
  }

  let peakOnScreenNotes = 0;
  let sumCounts = 0;
  let nonZeroSteps = 0;
  for (let k = 0; k < numSteps; k++) {
    if (counts[k] > peakOnScreenNotes) peakOnScreenNotes = counts[k];
    if (counts[k] > 0) {
      sumCounts += counts[k];
      nonZeroSteps++;
    }
  }
  const avgOnScreenNotes = round2(nonZeroSteps > 0 ? sumCounts / nonZeroSteps : 0);

  const collectIdsAt = (t: number): number[] => {
    const cached = activeIdsAtPeak.get(Math.round(t * 20));
    if (cached) return cached;
    const ids: number[] = [];
    for (const iv of visIntervals) {
      if (iv.start <= t && iv.end >= t) ids.push(iv.id);
      else if (iv.start > t + 1.0) break;
    }
    const sliced = ids.slice(0, 12);
    activeIdsAtPeak.set(Math.round(t * 20), sliced);
    return sliced;
  };

  // Merge contiguous crowded spans (counts >= 12) and detect sudden spikes
  let crowdStart = -1;
  let crowdPeak = 0;
  let crowdPeakK = 0;
  const crowdedSpans: { start: number; end: number; peak: number; peakT: number }[] = [];
  for (let k = 0; k < numSteps; k++) {
    if (counts[k] >= 12) {
      if (crowdStart < 0) {
        crowdStart = k;
        crowdPeak = counts[k];
        crowdPeakK = k;
      } else if (counts[k] > crowdPeak) {
        crowdPeak = counts[k];
        crowdPeakK = k;
      }
    } else if (crowdStart >= 0) {
      crowdedSpans.push({
        start: round2(crowdStart * stepSec),
        end: round2(k * stepSec),
        peak: crowdPeak,
        peakT: round2(crowdPeakK * stepSec),
      });
      crowdStart = -1;
    }
  }
  if (crowdStart >= 0) {
    crowdedSpans.push({
      start: round2(crowdStart * stepSec),
      end: round2(numSteps * stepSec),
      peak: crowdPeak,
      peakT: round2(crowdPeakK * stepSec),
    });
  }

  for (const sp of crowdedSpans.sort((a, b) => b.peak - a.peak).slice(0, 10)) {
    const sev: AuditSeverity = sp.peak >= 18 ? 'error' : 'warn';
    issues.push({
      time: sp.peakT,
      endTime: sp.end,
      bar: barAtTime(chart, sp.peakT),
      noteIds: collectIdsAt(sp.peakT),
      severity: sev,
      category: 'density_crowd',
      message: `同屏音符拥挤峰值 ${sp.peak} 个（持续 ${(sp.end - sp.start).toFixed(2)}s，流速窗 ${approach.toFixed(2)}s）`,
      metric: sp.peak,
    });
  }

  let densitySpikeCount = 0;
  let lastSpikeT = -10;
  const lookbackSteps = Math.round(1.5 / stepSec); // 1.5s baseline
  for (let k = lookbackSteps; k < numSteps; k++) {
    const t = k * stepSec;
    if (counts[k] < 10 || t - lastSpikeT < 2.0) continue;
    let prevSum = 0;
    for (let j = k - lookbackSteps; j < k; j++) prevSum += counts[j];
    const prevAvg = prevSum / lookbackSteps;
    const jump = counts[k] - prevAvg;
    if (jump >= 7.5) {
      densitySpikeCount++;
      lastSpikeT = t;
      issues.push({
        time: round2(t),
        bar: barAtTime(chart, t),
        noteIds: collectIdsAt(t),
        severity: jump >= 11 ? 'error' : 'warn',
        category: 'density_spike',
        message: `视觉密度突变：同屏音符由均值 ${prevAvg.toFixed(1)} 骤升至 ${counts[k]}（+${jump.toFixed(1)}）`,
        metric: round1(jump),
      });
    }
  }

  // ------------------------------------------------------------------
  // 2. Slide track visual overlap & crossing interference
  // ------------------------------------------------------------------
  const slides = notes
    .filter((n) => n.kind === 'slide' && n.slideSegments && n.slideSegments.length > 0)
    .map((n) => ({
      note: n,
      appear: Math.max(0, n.time - approach - 0.26),
      end: n.slideEndTime ?? n.time + n.duration,
      path: extractSlideNormPath(n),
    }));

  let slideOverlapPairs = 0;
  let slideCrossingCount = 0;
  const slideIssueRaw: { time: number; bar: number; noteIds: number[]; score: number; msg: string }[] = [];

  for (let i = 0; i < slides.length; i++) {
    const a = slides[i];
    if (a.path.length < 2) continue;
    for (let j = i + 1; j < slides.length; j++) {
      const b = slides[j];
      if (b.appear > a.end - 0.12) break;
      if (b.path.length < 2) continue;
      const overlapDur = Math.min(a.end, b.end) - Math.max(a.appear, b.appear);
      if (overlapDur < 0.12) continue;

      // Skip identical-star parallel diverging branches unless they genuinely overlap heavily later
      const sameStar = Math.abs(a.note.time - b.note.time) < 0.005 && a.note.button === b.note.button;

      // Measure path proximity overlap ratio
      let closePts = 0;
      const startIdx = sameStar ? 3 : 0;
      const totalChecked = Math.max(1, a.path.length - startIdx);
      for (let k = startIdx; k < a.path.length; k++) {
        if (pointToPolylineDist2D(a.path[k], b.path) < 0.14) closePts++;
      }
      const overlapRatio = closePts / totalChecked;

      // Measure interior segment crossings
      let crossings = 0;
      for (let p = 1; p < a.path.length; p++) {
        for (let q = 1; q < b.path.length; q++) {
          if (sameStar && p <= 2 && q <= 2) continue;
          if (segmentsIntersect2D(a.path[p - 1], a.path[p], b.path[q - 1], b.path[q])) {
            crossings++;
          }
        }
      }

      const isOverlap = overlapRatio >= 0.48;
      const isHeavyCross = crossings >= 2;
      if (isOverlap) slideOverlapPairs++;
      if (crossings > 0) slideCrossingCount += crossings;

      if (isOverlap || isHeavyCross) {
        const tRef = round3(Math.max(a.note.time, b.note.time));
        const desc = isOverlap && isHeavyCross
          ? `轨道重叠 ${(overlapRatio * 100).toFixed(0)}% 且交叉 ${crossings} 次`
          : isOverlap
            ? `轨道空间高度重叠 ${(overlapRatio * 100).toFixed(0)}%`
            : `轨道密集交叉 ${crossings} 次`;
        slideIssueRaw.push({
          time: tRef,
          bar: b.note.bar,
          noteIds: [a.note.id, b.note.id],
          score: overlapRatio * 2 + crossings * 0.7,
          msg: `Slide #${a.note.id} 与 #${b.note.id} 同屏显示 ${overlapDur.toFixed(2)}s，${desc}`,
        });
      }
    }
  }

  // Deduplicate slide interference within 0.6s windows
  slideIssueRaw.sort((a, b) => b.score - a.score);
  const keptSlideTimes: number[] = [];
  for (const s of slideIssueRaw) {
    if (keptSlideTimes.some((t) => Math.abs(t - s.time) < 0.6)) continue;
    keptSlideTimes.push(s.time);
    issues.push({
      time: s.time,
      bar: s.bar,
      noteIds: s.noteIds,
      severity: s.score >= 2.2 ? 'error' : 'warn',
      category: 'slide_overlap',
      message: s.msg,
      metric: round2(s.score),
    });
    if (keptSlideTimes.length >= 12) break;
  }

  // ------------------------------------------------------------------
  // 3. Visual focus jumps & guidance continuity
  // ------------------------------------------------------------------
  interface FocusBeat {
    time: number;
    bar: number;
    points: Vec2[];
    centroid: Vec2;
    isSymmetricEach: boolean;
    noteIds: number[];
  }

  // Group non-slide hit events (plus slide endpoints) into 6ms beat clusters
  const rawPts: { time: number; bar: number; pos: Vec2; id: number }[] = [];
  for (const n of notes) {
    if (n.kind === 'slide') {
      const segs = n.slideSegments;
      if (segs && segs.length > 0 && n.slideEndTime) {
        const endBtn = segs[segs.length - 1].endBtn;
        rawPts.push({ time: n.slideEndTime, bar: n.bar, pos: ringNormPos(endBtn), id: n.id });
      }
      continue;
    }
    rawPts.push({ time: n.time, bar: n.bar, pos: noteVisualPos(n), id: n.id });
  }
  rawPts.sort((a, b) => a.time - b.time);

  const beats: FocusBeat[] = [];
  for (const rp of rawPts) {
    const last = beats[beats.length - 1];
    if (last && rp.time - last.time <= 0.008) {
      last.points.push(rp.pos);
      last.noteIds.push(rp.id);
    } else {
      beats.push({
        time: rp.time,
        bar: rp.bar,
        points: [rp.pos],
        centroid: { ...rp.pos },
        isSymmetricEach: false,
        noteIds: [rp.id],
      });
    }
  }
  for (const b of beats) {
    let sx = 0;
    let sy = 0;
    for (const p of b.points) {
      sx += p.x;
      sy += p.y;
    }
    b.centroid = { x: sx / b.points.length, y: sy / b.points.length };
    if (b.points.length >= 2) {
      // Check approximate horizontal symmetry (|x1 + x2| < 0.25 && |y1 - y2| < 0.25)
      if (b.points.length === 2) {
        const [p0, p1] = b.points;
        b.isSymmetricEach =
          Math.abs(p0.x + p1.x) < 0.28 && Math.abs(p0.y - p1.y) < 0.28;
      } else {
        b.isSymmetricEach = Math.hypot(b.centroid.x, b.centroid.y) < 0.25;
      }
    }
  }

  let focusJumpCount = 0;
  let consecutiveJumpStart = -1;
  let consecutiveJumpLen = 0;
  const focusJumpIssues: VisualIssue[] = [];

  const minPairDist = (a: FocusBeat, b: FocusBeat): number => {
    let best = Infinity;
    for (const pa of a.points) {
      for (const pb of b.points) {
        const d = Math.hypot(pa.x - pb.x, pa.y - pb.y);
        if (d < best) best = d;
      }
    }
    return best;
  };

  const isSteadyAlternation = (idx: number): boolean => {
    if (idx < 2) return false;
    const prev2 = beats[idx - 2];
    const cur = beats[idx];
    if (prev2.points.length !== 1 || cur.points.length !== 1) return false;
    const dRepeat = Math.hypot(
      prev2.points[0].x - cur.points[0].x,
      prev2.points[0].y - cur.points[0].y
    );
    return dRepeat < 0.22;
  };

  for (let i = 1; i < beats.length; i++) {
    const prev = beats[i - 1];
    const cur = beats[i];
    const dt = cur.time - prev.time;

    const isJump =
      dt >= 0.035 &&
      dt <= 0.30 &&
      !prev.isSymmetricEach &&
      !cur.isSymmetricEach &&
      !isSteadyAlternation(i) &&
      minPairDist(prev, cur) >= 1.38;

    if (isJump) {
      if (consecutiveJumpStart < 0) consecutiveJumpStart = i - 1;
      consecutiveJumpLen++;
    } else {
      if (consecutiveJumpLen >= 3) {
        focusJumpCount++;
        const firstB = beats[consecutiveJumpStart];
        const endB = beats[i - 1];
        const ids = beats
          .slice(consecutiveJumpStart, i)
          .flatMap((b) => b.noteIds)
          .slice(0, 10);
        focusJumpIssues.push({
          time: round3(firstB.time),
          endTime: round3(endB.time),
          bar: firstB.bar,
          noteIds: ids,
          severity: consecutiveJumpLen >= 5 ? 'error' : 'warn',
          category: 'focus_jump',
          message: `连续 ${consecutiveJumpLen} 次无过渡跨半球/对角视觉跳变（${firstB.time.toFixed(2)}–${endB.time.toFixed(2)}s）`,
          metric: consecutiveJumpLen,
        });
      }
      consecutiveJumpStart = -1;
      consecutiveJumpLen = 0;
    }
  }
  if (consecutiveJumpLen >= 3) {
    focusJumpCount++;
    const firstB = beats[consecutiveJumpStart];
    const endB = beats[beats.length - 1];
    focusJumpIssues.push({
      time: round3(firstB.time),
      endTime: round3(endB.time),
      bar: firstB.bar,
      noteIds: beats.slice(consecutiveJumpStart).flatMap((b) => b.noteIds).slice(0, 10),
      severity: consecutiveJumpLen >= 5 ? 'error' : 'warn',
      category: 'focus_jump',
      message: `连续 ${consecutiveJumpLen} 次无过渡跨半球/对角视觉跳变`,
      metric: consecutiveJumpLen,
    });
  }
  for (const fi of focusJumpIssues.sort((a, b) => (b.metric ?? 0) - (a.metric ?? 0)).slice(0, 10)) {
    issues.push(fi);
  }

  // ------------------------------------------------------------------
  // 4. Outer-ring vs inner Touch (A/B/E) overlap & Pseudo-sync (16–60ms)
  // ------------------------------------------------------------------
  let ringTouchOverlapCount = 0;
  let lastRingTouchT = -10;
  const nonSlideNotes = notes.filter((n) => n.kind !== 'slide');

  for (let i = 0; i < nonSlideNotes.length; i++) {
    const a = nonSlideNotes[i];
    const aIsRing = a.kind === 'tap' || a.kind === 'hold' || a.kind === 'star';
    const aIsInnerTouch =
      (a.kind === 'touch' || a.kind === 'touchHold') &&
      Boolean(a.sensorId) &&
      (a.sensorId!.startsWith('A') || a.sensorId!.startsWith('B') || a.sensorId!.startsWith('E'));
    if (!aIsRing && !aIsInnerTouch) continue;

    for (let j = i + 1; j < nonSlideNotes.length; j++) {
      const b = nonSlideNotes[j];
      const dt = b.time - a.time;
      if (dt > 0.12) break;
      const bIsRing = b.kind === 'tap' || b.kind === 'hold' || b.kind === 'star';
      const bIsInnerTouch =
        (b.kind === 'touch' || b.kind === 'touchHold') &&
        Boolean(b.sensorId) &&
        (b.sensorId!.startsWith('A') || b.sensorId!.startsWith('B') || b.sensorId!.startsWith('E'));
      if (aIsRing === bIsRing || (!bIsRing && !bIsInnerTouch)) continue;

      const ringNote = aIsRing ? a : b;
      const touchNote = aIsRing ? b : a;
      const spec = SENSOR_SPECS[touchNote.sensorId!];
      if (!spec) continue;
      const angDiffDeg = (Math.abs(angleDiff(buttonAngleRad(ringNote.button), spec.angleCw)) * 180) / Math.PI;
      if (angDiffDeg <= 28) {
        ringTouchOverlapCount++;
        if (ringNote.time - lastRingTouchT >= 0.8) {
          lastRingTouchT = ringNote.time;
          issues.push({
            time: round3(Math.min(a.time, b.time)),
            bar: a.bar,
            noteIds: [ringNote.id, touchNote.id],
            severity: dt <= 0.045 ? 'warn' : 'info',
            category: 'ring_touch_overlap',
            message: `同方位外键(键${ringNote.button + 1})与内屏 ${touchNote.sensorId} 间隔 ${(dt * 1000).toFixed(0)}ms 交错叠压`,
            metric: round1(dt * 1000),
          });
        }
      }
    }
  }

  // Pseudo-sync detection (16–60ms micro-offset between distinct beat clusters that is NOT a steady fast stream)
  let pseudoSyncCount = 0;
  let lastPseudoT = -10;
  const distinctBeatTimes: { time: number; bar: number; noteIds: number[] }[] = beats.map((b) => ({
    time: b.time,
    bar: b.bar,
    noteIds: b.noteIds,
  }));

  for (let i = 1; i < distinctBeatTimes.length; i++) {
    const dtMs = (distinctBeatTimes[i].time - distinctBeatTimes[i - 1].time) * 1000;
    if (dtMs < 16 || dtMs > 60) continue;

    // Exempt steady fast streams (e.g., 24th/32nd streams where adjacent intervals match within 6ms)
    const prevDtMs =
      i >= 2 ? (distinctBeatTimes[i - 1].time - distinctBeatTimes[i - 2].time) * 1000 : Infinity;
    const nextDtMs =
      i + 1 < distinctBeatTimes.length
        ? (distinctBeatTimes[i + 1].time - distinctBeatTimes[i].time) * 1000
        : Infinity;
    const isRegularStream =
      Math.abs(prevDtMs - dtMs) <= 6.5 || Math.abs(nextDtMs - dtMs) <= 6.5;
    if (isRegularStream) continue;

    pseudoSyncCount++;
    if (distinctBeatTimes[i].time - lastPseudoT >= 0.7) {
      lastPseudoT = distinctBeatTimes[i].time;
      const ids = [
        ...distinctBeatTimes[i - 1].noteIds.slice(0, 2),
        ...distinctBeatTimes[i].noteIds.slice(0, 2),
      ];
      issues.push({
        time: round3(distinctBeatTimes[i - 1].time),
        bar: distinctBeatTimes[i - 1].bar,
        noteIds: ids,
        severity: dtMs <= 38 ? 'warn' : 'info',
        category: 'pseudo_sync',
        message: `微时差 ${dtMs.toFixed(0)}ms 伪同步（易被误读为同时押 Each）`,
        metric: round1(dtMs),
      });
    }
  }

  // ------------------------------------------------------------------
  // 5. 3D first-person arm/palm occlusion analysis
  // ------------------------------------------------------------------
  const totalOcclusionSec = round3(
    armOcclusions.reduce((acc, ev) => acc + ev.occludedSec, 0)
  );
  const maxSingleNoteOcclusionSec = round3(
    armOcclusions.reduce((mx, ev) => Math.max(mx, ev.occludedSec), 0)
  );

  // Merge occluded notes within 0.5s for concise issue reporting
  const significantOcclusions = armOcclusions.filter((e) => e.occludedSec >= 0.08);
  const mergedOcc: {
    startTime: number;
    endTime: number;
    bar: number;
    noteIds: number[];
    maxDur: number;
    side: ArmOcclusionEvent['occludedBy'];
  }[] = [];
  for (const ev of significantOcclusions) {
    const last = mergedOcc[mergedOcc.length - 1];
    if (last && ev.time - last.endTime <= 0.5) {
      last.endTime = ev.time;
      last.noteIds.push(ev.noteId);
      if (ev.occludedSec > last.maxDur) last.maxDur = ev.occludedSec;
      if (last.side !== ev.occludedBy) last.side = 'both';
    } else {
      mergedOcc.push({
        startTime: ev.time,
        endTime: ev.time,
        bar: ev.bar,
        noteIds: [ev.noteId],
        maxDur: ev.occludedSec,
        side: ev.occludedBy,
      });
    }
  }
  for (const m of mergedOcc.sort((a, b) => b.maxDur - a.maxDur).slice(0, 12)) {
    const handZh = m.side === 'both' ? '双臂' : m.side === 'left' ? '左臂' : '右臂';
    const sev: AuditSeverity = m.maxDur >= 0.16 || m.noteIds.length >= 3 ? 'error' : 'warn';
    issues.push({
      time: round3(m.startTime),
      endTime: m.endTime > m.startTime ? round3(m.endTime) : undefined,
      bar: m.bar,
      noteIds: m.noteIds.slice(0, 8),
      severity: sev,
      category: 'arm_occlusion',
      message: `第一人称视线被${handZh}遮挡：涉及 ${m.noteIds.length} 音符（单音符最长遮挡 ${(m.maxDur * 1000).toFixed(0)}ms）`,
      metric: round3(m.maxDur),
    });
  }

  // ------------------------------------------------------------------
  // 6. Subscores & aggregate visualScore (0..100)
  // ------------------------------------------------------------------
  const durationMin = Math.max(0.5, chart.durationSec / 60);
  const noteCount = Math.max(1, notes.length);

  const crowdingScore = round1(
    clamp(
      100 -
        Math.max(0, peakOnScreenNotes - 10) * 3.2 -
        Math.min(28, densitySpikeCount * 5.5) -
        Math.min(20, Math.max(0, avgOnScreenNotes - 5) * 3.5),
      0,
      100
    )
  );

  const slideCount = Math.max(1, slides.length);
  const slideOverlapRate = slideOverlapPairs / slideCount;
  const slideCrossRate = slideCrossingCount / slideCount;
  const slideClarityScore = round1(
    clamp(
      100 -
        Math.min(55, slideOverlapRate * 85) -
        Math.min(40, slideCrossRate * 14),
      0,
      100
    )
  );

  const focusJumpPerMin = focusJumpCount / durationMin;
  const focusFlowScore = round1(clamp(100 - Math.min(80, focusJumpPerMin * 16), 0, 100));

  const ringTouchPerMin = ringTouchOverlapCount / durationMin;
  const pseudoPerMin = pseudoSyncCount / durationMin;
  const layerClarityScore = round1(
    clamp(100 - Math.min(45, ringTouchPerMin * 3.2) - Math.min(45, pseudoPerMin * 8.5), 0, 100)
  );

  const occludedRatio = armOcclusions.length / noteCount;
  const sightlineScore = round1(
    clamp(
      100 -
        Math.min(55, occludedRatio * 380) -
        Math.min(35, maxSingleNoteOcclusionSec * 140),
      0,
      100
    )
  );

  const subscores = {
    crowding: crowdingScore,
    slideClarity: slideClarityScore,
    focusFlow: focusFlowScore,
    layerClarity: layerClarityScore,
    sightline: sightlineScore,
  };

  const visualScore = round1(
    clamp(
      subscores.crowding * 0.22 +
        subscores.slideClarity * 0.20 +
        subscores.focusFlow * 0.20 +
        subscores.layerClarity * 0.18 +
        subscores.sightline * 0.20,
      0,
      100
    )
  );

  issues.sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity] || a.time - b.time);

  return {
    visualScore,
    approachTimeSec: approach,
    subscores,
    metrics: {
      peakOnScreenNotes,
      avgOnScreenNotes,
      densitySpikeCount,
      slideOverlapPairs,
      slideCrossingCount,
      focusJumpCount,
      ringTouchOverlapCount,
      pseudoSyncCount,
      occludedNoteCount: armOcclusions.length,
      totalOcclusionSec,
      maxSingleNoteOcclusionSec,
    },
    armOcclusions: armOcclusions.slice(0, 80),
    visualIssues: issues,
  };
}
