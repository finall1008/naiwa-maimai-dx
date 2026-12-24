import { CABINET, buttonWorldPos, sensorWorldPos } from './cabinetGeometry';
import type { ChoreographyPlan, HandTimeline } from './choreographer';
import type { MaimaiJudgeEngine } from './judgeEngine';
import type {
  AuditSeverity,
  ChartNote,
  CrossoverEvent,
  ErgonomicIssue,
  ErgonomicIssueCategory,
  HandPoseTarget,
  HandSide,
  JudgeEvent,
  ParsedChart,
  PlanDiagnostics,
  PlayabilityHotspot,
  PlayabilityReport,
  SkeletonPose,
  SpeedStressBreakdownSection,
  SpeedStressSummary,
  Vec3,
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

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function barAtTime(chart: ParsedChart, t: number): number {
  let bestBar = 0;
  for (const n of chart.notes) {
    if (n.time <= t + 0.02) bestBar = n.bar;
    else break;
  }
  return bestBar;
}

export interface SharpReversalEvent {
  time: number;
  bar: number;
  side: HandSide;
  angleDeg: number;
  speedBeforeMs: number;
  speedAfterMs: number;
  noteIds: number[];
}

export interface HighAccelEvent {
  time: number;
  endTime: number;
  bar: number;
  side: HandSide;
  peakAccelMs2: number;
  noteIds: number[];
}

export interface GrazeRiskEvent {
  noteId: number;
  time: number;
  bar: number;
  kind: ChartNote['kind'];
  reason: 'near_early_edge' | 'offhand_proximity';
  marginMsOrMm: number;
  detail: string;
}

export interface PlayabilityTelemetry {
  crossoverEvents: CrossoverEvent[];
  sharpReversals: SharpReversalEvent[];
  highAccelEvents: HighAccelEvent[];
  grazeRiskEvents: GrazeRiskEvent[];
  binPeakSpeeds: Map<number, number>;
  binCrossoverSec: Map<number, number>;
}

interface HandMotionBuffer {
  posHist: Vec3[];
  velHist: Vec3[];
  lastReversalTime: number;
  activeAccel: {
    startTime: number;
    endTime: number;
    peakAccel: number;
    frames: number;
    noteIds: Set<number>;
  } | null;
}

function makeHandBuffer(): HandMotionBuffer {
  return {
    posHist: [],
    velHist: [],
    lastReversalTime: -10,
    activeAccel: null,
  };
}

/**
 * Stateful 120Hz simulation telemetry collector for playability/ergonomics metrics.
 * Read-only observer: never alters physics, sensors, or judgements.
 */
export class PlayabilityTelemetryTracker {
  private readonly chart: ParsedChart;
  private readonly notePosCache: Vec3[];
  private scanCursor = 0;

  private activeCrossover: {
    startTime: number;
    endTime: number;
    maxOverlapMm: number;
    noteIds: Set<number>;
  } | null = null;
  private crossoverEvents: CrossoverEvent[] = [];

  private leftBuf = makeHandBuffer();
  private rightBuf = makeHandBuffer();
  private sharpReversals: SharpReversalEvent[] = [];
  private highAccelEvents: HighAccelEvent[] = [];

  private grazeRiskMap = new Map<number, GrazeRiskEvent>();
  private binPeakSpeeds = new Map<number, number>();
  private binCrossoverSec = new Map<number, number>();
  private frameCounter = 0;

  constructor(chart: ParsedChart) {
    this.chart = chart;
    this.notePosCache = chart.notes.map((n) => {
      if (n.kind === 'touch' || n.kind === 'touchHold') {
        return sensorWorldPos(n.sensorId!, 0);
      }
      if (n.kind === 'slide') {
        return sensorWorldPos(`A${n.button}`, 0);
      }
      return buttonWorldPos(n.button, 0);
    });
  }

  sample(
    now: number,
    dt: number,
    pose: SkeletonPose,
    locL: Vec3,
    locR: Vec3,
    tL: HandPoseTarget,
    tR: HandPoseTarget,
    events: JudgeEvent[],
    judge: MaimaiJudgeEngine
  ): void {
    this.frameCounter++;
    const bin = Math.floor(Math.max(0, now) / 4);

    // 1. Crossover event tracking (locL.x > locR.x + 0.03)
    const overlapM = locL.x - locR.x;
    if (overlapM > 0.03) {
      this.binCrossoverSec.set(bin, (this.binCrossoverSec.get(bin) ?? 0) + dt);
      if (!this.activeCrossover) {
        this.activeCrossover = {
          startTime: now,
          endTime: now + dt,
          maxOverlapMm: overlapM * 1000,
          noteIds: new Set(),
        };
      } else {
        this.activeCrossover.endTime = now + dt;
        if (overlapM * 1000 > this.activeCrossover.maxOverlapMm) {
          this.activeCrossover.maxOverlapMm = overlapM * 1000;
        }
      }
      if (tL.targetNoteId) this.activeCrossover.noteIds.add(tL.targetNoteId);
      if (tR.targetNoteId) this.activeCrossover.noteIds.add(tR.targetNoteId);
    } else if (this.activeCrossover) {
      const dur = this.activeCrossover.endTime - this.activeCrossover.startTime;
      if (dur >= 0.04) {
        this.crossoverEvents.push({
          startTime: round3(this.activeCrossover.startTime),
          endTime: round3(this.activeCrossover.endTime),
          durationSec: round3(dur),
          bar: barAtTime(this.chart, this.activeCrossover.startTime),
          maxOverlapMm: round1(this.activeCrossover.maxOverlapMm),
          noteIds: Array.from(this.activeCrossover.noteIds).slice(0, 12),
        });
      }
      this.activeCrossover = null;
    }

    // 2. Per-hand smoothed velocity, sharp reversal & high acceleration detection
    const vL = this.updateHandKinematics('left', this.leftBuf, pose.leftPalm, now, dt, tL.targetNoteId);
    const vR = this.updateHandKinematics('right', this.rightBuf, pose.rightPalm, now, dt, tR.targetNoteId);
    const maxV = Math.max(vL, vR);
    if (maxV > (this.binPeakSpeeds.get(bin) ?? 0)) {
      this.binPeakSpeeds.set(bin, maxV);
    }

    // 3. Graze-risk detection A: judged notes very close to early_graze boundary
    for (const ev of events) {
      if (ev.grade === 'MISS') continue;
      if (ev.kind === 'tap' || ev.kind === 'star' || ev.kind === 'hold') {
        if (ev.deltaMs < -12.0 && ev.deltaMs >= -16.67) {
          this.recordGrazeRisk({
            noteId: ev.noteId,
            time: round3(ev.time),
            bar: this.chart.notes[ev.noteId - 1]?.bar ?? barAtTime(this.chart, ev.time),
            kind: ev.kind,
            reason: 'near_early_edge',
            marginMsOrMm: round1(16.67 + ev.deltaMs),
            detail: `音符 #${ev.noteId} 偏早 ${ev.deltaMs.toFixed(1)}ms，距 CP 早判边缘仅 ${(16.67 + ev.deltaMs).toFixed(1)}ms`,
          });
        } else if (!ev.isBreak && ev.deltaMs < -28.0 && ev.deltaMs >= -50.0) {
          this.recordGrazeRisk({
            noteId: ev.noteId,
            time: round3(ev.time),
            bar: this.chart.notes[ev.noteId - 1]?.bar ?? barAtTime(this.chart, ev.time),
            kind: ev.kind,
            reason: 'near_early_edge',
            marginMsOrMm: round1(50.0 + ev.deltaMs),
            detail: `音符 #${ev.noteId} 偏早 ${ev.deltaMs.toFixed(1)}ms，逼近 GREAT 擦边线`,
          });
        }
      }
    }

    // 4. Graze-risk detection B (every 2 frames = 60Hz): off-hand skimming close to an upcoming unjudged note
    if (this.frameCounter % 2 === 0) {
      const notes = this.chart.notes;
      while (this.scanCursor < notes.length && notes[this.scanCursor].time < now - 0.05) {
        this.scanCursor++;
      }
      for (let i = this.scanCursor; i < notes.length; i++) {
        const n = notes[i];
        const dtAhead = n.time - now;
        if (dtAhead > 0.13) break;
        if (dtAhead < 0.025) continue;
        if (n.kind === 'slide') continue;
        const st = judge.getRuntimeState(n.id);
        if (st?.judged || st?.headHit) continue;
        const notePos = this.notePosCache[i];

        const checkOffhand = (palm: Vec3, loc: Vec3, spread: number, targetNoteId?: number) => {
          if (targetNoteId === n.id) return;
          if (loc.z > 0.026) return;
          const d = dist3(palm, notePos);
          const triggerR = n.kind === 'touch' || n.kind === 'touchHold' ? spread + 0.045 : spread + 0.028;
          const marginM = d - triggerR;
          if (marginM >= 0 && marginM < 0.018) {
            const marginMm = round1(marginM * 1000);
            const prev = this.grazeRiskMap.get(n.id);
            if (!prev || (prev.reason === 'offhand_proximity' && marginMm < prev.marginMsOrMm)) {
              this.recordGrazeRisk({
                noteId: n.id,
                time: round3(n.time),
                bar: n.bar,
                kind: n.kind,
                reason: 'offhand_proximity',
                marginMsOrMm: marginMm,
                detail: `音符 #${n.id} 落点前 ${(dtAhead * 1000).toFixed(0)}ms 异手低空掠过，安全余量仅 ${marginMm.toFixed(1)}mm`,
              });
            }
          }
        };

        checkOffhand(pose.leftPalm, locL, pose.leftSpread, tL.targetNoteId);
        checkOffhand(pose.rightPalm, locR, pose.rightSpread, tR.targetNoteId);
      }
    }
  }

  private recordGrazeRisk(ev: GrazeRiskEvent): void {
    const existing = this.grazeRiskMap.get(ev.noteId);
    if (!existing) {
      this.grazeRiskMap.set(ev.noteId, ev);
      return;
    }
    if (existing.reason !== 'near_early_edge' && ev.reason === 'near_early_edge') {
      this.grazeRiskMap.set(ev.noteId, ev);
    } else if (existing.reason === ev.reason && ev.marginMsOrMm < existing.marginMsOrMm) {
      this.grazeRiskMap.set(ev.noteId, ev);
    }
  }

  private updateHandKinematics(
    side: HandSide,
    buf: HandMotionBuffer,
    palm: Vec3,
    now: number,
    dt: number,
    targetNoteId?: number
  ): number {
    buf.posHist.push(palm);
    if (buf.posHist.length > 7) buf.posHist.shift();
    if (buf.posHist.length < 2) return 0;

    const prev = buf.posHist[buf.posHist.length - 2];
    const instVel: Vec3 = {
      x: (palm.x - prev.x) / dt,
      y: (palm.y - prev.y) / dt,
      z: (palm.z - prev.z) / dt,
    };
    const instSpeed = Math.hypot(instVel.x, instVel.y, instVel.z);

    // 3-frame smoothed velocity to suppress 120Hz solver jitter
    let vel = instVel;
    if (buf.posHist.length >= 4) {
      const p3 = buf.posHist[buf.posHist.length - 4];
      vel = {
        x: (palm.x - p3.x) / (3 * dt),
        y: (palm.y - p3.y) / (3 * dt),
        z: (palm.z - p3.z) / (3 * dt),
      };
    }
    buf.velHist.push(vel);
    if (buf.velHist.length > 12) buf.velHist.shift();

    // Detect sharp direction reversal over ~0.075s (9 frames at 120Hz)
    if (buf.velHist.length >= 10 && now - buf.lastReversalTime >= 0.35) {
      const vOld = buf.velHist[0];
      const vNew = vel;
      const sOld = Math.hypot(vOld.x, vOld.y, vOld.z);
      const sNew = Math.hypot(vNew.x, vNew.y, vNew.z);
      if (sOld >= 2.2 && sNew >= 2.2) {
        const cosAng = clamp((vOld.x * vNew.x + vOld.y * vNew.y + vOld.z * vNew.z) / (sOld * sNew), -1, 1);
        if (cosAng < -0.64) {
          const angleDeg = (Math.acos(cosAng) * 180) / Math.PI;
          buf.lastReversalTime = now;
          this.sharpReversals.push({
            time: round3(now),
            bar: barAtTime(this.chart, now),
            side,
            angleDeg: round1(angleDeg),
            speedBeforeMs: round2(sOld),
            speedAfterMs: round2(sNew),
            noteIds: targetNoteId ? [targetNoteId] : [],
          });
        }
      }
    }

    // Detect sustained high acceleration bursts (smoothed over 3 frames)
    if (buf.velHist.length >= 4) {
      const vPrev3 = buf.velHist[buf.velHist.length - 4];
      const acc =
        Math.hypot(vel.x - vPrev3.x, vel.y - vPrev3.y, vel.z - vPrev3.z) / (3 * dt);
      const smoothSpeed = Math.hypot(vel.x, vel.y, vel.z);
      if (acc >= 145 && smoothSpeed >= 2.0) {
        if (!buf.activeAccel) {
          buf.activeAccel = {
            startTime: now,
            endTime: now + dt,
            peakAccel: acc,
            frames: 1,
            noteIds: new Set(targetNoteId ? [targetNoteId] : []),
          };
        } else {
          buf.activeAccel.endTime = now + dt;
          buf.activeAccel.frames++;
          if (acc > buf.activeAccel.peakAccel) buf.activeAccel.peakAccel = acc;
          if (targetNoteId) buf.activeAccel.noteIds.add(targetNoteId);
        }
      } else if (buf.activeAccel) {
        this.flushAccel(side, buf);
      }
    }

    return instSpeed;
  }

  private flushAccel(side: HandSide, buf: HandMotionBuffer): void {
    const a = buf.activeAccel;
    buf.activeAccel = null;
    if (!a) return;
    if (a.frames >= 3 || a.peakAccel >= 200) {
      const last = this.highAccelEvents[this.highAccelEvents.length - 1];
      if (last && last.side === side && a.startTime - last.endTime < 0.45) {
        last.endTime = round3(a.endTime);
        last.peakAccelMs2 = round1(Math.max(last.peakAccelMs2, a.peakAccel));
        const merged = new Set([...last.noteIds, ...a.noteIds]);
        last.noteIds = Array.from(merged).slice(0, 8);
      } else {
        this.highAccelEvents.push({
          time: round3(a.startTime),
          endTime: round3(a.endTime),
          bar: barAtTime(this.chart, a.startTime),
          side,
          peakAccelMs2: round1(a.peakAccel),
          noteIds: Array.from(a.noteIds).slice(0, 8),
        });
      }
    }
  }

  finalize(): PlayabilityTelemetry {
    if (this.activeCrossover) {
      const dur = this.activeCrossover.endTime - this.activeCrossover.startTime;
      if (dur >= 0.04) {
        this.crossoverEvents.push({
          startTime: round3(this.activeCrossover.startTime),
          endTime: round3(this.activeCrossover.endTime),
          durationSec: round3(dur),
          bar: barAtTime(this.chart, this.activeCrossover.startTime),
          maxOverlapMm: round1(this.activeCrossover.maxOverlapMm),
          noteIds: Array.from(this.activeCrossover.noteIds).slice(0, 12),
        });
      }
      this.activeCrossover = null;
    }
    this.flushAccel('left', this.leftBuf);
    this.flushAccel('right', this.rightBuf);

    return {
      crossoverEvents: this.crossoverEvents,
      sharpReversals: this.sharpReversals,
      highAccelEvents: this.highAccelEvents,
      grazeRiskEvents: Array.from(this.grazeRiskMap.values()).sort((a, b) => a.time - b.time),
      binPeakSpeeds: this.binPeakSpeeds,
      binCrossoverSec: this.binCrossoverSec,
    };
  }
}

interface SingleHandTrillHit {
  side: HandSide;
  time: number;
  endTime: number;
  bar: number;
  noteIds: number[];
  buttons: [number, number];
}

function detectSingleHandIdleTrills(chart: ParsedChart, plan: ChoreographyPlan): SingleHandTrillHit[] {
  const hits: SingleHandTrillHit[] = [];
  const pairs: readonly [HandTimeline, HandTimeline][] = [
    [plan.left, plan.right],
    [plan.right, plan.left],
  ];
  for (const [tl, other] of pairs) {
    const ts = tl.tasks;
    for (let i = 2; i < ts.length; i++) {
      const a = ts[i - 2];
      const b = ts[i - 1];
      const c = ts[i];
      if (
        (a.kind === 'button_tap' || a.kind === 'inner_tap') &&
        (b.kind === 'button_tap' || b.kind === 'inner_tap') &&
        (c.kind === 'button_tap' || c.kind === 'inner_tap') &&
        a.button === c.button &&
        a.button !== b.button &&
        b.startTime - a.startTime < 0.12 &&
        c.startTime - b.startTime < 0.12
      ) {
        const otherBusy = other.tasks.some(
          (ot) => ot.endTime >= a.startTime - 0.04 && ot.startTime <= c.endTime + 0.04
        );
        if (!otherBusy) {
          const ids = Array.from(new Set([...a.noteIds, ...b.noteIds, ...c.noteIds]));
          hits.push({
            side: tl.side,
            time: round3(a.nominalTime),
            endTime: round3(c.nominalTime),
            bar: chart.notes[ids[0] - 1]?.bar ?? barAtTime(chart, a.nominalTime),
            noteIds: ids,
            buttons: [a.button + 1, b.button + 1],
          });
        }
      }
    }
  }
  return hits;
}

function summarizeSpeedStress(
  chart: ParsedChart,
  baseDiag: PlanDiagnostics,
  stressDiag: PlanDiagnostics,
  speedCap: number
): SpeedStressSummary {
  const greatCount = stressDiag.score.counts.great;
  const goodCount = stressDiag.score.counts.good;
  const missCount = stressDiag.score.counts.miss;
  const earlyGrazeCount = stressDiag.problems.filter((p) => p.reason === 'early_graze').length;
  const speedViolationCount = stressDiag.bio.violationsByType.SPEED ?? 0;
  const achievementDrop = Math.max(0, baseDiag.score.achievement - stressDiag.score.achievement);

  const sortedProbs = [...stressDiag.problems].sort((a, b) => a.time - b.time);
  const first = sortedProbs[0];
  const firstBreakdownTime = first ? round3(first.time) : null;
  const firstBreakdownBar = first
    ? (chart.notes[first.noteId - 1]?.bar ?? barAtTime(chart, first.time))
    : null;

  // Group breakdown problems into 4-second windows
  const byBin = new Map<number, { probs: typeof sortedProbs }>();
  for (const p of sortedProbs) {
    const bin = Math.floor(Math.max(0, p.time) / 4);
    const entry = byBin.get(bin) ?? { probs: [] };
    entry.probs.push(p);
    byBin.set(bin, entry);
  }
  const topBreakdownSections: SpeedStressBreakdownSection[] = Array.from(byBin.entries())
    .map(([bin, { probs }]) => {
      const mCnt = probs.filter((p) => p.grade === 'MISS').length;
      const startTime = bin * 4;
      return {
        startTime,
        endTime: Math.min(round1(chart.durationSec), startTime + 4),
        bar: barAtTime(chart, probs[0].time),
        problemCount: probs.length,
        missCount: mCnt,
        noteIds: probs.map((p) => p.noteId).slice(0, 12),
      };
    })
    .sort((a, b) => b.missCount * 3 + b.problemCount - (a.missCount * 3 + a.problemCount))
    .slice(0, 8);

  return {
    speedCap,
    achievement: Number(stressDiag.score.achievement.toFixed(4)),
    achievementDrop: Number(achievementDrop.toFixed(4)),
    missCount,
    greatCount,
    goodCount,
    earlyGrazeCount,
    speedViolationCount,
    totalViolations: stressDiag.bio.violationCount,
    failingNoteIds: sortedProbs.map((p) => p.noteId).slice(0, 40),
    firstBreakdownTime,
    firstBreakdownBar,
    topBreakdownSections,
  };
}

const SEVERITY_ORDER: Record<AuditSeverity, number> = { error: 3, warn: 2, info: 1 };

const CATEGORY_ZH: Record<ErgonomicIssueCategory, string> = {
  crossover: '反手交叉',
  sharp_reversal: '高速急折返',
  high_accel: '高加速度爆发',
  single_hand_trill: '单手硬抗交互',
  graze_risk: '擦边蹭键风险',
  slide_relay: '星星换手/断连',
  speed_stress: '降速崩盘',
  repair_dependency: '依赖闭环救场',
  hand_imbalance: '左右手失衡',
};

export interface PlayabilityAuditOptions {
  speedCap?: number;
}

/**
 * Compute comprehensive Playability / Ergonomics audit report from plan, base diagnostics,
 * 120Hz simulation telemetry, and a configurable speed-cap stress simulation.
 */
export function auditPlayability(
  chart: ParsedChart,
  plan: ChoreographyPlan,
  baseDiag: PlanDiagnostics,
  telemetry: PlayabilityTelemetry,
  stressDiag: PlanDiagnostics,
  options?: PlayabilityAuditOptions
): PlayabilityReport {
  const speedCap = options?.speedCap ?? 4.5;
  const issues: ErgonomicIssue[] = [];

  // 1. Repair cost analysis (natural solve vs rescue fixes)
  const fixes = baseDiag.repair.appliedFixes;
  const fixJoined = fixes.join(' ');
  const usedShrinkSpread = fixJoined.includes('缩掌');
  const usedTimingShift = fixJoined.includes('时移') || fixJoined.includes('提前');
  const usedForcedHand = fixJoined.includes('换手') || fixJoined.includes('解除');
  const usedSlideShift = fixJoined.includes('滑条');
  const usedBreakSweep = fixJoined.includes('拆');
  const naturalSolve = baseDiag.repair.roundsRun === 0 && baseDiag.repair.initialProblems === 0;

  const repairCost = {
    naturalSolve,
    roundsRun: baseDiag.repair.roundsRun,
    initialProblems: baseDiag.repair.initialProblems,
    finalProblems: baseDiag.repair.finalProblems,
    appliedFixesCount: fixes.length,
    usedShrinkSpread,
    usedTimingShift,
    usedForcedHand,
    usedSlideShift,
    usedBreakSweep,
  };

  if (!naturalSolve) {
    const methods: string[] = [];
    if (usedShrinkSpread) methods.push('缩掌');
    if (usedTimingShift) methods.push('错峰微移');
    if (usedForcedHand) methods.push('强改手/解硬锁');
    if (usedSlideShift) methods.push('滑条窗口迁移');
    if (usedBreakSweep) methods.push('拆扫');
    const sev: AuditSeverity =
      baseDiag.repair.finalProblems > 0 || baseDiag.repair.initialProblems >= 6 ? 'error' : 'warn';
    issues.push({
      time: baseDiag.problems[0]?.time ?? 0,
      bar: baseDiag.problems[0] ? (chart.notes[baseDiag.problems[0].noteId - 1]?.bar ?? 0) : 0,
      noteIds: baseDiag.problems.slice(0, 8).map((p) => p.noteId),
      severity: sev,
      category: 'repair_dependency',
      message: `自然规划初检 ${baseDiag.repair.initialProblems} 处问题，经 ${baseDiag.repair.roundsRun} 轮闭环救场剩余 ${baseDiag.repair.finalProblems} 处${methods.length ? `（依赖：${methods.join('/')}）` : ''}`,
      metric: baseDiag.repair.initialProblems,
    });
  }

  // 2. Speed-cap stress test analysis
  const speedStress = summarizeSpeedStress(chart, baseDiag, stressDiag, speedCap);
  for (const sec of speedStress.topBreakdownSections.slice(0, 6)) {
    const sev: AuditSeverity = sec.missCount >= 2 || sec.problemCount >= 5 ? 'error' : 'warn';
    issues.push({
      time: sec.startTime,
      endTime: sec.endTime,
      bar: sec.bar,
      noteIds: sec.noteIds,
      severity: sev,
      category: 'speed_stress',
      message: `限速 ${speedCap.toFixed(1)}m/s 压测在 ${sec.startTime}–${sec.endTime}s（第 ${sec.bar} 小节）崩盘：${sec.problemCount} 处失误（含 ${sec.missCount} MISS）`,
      metric: sec.problemCount,
    });
  }

  // 3. Crossover events
  for (const ev of telemetry.crossoverEvents) {
    if (ev.durationSec >= 0.22 || ev.maxOverlapMm >= 120) {
      const sev: AuditSeverity = ev.durationSec >= 0.55 || ev.maxOverlapMm >= 200 ? 'error' : 'warn';
      issues.push({
        time: ev.startTime,
        endTime: ev.endTime,
        bar: ev.bar,
        noteIds: ev.noteIds,
        severity: sev,
        category: 'crossover',
        message: `双手持续跨中线反手 ${ev.durationSec.toFixed(2)}s（最大交叉 ${ev.maxOverlapMm.toFixed(0)}mm）`,
        metric: ev.durationSec,
      });
    }
  }

  // 4. Sharp reversals & high acceleration bursts
  const sortedReversals = [...telemetry.sharpReversals].sort(
    (a, b) => Math.max(b.speedBeforeMs, b.speedAfterMs) - Math.max(a.speedBeforeMs, a.speedAfterMs)
  );
  for (const rev of sortedReversals.slice(0, 15)) {
    const peakV = Math.max(rev.speedBeforeMs, rev.speedAfterMs);
    const sev: AuditSeverity = peakV >= 4.5 && rev.angleDeg >= 150 ? 'error' : 'warn';
    issues.push({
      time: rev.time,
      bar: rev.bar,
      noteIds: rev.noteIds,
      severity: sev,
      category: 'sharp_reversal',
      message: `${rev.side === 'left' ? '左手' : '右手'}高速急折返 ${rev.angleDeg.toFixed(0)}°（${rev.speedBeforeMs.toFixed(1)}→${rev.speedAfterMs.toFixed(1)} m/s）`,
      metric: peakV,
    });
  }

  const sortedAccels = [...telemetry.highAccelEvents].sort((a, b) => b.peakAccelMs2 - a.peakAccelMs2);
  for (const ac of sortedAccels.slice(0, 12)) {
    const sev: AuditSeverity = ac.peakAccelMs2 >= 240 ? 'error' : 'warn';
    issues.push({
      time: ac.time,
      endTime: ac.endTime,
      bar: ac.bar,
      noteIds: ac.noteIds,
      severity: sev,
      category: 'high_accel',
      message: `${ac.side === 'left' ? '左手' : '右手'}手腕高加速度突变 ${ac.peakAccelMs2.toFixed(0)} m/s²`,
      metric: ac.peakAccelMs2,
    });
  }

  // 5. Hand load balance
  const leftDistanceM = round2(baseDiag.motion.leftDistanceM);
  const rightDistanceM = round2(baseDiag.motion.rightDistanceM);
  const totalDist = Math.max(0.01, leftDistanceM + rightDistanceM);
  const distImb = Math.abs(leftDistanceM - rightDistanceM) / totalDist;

  const leftTasks = plan.left.tasks.length;
  const rightTasks = plan.right.tasks.length;
  const totalTasks = Math.max(1, leftTasks + rightTasks);
  const taskImb = Math.abs(leftTasks - rightTasks) / totalTasks;

  const peakLeftSpeedMs = round2(baseDiag.bio.peakLeftHandSpeed);
  const peakRightSpeedMs = round2(baseDiag.bio.peakRightHandSpeed);
  const speedSum = Math.max(0.01, peakLeftSpeedMs + peakRightSpeedMs);
  const speedImb = Math.abs(peakLeftSpeedMs - peakRightSpeedMs) / speedSum;

  const imbalanceIndex = round3(distImb * 0.5 + taskImb * 0.35 + speedImb * 0.15);
  const handLoad = {
    leftDistanceM,
    rightDistanceM,
    distanceRatioLR: round2(rightDistanceM > 0.01 ? leftDistanceM / rightDistanceM : 1),
    leftTasks,
    rightTasks,
    taskRatioLR: round2(rightTasks > 0 ? leftTasks / rightTasks : 1),
    peakLeftSpeedMs,
    peakRightSpeedMs,
    imbalanceIndex,
  };

  if (imbalanceIndex > 0.18) {
    const heavier = leftDistanceM >= rightDistanceM ? '左手' : '右手';
    issues.push({
      time: 0,
      bar: 0,
      noteIds: [],
      severity: imbalanceIndex > 0.32 ? 'error' : 'warn',
      category: 'hand_imbalance',
      message: `左右手负荷偏斜（偏向${heavier}，位移 L=${leftDistanceM}m / R=${rightDistanceM}m，任务 ${leftTasks}/${rightTasks}）`,
      metric: imbalanceIndex,
    });
  }

  // 6. Single-hand idle trills (exact positions)
  const trills = detectSingleHandIdleTrills(chart, plan);
  for (const tr of trills.slice(0, 15)) {
    issues.push({
      time: tr.time,
      endTime: tr.endTime,
      bar: tr.bar,
      noteIds: tr.noteIds,
      severity: 'warn',
      category: 'single_hand_trill',
      message: `${tr.side === 'left' ? '左手' : '右手'}在键 ${tr.buttons[0]}-${tr.buttons[1]}-${tr.buttons[0]} 单手硬抗交互（另一手空闲）`,
    });
  }

  // 7. Graze risks
  const sortedGraze = [...telemetry.grazeRiskEvents].sort((a, b) => a.marginMsOrMm - b.marginMsOrMm);
  for (const gr of sortedGraze.slice(0, 15)) {
    const sev: AuditSeverity =
      (gr.reason === 'near_early_edge' && gr.marginMsOrMm < 2.5) ||
      (gr.reason === 'offhand_proximity' && gr.marginMsOrMm < 6.0)
        ? 'warn'
        : 'info';
    issues.push({
      time: gr.time,
      bar: gr.bar,
      noteIds: [gr.noteId],
      severity: sev,
      category: 'graze_risk',
      message: gr.detail,
      metric: gr.marginMsOrMm,
    });
  }

  // 8. Slide seam continuity
  const totalSeams = baseDiag.slideConnections.length;
  const continuousSeams = baseDiag.slideConnections.filter((c) => c.continuous).length;
  const relaySeams = baseDiag.slideConnections.filter((c) => c.isRelay).length;
  const continuityRate = totalSeams > 0 ? round3(continuousSeams / totalSeams) : 1;
  const slideFlow = { totalSeams, continuousSeams, relaySeams, continuityRate };

  for (const sc of baseDiag.slideConnections) {
    if (sc.isRelay) {
      issues.push({
        time: round3(sc.time),
        bar: chart.notes[sc.nextId - 1]?.bar ?? barAtTime(chart, sc.time),
        noteIds: [sc.previousId, sc.nextId],
        severity: 'info',
        category: 'slide_relay',
        message: `星星接缝 #${sc.previousId}→#${sc.nextId} 被迫换手接力（${sc.previousHand ?? '?'}→${sc.nextHand ?? '?'}）`,
      });
    } else if (!sc.continuous) {
      issues.push({
        time: round3(sc.time),
        bar: chart.notes[sc.nextId - 1]?.bar ?? barAtTime(chart, sc.time),
        noteIds: [sc.previousId, sc.nextId],
        severity: 'warn',
        category: 'slide_relay',
        message: `星星接缝 #${sc.previousId}→#${sc.nextId} 未连贯续滑（间隔 ${(sc.contactGapSec * 1000).toFixed(0)}ms）`,
        metric: sc.contactGapSec,
      });
    }
  }

  // 9. Subscores (0..100)
  const durationMin = Math.max(0.5, chart.durationSec / 60);
  const noteCount = Math.max(1, chart.notes.length);

  // 9a. Repair cost subscore
  let repairScore = 100;
  repairScore -= baseDiag.repair.roundsRun * 8;
  repairScore -= Math.min(35, baseDiag.repair.initialProblems * 4.5);
  repairScore -= baseDiag.repair.finalProblems * 12;
  if (usedShrinkSpread) repairScore -= 5;
  if (usedTimingShift) repairScore -= 5;
  if (usedForcedHand) repairScore -= 7;
  if (usedSlideShift) repairScore -= 4;
  if (usedBreakSweep) repairScore -= 4;
  repairScore = round1(clamp(repairScore, 0, 100));

  // 9b. Speed stress subscore (smooth decay for realistic discrimination)
  const stressFailRatio = stressDiag.problems.length / noteCount;
  const stressScore = round1(
    clamp(
      100 -
        Math.min(48, speedStress.achievementDrop * 12) -
        Math.min(28, speedStress.missCount * 2.5) -
        Math.min(18, stressFailRatio * 220) -
        Math.min(12, speedStress.speedViolationCount * 1.5),
      0,
      100
    )
  );

  // 9c. Crossover subscore
  const crossSecPerMin = baseDiag.motion.crossoverDurationSec / durationMin;
  const longCrossovers = telemetry.crossoverEvents.filter((e) => e.durationSec >= 0.45).length;
  const crossoverScore = round1(
    clamp(100 - Math.min(60, crossSecPerMin * 6.5) - Math.min(35, longCrossovers * 7), 0, 100)
  );

  // 9d. Wrist agility subscore (reversals + high accelerations)
  const revPerMin = telemetry.sharpReversals.length / durationMin;
  const accPerMin = telemetry.highAccelEvents.length / durationMin;
  const wristScore = round1(
    clamp(100 - Math.min(55, revPerMin * 4.2) - Math.min(40, accPerMin * 3.5), 0, 100)
  );

  // 9e. Hand balance subscore
  const balanceScore = round1(clamp(100 - imbalanceIndex * 220, 0, 100));

  // 9f. Flow & safety subscore (single-hand trills, graze risks, slide continuity)
  const grazeRatio = telemetry.grazeRiskEvents.length / noteCount;
  const flowScore = round1(
    clamp(
      100 -
        Math.min(35, trills.length * 6.5) -
        Math.min(35, grazeRatio * 320) -
        (1 - continuityRate) * 28,
      0,
      100
    )
  );

  const subscores = {
    repairCost: repairScore,
    speedStress: stressScore,
    crossover: crossoverScore,
    wristAgility: wristScore,
    handBalance: balanceScore,
    flowAndSafety: flowScore,
  };

  const playabilityScore = round1(
    clamp(
      subscores.repairCost * 0.18 +
        subscores.speedStress * 0.26 +
        subscores.crossover * 0.16 +
        subscores.wristAgility * 0.14 +
        subscores.handBalance * 0.10 +
        subscores.flowAndSafety * 0.16,
      0,
      100
    )
  );

  // 10. Sort ergonomic issues by severity desc, then time asc
  issues.sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity] || a.time - b.time);

  // 11. Build 4-second section hotspots
  const totalBins = Math.max(1, Math.ceil(chart.durationSec / 4));
  const binIssues = new Map<number, ErgonomicIssue[]>();
  for (const iss of issues) {
    if (iss.category === 'hand_imbalance' || iss.category === 'repair_dependency') continue;
    const bin = Math.floor(Math.max(0, iss.time) / 4);
    const list = binIssues.get(bin) ?? [];
    list.push(iss);
    binIssues.set(bin, list);
  }

  const hotspots: PlayabilityHotspot[] = [];
  for (let bin = 0; bin < totalBins; bin++) {
    const startTime = bin * 4;
    const endTime = Math.min(round1(chart.durationSec), startTime + 4);
    const list = binIssues.get(bin) ?? [];
    const peakV = round2(telemetry.binPeakSpeeds.get(bin) ?? 0);
    const crossSec = round2(telemetry.binCrossoverSec.get(bin) ?? 0);

    let sevScore = 0;
    const catSet = new Set<ErgonomicIssueCategory>();
    for (const iss of list) {
      sevScore += iss.severity === 'error' ? 3 : iss.severity === 'warn' ? 1.5 : 0.5;
      catSet.add(iss.category);
    }
    if (peakV > speedCap + 1.0) sevScore += (peakV - speedCap) * 0.6;
    if (crossSec >= 0.4) sevScore += crossSec * 2.0;

    if (list.length === 0 && sevScore < 1.5) continue;

    const cats = Array.from(catSet);
    const catLabels = cats.slice(0, 3).map((c) => CATEGORY_ZH[c]);
    const summaryParts: string[] = [];
    if (catLabels.length > 0) summaryParts.push(catLabels.join(' + '));
    summaryParts.push(`峰值 ${peakV.toFixed(1)}m/s`);
    if (crossSec >= 0.15) summaryParts.push(`反手 ${crossSec.toFixed(2)}s`);

    hotspots.push({
      startTime,
      endTime,
      startBar: barAtTime(chart, startTime),
      endBar: barAtTime(chart, endTime),
      issueCount: list.length,
      severityScore: round1(sevScore),
      peakSpeedMs: peakV,
      crossoverSec: crossSec,
      categories: cats,
      summary: summaryParts.join(' · '),
    });
  }
  hotspots.sort((a, b) => b.severityScore - a.severityScore || a.startTime - b.startTime);

  return {
    playabilityScore,
    subscores,
    repairCost,
    speedStress,
    handLoad,
    slideFlow,
    crossoverEvents: telemetry.crossoverEvents,
    singleHandIdleTrillCount: trills.length,
    grazeRiskCount: telemetry.grazeRiskEvents.length,
    ergonomicIssues: issues,
    hotspots: hotspots.slice(0, 12),
  };
}
