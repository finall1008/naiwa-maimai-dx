import {
  CABINET,
  buttonAngleRad,
  buttonNormPos,
  detectTouchedSensors,
  panelLocalToWorld,
  samplePolyline2D,
  screenNormToWorld,
  sensorNormPos,
} from './cabinetGeometry';
import { NAIWA_BODY } from './biomechanics';
import { analyzeSlideConnections } from './slideConnections';
import type { SongMotionProfile } from '../songProfiles/xaleid_remaster';
import type {
  ChartNote,
  HandPoseTarget,
  HandShapeKind,
  HandSide,
  ParsedChart,
  TechniqueTag,
  Vec2,
  Vec3,
} from './types';

export interface ChoreographyHints {
  shrinkSpreadNoteIds?: Set<number>;
  timingShifts?: Map<number, number>;
  relaxForcedHandNoteIds?: Set<number>;
  forcedHandOverrides?: Map<number, HandSide>;
  slideWindowShifts?: Map<number, { startDelta: number; endDelta: number }>;
  breakSweepNoteIds?: Set<number>;
  innerSweepNoteIds?: Set<number>;
  holdProtectNoteIds?: Set<number>;
}

type TaskKind =
  | 'button_tap'
  | 'inner_tap'
  | 'inner_hold'
  | 'dual_chord'
  | 'button_hold'
  | 'touch_tap'
  | 'touch_hold'
  | 'slide'
  | 'sweep_arc';

export interface PlannedTask {
  id: string;
  kind: TaskKind;
  technique: TechniqueTag;
  handShape: HandShapeKind;
  noteIds: number[];
  startTime: number;
  endTime: number;
  nominalTime: number;
  minStartTime: number;
  maxStartTime: number;
  minDuration: number;
  button: number;
  start2D: Vec2;
  /** Representative mid-trajectory 2D centroid (crucial for full-circle SCL/SCR slides whose start==end!) */
  mid2D: Vec2;
  end2D: Vec2;
  startSkinZ: number;
  endSkinZ: number;
  spreadRadius: number;
  path2D?: Vec2[];
  /** Optional per-waypoint timestamps (seconds) for variable-speed sweeps & slow WiFi fans */
  pathTimes?: number[];
  slideTiming?: {
    startTime: number;
    endTime: number;
    path2D: Vec2[];
    safeHoldU?: number;
    /** Raw final-zone dwell time W = final segment duration × last-zone ratio (judge CRITICAL baseline) */
    finalZoneHoldSec?: number;
  }[];
  foldedPair?: boolean;
  slideRawWait?: number;
  slideRawEnd?: number;
  slidePathLenM?: number;
  /** Precomputed average X of concurrent other notes during long holds/slides (>0.35s) for lookahead anti-crossover */
  concurrentOtherX?: number;
  forcedHand?: HandSide;
  preferredHand?: HandSide;
  linkedPrevSlideId?: number;
  linkedNextSlideId?: number;
  protectHold?: boolean;
  retreatAfter?: boolean;
  clearanceX?: number;
  exitVel2D?: Vec2;
  tangentOffsetRad?: number;
  isSweepLink?: boolean;
  priority: number;
}

export interface HandTimeline {
  side: HandSide;
  tasks: PlannedTask[];
}

export interface ChoreographyPlan {
  left: HandTimeline;
  right: HandTimeline;
  stats: {
    totalTasks: number;
    leftTasks: number;
    rightTasks: number;
    dualChords: number;
    innerLayerTaps: number;
    arcRibbons: number;
    maxPlannedSpeed: number;
  };
}

function smoothCurve(u: number, accelFrac = 0.22): number {
  const t = Math.max(0, Math.min(1, u));
  const a = Math.max(0.08, Math.min(0.48, accelFrac));
  const vCruise = 1 / (1 - a);
  if (t < a) {
    const s = t / a;
    return vCruise * a * (0.5 * s - Math.sin(Math.PI * s) / (2 * Math.PI));
  }
  if (t <= 1 - a) {
    return 0.5 * vCruise * a + vCruise * (t - a);
  }
  const r = (1 - t) / a;
  return 1 - vCruise * a * (0.5 * r - Math.sin(Math.PI * r) / (2 * Math.PI));
}

function normToMetersDist(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y) * CABINET.SCREEN_RADIUS;
}

function ringButtonDelta(b1: number, b2: number): number {
  const d = (((b2 - b1) % 8) + 8) % 8;
  return d <= 4 ? d : d - 8;
}

function isCrossMidlinePair(b1: number, b2: number): boolean {
  return (
    (b1 === 0 && b2 === 7) ||
    (b1 === 7 && b2 === 0) ||
    (b1 === 3 && b2 === 4) ||
    (b1 === 4 && b2 === 3)
  );
}

function clusterSimultaneousTouches(
  touches: ChartNote[],
  maxClusterRadiusMeters = 0.088
): ChartNote[][] {
  const remaining = [...touches];
  const clusters: ChartNote[][] = [];
  while (remaining.length > 0) {
    const seed = remaining.shift()!;
    const cluster = [seed];
    let changed = true;
    while (changed) {
      changed = false;
      let cx = 0;
      let cy = 0;
      for (const n of cluster) {
        const p = sensorNormPos(n.sensorId!);
        cx += p.x;
        cy += p.y;
      }
      cx /= cluster.length;
      cy /= cluster.length;

      for (let i = remaining.length - 1; i >= 0; i--) {
        const cand = remaining[i];
        const cp = sensorNormPos(cand.sensorId!);
        const ncx = (cx * cluster.length + cp.x) / (cluster.length + 1);
        const ncy = (cy * cluster.length + cp.y) / (cluster.length + 1);
        let maxR = Math.hypot(cp.x - ncx, cp.y - ncy) * CABINET.SCREEN_RADIUS;
        for (const m of cluster) {
          const mp = sensorNormPos(m.sensorId!);
          const r = Math.hypot(mp.x - ncx, mp.y - ncy) * CABINET.SCREEN_RADIUS;
          if (r > maxR) maxR = r;
        }
        if (maxR <= maxClusterRadiusMeters) {
          cluster.push(cand);
          remaining.splice(i, 1);
          changed = true;
        }
      }
    }
    clusters.push(cluster);
  }
  return clusters;
}

function computeClusterCircle(cluster: ChartNote[]): { center2D: Vec2; radiusM: number } {
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const n of cluster) {
    const p = sensorNormPos(n.sensorId!);
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const center2D = { x: (minX + maxX) * 0.5, y: (minY + maxY) * 0.5 };
  let radiusM = 0;
  for (const n of cluster) {
    const p = sensorNormPos(n.sensorId!);
    const d = Math.hypot(p.x - center2D.x, p.y - center2D.y) * CABINET.SCREEN_RADIUS;
    if (d > radiusM) radiusM = d;
  }
  return { center2D, radiusM };
}

function remapSlideTiming(task: PlannedTask, newStart: number, newEnd: number): void {
  task.startTime = newStart;
  task.endTime = newEnd;
  if (!task.slideTiming || task.slideTiming.length === 0) return;
  const oldStart = task.slideTiming[0].startTime;
  const oldEnd = task.slideTiming[task.slideTiming.length - 1].endTime;
  const oldDur = Math.max(0.01, oldEnd - oldStart);
  const newDur = Math.max(0.04, newEnd - newStart);
  for (const seg of task.slideTiming) {
    const u0 = (seg.startTime - oldStart) / oldDur;
    const u1 = (seg.endTime - oldStart) / oldDur;
    seg.startTime = newStart + u0 * newDur;
    seg.endTime = newStart + u1 * newDur;
  }
}

function cloneTask(t: PlannedTask): PlannedTask {
  return {
    ...t,
    noteIds: [...t.noteIds],
    path2D: t.path2D ? t.path2D.map((p) => ({ ...p })) : undefined,
    pathTimes: t.pathTimes ? [...t.pathTimes] : undefined,
    slideTiming: t.slideTiming ? t.slideTiming.map((s) => ({ ...s })) : undefined,
    exitVel2D: t.exitVel2D ? { ...t.exitVel2D } : undefined,
  };
}

/**
 * Find the largest polyline parameter u in [0.25, 0.96] right before the palm first enters
 * destination sensor `endSensor` (e.g. 'A4') given `spreadRadius`. Used to pace the approach on slow slides.
 */
function computeSafeSlideHoldU(path2D: Vec2[], endSensor: string, spreadRadius: number): number | undefined {
  if (path2D.length < 2) return undefined;
  // Scan backward from u=1.0 down to 0.25 in fine steps to exit destination A-zone cleanly
  let exitedU = -1;
  for (let i = 100; i >= 25; i--) {
    const u = i / 100;
    const pt = samplePolyline2D(path2D, u);
    const touched = detectTouchedSensors(pt, spreadRadius + 0.004);
    if (!touched.includes(endSensor)) {
      exitedU = u;
      break;
    }
  }
  if (exitedU < 0) return undefined;
  return Math.max(0.22, exitedU - 0.02);
}

function samplePathWithTimes(path2D: Vec2[], pathTimes: number[], now: number): Vec2 {
  if (path2D.length === 0) return { x: 0, y: 0 };
  if (path2D.length === 1 || pathTimes.length !== path2D.length) {
    return path2D[0];
  }
  if (now <= pathTimes[0]) return path2D[0];
  const last = path2D.length - 1;
  if (now >= pathTimes[last]) return path2D[last];
  for (let i = 0; i < last; i++) {
    if (now <= pathTimes[i + 1]) {
      const dt = Math.max(1e-5, pathTimes[i + 1] - pathTimes[i]);
      const f = Math.max(0, Math.min(1, (now - pathTimes[i]) / dt));
      return {
        x: path2D[i].x + (path2D[i + 1].x - path2D[i].x) * f,
        y: path2D[i].y + (path2D[i + 1].y - path2D[i].y) * f,
      };
    }
  }
  return path2D[last];
}

/** Approximate normalized hand contact point of a planned task at absolute time t. */
function taskContactPointAt(task: PlannedTask, t: number): Vec2 | null {
  if (t < task.startTime - 1e-4 || t > task.endTime + 1e-4) return null;
  if (task.kind === 'button_tap' || task.kind === 'button_hold' || task.kind === 'dual_chord') {
    return null; // outer mechanical buttons never touch capacitive glass sensors
  }
  if (task.kind === 'slide' && task.slideTiming && task.slideTiming.length > 0) {
    let segIdx = task.slideTiming.length - 1;
    for (let i = 0; i < task.slideTiming.length; i++) {
      if (t <= task.slideTiming[i].endTime) {
        segIdx = i;
        break;
      }
    }
    const seg = task.slideTiming[segIdx];
    if (seg.path2D.length > 0) {
      const u = Math.max(0, Math.min(1, (t - seg.startTime) / Math.max(0.001, seg.endTime - seg.startTime)));
      return samplePolyline2D(seg.path2D, u);
    }
  }
  if (task.path2D && task.path2D.length > 0) {
    if (task.pathTimes && task.pathTimes.length === task.path2D.length) {
      return samplePathWithTimes(task.path2D, task.pathTimes, t);
    }
    const u = Math.max(0, Math.min(1, (t - task.startTime) / Math.max(0.001, task.endTime - task.startTime)));
    return samplePolyline2D(task.path2D, u);
  }
  return task.start2D ?? null;
}

function taskTouchesSensors(
  task: PlannedTask,
  t: number,
  spread: number,
  marginM = 0.006
): Set<string> {
  const pt = taskContactPointAt(task, t);
  if (!pt) return new Set();
  return new Set(detectTouchedSensors(pt, Math.max(0, spread) + marginM));
}

/**
 * Slide early-progress guard:
 * Until a slide starts moving, its remaining judgement zones stay live from 50ms before
 * the star head and can be advanced by ANY hand touching the glass. Replay the authentic
 * enter/leave + skip queue over all concurrent task trajectories; if another task advances
 * the slide before it starts, shrink that task's contact radius so its own notes still work
 * without triggering the waiting slide.
 */
function applySlideEarlyProgressGuard(
  chart: ParsedChart,
  leftTasks: PlannedTask[],
  rightTasks: PlannedTask[]
): void {
  const slides = chart.notes.filter((n) => n.kind === 'slide');
  if (slides.length === 0) return;
  const allTasks = [...leftTasks, ...rightTasks];

  for (const slide of slides) {
    const from = slide.time - 0.05;
    const to = slide.slideWaitTime ?? slide.time;
    if (to - from < 0.01) continue;

    const rawQueues: string[][][] = slide.wifiBranches
      ? slide.wifiBranches.map((br) => br.map((z) => [...z]))
      : [(slide.slideCheckpoints ?? []).map((z) => [...z])];
    // First checkpoint is the star-start A zone: touching it during the head/wait is normal.
    const queues = rawQueues
      .map((q) => q.slice(1))
      .filter((q) => q.length > 0);
    if (queues.length === 0) continue;
    const protectedSensors = new Set<string>();
    for (const q of queues) for (const z of q) for (const sid of z) protectedSensors.add(sid);

    const concurrent = allTasks.filter((task) => {
      if (task.noteIds.includes(slide.id)) return false;
      if (task.kind === 'button_tap' || task.kind === 'button_hold' || task.kind === 'dual_chord') return false;
      return task.endTime >= from - 0.002 && task.startTime <= to + 0.002;
    });
    if (concurrent.length === 0) continue;

    // Replay one pass; stop at the FIRST queue advancement caused by non-own tasks.
    const findFirstCulprit = (): PlannedTask[] => {
      const states = queues.map((segs) => ({
        segs,
        cursor: 0,
        enteredZone: null as string | null,
        enteredBy: [] as PlannedTask[],
      }));
      const steps = Math.max(2, Math.ceil((to - from) / 0.004));
      for (let i = 0; i <= steps; i++) {
        const t = from + ((to - from) * i) / steps;
        const activeBySensor = new Map<string, PlannedTask[]>();
        for (const task of concurrent) {
          if (t < task.startTime - 1e-4 || t > task.endTime + 1e-4) continue;
          const touched = taskTouchesSensors(task, t, task.spreadRadius);
          for (const sid of touched) {
            if (!protectedSensors.has(sid)) continue;
            const arr = activeBySensor.get(sid) ?? [];
            arr.push(task);
            activeBySensor.set(sid, arr);
          }
        }
        const tasksOn = (zones: string[]): PlannedTask[] => {
          const out: PlannedTask[] = [];
          for (const z of zones) for (const task of activeBySensor.get(z) ?? []) out.push(task);
          return out;
        };
        const activeOn = (zones: string[]): boolean => zones.some((z) => (activeBySensor.get(z)?.length ?? 0) > 0);

        for (const st of states) {
          for (let guard = 0; guard < 24 && st.cursor < st.segs.length; guard++) {
            const cur = st.segs[st.cursor];
            const isLast = st.cursor === st.segs.length - 1;
            if (isLast) {
              if (activeOn(cur)) return tasksOn(cur);
              break;
            }
            if (st.enteredZone !== null) {
              if (!(activeBySensor.get(st.enteredZone)?.length ?? 0)) {
                if (st.enteredBy.length > 0) return st.enteredBy;
                st.cursor++;
                st.enteredZone = null;
                st.enteredBy = [];
                continue;
              }
            } else {
              const zid = cur.find((z) => (activeBySensor.get(z)?.length ?? 0) > 0);
              if (zid) {
                st.enteredZone = zid;
                st.enteredBy = [...(activeBySensor.get(zid) ?? [])];
              }
            }
            const next = st.segs[st.cursor + 1];
            if (next && activeOn(next)) {
              const culprits = tasksOn(next);
              if (culprits.length > 0) return culprits;
              st.cursor++;
              st.enteredZone = null;
              st.enteredBy = [];
              continue;
            }
            break;
          }
        }
      }
      return [];
    };

    const shrinkCandidates = [0.064, 0.058, 0.052, 0.046, 0.04, 0.034, 0.028, 0.022, 0.018];
    for (let iter = 0; iter < 10; iter++) {
      const culprits = Array.from(new Set(findFirstCulprit()));
      if (culprits.length === 0) break;
      let changed = false;
      for (const task of culprits) {
        const current = task.spreadRadius;
        let chosen: number | null = null;
        for (const cand of shrinkCandidates) {
          if (cand >= current - 1e-4) continue;
          // Check the candidate avoids all protected sensors for this task over the guard window.
          let stillHits = false;
          const steps = Math.max(2, Math.ceil((to - from) / 0.004));
          for (let i = 0; i <= steps && !stillHits; i++) {
            const t = from + ((to - from) * i) / steps;
            const touched = taskTouchesSensors(task, t, cand);
            for (const sid of touched) {
              if (protectedSensors.has(sid)) {
                stillHits = true;
                break;
              }
            }
          }
          if (!stillHits) {
            chosen = cand;
            break;
          }
        }
        if (chosen !== null) {
          task.spreadRadius = chosen;
          changed = true;
        }
      }
      if (!changed) break;
    }
  }
}

interface BeamHandState {
  freeTime: number;
  pos2D: Vec2;
  lastButton: number;
  prevButton2: number;
  lastStart: number;
  prevStart2: number;
  lastEnd: number;
  lastKind: TaskKind | 'none';
  lastNoteId: number;
  lastProtectHold: boolean;
  consecutiveFast: number;
  lastSlideRawWait: number;
  lastSlideRawEnd: number;
  lastSlideMinDur: number;
}

interface BeamNode {
  cost: number;
  left: BeamHandState;
  right: BeamHandState;
  parent: BeamNode | null;
  stepIdx: number;
  choices: { side: HandSide; taskIdx: number; start: number; end: number }[];
}

function isRingClickKind(k: TaskKind | 'none'): boolean {
  return k === 'button_tap' || k === 'inner_tap' || k === 'button_hold' || k === 'inner_hold' || k === 'dual_chord';
}

/**
 * Pure inner-screen mode:
 * Convert all outer-button taps/holds into their inner A-zone equivalents.
 * Any note listed in `profile.pureInnerFallbackNoteIds` stays on the outer button
 * (or is restored later after simulation proves pure-inner would lose score there).
 */
function applyPureInnerScreenMode(rawTasks: PlannedTask[], profile: SongMotionProfile): void {
  if (!profile.preferInnerScreen) return;
  const fallback = profile.pureInnerFallbackNoteIds;

  const groupCounts = new Map<string, number>();
  for (const task of rawTasks) {
    if (task.kind !== 'button_tap' && task.kind !== 'button_hold') continue;
    if (task.technique === 'inner_layer' || task.technique === 'pinch_jack') continue;
    if (task.noteIds.some((id) => fallback?.has(id))) continue;
    if (task.noteIds.length !== 1) continue;
    const key = `${Math.round(task.startTime * 1000)}_${task.button}`;
    groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
  }

  const used = new Map<string, number>();
  for (const task of rawTasks) {
    if (task.kind !== 'button_tap' && task.kind !== 'button_hold') continue;
    // Same-button jacks already layer one hand on the outer button and the
    // other on the inner A zone; keep that hand split in pure-inner mode too.
    if (task.technique === 'inner_layer' || task.technique === 'pinch_jack') continue;
    if (task.noteIds.some((id) => fallback?.has(id))) {
      task.technique = 'outer_fallback';
      continue;
    }
    if (task.noteIds.length !== 1) {
      task.technique = 'outer_fallback';
      continue;
    }
    const key = `${Math.round(task.startTime * 1000)}_${task.button}`;
    const total = groupCounts.get(key) ?? 1;
    const idx = used.get(key) ?? 0;
    used.set(key, idx + 1);
    // Simultaneous same-button doubles cannot both consume the same inner A-zone edge:
    // keep one on the outer button as an unavoidable fallback.
    if (total > 1 && idx > 0) {
      task.technique = 'outer_fallback';
      continue;
    }

    const pos = sensorNormPos(`A${task.button}`);
    const isHold = task.kind === 'button_hold';
    task.kind = isHold ? 'inner_hold' : 'inner_tap';
    task.technique = 'inner_screen';
    task.start2D = pos;
    task.mid2D = pos;
    task.end2D = pos;
    task.startSkinZ = profile.touchSkinZ;
    task.endSkinZ = profile.touchSkinZ;
    task.spreadRadius = Math.min(task.spreadRadius, 0.038);
    task.tangentOffsetRad = undefined;
  }
}

function applyPureInnerJackLayering(
  leftTasks: PlannedTask[],
  rightTasks: PlannedTask[],
  profile: SongMotionProfile
): void {
  if (!profile.preferInnerScreen) return;
  const entries: { task: PlannedTask; side: HandSide }[] = [];
  for (const [side, arr] of [
    ['left', leftTasks],
    ['right', rightTasks],
  ] as const) {
    for (const task of arr) {
      if (task.kind !== 'inner_tap' && task.kind !== 'inner_hold') continue;
      entries.push({ task, side });
    }
  }
  const byButton = new Map<number, { task: PlannedTask; side: HandSide }[]>();
  for (const entry of entries) {
    const arr = byButton.get(entry.task.button) ?? [];
    arr.push(entry);
    byButton.set(entry.task.button, arr);
  }
  const JACK_SPLIT_GAP = 0.18;
  for (const [button, arr] of byButton) {
    arr.sort((a, b) => a.task.startTime - b.task.startTime);
    const outerHand: HandSide = buttonNormPos(button).x >= -0.05 ? 'right' : 'left';
    let i = 0;
    while (i < arr.length) {
      let j = i + 1;
      let hasLeft = arr[i].side === 'left';
      let hasRight = arr[i].side === 'right';
      while (j < arr.length && arr[j].task.startTime - arr[j - 1].task.startTime <= JACK_SPLIT_GAP) {
        if (arr[j].side === 'left') hasLeft = true;
        else hasRight = true;
        j++;
      }
      if (hasLeft && hasRight) {
        for (let k = i; k < j; k++) {
          const { task, side } = arr[k];
          if (side !== outerHand) continue;
          const pos = buttonNormPos(button);
          const isHold = task.kind === 'inner_hold';
          task.kind = isHold ? 'button_hold' : 'button_tap';
          task.technique = 'outer_fallback';
          task.start2D = pos;
          task.mid2D = pos;
          task.end2D = pos;
          task.startSkinZ = -profile.pressDepth;
          task.endSkinZ = -profile.pressDepth;
          task.tangentOffsetRad = undefined;
        }
      }
      i = j;
    }
  }
}

function innerSweepTriggerFraction(
  from: Vec2,
  to: Vec2,
  sensorId: string,
  spreadRadius: number
): number {
  const hitAt = (u: number): boolean => {
    const p = { x: from.x + (to.x - from.x) * u, y: from.y + (to.y - from.y) * u };
    return detectTouchedSensors(p, spreadRadius).includes(sensorId);
  };
  if (hitAt(0)) return 0;
  if (!hitAt(1)) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) * 0.5;
    if (hitAt(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * Inner A-ring sweeps are judged when the contact circle enters the target
 * A zone, before the palm centre reaches the zone centre. Delay the centre
 * arrival times by that geometric lead so the sensor edge fires on the beat,
 * mirroring the outer button-sweep timing compensation.
 */
function compensateInnerSweepTriggerTiming(
  task: PlannedTask,
  chart: ParsedChart,
  nextTask: PlannedTask | undefined
): void {
  if (task.kind !== 'sweep_arc' || task.startSkinZ < 0) return;
  const pts = task.path2D;
  const times = task.pathTimes;
  if (!pts || !times || pts.length !== times.length || pts.length < 2) return;
  if (task.noteIds.length === 0) return;

  const headIndices: number[] = [];
  const tailIndices = new Map<number, number>();
  let pIdx = 0;
  for (const id of task.noteIds) {
    const note = chart.notes[id - 1];
    if (!note || pIdx >= pts.length) return;
    headIndices.push(pIdx);
    if (note.kind === 'hold' && note.duration > 0.001) {
      if (pIdx + 1 >= pts.length) return;
      tailIndices.set(pIdx, pIdx + 1);
      pIdx += 2;
    } else {
      pIdx += 1;
    }
  }
  if (pIdx !== pts.length) return;
  if (headIndices.length < 2) return;

  const lastIdx = pts.length - 1;
  const lastIsHoldTail = [...tailIndices.values()].includes(lastIdx);
  const originalGap = nextTask ? Math.max(0, nextTask.startTime - task.endTime) : Infinity;
  const travelNeeded = nextTask
    ? normToMetersDist(task.end2D, nextTask.start2D) / NAIWA_BODY.DEFAULT_MAX_HAND_SPEED
    : 0;
  const minTransit = nextTask
    ? Math.min(originalGap, Math.max(0.012, travelNeeded * 1.15))
    : 0;
  const maxDelay = nextTask ? Math.max(0, originalGap - minTransit) : Infinity;
  if (maxDelay <= 0) return;

  const triggerU: number[] = [0];
  for (let k = 1; k < headIndices.length; k++) {
    const hIdx = headIndices[k];
    const prevIdx = hIdx - 1;
    const note = chart.notes[task.noteIds[k] - 1];
    const u = innerSweepTriggerFraction(
      pts[prevIdx],
      pts[hIdx],
      `A${note.button}`,
      task.spreadRadius
    );
    triggerU.push(u > 0.05 && u < 0.98 ? u : 0.5);
  }
  const breakLead = task.technique === 'ring_sweep' ? 0.011 : 0.008;
  const needed: number[] = [];
  for (let k = 1; k < headIndices.length; k++) {
    const hIdx = headIndices[k];
    const prevIdx = hIdx - 1;
    const note = chart.notes[task.noteIds[k] - 1];
    const gap = times[hIdx] - times[prevIdx];
    if (gap <= 0.001) continue;
    needed.push((1 - triggerU[k]) * gap - (note.isBreak ? breakLead : 0));
  }
  if (needed.length === 0) return;
  needed.sort((a, b) => a - b);
  const minNeeded = needed[0];
  const maxNeeded = needed[needed.length - 1];
  let delay = Math.max(0, Math.min(0.072, minNeeded + (maxNeeded - minNeeded) * 0.35));

  const lastHeadIdx = headIndices[headIndices.length - 1];
  const origLastTrigger =
    times[lastHeadIdx - 1] +
    triggerU[headIndices.length - 1] * (times[lastHeadIdx] - times[lastHeadIdx - 1]);
  const calcExtension = (d: number): number => {
    if (lastIsHoldTail) return d;
    return Math.max(0, origLastTrigger + d + 0.004 - task.endTime);
  };
  let extension = calcExtension(delay);
  if (extension > maxDelay) {
    delay = Math.max(0, delay - (extension - maxDelay));
    extension = calcExtension(delay);
  }
  if (delay <= 0.0005) return;

  const newTimes = times.map((t) => t + delay);
  for (const [hIdx, tIdx] of tailIndices) {
    const dur = times[tIdx] - times[hIdx];
    if (newTimes[tIdx] < newTimes[hIdx] + Math.max(0.012, dur)) {
      newTimes[tIdx] = newTimes[hIdx] + Math.max(0.012, dur);
    }
  }
  task.pathTimes = newTimes;
  task.endTime += extension;
  if (!lastIsHoldTail) {
    // Tap/star sweeps only need the sensor edge to fire on the beat; the hand
    // can leave from the contact edge instead of travelling to the zone centre.
    task.end2D = samplePathWithTimes(pts, newTimes, task.endTime);
  }
  if (task.exitVel2D) {
    const n = pts.length;
    const dt = Math.max(0.012, newTimes[n - 1] - newTimes[n - 2]);
    const vx = (pts[n - 1].x - pts[n - 2].x) / dt;
    const vy = (pts[n - 1].y - pts[n - 2].y) / dt;
    const vMag = Math.hypot(vx, vy);
    if (vMag > 0.05) {
      const s = vMag > 12 ? 12 / vMag : 1;
      task.exitVel2D = { x: vx * s, y: vy * s };
    }
  }
}

function continuesSlide(hand: BeamHandState, task: PlannedTask): boolean {
  return hand.lastKind === 'slide' && task.kind === 'slide' && task.linkedPrevSlideId === hand.lastNoteId;
}

function pairCrossCost(node: BeamNode, left: PlannedTask, right: PlannedTask): number {
  // A brief off-hand strike ends before the sliding palm reaches mid-path.
  // Keep the reach and collision costs, but don't score a sustained crossed chord.
  const isTap = (t: PlannedTask) => t.kind === 'button_tap' || t.kind === 'inner_tap';
  if ((continuesSlide(node.left, left) && isTap(right)) ||
      (continuesSlide(node.right, right) && isTap(left))) return 0;
  const gap = left.mid2D.x - right.mid2D.x;
  if (gap > 0.78) return 48000 + gap * 20000;
  if (gap > 0.22) return 2400 + gap * 2000;
  return gap > 0.08 ? gap * 1000 : 0;
}

function evalAndAdvanceHand(
  hs: BeamHandState,
  otherHs: BeamHandState,
  side: HandSide,
  task: PlannedTask
): { cost: number; nextHs: BeamHandState; start: number; end: number } {
  if (task.forcedHand && task.forcedHand !== side) {
    return { cost: 1e9, nextHs: hs, start: task.startTime, end: task.endTime };
  }

  const dBtn =
    isRingClickKind(task.kind) && isRingClickKind(hs.lastKind) && hs.lastButton >= 0
      ? ringButtonDelta(hs.lastButton, task.button)
      : 99;
  const prevDir =
    hs.prevButton2 >= 0 && hs.lastButton >= 0 ? ringButtonDelta(hs.prevButton2, hs.lastButton) : 0;
  const isUnidirectionalAdjSweep =
    task.kind === 'button_tap' &&
    hs.lastKind === 'button_tap' &&
    Math.abs(dBtn) === 1 &&
    !isCrossMidlinePair(hs.lastButton, task.button) &&
    task.startTime - hs.lastStart <= 0.062 &&
    (prevDir === 0 || prevDir === dBtn);

  const isSameBtnSlideInherit =
    task.kind === 'slide' &&
    isRingClickKind(hs.lastKind) &&
    hs.lastButton === task.button &&
    task.startTime - hs.lastStart >= -0.02 &&
    task.startTime - hs.lastStart <= 0.45;

  const isLinkedSlideChain = continuesSlide(hs, task);

  const minGap = isUnidirectionalAdjSweep
    ? 0.005
    : isSameBtnSlideInherit || isLinkedSlideChain
      ? 0.002
      : task.kind === 'button_tap' && hs.lastButton === task.button
        ? 0.018
        : 0.012;

  let effFree = hs.freeTime;
  // Prefer riding through a crossing over picking up the slide with the star-tapping hand.
  let cost = isLinkedSlideChain ? -2400 : isSameBtnSlideInherit ? -380 : 0;
  if (task.preferredHand) {
    cost += task.preferredHand === side ? -180 : 0;
  }

  const distM = normToMetersDist(hs.pos2D, task.start2D);
  const slideLeaveMargin = Math.max(0.022, distM / 5.4);
  const prevSlideUnlocked = hs.lastKind === 'slide' && hs.lastSlideRawEnd > 0;
  if (isLinkedSlideChain && effFree > task.startTime - 0.004) {
    const earliestPrevEnd = Math.max(hs.lastStart + hs.lastSlideMinDur, hs.lastSlideRawEnd - 0.145);
    if (earliestPrevEnd + 0.002 <= task.startTime) {
      effFree = Math.max(earliestPrevEnd, task.startTime - 0.004);
    }
  } else if (prevSlideUnlocked && effFree > task.startTime - slideLeaveMargin) {
    const earliestPrevEnd = Math.max(
      hs.lastStart + hs.lastSlideMinDur,
      hs.lastSlideRawEnd - 0.145
    );
    if (earliestPrevEnd + 0.016 <= task.startTime) {
      effFree = Math.max(earliestPrevEnd, task.startTime - slideLeaveMargin);
      cost += 28;
    }
  } else if (
    (hs.lastKind === 'button_tap' || hs.lastKind === 'inner_tap' || hs.lastKind === 'touch_tap') &&
    effFree > task.startTime - 0.010
  ) {
    const minPrevEnd = hs.lastStart + 0.0095;
    if (minPrevEnd <= task.startTime - 0.008) {
      effFree = Math.max(minPrevEnd, task.startTime - 0.010);
    }
  }
  if (hs.lastProtectHold && task.startTime < hs.freeTime + minGap) {
    cost += 12000;
  }

  const earliest = effFree + minGap;
  let start = task.startTime;
  let end = task.endTime;

  if (task.kind === 'slide') {
    const rawWait = task.slideRawWait!;
    const rawEnd = task.slideRawEnd!;
    const locked = Math.abs(task.maxStartTime - task.minStartTime) < 0.001;
    if (locked) {
      start = task.startTime;
      end = task.endTime;
      if (start < earliest - 0.002) {
        cost += 250000 + (earliest - start) * 60000;
      }
    } else {
      const travelNeeded = distM / 5.8;
      start = Math.max(task.minStartTime, Math.max(earliest, effFree + travelNeeded));
      if (task.startTime >= earliest + travelNeeded) {
        start = task.startTime;
      }
      // Target task.endTime (rawEnd, or rawEnd-55ms when a beat lands right on rawEnd) instead of start + durOrig!
      end = Math.max(start + task.minDuration, task.endTime);
      if (end > rawEnd + 0.165) {
        end = rawEnd + 0.165;
        start = Math.min(start, end - task.minDuration);
      }
      if (start < earliest - 0.002 || end > rawEnd + 0.18 || end - start < task.minDuration * 0.88) {
        cost += 250000 + Math.abs(earliest - start) * 60000;
      }
    }
  } else if (task.kind === 'touch_tap') {
    const crossesOtherHand = otherHs.freeTime > start - 0.02;
    const travelNeeded = distM / (crossesOtherHand ? 3.7 : 4.6);
    if (start < earliest + travelNeeded) {
      start = Math.min(task.maxStartTime, Math.max(earliest, effFree + travelNeeded));
    }
    end = start + (crossesOtherHand ? 0.026 : 0.015);
    if (start < earliest - 0.002 || start > task.maxStartTime || start < task.minStartTime) {
      cost += 250000 + Math.abs(earliest - start) * 60000;
    }
  } else {
    if (start < earliest - 0.002) {
      cost += 350000 + (earliest - start) * 120000;
    }
  }

  const dtMove = isUnidirectionalAdjSweep
    ? Math.max(0.020, start - hs.lastStart)
    : Math.max(0.014, start - effFree);
  const effDist = isUnidirectionalAdjSweep ? distM * 0.65 : distM;
  const reqSpeed = effDist / dtMove;

  // Repeating runs need a recovery stroke. Score the actual hand's return
  // on the cap radius, not a guessed owner from the previous run's centroid.
  if (task.technique === 'ring_sweep' && hs.lastKind === 'sweep_arc' &&
      hs.lastStart > otherHs.lastStart && otherHs.freeTime < start) {
    const returnSpeed = reqSpeed * CABINET.BUTTON_RING_RADIUS /
      (CABINET.SCREEN_RADIUS * Math.hypot(task.start2D.x, task.start2D.y));
    const otherSpeed = normToMetersDist(otherHs.pos2D, task.start2D) / (start - otherHs.freeTime);
    if (otherSpeed < returnSpeed) cost += 160 * Math.max(0, returnSpeed - 3) ** 2;
  }

  if (reqSpeed > 8.5) {
    cost += 12000 + (reqSpeed - 8.5) * 4500;
  } else if (reqSpeed > 6.8) {
    cost += 2800 + (reqSpeed - 6.8) * 2200;
  } else if (reqSpeed > 4.6) {
    const excess = reqSpeed - 4.6;
    cost += excess * excess * 48;
  } else {
    cost += effDist * 14;
  }

  const sinceLast = start - hs.lastStart;
  const otherIdleTime = start - otherHs.freeTime;
  // True only when THIS hand actually played the most recent note (not normal L-R-L-R alternation like 4-5-3-6!)
  const sameHandConsecutive = hs.lastStart > otherHs.lastStart + 0.004;

  if (isRingClickKind(task.kind) && isRingClickKind(hs.lastKind)) {
    if (
      sameHandConsecutive &&
      hs.prevButton2 === task.button &&
      hs.lastButton !== task.button &&
      sinceLast < 0.145
    ) {
      cost += otherIdleTime > 0.06 ? 3200 : 850;
    }
    if (
      sameHandConsecutive &&
      dBtn !== 0 &&
      Math.abs(dBtn) <= 2 &&
      prevDir !== 0 &&
      dBtn === -prevDir &&
      sinceLast < 0.125
    ) {
      cost += 950;
    }
    if (hs.lastButton === task.button && sinceLast < 0.105) {
      if (task.kind === 'inner_tap' || hs.lastKind === 'inner_tap') {
        cost += 3500;
      } else if (hs.prevButton2 === task.button || sinceLast < 0.058) {
        cost += 1200;
      } else {
        cost += 40;
      }
    }
    if (!isUnidirectionalAdjSweep && sinceLast < 0.105 && otherIdleTime > 0.10) {
      const otherDist = normToMetersDist(otherHs.pos2D, task.start2D);
      if (otherDist / Math.max(0.05, otherIdleTime) < 5.5) {
        cost += 120 + hs.consecutiveFast * 180;
      }
    }
  }

  // Side affinity includes mid2D (so full-circle SCL curving left prefers left hand, SCR curving right prefers right hand!)
  const crossStart =
    side === 'left'
      ? Math.max(0, task.start2D.x + 0.12)
      : Math.max(0, -task.start2D.x + 0.12);
  const crossMid =
    side === 'left'
      ? Math.max(0, task.mid2D.x + 0.06)
      : Math.max(0, -task.mid2D.x + 0.06);
  const crossEnd =
    side === 'left'
      ? Math.max(0, task.end2D.x + 0.12)
      : Math.max(0, -task.end2D.x + 0.12);
  cost += crossStart * 12 + crossMid * 28 + crossEnd * 6;

  // Far cross-panel Reach Envelope penalty (prevents Left reaching outer buttons 2/3 or Right reaching 6/7 unless forced!)
  const farCrossX =
    side === 'left'
      ? Math.max(0, task.start2D.x - 0.45)
      : Math.max(0, -task.start2D.x - 0.45);
  if (farCrossX > 0) {
    const outerMult = task.kind === 'button_tap' || task.kind === 'button_hold' ? 2.2 : 1.0;
    cost += farCrossX * 1400 * outerMult;
  }

  // Lookahead cross-panel concurrency cost for sustained Holds & Slides (> 0.35s):
  // If assigning this long Hold/Slide to `side` places it on the opposite hemisphere of concurrent notes
  // played by the other hand during its duration, penalize heavily to avoid multi-second arm crossovers!
  if (task.concurrentOtherX !== undefined) {
    const durScale = Math.min(2.6, Math.max(0.4, end - start));
    const lookCross =
      side === 'left'
        ? Math.max(0, task.mid2D.x - task.concurrentOtherX - 0.10)
        : Math.max(0, task.concurrentOtherX - task.mid2D.x - 0.10);
    if (lookCross > 0) {
      cost += lookCross * 1800 * durScale;
    }
  }

  if (Math.abs(start - otherHs.lastEnd) < 0.26 || otherHs.freeTime > start) {
    const lx = side === 'left' ? task.mid2D.x : otherHs.pos2D.x;
    const rx = side === 'right' ? task.mid2D.x : otherHs.pos2D.x;
    if (lx > rx + 0.10) {
      cost += (lx - rx) * 480;
    }
    if (otherHs.freeTime >= start - 0.012) {
      const sepM = normToMetersDist(task.start2D, otherHs.pos2D);
      if (sepM < 0.074) {
        cost += (0.074 - sepM) * 5000;
      }
    }
  }

  const nextConsecFast =
    isRingClickKind(task.kind) && sinceLast < 0.105 && !isUnidirectionalAdjSweep
      ? hs.consecutiveFast + 1
      : 0;

  const nextHs: BeamHandState = {
    freeTime: end,
    pos2D: task.end2D,
    lastButton: isRingClickKind(task.kind) ? task.button : -1,
    prevButton2: isRingClickKind(task.kind) ? hs.lastButton : -1,
    lastStart: start,
    prevStart2: hs.lastStart,
    lastEnd: end,
    lastKind: task.kind,
    lastNoteId: task.noteIds[0] ?? -1,
    lastProtectHold: Boolean(task.protectHold),
    consecutiveFast: nextConsecFast,
    lastSlideRawWait: task.slideRawWait ?? 0,
    lastSlideRawEnd: task.slideRawEnd ?? 0,
    lastSlideMinDur: task.minDuration,
  };

  return { cost, nextHs, start, end };
}

/**
 * Universal Human Maimai Choreography Planner (works cleanly on ANY .ma2 chart!).
 * Automatically recognizes and choreographs natural human techniques:
 *  1. Co-Rotating Stacked Arc Slide + Ring Touch Ribbons (e.g. bar 156 -> smooth L->R->L continuous circle sweep!)
 *  2. Symmetric Opposite-Direction Circle Slide Splitting (e.g. bar 116 SCL->left, SCR->right -> ZERO crossover!)
 *  3. Steady Two-Hand Split for >=4-Hit Two-Button Trills (e.g. 148 combo, 1394 combo 19-hit -> clean L-R-L-R!)
 *  4. Smooth 3+ Key Unidirectional 24th/32nd Staircase Sweeps (e.g. 526 combo -> symmetric R-R-R / L-L-L!)
 *  5. Same-Side Adjacent Micro-Chords (1855 combo) while keeping Cross-Midline 1<->8 & 4<->5 Two-Handed (1062 combo!)
 *  6. Inner/Outer Layered 3+ Same-Button Jacks & Ultra-Fast 32nd Sync-Tap Compression (2025 combo!)
 */
export function buildChoreography(
  chart: ParsedChart,
  profile: SongMotionProfile,
  hints?: ChoreographyHints
): ChoreographyPlan {
  const breakSweepSet = hints?.breakSweepNoteIds;
  // A stroke continues while the hand would otherwise have to lift,
  // travel a full 45-degree pitch and strike again faster than 3 m/s.
  const pitch = CABINET.BUTTON_RING_RADIUS * Math.PI / 4;
  const sweepGap = pitch / 3;
  // Longer (>=4-key) unidirectional sweeps & touch sweeps remain sweeps down to ~120 BPM 16ths (125ms).
  const slowSweepGap = 0.125;
  const rawTasks: PlannedTask[] = [];
  const nonSlides = chart.notes.filter((n) => n.kind !== 'slide');
  const slides = chart.notes.filter((n) => n.kind === 'slide');

  const slideConnections = analyzeSlideConnections(chart);
  const prevSlideConn = new Map<number, number>();
  const nextSlideConn = new Map<number, number>();
  for (const conn of slideConnections) {
    prevSlideConn.set(conn.nextId, conn.previousId);
    nextSlideConn.set(conn.previousId, conn.nextId);
  }

  const slideByStarKey = new Map<string, ChartNote>();
  for (const s of slides) {
    slideByStarKey.set(`${Math.round(s.time * 1000)}_${s.button}`, s);
  }

  const consumedNoteIds = new Set<number>();
  const consumedSlideIds = new Set<number>();
  let dualChordCount = 0;
  let innerLayerCount = 0;
  let arcRibbonCount = 0;

  const notesAtMs = new Map<number, ChartNote[]>();
  for (const n of nonSlides) {
    const k = Math.round(n.time * 1000);
    const a = notesAtMs.get(k) ?? [];
    a.push(n);
    notesAtMs.set(k, a);
  }

  // =========================================================================
  // PRE-PASS 0: Co-Rotating Stacked Arc Slide + Ring-Touch Ribbon Merger!
  // Detects >=3 consecutive same-direction arc slides (single-segment OR multi-segment all-SCL / all-SCR chains)
  // stepping 1 button apart within <= 125ms (like Xaleid bar 156 AND 宙天 148.4s 2-segment chains!).
  // Replaces frantic back-and-forth retracing with a single buttery-smooth continuous circle sweep
  // (handed off naturally between Left/Right halves so the free hand plays outer taps with ZERO crossover!).
  // =========================================================================
  const arcSlides = slides
    .filter(
      (s) =>
        s.slideSegments &&
        s.slideSegments.length >= 1 &&
        (s.slideSegments[0].shape === 'SCL' || s.slideSegments[0].shape === 'SCR') &&
        s.slideSegments.every((seg) => seg.shape === s.slideSegments![0].shape) &&
        !profile.slideWindowOverrides?.[s.id] &&
        !breakSweepSet?.has(s.id)
    )
    .sort((a, b) => (a.slideWaitTime ?? a.time) - (b.slideWaitTime ?? b.time));

  let asIdx = 0;
  while (asIdx < arcSlides.length) {
    const first = arcSlides[asIdx];
    const shape = first.slideSegments![0].shape;
    const expectedStep = shape === 'SCR' ? 1 : -1;
    const group: ChartNote[] = [first];

    let k = asIdx + 1;
    while (k < arcSlides.length) {
      const cand = arcSlides[k];
      const prev = group[group.length - 1];
      const dtWait = (cand.slideWaitTime ?? cand.time) - (prev.slideWaitTime ?? prev.time);
      const dStart = ringButtonDelta(prev.slideSegments![0].startBtn, cand.slideSegments![0].startBtn);
      if (
        cand.slideSegments![0].shape === shape &&
        dtWait > 0.02 &&
        dtWait <= 0.130 &&
        dStart === expectedStep
      ) {
        group.push(cand);
        k++;
      } else {
        break;
      }
    }

    if (group.length >= 3) {
      arcRibbonCount++;
      for (const s of group) consumedSlideIds.add(s.id);

      const firstSeg = group[0].slideSegments![0];
      const lastSlideSegs = group[group.length - 1].slideSegments!;
      const tStart = group[0].slideWaitTime ?? group[0].time;
      const tEnd = group[group.length - 1].slideEndTime ?? group[group.length - 1].time;

      // Exact cumulative angular span: (group.length - 1) * 45° step + full multi-segment arc of last slide
      const a0 = buttonAngleRad(firstSeg.startBtn);
      let lastSlideAng = 0;
      for (const seg of lastSlideSegs) {
        let d = buttonAngleRad(seg.endBtn) - buttonAngleRad(seg.startBtn);
        if (expectedStep > 0) {
          while (d <= 0.001) d += 2 * Math.PI;
        } else {
          while (d >= -0.001) d -= 2 * Math.PI;
        }
        lastSlideAng += d;
      }
      const totalAng = (group.length - 1) * expectedStep * (Math.PI / 4) + lastSlideAng;

      // Absorb co-rotating A-zone single touches riding along this exact same circular ribbon!
      const ribbonTouchNotes: ChartNote[] = [];
      for (const tn of nonSlides) {
        if (tn.kind !== 'touch' || !tn.sensorId?.startsWith('A') || consumedNoteIds.has(tn.id)) continue;
        if (tn.time < tStart - 0.04 || tn.time > tEnd + 0.06) continue;
        const uExp = Math.max(0, Math.min(1, (tn.time - tStart) / Math.max(0.05, tEnd - tStart)));
        const angAtT = a0 + totalAng * uExp;
        const ptAtT = { x: Math.sin(angAtT) * 0.78, y: Math.cos(angAtT) * 0.78 };
        const tp = sensorNormPos(tn.sensorId);
        if (normToMetersDist(ptAtT, tp) < 0.115) {
          ribbonTouchNotes.push(tn);
          consumedNoteIds.add(tn.id);
        }
      }

      // Split the continuous ribbon smoothly across half-plane / concurrent button conflicts
      // so the sweeping hand glides on the open half while the other hand comfortably hits outer taps!
      // Specifically check outer buttons active during [tStart, tEnd]:
      const concurrentBtns = nonSlides.filter(
        (n) =>
          (n.kind === 'tap' || n.kind === 'star' || n.kind === 'hold') &&
          n.time >= tStart - 0.02 &&
          n.time <= tEnd + 0.036
      );
      const concurrentChords: { time: number; hasLeft: boolean; hasRight: boolean }[] = [];
      for (const cb of concurrentBtns) {
        const bx = buttonNormPos(cb.button).x;
        const last = concurrentChords[concurrentChords.length - 1];
        if (last && Math.abs(cb.time - last.time) <= 0.008) {
          if (bx < 0) last.hasLeft = true;
          else last.hasRight = true;
        } else {
          concurrentChords.push({ time: cb.time, hasLeft: bx < 0, hasRight: bx >= 0 });
        }
      }
      const dualChordsNear = concurrentChords.filter((c) => c.hasLeft && c.hasRight);

      // Sample ribbon into 3 smooth relay arcs (or 2 if shorter) based on angle x-sign vs concurrent button side:
      // Partition u in [0, 1] into contiguous chunks where preferred hand stays constant!
      const N_STEPS = 24;
      const sampleSide = (u: number): HandSide => {
        const t = tStart + (tEnd - tStart) * u;
        const ang = a0 + totalAng * u;
        const x = Math.sin(ang) * 0.78;
        // If a single-side outer button occurs near t, give the ribbon to the opposite hand so arms never tangle!
        for (const cb of concurrentBtns) {
          if (cb.time - t > -0.05 && cb.time - t < 0.125) {
            const isDual = dualChordsNear.some((dc) => Math.abs(dc.time - cb.time) <= 0.012);
            if (isDual) continue;
            const bx = buttonNormPos(cb.button).x;
            return bx < 0 ? 'right' : 'left';
          }
        }
        return x < 0 ? 'left' : 'right';
      };

      const sideSeq: HandSide[] = [];
      for (let s = 0; s <= N_STEPS; s++) sideSeq.push(sampleSide(s / N_STEPS));
      // Smooth isolated 1-step flickers
      for (let s = 1; s < N_STEPS; s++) {
        if (sideSeq[s - 1] === sideSeq[s + 1] && sideSeq[s] !== sideSeq[s - 1]) {
          sideSeq[s] = sideSeq[s - 1];
        }
      }

      // Emit contiguous hand chunks with 1-sample spatial overlap so checkpoints never drop during handoff!
      let cStart = 0;
      let prevEndLeft = -10;
      let prevEndRight = -10;
      while (cStart < N_STEPS) {
        let cEnd = cStart;
        while (cEnd < N_STEPS && sideSeq[cEnd + 1] === sideSeq[cStart]) cEnd++;
        const u0 = cStart / N_STEPS;
        const u1 = Math.min(1, (cEnd + (cEnd < N_STEPS ? 0.5 : 0)) / N_STEPS);
        const segPts: Vec2[] = [];
        const subN = Math.max(6, (cEnd - cStart) * 2);
        for (let m = 0; m <= subN; m++) {
          const u = u0 + ((u1 - u0) * m) / subN;
          const ang = a0 + totalAng * u;
          segPts.push({ x: Math.sin(ang) * 0.78, y: Math.cos(ang) * 0.78 });
        }
        const chunkSide = sideSeq[cStart];
        let stT = tStart + (tEnd - tStart) * u0;
        let enT = tStart + (tEnd - tStart) * u1;

        // Defer ribbon start past simultaneous two-hand chords so neither hand misses its chord tap!
        const startDual = dualChordsNear.find((dc) => Math.abs(dc.time - stT) <= 0.016);
        if (startDual) {
          stT = Math.max(stT, startDual.time + 0.022);
        }
        const samePrevEnd = chunkSide === 'left' ? prevEndLeft : prevEndRight;
        if (stT < samePrevEnd + 0.010) {
          stT = samePrevEnd + 0.010;
        }
        enT = Math.max(stT + 0.035, enT);

        // Trim ribbon end 28ms early if a button on the same side follows right after so the hand arrives on beat!
        const nextSameSideBtn = concurrentBtns.find((cb) => {
          if (cb.time < enT - 0.010 || cb.time > enT + 0.032) return false;
          const bx = buttonNormPos(cb.button).x;
          const cbSide: HandSide = bx < 0 ? 'left' : 'right';
          return cbSide === chunkSide || Math.abs(bx - segPts[segPts.length - 1].x) < 0.55;
        });
        if (nextSameSideBtn) {
          enT = Math.max(stT + 0.035, nextSameSideBtn.time - 0.028);
        }
        if (chunkSide === 'left') prevEndLeft = Math.max(prevEndLeft, enT);
        else prevEndRight = Math.max(prevEndRight, enT);

        const midPt = segPts[Math.floor(segPts.length / 2)];
        const hasBusyOther = concurrentBtns.some(
          (cb) => cb.time >= stT - 0.015 && cb.time <= enT + 0.015
        );
        rawTasks.push({
          id: `ribbon_${group[0].id}_${cStart}`,
          kind: 'sweep_arc',
          technique: 'arc_ribbon',
          handShape: 'palm',
          noteIds: [...group.map((x) => x.id), ...ribbonTouchNotes.map((x) => x.id)],
          startTime: stT,
          endTime: Math.max(stT + 0.035, enT),
          nominalTime: enT,
          minStartTime: stT,
          maxStartTime: stT,
          minDuration: Math.max(0.035, enT - stT),
          button: firstSeg.startBtn,
          start2D: segPts[0],
          mid2D: midPt,
          end2D: segPts[segPts.length - 1],
          startSkinZ: profile.touchSkinZ,
          endSkinZ: profile.touchSkinZ,
          spreadRadius: 0.062,
          path2D: segPts,
          forcedHand: hasBusyOther ? chunkSide : undefined,
          preferredHand: chunkSide,
          priority: 9,
        });
        cStart = cEnd + 1;
      }

      asIdx = k;
      continue;
    }
    asIdx++;
  }

  // =========================================================================
  // PRE-PASS A: Universal Human Tap Pattern Recognition
  // =========================================================================
  // Helper: detect if a sustained Hold / TouchHold (>= 0.22s) occupies one hand during [t0, t1]
  const longHolds = nonSlides.filter(
    (n) => (n.kind === 'hold' || n.kind === 'touchHold') && n.duration >= 0.22
  );
  const findConcurrentLongHoldSide = (t0: number, t1: number): HandSide | null => {
    for (const h of longHolds) {
      if (h.time <= t1 + 0.015 && h.time + h.duration >= t0 - 0.015) {
        const hx = h.kind === 'hold' ? buttonNormPos(h.button).x : sensorNormPos(h.sensorId!).x;
        return hx < -0.02 ? 'left' : 'right';
      }
    }
    return null;
  };

  // A0-co. Outer Button + Adjacent E/A Touch Co-Sweep (e.g. Xaleid MAS 253.87s Break+E waterfall!)
  // When >=3 consecutive fast buckets (step <= 55ms) each pair outer ring note(s) with adjacent inner E/A touch(es)
  // stepping monotonically along the ring, glide along the A/E boundary to hit both simultaneously!
  const sortedNoteMs = Array.from(notesAtMs.keys()).sort((a, b) => a - b);
  {
    const coBucketIdx: number[] = [];
    for (let bi = 0; bi < sortedNoteMs.length; bi++) {
      const list = notesAtMs.get(sortedNoteMs[bi])!.filter((n) => !consumedNoteIds.has(n.id));
      const rings = list.filter((n) => n.kind === 'tap' || n.kind === 'star');
      const touches = list.filter(
        (n) => n.kind === 'touch' && n.sensorId && (n.sensorId.startsWith('E') || n.sensorId.startsWith('A'))
      );
      if (rings.length >= 1 && rings.length <= 2 && touches.length >= rings.length && touches.length <= 2) {
        const allMatched = rings.every((rn) => {
          const ap = sensorNormPos(`A${rn.button}`);
          return touches.some((tn) => normToMetersDist(ap, sensorNormPos(tn.sensorId!)) < 0.145);
        });
        if (allMatched) coBucketIdx.push(bi);
      }
    }
    let ci = 0;
    while (ci < coBucketIdx.length) {
      let ce = ci;
      while (
        ce + 1 < coBucketIdx.length &&
        coBucketIdx[ce + 1] === coBucketIdx[ce] + 1 &&
        (sortedNoteMs[coBucketIdx[ce + 1]] - sortedNoteMs[coBucketIdx[ce]]) / 1000 <= 0.058
      ) {
        ce++;
      }
      if (ce - ci + 1 >= 3) {
        const stepLists = coBucketIdx
          .slice(ci, ce + 1)
          .map((idx) => notesAtMs.get(sortedNoteMs[idx])!.filter((n) => !consumedNoteIds.has(n.id)));
        // Partition into Left-side stream and Right-side stream by X coordinate
        const leftPts: Vec2[] = [];
        const leftTimes: number[] = [];
        const leftIds: number[] = [];
        const rightPts: Vec2[] = [];
        const rightTimes: number[] = [];
        const rightIds: number[] = [];
        let validCo = true;
        for (const list of stepLists) {
          const rings = list.filter((n) => n.kind === 'tap' || n.kind === 'star');
          const touches = list.filter((n) => n.kind === 'touch' && n.sensorId);
          const usedT = new Set<number>();
          for (const rn of rings) {
            const ap = sensorNormPos(`A${rn.button}`);
            let bestT: ChartNote | null = null;
            let bestD = 0.145;
            for (const tn of touches) {
              if (usedT.has(tn.id)) continue;
              const d = normToMetersDist(ap, sensorNormPos(tn.sensorId!));
              if (d < bestD) {
                bestD = d;
                bestT = tn;
              }
            }
            if (!bestT) {
              validCo = false;
              break;
            }
            usedT.add(bestT.id);
            const tp = sensorNormPos(bestT.sensorId!);
            const mid = { x: ap.x * 0.52 + tp.x * 0.48, y: ap.y * 0.52 + tp.y * 0.48 };
            const isLeft = mid.x < 0 || (Math.abs(mid.x) < 0.05 && rn.button >= 4);
            if (isLeft) {
              leftPts.push(mid);
              leftTimes.push(rn.time);
              leftIds.push(rn.id, bestT.id);
            } else {
              rightPts.push(mid);
              rightTimes.push(rn.time);
              rightIds.push(rn.id, bestT.id);
            }
          }
          // Attach any leftover matched touch (e.g. final convergence button 4 with E3+E4)
          for (const tn of touches) {
            if (usedT.has(tn.id)) continue;
            const tp = sensorNormPos(tn.sensorId!);
            if (tp.x < 0) {
              leftPts.push(tp);
              leftTimes.push(tn.time);
              leftIds.push(tn.id);
            } else {
              rightPts.push(tp);
              rightTimes.push(tn.time);
              rightIds.push(tn.id);
            }
          }
          if (!validCo) break;
        }
        // Verify spatial continuity (each step <= 0.22m)
        const checkCont = (pts: Vec2[]) => {
          for (let k = 1; k < pts.length; k++) {
            if (normToMetersDist(pts[k - 1], pts[k]) > 0.22) return false;
          }
          return true;
        };
        if (
          validCo &&
          checkCont(leftPts) &&
          checkCont(rightPts) &&
          !leftIds.some((id) => breakSweepSet?.has(id)) &&
          !rightIds.some((id) => breakSweepSet?.has(id))
        ) {
          for (const id of [...leftIds, ...rightIds]) consumedNoteIds.add(id);
          for (const [side, pts, times, ids] of [
            ['left', leftPts, leftTimes, leftIds] as const,
            ['right', rightPts, rightTimes, rightIds] as const,
          ]) {
            if (pts.length === 0) continue;
            const t0 = times[0];
            const t1 = times[times.length - 1];
            rawTasks.push({
              id: `cosweep_${side}_${ids[0]}`,
              kind: 'sweep_arc',
              technique: 'co_sweep',
              handShape: 'palm',
              noteIds: ids,
              startTime: t0,
              endTime: Math.max(t0 + 0.015, t1 + 0.008),
              nominalTime: t0,
              minStartTime: t0,
              maxStartTime: t0,
              minDuration: Math.max(0.015, t1 - t0),
              button: side === 'left' ? 7 : 0,
              start2D: pts[0],
              mid2D: pts[Math.floor(pts.length / 2)],
              end2D: pts[pts.length - 1],
              startSkinZ: profile.touchSkinZ,
              endSkinZ: profile.touchSkinZ,
              spreadRadius: 0.068,
              path2D: pts,
              pathTimes: times,
              forcedHand: side,
              priority: 9,
            });
          }
          ci = ce + 1;
          continue;
        }
      }
      ci++;
    }
  }

  // A0-dual. Dual-Hand Antipodal Ring Spin (1+5 -> 4+8 -> 3+7 -> 2+6) & Symmetric Double-Chord Zipper Sweeps
  // ((1+8) -> (2+7) -> (3+6) -> (4+5)) with step <= 58ms and >= 3 steps!
  {
    const pairBuckets: { time: number; a: ChartNote; b: ChartNote }[] = [];
    for (const ms of sortedNoteMs) {
      const list = notesAtMs.get(ms)!.filter((n) => !consumedNoteIds.has(n.id));
      if (
        list.length === 2 &&
        list.every((n) => n.kind === 'tap' || n.kind === 'star' || (n.kind === 'hold' && n.duration <= 0.001)) &&
        list[0].button !== list[1].button
      ) {
        pairBuckets.push({ time: list[0].time, a: list[0], b: list[1] });
      }
    }
    let pi = 0;
    while (pi + 2 < pairBuckets.length) {
      // Try building a monotonic dual-track sweep starting at pi
      const p0 = pairBuckets[pi];
      const track1: ChartNote[] = [p0.a];
      const track2: ChartNote[] = [p0.b];
      let dir1 = 0;
      let dir2 = 0;
      let pe = pi + 1;
      while (pe < pairBuckets.length) {
        const cand = pairBuckets[pe];
        const dt = cand.time - pairBuckets[pe - 1].time;
        if (dt > slowSweepGap || dt < 0.008) break;
        const prev1 = track1[track1.length - 1];
        const prev2 = track2[track2.length - 1];
        // Try mapping (a->1, b->2) vs (b->1, a->2)
        const d1a = ringButtonDelta(prev1.button, cand.a.button);
        const d2b = ringButtonDelta(prev2.button, cand.b.button);
        const crossDirect =
          (dir1 === -dir2 || (dir1 === 0 && d1a === -d2b)) &&
          (cand.a.button === prev2.button || cand.b.button === prev1.button);
        const okDirect =
          Math.abs(d1a) === 1 &&
          Math.abs(d2b) === 1 &&
          !crossDirect &&
          (dir1 === 0 || dir1 === d1a) &&
          (dir2 === 0 || dir2 === d2b);
        const d1b = ringButtonDelta(prev1.button, cand.b.button);
        const d2a = ringButtonDelta(prev2.button, cand.a.button);
        const crossSwap =
          (dir1 === -dir2 || (dir1 === 0 && d1b === -d2a)) &&
          (cand.b.button === prev2.button || cand.a.button === prev1.button);
        const okSwap =
          Math.abs(d1b) === 1 &&
          Math.abs(d2a) === 1 &&
          !crossSwap &&
          (dir1 === 0 || dir1 === d1b) &&
          (dir2 === 0 || dir2 === d2a);
        if (okDirect) {
          dir1 = d1a;
          dir2 = d2b;
          track1.push(cand.a);
          track2.push(cand.b);
          pe++;
        } else if (okSwap) {
          dir1 = d1b;
          dir2 = d2a;
          track1.push(cand.b);
          track2.push(cand.a);
          pe++;
        } else {
          break;
        }
      }
      if (track1.length >= 3) {
        const maxStepDt = Math.max(
          ...track1.slice(1).map((n, idx) => n.time - track1[idx].time)
        );
        const isAntipodal = Math.abs(ringButtonDelta(track1[0].button, track2[0].button)) === 4 && dir1 === dir2;
        const isZipper =
          dir1 === -dir2 &&
          (maxStepDt <= sweepGap || (track1.length >= 4 && maxStepDt <= slowSweepGap));
        const validAntipodal =
          isAntipodal &&
          (maxStepDt <= sweepGap || (track1.length >= 4 && maxStepDt <= slowSweepGap));
        const sweepDisabled =
          track1.some((n) => breakSweepSet?.has(n.id)) ||
          track2.some((n) => breakSweepSet?.has(n.id));
        if ((validAntipodal || isZipper) && !sweepDisabled) {
          const basePairLen = track1.length;

          // Extend dual sweep seamlessly into an adjacent trailing Hold + continuing monotonic sweep
          // (e.g. 系ぎて 142.03s: (1+5)->(2+6)->(3+7)->(4+8)->(1Hold+5Tap)->6->7->8)!
          if (basePairLen < 6) {
            const lastPairMs = Math.round(track1[track1.length - 1].time * 1000);
            const nextMsIdx = sortedNoteMs.findIndex((ms) => ms > lastPairMs + 6);
            if (nextMsIdx >= 0) {
              const dtNext = (sortedNoteMs[nextMsIdx] - lastPairMs) / 1000;
              const nextList = notesAtMs
                .get(sortedNoteMs[nextMsIdx])!
                .filter((n) => !consumedNoteIds.has(n.id) && !breakSweepSet?.has(n.id));
              if (
                dtNext >= 0.008 &&
                dtNext <= 0.062 &&
                nextList.length === 2 &&
                nextList.some((n) => n.kind === 'hold' && n.duration > 0.001) &&
                nextList.every((n) => n.kind === 'tap' || n.kind === 'star' || n.kind === 'hold')
              ) {
                const nA = nextList[0];
                const nB = nextList[1];
                const prev1 = track1[track1.length - 1];
                const prev2 = track2[track2.length - 1];
                const d1A = ringButtonDelta(prev1.button, nA.button);
                const d2B = ringButtonDelta(prev2.button, nB.button);
                const d1B = ringButtonDelta(prev1.button, nB.button);
                const d2A = ringButtonDelta(prev2.button, nA.button);
                let matched = false;
                if (d1A === dir1 && d2B === dir2) {
                  track1.push(nA);
                  track2.push(nB);
                  matched = true;
                } else if (d1B === dir1 && d2A === dir2) {
                  track1.push(nB);
                  track2.push(nA);
                  matched = true;
                }
                if (matched) {
                  const t1EndIsHold =
                    track1[track1.length - 1].kind === 'hold' &&
                    track1[track1.length - 1].duration > 0.001;
                  const t2EndIsHold =
                    track2[track2.length - 1].kind === 'hold' &&
                    track2[track2.length - 1].duration > 0.001;
                  if (t1EndIsHold !== t2EndIsHold) {
                    const freeTrack = t1EndIsHold ? track2 : track1;
                    const freeDir = t1EndIsHold ? dir2 : dir1;
                    const holdBtn = (t1EndIsHold ? track1 : track2)[track1.length - 1].button;
                    let curMsIdx = nextMsIdx + 1;
                    let absorbedTail = 0;
                    while (curMsIdx < sortedNoteMs.length && absorbedTail < 7) {
                      const prevTail = freeTrack[freeTrack.length - 1];
                      const candList = notesAtMs
                        .get(sortedNoteMs[curMsIdx])!
                        .filter((n) => !consumedNoteIds.has(n.id) && !breakSweepSet?.has(n.id));
                      if (candList.length !== 1) break;
                      const cand = candList[0];
                      if (cand.kind !== 'tap' && cand.kind !== 'star') break;
                      const stepDt = cand.time - prevTail.time;
                      if (stepDt < 0.008 || stepDt > 0.062) break;
                      if (ringButtonDelta(prevTail.button, cand.button) !== freeDir) break;
                      if (cand.button === holdBtn) break;
                      freeTrack.push(cand);
                      absorbedTail++;
                      curMsIdx++;
                    }
                  }
                }
              }
            }
          }

          for (const rn of [...track1, ...track2]) consumedNoteIds.add(rn.id);
          const pts1 = track1.map((rn) => sensorNormPos(`A${rn.button}`));
          const pts2 = track2.map((rn) => sensorNormPos(`A${rn.button}`));

          const emitDualChunk = (trL: ChartNote[], trR: ChartNote[]) => {
            for (const [tr, side] of [
              [trL, 'left' as HandSide] as const,
              [trR, 'right' as HandSide] as const,
            ]) {
              const pts: Vec2[] = [];
              const times: number[] = [];
              for (const rn of tr) {
                const pt = sensorNormPos(`A${rn.button}`);
                pts.push(pt);
                times.push(rn.time + (rn.isBreak ? 0.008 : 0));
                if (rn.kind === 'hold' && rn.duration > 0.001) {
                  pts.push(pt);
                  times.push(rn.time + Math.max(0.025, rn.duration - 0.012));
                }
              }
              const hasBreak = tr.some((rn) => rn.isBreak);
              const hasHoldTail = tr.some((rn) => rn.kind === 'hold' && rn.duration > 0.001);
              const t0 = times[0];
              const t1 = times[times.length - 1];
              rawTasks.push({
                id: `dualsweep_${side}_${tr[0].id}`,
                kind: 'sweep_arc',
                technique: 'dual_sweep',
                handShape: hasBreak || hasHoldTail ? 'four_finger' : 'palm',
                noteIds: tr.map((rn) => rn.id),
                startTime: t0,
                endTime: hasHoldTail ? t1 : t1 + 0.005,
                nominalTime: t0,
                minStartTime: t0,
                maxStartTime: t0,
                minDuration: Math.max(0.02, t1 - t0),
                button: tr[0].button,
                start2D: pts[0],
                mid2D: pts[Math.floor(pts.length / 2)],
                end2D: pts[pts.length - 1],
                startSkinZ: profile.touchSkinZ,
                endSkinZ: profile.touchSkinZ,
                spreadRadius: hasBreak || hasHoldTail ? 0.036 : 0.044,
                path2D: pts,
                pathTimes: times,
                forcedHand: side,
                priority: 9,
              });
            }
          };

          if (validAntipodal && basePairLen >= 5) {
            // Long >= 5-step antipodal double-sweep (e.g. Latent Kingdom 9-step 360° spin!):
            // Partition into smooth ergonomic chunks so arms glide naturally over top/bottom (slight cross OK)
            // and cleanly un-cross right before extreme full-panel crossover (L.x - R.x > 0.85)!
            let cStart = 0;
            while (cStart < basePairLen) {
              // Pick un-crossed L/R assignment at chunk start
              const x1s = pts1[cStart].x;
              const x2s = pts2[cStart].x;
              const t1IsLeft =
                Math.abs(x1s - x2s) > 0.05
                  ? x1s < x2s
                  : cStart + 1 < basePairLen
                    ? pts1[cStart + 1].x < pts2[cStart + 1].x
                    : true;
              const trL: ChartNote[] = [t1IsLeft ? track1[cStart] : track2[cStart]];
              const trR: ChartNote[] = [t1IsLeft ? track2[cStart] : track1[cStart]];
              let cEnd = cStart + 1;
              while (cEnd < basePairLen) {
                const candL = t1IsLeft ? pts1[cEnd] : pts2[cEnd];
                const candR = t1IsLeft ? pts2[cEnd] : pts1[cEnd];
                // Stop chunk right before arms would enter extreme >0.85 horizontal crossover (like 2+6 after 1+5!)
                if (candL.x - candR.x > 0.85) break;
                trL.push(t1IsLeft ? track1[cEnd] : track2[cEnd]);
                trR.push(t1IsLeft ? track2[cEnd] : track1[cEnd]);
                cEnd++;
              }
              emitDualChunk(trL, trR);
              cStart = cEnd;
            }
          } else {
            const earlyX1 = (pts1[0].x + pts1[1].x) * 0.5;
            const earlyX2 = (pts2[0].x + pts2[1].x) * 0.5;
            const avgX1 = pts1.slice(0, basePairLen).reduce((acc, q) => acc + q.x, 0) / basePairLen;
            const avgX2 = pts2.slice(0, basePairLen).reduce((acc, q) => acc + q.x, 0) / basePairLen;
            const track1IsLeft = validAntipodal ? earlyX1 <= earlyX2 : avgX1 <= avgX2;
            emitDualChunk(track1IsLeft ? track1 : track2, track1IsLeft ? track2 : track1);
          }
          pi = pe;
          continue;
        }
      }
      pi++;
    }
  }

  const jackCandidates = nonSlides.filter(
    (n) => (n.kind === 'tap' || n.kind === 'star') && !consumedNoteIds.has(n.id)
  );

  // A1. Ultra-fast 3+ same-button jacks (gap <= 90ms non-Break, or <= 52ms pinch jack) -> Outer Button + Inner Screen A-zone layered alternation!
  let i = 0;
  while (i < jackCandidates.length) {
    const startNote = jackCandidates[i];
    if (
      consumedNoteIds.has(startNote.id) ||
      breakSweepSet?.has(startNote.id) ||
      (notesAtMs.get(Math.round(startNote.time * 1000))?.length ?? 0) > 1
    ) {
      i++;
      continue;
    }
    const run = [startNote];
    let j = i + 1;
    while (j < jackCandidates.length) {
      const cand = jackCandidates[j];
      const prev = run[run.length - 1];
      if (
        !consumedNoteIds.has(cand.id) &&
        !breakSweepSet?.has(cand.id) &&
        cand.button === startNote.button &&
        cand.time - prev.time <= 0.090 &&
        (notesAtMs.get(Math.round(cand.time * 1000))?.length ?? 0) === 1
      ) {
        run.push(cand);
        j++;
      } else {
        break;
      }
    }
    const maxJackStep = run.length >= 2 ? Math.max(...run.slice(1).map((x, idx) => x.time - run[idx].time)) : 1;
    const isUltraPinch = maxJackStep <= 0.052;
    const jackValid = run.length >= 3 && (isUltraPinch || run.every((x) => !x.isBreak && x.kind === 'tap'));
    if (jackValid) {
      const outerPos = buttonNormPos(startNote.button);
      const innerPos = sensorNormPos(`A${startNote.button}`);
      const outerHand: HandSide = outerPos.x >= -0.05 ? 'right' : 'left';
      const innerHand: HandSide = outerHand === 'right' ? 'left' : 'right';
      const tech: TechniqueTag = isUltraPinch ? 'pinch_jack' : 'inner_layer';
      for (let k = 0; k < run.length; k++) {
        const tn = run[k];
        consumedNoteIds.add(tn.id);
        const useInner = k % 2 === 1;
        if (useInner) innerLayerCount++;
        const pos = useInner ? innerPos : outerPos;
        const skinZ = useInner ? profile.touchSkinZ : -profile.pressDepth;
        rawTasks.push({
          id: useInner ? `inner_${tn.id}` : `btn_${tn.id}`,
          kind: useInner ? 'inner_tap' : 'button_tap',
          technique: tech,
          handShape: 'four_finger',
          noteIds: [tn.id],
          startTime: tn.time,
          endTime: tn.time + Math.min(profile.tapDwellSec, 0.011),
          nominalTime: tn.time,
          minStartTime: tn.time,
          maxStartTime: tn.time,
          minDuration: 0.010,
          button: tn.button,
          start2D: pos,
          mid2D: pos,
          end2D: pos,
          startSkinZ: skinZ,
          endSkinZ: skinZ,
          spreadRadius: 0.036,
          forcedHand: useInner ? innerHand : outerHand,
          priority: 9,
        });
      }
      i = j;
      continue;
    }
    i++;
  }

  // A2. Steady Two-Button Alternating Trills (>= 4 notes strictly alternating A-B-A-B... with gap 47..95ms)
  //     Fixes 1394 combo (bar 135-136 19-hit 7<->6), 148 combo (7<->8), bar 60/62, bar 88!
  //     Locks one hand cleanly onto A and the other onto B -> zero weird "L-L-R" stuttering!
  const trillCandidates = nonSlides.filter(
    (n) =>
      (n.kind === 'tap' || n.kind === 'star') &&
      !consumedNoteIds.has(n.id) &&
      (notesAtMs.get(Math.round(n.time * 1000))?.length ?? 0) === 1
  );
  let tIdx = 0;
  while (tIdx + 3 < trillCandidates.length) {
    const n0 = trillCandidates[tIdx];
    const n1 = trillCandidates[tIdx + 1];
    const dt0 = n1.time - n0.time;
    if (
      !consumedNoteIds.has(n0.id) &&
      !consumedNoteIds.has(n1.id) &&
      n0.button !== n1.button &&
      dt0 >= 0.047 &&
      dt0 <= 0.095
    ) {
      const bA = n0.button;
      const bB = n1.button;
      const run = [n0, n1];
      let m = tIdx + 2;
      while (m < trillCandidates.length) {
        const cand = trillCandidates[m];
        const prev = run[run.length - 1];
        const expectedBtn = run.length % 2 === 0 ? bA : bB;
        const dt = cand.time - prev.time;
        if (!consumedNoteIds.has(cand.id) && cand.button === expectedBtn && dt >= 0.047 && dt <= 0.095) {
          run.push(cand);
          m++;
        } else {
          break;
        }
      }
      if (run.length >= 4 && !findConcurrentLongHoldSide(run[0].time, run[run.length - 1].time)) {
        const pA = buttonNormPos(bA);
        const pB = buttonNormPos(bB);
        let handA: HandSide;
        if (Math.abs(pA.x - pB.x) > 0.14) {
          handA = pA.x < pB.x ? 'left' : 'right';
        } else {
          // Same vertical side (e.g. left side 键7/b=6 vs 键6/b=5): upper key -> outer/same-side hand, lower -> helper hand
          const isLeftHalf = (pA.x + pB.x) * 0.5 < 0;
          handA = isLeftHalf ? (pA.y >= pB.y ? 'left' : 'right') : pA.y >= pB.y ? 'right' : 'left';
        }
        const handB: HandSide = handA === 'left' ? 'right' : 'left';
        for (let k = 0; k < run.length; k++) {
          const tn = run[k];
          consumedNoteIds.add(tn.id);
          const pos = buttonNormPos(tn.button);
          rawTasks.push({
            id: `btn_${tn.id}`,
            kind: 'button_tap',
            technique: 'button_tap',
            handShape: 'four_finger',
            noteIds: [tn.id],
            startTime: tn.time,
            endTime: tn.time + profile.tapDwellSec,
            nominalTime: tn.time,
            minStartTime: tn.time,
            maxStartTime: tn.time,
            minDuration: 0.011,
            button: tn.button,
            start2D: pos,
            mid2D: pos,
            end2D: pos,
            startSkinZ: -profile.pressDepth,
            endSkinZ: -profile.pressDepth,
            spreadRadius: 0.038,
            forcedHand: k % 2 === 0 ? handA : handB,
            priority: 9,
          });
        }
        tIdx = m;
        continue;
      }
    }
    tIdx++;
  }

  // Reserve directional runs before looking for staggered chords.
  // Otherwise a repeating staircase is greedily consumed two taps at a time.
  const sweepMembers = new Set<number>();
  const singles = nonSlides.filter(n => !consumedNoteIds.has(n.id) &&
    (n.kind === 'tap' || n.kind === 'star') && notesAtMs.get(Math.round(n.time * 1000))?.length === 1);
  for (let i = 2; i < singles.length; i++) {
    const a = singles[i-2], b = singles[i-1], c = singles[i];
    const step = ringButtonDelta(a.button, b.button);
    if (Math.abs(step) === 1 && ringButtonDelta(b.button, c.button) === step &&
        b.time - a.time <= sweepGap && c.time - b.time <= sweepGap) {
      sweepMembers.add(a.id);
      sweepMembers.add(b.id);
      sweepMembers.add(c.id);
    }
    if (i >= 3) {
      const p0 = singles[i - 3];
      if (
        Math.abs(step) === 1 &&
        ringButtonDelta(p0.button, a.button) === step &&
        ringButtonDelta(b.button, c.button) === step &&
        a.time - p0.time <= slowSweepGap &&
        b.time - a.time <= slowSweepGap &&
        c.time - b.time <= slowSweepGap
      ) {
        sweepMembers.add(p0.id);
        sweepMembers.add(a.id);
        sweepMembers.add(b.id);
        sweepMembers.add(c.id);
      }
    }
  }

  // A2.5. Universal Alternating Open-Palm "对拍" (Dual-Chord) Recognizer!
  // Recognizes fast (~24th/32nd, dt <= 47ms) alternating adjacent 2-key pairs (like Xaleid◆scopiX 3:50 1855 combo
  // 2-3/6-5/1-2/7-6 AND 系ぎて 130.9s 4-5/3-2/5-6/2-1, 132.2s 5-4/6-7/4-3/7-8, 155.2s 3-3/5-4/8-8/6-7!).
  // Handles cross-midline pairs (4-5, 1-8) cleanly as single-hand open-palm dual_chords whenever paired with a disjoint
  // opposite-side partner (e.g. L(4+5) <-> R(3+2)), while NEVER firing on 2-button trills (4-5-4-5) or monotonic circle spins!
  {
    const duipaiCands = nonSlides.filter(
      (n) => !sweepMembers.has(n.id) &&
        (n.kind === 'tap' || n.kind === 'star' || (n.kind === 'hold' && n.duration <= 0.001)) &&
        !consumedNoteIds.has(n.id) &&
        (notesAtMs.get(Math.round(n.time * 1000))?.length ?? 0) === 1
    );
    let dpIdx = 0;
    while (dpIdx < duipaiCands.length) {
      let dpEnd = dpIdx;
      while (
        dpEnd + 1 < duipaiCands.length &&
        duipaiCands[dpEnd + 1].time - duipaiCands[dpEnd].time <= 0.048
      ) {
        dpEnd++;
      }
      const stream = duipaiCands.slice(dpIdx, dpEnd + 1);
      if (
        stream.length >= 4 &&
        !findConcurrentLongHoldSide(stream[0].time + 0.025, stream[stream.length - 1].time - 0.025)
      ) {
        type PairEntry = { kind: 'adj' | 'same'; n1: ChartNote; n2: ChartNote; mid2D: Vec2; dir: number };
        const tryCollectRun = (startOffset: number): PairEntry[] => {
          const pairs: PairEntry[] = [];
          let q = startOffset;
          while (q + 1 < stream.length) {
            const n1 = stream[q];
            const n2 = stream[q + 1];
            if (n1.isBreak || n2.isBreak || n2.time - n1.time > 0.047) break;
            const d = ringButtonDelta(n1.button, n2.button);
            const pKind: 'adj' | 'same' | null = Math.abs(d) === 1 ? 'adj' : d === 0 ? 'same' : null;
            if (!pKind) break;
            if (pairs.length > 0) {
              const prev = pairs[pairs.length - 1];
              // Must be disjoint from previous pair (blocks 4-5-4-5 trills!)
              if (
                n1.button === prev.n1.button ||
                n1.button === prev.n2.button ||
                n2.button === prev.n1.button ||
                n2.button === prev.n2.button
              ) {
                break;
              }
              // Must NOT be a continuous single-direction circle sweep (e.g. 1-2-3-4)
              if (
                pKind === 'adj' &&
                prev.kind === 'adj' &&
                d === prev.dir &&
                ringButtonDelta(prev.n2.button, n1.button) === d
              ) {
                break;
              }
              // Don't chain two consecutive same-button doubles without an adj pair
              if (pKind === 'same' && prev.kind === 'same') break;
            }
            const mid2D =
              pKind === 'adj'
                ? (() => {
                    const p1 = sensorNormPos(`A${n1.button}`);
                    const p2 = sensorNormPos(`A${n2.button}`);
                    return { x: (p1.x + p2.x) * 0.5, y: (p1.y + p2.y) * 0.5 };
                  })()
                : buttonNormPos(n1.button);
            pairs.push({ kind: pKind, n1, n2, mid2D, dir: d });
            q += 2;
          }
          return pairs;
        };

        let cursor = 0;
        while (cursor + 3 < stream.length) {
          const run = tryCollectRun(cursor);
          const adjCount = run.filter((r) => r.kind === 'adj').length;
          const runBreaksSweep = run.some(
            (r) => breakSweepSet?.has(r.n1.id) || breakSweepSet?.has(r.n2.id)
          );
          if (run.length >= 2 && adjCount >= 2 && !runBreaksSweep) {
            const hasSameDoubles = run.some((r) => r.kind === 'same');
            // Choose L-R-L-R vs R-L-R-L alternation minimizing hemisphere mismatch
            let costStartL = 0;
            let costStartR = 0;
            for (let k = 0; k < run.length; k++) {
              const mx = run[k].mid2D.x;
              const sideIfL: HandSide = k % 2 === 0 ? 'left' : 'right';
              costStartL += sideIfL === 'left' ? Math.max(0, mx - 0.08) : Math.max(0, -mx - 0.08);
              const sideIfR: HandSide = k % 2 === 0 ? 'right' : 'left';
              costStartR += sideIfR === 'left' ? Math.max(0, mx - 0.08) : Math.max(0, -mx - 0.08);
            }
            const startLeft = costStartL <= costStartR;

            for (let k = 0; k < run.length; k++) {
              const pair = run[k];
              let hand: HandSide | undefined = (k % 2 === 0) === startLeft ? 'left' : 'right';
              if (hasSameDoubles) {
                // In mixed double+adj 对拍 (e.g. 系ぎて 155.2s 3-3/5-4/8-8/6-7/1-1/3-2/7-7/5-6),
                // never force a far-right pair onto Left or far-left onto Right; keep natural hemisphere!
                if (pair.kind === 'same') {
                  hand = undefined;
                } else if (Math.abs(pair.mid2D.x) > 0.35) {
                  hand = pair.mid2D.x > 0 ? 'right' : 'left';
                } else if (k > 0) {
                  hand = run[k - 1].mid2D.x > 0 ? 'left' : 'right';
                }
              }
              consumedNoteIds.add(pair.n1.id);
              consumedNoteIds.add(pair.n2.id);
              if (pair.kind === 'adj') {
                dualChordCount++;
                const tMid = (pair.n1.time + pair.n2.time) * 0.5;
                rawTasks.push({
                  id: `dual_${pair.n1.id}_${pair.n2.id}`,
                  kind: 'dual_chord',
                  technique: 'dual_chord',
                  handShape: 'wide_palm',
                  noteIds: [pair.n1.id, pair.n2.id],
                  startTime: tMid,
                  endTime: tMid + 0.013,
                  nominalTime: tMid,
                  minStartTime: tMid,
                  maxStartTime: tMid,
                  minDuration: 0.013,
                  button: pair.n1.button,
                  start2D: pair.mid2D,
                  mid2D: pair.mid2D,
                  end2D: pair.mid2D,
                  startSkinZ: profile.touchSkinZ,
                  endSkinZ: profile.touchSkinZ,
                  spreadRadius: 0.082,
                  forcedHand: hand,
                  priority: 9,
                });
              } else {
                const pos = buttonNormPos(pair.n1.button);
                for (const tn of [pair.n1, pair.n2]) {
                  rawTasks.push({
                    id: `btn_${tn.id}`,
                    kind: 'button_tap',
                    technique: 'button_tap',
                    handShape: 'four_finger',
                    noteIds: [tn.id],
                    startTime: tn.time,
                    endTime: tn.time + 0.011,
                    nominalTime: tn.time,
                    minStartTime: tn.time,
                    maxStartTime: tn.time,
                    minDuration: 0.010,
                    button: tn.button,
                    start2D: pos,
                    mid2D: pos,
                    end2D: pos,
                    startSkinZ: -profile.pressDepth,
                    endSkinZ: -profile.pressDepth,
                    spreadRadius: 0.038,
                    forcedHand: hand,
                    priority: 9,
                  });
                }
              }
            }
            cursor += run.length * 2;
            continue;
          }
          cursor++;
        }
      }
      dpIdx = dpEnd + 1;
    }
  }

  // A3. Fast 24th/32nd streams (pitch-limited spacing, isolated single taps):
  //     - Monotonic >=3-key unidirectional staircase (e.g. 526 combo 24th 3-key staircases 2->3->4, 1->8->7, 8->7->6,
  //       AND 32nd full-circle spins!): smooth continuous A-ring sweep with natural hand side (CW->right, CCW->left; >=6 split!)
  //     - Ultra-fast (<=46ms) same-side adjacent non-Break pair (1855 combo): single-hand open-palm dual_chord!
  //     - Ultra-fast (<=46ms) cross-midline (1<->8, 4<->5) OR cross-panel trill (1062 combo, 2025 combo):
  //       two-hand paired synchronous taps ("对拍/籼米"), NEVER cramming 1<->8 onto one hand!
  const remainingSingleTaps = nonSlides.filter(
    (n) =>
      (n.kind === 'tap' || n.kind === 'star' || (n.kind === 'hold' && n.duration <= 0.001)) &&
      !consumedNoteIds.has(n.id) &&
      (notesAtMs.get(Math.round(n.time * 1000))?.length ?? 0) === 1
  );

  let sIdx = 0;
  while (sIdx < remainingSingleTaps.length) {
    let eIdx = sIdx;
    while (
      eIdx + 1 < remainingSingleTaps.length &&
      remainingSingleTaps[eIdx + 1].time - remainingSingleTaps[eIdx].time <= slowSweepGap
    ) {
      eIdx++;
    }
    const stream = remainingSingleTaps.slice(sIdx, eIdx + 1);
    if (stream.length >= 2) {
      let p = 0;
      while (p < stream.length) {
        // Check monotonic unidirectional staircase:
        // - >=4 keys (including optional sweep-into-Hold tail): allow moderate/slow sweeps up to slowSweepGap (125ms)
        // - 3 keys: keep fast threshold sweepGap (~82ms) so normal mid-tempo 3-key staircases stay alternating taps
        const findMonoRun = (maxGap: number): { end: number; dir: number; hold: ChartNote | null } => {
          let end = p;
          let dir = 0;
          if (!breakSweepSet?.has(stream[p].id)) {
            while (end + 1 < stream.length) {
              if (breakSweepSet?.has(stream[end + 1].id)) break;
              const d = ringButtonDelta(stream[end].button, stream[end + 1].button);
              const dtStep = stream[end + 1].time - stream[end].time;
              if (Math.abs(d) === 1 && dtStep <= maxGap && (dir === 0 || dir === d)) {
                dir = d;
                end++;
              } else {
                break;
              }
            }
          }
          let hold: ChartNote | null = null;
          if (end > p && dir !== 0) {
            const lastTap = stream[end];
            for (const hn of nonSlides) {
              if (
                hn.kind === 'hold' &&
                hn.duration > 0.001 &&
                !consumedNoteIds.has(hn.id) &&
                !breakSweepSet?.has(hn.id) &&
                hn.time - lastTap.time > 0.005 &&
                hn.time - lastTap.time <= maxGap &&
                ringButtonDelta(lastTap.button, hn.button) === dir
              ) {
                hold = hn;
                break;
              }
            }
          }
          return { end, dir, hold };
        };

        const slowRun = findMonoRun(slowSweepGap);
        const slowLen = slowRun.end - p + 1 + (slowRun.hold ? 1 : 0);
        // Slow (>82ms) rotating star+slide patterns need flexible hand-sharing
        // to pick up each star's slide without locking one hand in a multi-second sweep.
        const slowSlice = stream.slice(p, slowRun.end + 1);
        const slowMaxStep =
          slowSlice.length >= 2
            ? Math.max(...slowSlice.slice(1).map((n, idx) => n.time - slowSlice[idx].time))
            : 0;
        const slowStarCount = slowSlice.filter(
          (n) => n.kind === 'star' && slideByStarKey.has(`${Math.round(n.time * 1000)}_${n.button}`)
        ).length;
        const slowT0 = slowSlice[0].time;
        const slowT1 = slowSlice[slowSlice.length - 1].time;
        const concurrentSlideCount =
          slowMaxStep > sweepGap
            ? slides.filter(
                (sl) =>
                  !consumedSlideIds.has(sl.id) &&
                  (sl.slideWaitTime ?? sl.time) <= slowT1 + 0.04 &&
                  (sl.slideEndTime ?? sl.time + sl.duration) >= slowT0 - 0.02
              ).length
            : 0;
        const allowSlowSweep =
          slowLen >= 4 &&
          (slowMaxStep <= sweepGap || (slowStarCount < 2 && concurrentSlideCount < 2));
        const chosen = allowSlowSweep ? slowRun : findMonoRun(sweepGap);
        const monoEnd = chosen.end;
        const monoDir = chosen.dir;
        const tailHold = chosen.hold;
        const monoLen = monoEnd - p + 1 + (tailHold ? 1 : 0);
        // Require >= 3 keys (including optional sweep-into-Hold tail!)
        // A ribbon already reserves a hand. A second stroke spanning its
        // handoff would get truncated and silently lose the last keys.
        const overlapsRibbon = rawTasks.some(t => t.technique === 'arc_ribbon' &&
          t.startTime < stream[monoEnd].time && t.endTime > stream[p].time);
        if (monoLen >= 3 && !overlapsRibbon) {
          const monoSlice = stream.slice(p, monoEnd + 1);
          for (const rn of monoSlice) consumedNoteIds.add(rn.id);
          if (tailHold) consumedNoteIds.add(tailHold.id);

          const fullT0 = monoSlice[0].time;
          const fullT1 = tailHold ? tailHold.time + tailHold.duration - 0.012 : monoSlice[monoSlice.length - 1].time;
          const busyHoldSide = findConcurrentLongHoldSide(fullT0 + 0.040, monoSlice[monoSlice.length - 1].time);
          const freeFromHoldSide: HandSide | undefined =
            busyHoldSide === 'left' ? 'right' : busyHoldSide === 'right' ? 'left' : undefined;

          // If a long Hold is already occupying one hand, NEVER split the sweep across both hands!
          const shouldSplit = !freeFromHoldSide && !tailHold && monoSlice.length >= 6;
          const chunks: ChartNote[][] = shouldSplit
            ? [
                monoSlice.slice(0, Math.ceil(monoSlice.length / 2)),
                monoSlice.slice(Math.ceil(monoSlice.length / 2)),
              ]
            : [monoSlice];

          // Assign alternating hands to split chunks based on their STARTING/EARLY hemisphere (NOT full-chunk avgX,
          // which inverted 2-3-4-5-6-7 into Left hand even though it started on right-side button 2!)
          let splitHands: HandSide[] | null = null;
          if (chunks.length >= 2) {
            const firstChunk = chunks[0];
            const earlyN = Math.min(2, firstChunk.length);
            let earlyX = 0;
            for (let k = 0; k < earlyN; k++) earlyX += sensorNormPos(`A${firstChunk[k].button}`).x;
            earlyX /= earlyN;
            const firstHand: HandSide =
              Math.abs(earlyX) > 0.12
                ? earlyX > 0
                  ? 'right'
                  : 'left'
                : monoDir > 0
                  ? 'right'
                  : 'left';
            splitHands = chunks.map((_, idx) =>
              idx % 2 === 0 ? firstHand : firstHand === 'left' ? 'right' : 'left'
            );
          }

          for (let ci = 0; ci < chunks.length; ci++) {
            const chunk = chunks[ci];
            const isLastWithHold = tailHold !== null && ci === chunks.length - 1;
            const pts = chunk.map((rn) => sensorNormPos(`A${rn.button}`));
            const hasBreak = chunk.some((rn) => rn.isBreak) || Boolean(isLastWithHold && tailHold!.isBreak);
            // Leading-edge offset (+0.011s) for Break notes compensates contact-radius early trigger -> dead-center CP!
            const times = chunk.map((rn) => rn.time + (rn.isBreak ? 0.011 : 0));
            for (let k = 1; k < times.length; k++) {
              if (times[k] < times[k - 1] + 0.004) times[k] = times[k - 1] + 0.004;
            }
            const ids = chunk.map((rn) => rn.id);

            if (isLastWithHold && tailHold) {
              const holdA = sensorNormPos(`A${tailHold.button}`);
              const holdEndT = tailHold.time + Math.max(0.025, tailHold.duration - 0.012);
              const holdStartT = Math.min(
                holdEndT - 0.012,
                Math.max(
                  times[times.length - 1] + 0.004,
                  tailHold.time + (tailHold.isBreak ? 0.011 : 0)
                )
              );
              pts.push(holdA, holdA);
              times.push(holdStartT, holdEndT);
              ids.push(tailHold.id);
            }

            const t0 = times[0];
            const t1 = times[times.length - 1];
            const midPt = pts[Math.floor(pts.length / 2)];

            let forcedSweepHand: HandSide | undefined = undefined;
            if (freeFromHoldSide) {
              forcedSweepHand = freeFromHoldSide;
            } else if (splitHands) {
              forcedSweepHand = splitHands[ci];
            }

            rawTasks.push({
              id: `ring_sweep_${chunk[0].id}`,
              kind: 'sweep_arc',
              technique: 'ring_sweep',
              handShape: 'four_finger',
              noteIds: ids,
              startTime: t0,
              endTime: isLastWithHold ? t1 : t1 + 0.004,
              nominalTime: t0,
              minStartTime: t0,
              maxStartTime: t0,
              minDuration: Math.max(0.03, t1 - t0),
              button: chunk[0].button,
              start2D: pts[0],
              mid2D: midPt,
              end2D: pts[pts.length - 1],
              startSkinZ: profile.touchSkinZ,
              endSkinZ: profile.touchSkinZ,
              spreadRadius: hasBreak ? 0.035 : 0.044,
              path2D: pts,
              pathTimes: times,
              preferredHand: forcedSweepHand,
              priority: isLastWithHold ? 10 : 9,
            });

          }
          p = monoEnd + 1;
          continue;
        }

        if (stream.length >= 3 && p + 1 < stream.length) {
          const n1 = stream[p];
          const n2 = stream[p + 1];
          const dtPair = n2.time - n1.time;
          const dBtn = Math.abs(ringButtonDelta(n1.button, n2.button));

          let nextMonoLen = 1;
          let nextDir = 0;
          for (let q = p + 1; q + 1 < stream.length; q++) {
            const dq = ringButtonDelta(stream[q].button, stream[q + 1].button);
            const dtq = stream[q + 1].time - stream[q].time;
            if (Math.abs(dq) === 1 && dtq <= sweepGap && (nextDir === 0 || nextDir === dq)) {
              nextDir = dq;
              nextMonoLen++;
            } else break;
          }

          if (dtPair <= 0.038 && dBtn === 1 && nextMonoLen < 3 && !n1.isBreak && !n2.isBreak) {
            if (isCrossMidlinePair(n1.button, n2.button)) {
              // Cross-midline symmetric 32nd pair (1<->8 or 4<->5, like bar 112:288 #1063-1068):
              // ALWAYS two-hand sync-tap (Right on right key, Left on left key) -> NEVER cram onto one hand!
              consumedNoteIds.add(n1.id);
              consumedNoteIds.add(n2.id);
              const tMid = (n1.time + n2.time) * 0.5;
              const pos1 = buttonNormPos(n1.button);
              const pos2 = buttonNormPos(n2.button);
              const leftIs1 = pos1.x < pos2.x;
              for (const [tn, pos, side] of [
                [n1, pos1, (leftIs1 ? 'left' : 'right') as HandSide],
                [n2, pos2, (leftIs1 ? 'right' : 'left') as HandSide],
              ] as const) {
                rawTasks.push({
                  id: `btn_${tn.id}`,
                  kind: 'button_tap',
                  technique: 'button_tap',
                  handShape: 'four_finger',
                  noteIds: [tn.id],
                  startTime: tMid,
                  endTime: tMid + 0.012,
                  nominalTime: tMid,
                  minStartTime: tMid,
                  maxStartTime: tMid,
                  minDuration: 0.012,
                  button: tn.button,
                  start2D: pos,
                  mid2D: pos,
                  end2D: pos,
                  startSkinZ: -profile.pressDepth,
                  endSkinZ: -profile.pressDepth,
                  spreadRadius: 0.038,
                  forcedHand: side,
                  priority: 9,
                });
              }
              p += 2;
              continue;
            }

            // Same-side micro-staggered adjacent pair (e.g. 1855 combo: 2-3, 6-5, 1-2, 7-6) -> single-hand open-palm dual_chord!
            consumedNoteIds.add(n1.id);
            consumedNoteIds.add(n2.id);
            dualChordCount++;
            const p1 = sensorNormPos(`A${n1.button}`);
            const p2 = sensorNormPos(`A${n2.button}`);
            const mid2D = { x: (p1.x + p2.x) * 0.5, y: (p1.y + p2.y) * 0.5 };
            const tMid = (n1.time + n2.time) * 0.5;
            const hand: HandSide = mid2D.x >= 0 ? 'right' : 'left';
            rawTasks.push({
              id: `dual_${n1.id}_${n2.id}`,
              kind: 'dual_chord',
              technique: 'dual_chord',
              handShape: 'wide_palm',
              noteIds: [n1.id, n2.id],
              startTime: tMid,
              endTime: tMid + 0.013,
              nominalTime: tMid,
              minStartTime: tMid,
              maxStartTime: tMid,
              minDuration: 0.013,
              button: n1.button,
              start2D: mid2D,
              mid2D,
              end2D: mid2D,
              startSkinZ: profile.touchSkinZ,
              endSkinZ: profile.touchSkinZ,
              spreadRadius: 0.082,
              forcedHand: hand,
              priority: 9,
            });
            p += 2;
            continue;
          } else if (dtPair <= 0.036 && dBtn >= 2 && stream.length >= 6 && nextMonoLen < 3 && !n1.isBreak && !n2.isBreak) {
            // Ultra-fast cross-panel 32nd trill (<=36ms, e.g. Xaleid 2025 combo) -> paired synchronous taps ("对拍/籼米")!
            // Note: 24th 42ms streams (like 系ぎて finale) stay normal alternating single hits!
            consumedNoteIds.add(n1.id);
            consumedNoteIds.add(n2.id);
            const tMid = (n1.time + n2.time) * 0.5;
            const pos1 = buttonNormPos(n1.button);
            const pos2 = buttonNormPos(n2.button);
            const leftIs1 = pos1.x < pos2.x;
            for (const [tn, pos, side] of [
              [n1, pos1, (leftIs1 ? 'left' : 'right') as HandSide],
              [n2, pos2, (leftIs1 ? 'right' : 'left') as HandSide],
            ] as const) {
              rawTasks.push({
                id: `btn_${tn.id}`,
                kind: 'button_tap',
                technique: 'button_tap',
                handShape: 'four_finger',
                noteIds: [tn.id],
                startTime: tMid,
                endTime: tMid + 0.012,
                nominalTime: tMid,
                minStartTime: tMid,
                maxStartTime: tMid,
                minDuration: 0.012,
                button: tn.button,
                start2D: pos,
                mid2D: pos,
                end2D: pos,
                startSkinZ: -profile.pressDepth,
                endSkinZ: -profile.pressDepth,
                spreadRadius: 0.038,
                forcedHand: side,
                priority: 9,
              });
            }
            p += 2;
            continue;
          }
        }
        p++;
      }
    }
    sIdx = eIdx + 1;
  }

  // =========================================================================
  // PRE-PASS B: Staggered co-ending TouchHold pyramids & continuous Touch sweeps
  // =========================================================================
  const touchHoldsByEnd = new Map<number, ChartNote[]>();
  for (const n of nonSlides) {
    if (n.kind !== 'touchHold' || consumedNoteIds.has(n.id)) continue;
    const endKey = Math.round((n.time + n.duration) * 20);
    const arr = touchHoldsByEnd.get(endKey) ?? [];
    arr.push(n);
    touchHoldsByEnd.set(endKey, arr);
  }
  for (const group of touchHoldsByEnd.values()) {
    const distinctStarts = new Set(group.map((x) => Math.round(x.time * 100)));
    if (distinctStarts.size >= 3) {
      for (const n of group) consumedNoteIds.add(n.id);
      group.sort((a, b) => a.time - b.time);
      const endT = Math.max(...group.map((x) => x.time + x.duration)) - 0.015;
      const rightSide = group.filter((n) => sensorNormPos(n.sensorId!).x >= -0.05);
      const leftSide = group.filter((n) => sensorNormPos(n.sensorId!).x < -0.05);

      for (const [side, sideNotes] of [
        ['right', rightSide] as const,
        ['left', leftSide] as const,
      ]) {
        if (sideNotes.length === 0) continue;
        const byStart = new Map<number, ChartNote[]>();
        for (const n of sideNotes) {
          const k = Math.round(n.time * 1000);
          const a = byStart.get(k) ?? [];
          a.push(n);
          byStart.set(k, a);
        }
        const starts = Array.from(byStart.entries()).sort((a, b) => a[0] - b[0]);
        const cumulative: ChartNote[] = [];
        for (let si = 0; si < starts.length; si++) {
          const [, notesAtT] = starts[si];
          cumulative.push(...notesAtT);
          const { center2D, radiusM } = computeClusterCircle(cumulative);
          const segStart = notesAtT[0].time;
          const segEnd = si + 1 < starts.length ? starts[si + 1][1][0].time - 0.024 : endT;
          const maxSpread = side === 'right' ? 0.072 : 0.090;
          const adjCenter =
            side === 'right' && cumulative.length >= 3
              ? { x: center2D.x + 0.04, y: center2D.y + 0.03 }
              : center2D;
          rawTasks.push({
            id: `pyramid_${side}_${notesAtT[0].id}`,
            kind: 'touch_hold',
            technique: 'touch_hold',
            handShape: 'palm',
            noteIds: notesAtT.map((x) => x.id),
            startTime: segStart,
            endTime: Math.max(segStart + 0.04, segEnd),
            nominalTime: segStart,
            minStartTime: segStart,
            maxStartTime: segStart,
            minDuration: Math.max(0.04, segEnd - segStart),
            button: notesAtT[0].button,
            start2D: adjCenter,
            mid2D: adjCenter,
            end2D: adjCenter,
            startSkinZ: profile.touchSkinZ,
            endSkinZ: profile.touchSkinZ,
            spreadRadius: Math.max(0.052, Math.min(maxSpread, radiusM + 0.026)),
            forcedHand: side,
            priority: 10,
          });
        }
      }
    }
  }

  const buckets = new Map<number, ChartNote[]>();
  for (const n of nonSlides) {
    if (consumedNoteIds.has(n.id)) continue;
    const key = Math.round(n.time * 1000);
    const list = buckets.get(key) ?? [];
    list.push(n);
    buckets.set(key, list);
  }
  const sortedBucketKeys = Array.from(buckets.keys()).sort((a, b) => a - b);

  // Consecutive touch sweeps (supports fast spirals, dual-stream zig-zags, and mid/slow 16th sweeps up to 125ms).
  // Also accepts buckets with 1 concurrent outer button/hold so sweeps starting on a chord (e.g. 6/E4) stay intact.
  const touchSweepBuckets: { key: number; notes: ChartNote[]; center: Vec2; radiusM: number; time: number }[] = [];
  for (const k of sortedBucketKeys) {
    const list = buckets.get(k)!.filter((n) => !consumedNoteIds.has(n.id));
    const touches = list.filter((n) => n.kind === 'touch');
    const nonTouchCount = list.length - touches.length;
    if (touches.length >= 1 && touches.length <= 2 && nonTouchCount <= 1 && list.length <= 3) {
      const { center2D, radiusM } = computeClusterCircle(touches);
      if (radiusM <= 0.095) {
        touchSweepBuckets.push({ key: k, notes: touches, center: center2D, radiusM, time: touches[0].time });
      }
    }
  }
  const splitCircularTouchSweep = (
    st: typeof touchSweepBuckets,
    maxStepDt: number
  ): { chunk: typeof touchSweepBuckets; preferredSide?: HandSide }[] => {
    if (st.length < 8) return [{ chunk: st }];
    const t0 = st[0].time;
    const t1 = st[st.length - 1].time;
    if (findConcurrentLongHoldSide(t0 + 0.03, t1 - 0.03)) return [{ chunk: st }];

    // Measure cumulative angular travel around screen center to detect >= half-circle circular sweeps
    let cumAng = 0;
    let radialCount = 0;
    for (let k = 1; k < st.length; k++) {
      const a = st[k - 1].center;
      const b = st[k].center;
      if (Math.hypot(a.x, a.y) < 0.16 || Math.hypot(b.x, b.y) < 0.16) continue;
      let da = Math.atan2(b.x, b.y) - Math.atan2(a.x, a.y);
      while (da > Math.PI) da -= 2 * Math.PI;
      while (da < -Math.PI) da += 2 * Math.PI;
      cumAng += da;
      radialCount++;
    }
    if (radialCount < 6 || Math.abs(cumAng) < 3.4) {
      return [{ chunk: st }];
    }
    // For ultra-dense spirals (< 35ms) keep existing single-hand multi-loop handling intact
    if (maxStepDt < 0.035) return [{ chunk: st }];

    // Partition into left/right hemisphere relays so a 1.5-turn ring sweep hands off cleanly without arm crossover
    const sides: HandSide[] = [];
    for (let k = 0; k < st.length; k++) {
      const x = st[k].center.x;
      if (x < -0.02) {
        sides.push('left');
      } else if (x > 0.02) {
        sides.push('right');
      } else if (sides.length > 0) {
        sides.push(sides[sides.length - 1]);
      } else {
        const nextX = st.slice(k + 1).find((it) => Math.abs(it.center.x) > 0.02)?.center.x ?? 0;
        sides.push(nextX < 0 ? 'left' : 'right');
      }
    }

    const rawChunks: { chunk: typeof touchSweepBuckets; preferredSide: HandSide }[] = [];
    let c0 = 0;
    while (c0 < st.length) {
      let c1 = c0;
      while (c1 + 1 < st.length && sides[c1 + 1] === sides[c0]) c1++;
      rawChunks.push({ chunk: st.slice(c0, c1 + 1), preferredSide: sides[c0] });
      c0 = c1 + 1;
    }

    // Absorb tiny 1-2 note edge stubs into the adjacent chunk so every relay stays a smooth sweep
    const merged: { chunk: typeof touchSweepBuckets; preferredSide: HandSide }[] = [];
    for (const seg of rawChunks) {
      if (merged.length > 0 && seg.chunk.length <= 2) {
        merged[merged.length - 1].chunk = [...merged[merged.length - 1].chunk, ...seg.chunk];
      } else if (merged.length === 1 && merged[0].chunk.length <= 2) {
        merged[0] = { chunk: [...merged[0].chunk, ...seg.chunk], preferredSide: seg.preferredSide };
      } else {
        merged.push(seg);
      }
    }
    return merged.length >= 2 ? merged : [{ chunk: st }];
  };

  let runStart = 0;
  while (runStart < touchSweepBuckets.length) {
    let runEnd = runStart;
    while (
      runEnd + 1 < touchSweepBuckets.length &&
      touchSweepBuckets[runEnd + 1].time - touchSweepBuckets[runEnd].time <= slowSweepGap
    ) {
      runEnd++;
    }
    if (runEnd - runStart + 1 >= 4) {
      const slice = touchSweepBuckets.slice(runStart, runEnd + 1);
      const maxSliceDt = Math.max(...slice.slice(1).map((x, idx) => x.time - slice[idx].time));
      // Check spatial continuity:
      // 1) Fast zig-zag streams (<=48ms) with >0.19m jumps -> try splitting into 2 parallel spatially-continuous streams
      // 2) Otherwise -> split at spatial jumps (>0.19m) into independent contiguous sweep sub-runs!
      let hasBigJump = false;
      for (let k = 1; k < slice.length; k++) {
        if (normToMetersDist(slice[k - 1].center, slice[k].center) > 0.19) {
          hasBigJump = true;
          break;
        }
      }
      const streams: { st: typeof slice; forcedDual: boolean; dualIndex?: 0 | 1 }[] = [];
      let usedFastDual = false;
      if (hasBigJump && slice.length >= 6 && maxSliceDt <= 0.048) {
        const stA: typeof slice = [slice[0]];
        const stB: typeof slice = [];
        for (let k = 1; k < slice.length; k++) {
          const item = slice[k];
          const dA = normToMetersDist(stA[stA.length - 1].center, item.center);
          if (stB.length === 0) {
            if (dA > 0.18) stB.push(item);
            else stA.push(item);
          } else {
            const dB = normToMetersDist(stB[stB.length - 1].center, item.center);
            if (dA <= dB) stA.push(item);
            else stB.push(item);
          }
        }
        const okCont = (st: typeof slice) => {
          if (st.length < 3) return false;
          for (let k = 1; k < st.length; k++) {
            if (normToMetersDist(st[k - 1].center, st[k].center) > 0.20) return false;
          }
          return true;
        };
        if (okCont(stA) && okCont(stB)) {
          streams.push(
            { st: stA, forcedDual: true, dualIndex: 0 },
            { st: stB, forcedDual: true, dualIndex: 1 }
          );
          usedFastDual = true;
        }
      }
      if (!usedFastDual) {
        if (!hasBigJump) {
          streams.push({ st: slice, forcedDual: false });
        } else {
          let segStart = 0;
          for (let k = 1; k <= slice.length; k++) {
            const isBreak =
              k === slice.length ||
              normToMetersDist(slice[k - 1].center, slice[k].center) > 0.19;
            if (isBreak) {
              if (k - segStart >= 4) {
                streams.push({ st: slice.slice(segStart, k), forcedDual: false });
              }
              segStart = k;
            }
          }
        }
      }

      const dualAvgX0 =
        usedFastDual && streams.length === 2
          ? streams[0].st.reduce((a, b) => a + b.center.x, 0) / streams[0].st.length
          : 0;
      const dualAvgX1 =
        usedFastDual && streams.length === 2
          ? streams[1].st.reduce((a, b) => a + b.center.x, 0) / streams[1].st.length
          : 0;

      for (const entry of streams) {
        const baseSt = entry.st;
        const baseNotes = baseSt.flatMap((x) => x.notes);
        if (baseNotes.some((rn) => breakSweepSet?.has(rn.id))) continue;
        // Skip stationary repeated jacks on the same sensor (only real moving paths count as touch sweeps)
        const baseMaxDt =
          baseSt.length >= 2
            ? Math.max(...baseSt.slice(1).map((x, idx) => x.time - baseSt[idx].time))
            : 0;
        if (baseMaxDt > 0.048) {
          const distinctSensors = new Set(baseNotes.map((rn) => rn.sensorId));
          let moveSteps = 0;
          for (let k = 1; k < baseSt.length; k++) {
            if (normToMetersDist(baseSt[k - 1].center, baseSt[k].center) >= 0.015) moveSteps++;
          }
          if (distinctSensors.size < 3 || moveSteps < baseSt.length - 1 - Math.floor(baseSt.length / 4)) {
            continue;
          }
        }

        const emittedChunks = entry.forcedDual
          ? [{ chunk: baseSt, preferredSide: undefined as HandSide | undefined }]
          : splitCircularTouchSweep(baseSt, baseMaxDt);

        for (const { chunk: st, preferredSide } of emittedChunks) {
          const allNotes = st.flatMap((x) => x.notes);
          for (const rn of allNotes) consumedNoteIds.add(rn.id);
          const pts = st.map((x) => x.center);
          const rawTimes = st.map((x) => x.time);
          const maxRad = Math.max(...st.map((x) => x.radiusM));
          const rawT0 = rawTimes[0];
          const rawT1 = rawTimes[rawTimes.length - 1];
          // Crisp fingertip spreadRadius prevents first spiral loop from early-grazing second loop 200ms later!
          const spread = maxRad > 0.005 ? Math.max(0.026, Math.min(0.042, maxRad + 0.005)) : 0.044;

          // Universal Multi-Loop Touch Sweep Late-Start Guard:
          // When a dense multi-loop Touch spiral (e.g. BLACKBOX 150.2s) physically crosses sensors of a later loop
          // 150..265ms ahead (Touch GREAT/GOOD early-judge zone), delay the sweep start within Loop 1's ±150ms CP window
          // so both overlapping loops land cleanly inside ±150ms CRITICAL PERFECT!
          let maxNeedShift = 0;
          const nearFutureTouches = nonSlides.filter(
            (fn) => (fn.kind === 'touch' || fn.kind === 'touchHold') && fn.sensorId && fn.time >= rawT0 + 0.145 && fn.time <= rawT1 + 0.285
          );
          if (nearFutureTouches.length > 0) {
            for (let k = 0; k < pts.length; k++) {
              const samplePts: { pt: Vec2; t: number }[] = [{ pt: pts[k], t: rawTimes[k] }];
              if (k + 1 < pts.length) {
                samplePts.push({
                  pt: { x: (pts[k].x + pts[k + 1].x) * 0.5, y: (pts[k].y + pts[k + 1].y) * 0.5 },
                  t: (rawTimes[k] + rawTimes[k + 1]) * 0.5,
                });
              }
              for (const sp of samplePts) {
                const touched = detectTouchedSensors(sp.pt, spread + 0.008);
                if (touched.length === 0) continue;
                for (const fn of nearFutureTouches) {
                  const dtEarly = fn.time - sp.t;
                  if (dtEarly > 0.148 && dtEarly < 0.265 && touched.includes(fn.sensorId!)) {
                    const need = dtEarly - 0.128;
                    if (need > maxNeedShift) maxNeedShift = need;
                  }
                }
              }
            }
          }
          let shiftSec = maxNeedShift > 0.008 ? Math.min(0.118, maxNeedShift) : 0;
          if (shiftSec > 0) {
            // Don't collide into a strict-timing outer ring note immediately following the sweep
            const nextRingAfter = nonSlides.find(
              (n) => (n.kind === 'tap' || n.kind === 'star' || n.kind === 'hold') && n.time > rawT1 + 0.01
            );
            if (nextRingAfter) {
              shiftSec = Math.max(0, Math.min(shiftSec, nextRingAfter.time - 0.035 - rawT1));
            }
          }
          const times = shiftSec > 0 ? rawTimes.map((t) => t + shiftSec) : rawTimes;
          const t0 = times[0];
          const t1 = times[times.length - 1];

          let forcedSide: HandSide | undefined = undefined;
          if (entry.forcedDual) {
            forcedSide =
              entry.dualIndex === 0
                ? dualAvgX0 <= dualAvgX1
                  ? 'left'
                  : 'right'
                : dualAvgX0 <= dualAvgX1
                  ? 'right'
                  : 'left';
          }
          rawTasks.push({
            id: `touch_sweep_${allNotes[0].id}`,
            kind: 'sweep_arc',
            technique: 'touch_sweep',
            handShape: spread <= 0.036 ? 'fingertip' : 'palm',
            noteIds: allNotes.map((rn) => rn.id),
            startTime: t0,
            endTime: t1 + 0.010,
            nominalTime: t0,
            minStartTime: t0 - 0.02,
            maxStartTime: t0 + 0.02,
            minDuration: Math.max(0.05, t1 - t0),
            button: allNotes[0].button,
            start2D: pts[0],
            mid2D: pts[Math.floor(pts.length / 2)],
            end2D: pts[pts.length - 1],
            startSkinZ: profile.touchSkinZ,
            endSkinZ: profile.touchSkinZ,
            spreadRadius: spread,
            path2D: pts,
            pathTimes: times,
            forcedHand: forcedSide,
            preferredHand: preferredSide,
            priority: 7,
          });
        }
      }
    }
    runStart = runEnd + 1;
  }

  // Helper: compute average X of concurrent other notes (AND concurrent multi-segment slides!) during sustained Holds/Slides (> 0.35s)
  const computeConcurrentOtherX = (tStart: number, tEnd: number, excludeIds: Set<number>): number | undefined => {
    if (tEnd - tStart < 0.35) return undefined;
    let sumX = 0;
    let cnt = 0;
    for (const n of nonSlides) {
      if (excludeIds.has(n.id)) continue;
      if (n.time > tStart + 0.04 && n.time < tEnd - 0.04) {
        const x =
          n.kind === 'touch' || n.kind === 'touchHold'
            ? sensorNormPos(n.sensorId!).x
            : buttonNormPos(n.button).x;
        sumX += x;
        cnt++;
      }
    }
    if (tEnd - tStart >= 0.8) {
      for (const sl of slides) {
        if (excludeIds.has(sl.id) || consumedSlideIds.has(sl.id)) continue;
        if (!sl.slideSegments || sl.slideSegments.length < 2) continue;
        const sw = sl.slideWaitTime ?? sl.time;
        const se = sl.slideEndTime ?? sl.time + sl.duration;
        if (se - sw >= 0.8 && se > tStart + 0.15 && sw < tEnd - 0.15) {
          let sx = 0;
          let sc = 0;
          for (const seg of sl.slideSegments) {
            for (const u of [0.25, 0.5, 0.75]) {
              sx += samplePolyline2D(seg.path2D, u).x;
              sc++;
            }
          }
          if (sc > 0) {
            sumX += (sx / sc) * 2;
            cnt += 2;
          }
        }
      }
    }
    return cnt > 0 ? sumX / cnt : undefined;
  };

  for (let bi = 0; bi < sortedBucketKeys.length; bi++) {
    const key = sortedBucketKeys[bi];
    const list = buckets.get(key)!.filter((n) => !consumedNoteIds.has(n.id));
    if (list.length === 0) continue;

    const btnNotes = list.filter((n) => n.kind === 'tap' || n.kind === 'star' || n.kind === 'hold');
    const touchNotes = list.filter((n) => n.kind === 'touch');
    const touchHoldNotes = list.filter((n) => n.kind === 'touchHold');

    // Massive simultaneous touch wreath (>= 10 touches)
    if (touchNotes.length >= 10) {
      const extraCenter: ChartNote[] = [];
      if (bi + 1 < sortedBucketKeys.length) {
        const nextList = buckets.get(sortedBucketKeys[bi + 1])!;
        for (const nn of nextList) {
          if (nn.kind === 'touch' && nn.time - touchNotes[0].time <= 0.015) {
            extraCenter.push(nn);
            consumedNoteIds.add(nn.id);
          }
        }
      }
      const allWreath = [...touchNotes, ...extraCenter];
      const baseT = touchNotes[0].time;

      for (const bn of btnNotes) {
        const pos2D = buttonNormPos(bn.button);
        const isHold = bn.kind === 'hold' && bn.duration > 0.001;
        rawTasks.push({
          id: `btn_${bn.id}`,
          kind: isHold ? 'button_hold' : 'button_tap',
          technique: isHold ? 'button_hold' : 'button_tap',
          handShape: 'four_finger',
          noteIds: [bn.id],
          startTime: bn.time,
          endTime: isHold
            ? bn.time + Math.max(0.02, bn.duration <= 0.06 ? bn.duration - 0.004 : bn.duration - 0.012)
            : bn.time + profile.tapDwellSec,
          nominalTime: bn.time,
          minStartTime: bn.time,
          maxStartTime: bn.time,
          minDuration: 0.011,
          button: bn.button,
          start2D: pos2D,
          mid2D: pos2D,
          end2D: pos2D,
          startSkinZ: -profile.pressDepth,
          endSkinZ: -profile.pressDepth,
          spreadRadius: 0.038,
          forcedHand: bn.button < 4 ? 'right' : 'left',
          priority: 10,
        });
      }

      const rightPath: Vec2[] = [];
      const leftPath: Vec2[] = [];
      // Adaptive wreath radius based on actual sensor coordinates (covers outer A/D ring like BLACKBOX D2/D6 when present!)
      let maxWreathR = 0;
      for (const wn of allWreath) {
        const wp = sensorNormPos(wn.sensorId!);
        const wr = Math.hypot(wp.x, wp.y);
        if (wr > maxWreathR) maxWreathR = wr;
      }
      const R_SWEEP = maxWreathR > 0.62 ? Math.min(0.76, maxWreathR - 0.04) : 0.435;
      for (let k = 0; k <= 14; k++) {
        const u = k / 14;
        rightPath.push({ x: Math.sin(u * Math.PI) * R_SWEEP, y: Math.cos(u * Math.PI) * R_SWEEP });
        leftPath.push({ x: Math.sin(-u * Math.PI) * R_SWEEP, y: Math.cos(-u * Math.PI) * R_SWEEP });
      }
      if (maxWreathR > 0.62) {
        // Also curve smoothly through inner B/E ring on the way to center C0!
        leftPath.push({ x: -0.38, y: -0.22 }, { x: -0.35, y: 0.25 }, { x: 0, y: 0 });
        rightPath.push({ x: 0.38, y: -0.22 }, { x: 0.35, y: 0.25 }, { x: 0, y: 0 });
      } else {
        leftPath.push({ x: 0, y: 0 });
        rightPath.push({ x: 0, y: 0 });
      }

      rawTasks.push({
        id: `wreath_L_${allWreath[0].id}`,
        kind: 'sweep_arc',
        technique: 'touch_wreath',
        handShape: 'wide_palm',
        noteIds: allWreath.filter((x) => sensorNormPos(x.sensorId!).x <= 0.05).map((x) => x.id),
        startTime: baseT - 0.095,
        endTime: baseT + 0.025,
        nominalTime: baseT,
        minStartTime: baseT - 0.11,
        maxStartTime: baseT - 0.05,
        minDuration: 0.11,
        button: 7,
        start2D: leftPath[0],
        mid2D: { x: -R_SWEEP, y: 0 },
        end2D: leftPath[leftPath.length - 1],
        startSkinZ: profile.touchSkinZ,
        endSkinZ: profile.touchSkinZ,
        spreadRadius: 0.070,
        path2D: leftPath,
        forcedHand: 'left',
        priority: 8,
      });
      rawTasks.push({
        id: `wreath_R_${allWreath[0].id}`,
        kind: 'sweep_arc',
        technique: 'touch_wreath',
        handShape: 'wide_palm',
        noteIds: allWreath.filter((x) => sensorNormPos(x.sensorId!).x > 0.05).map((x) => x.id),
        startTime: baseT + 0.028,
        endTime: baseT + 0.135,
        nominalTime: baseT,
        minStartTime: baseT + 0.022,
        maxStartTime: baseT + 0.032,
        minDuration: 0.10,
        button: 0,
        start2D: rightPath[0],
        mid2D: { x: R_SWEEP, y: 0 },
        end2D: rightPath[rightPath.length - 1],
        startSkinZ: profile.touchSkinZ,
        endSkinZ: profile.touchSkinZ,
        spreadRadius: 0.070,
        path2D: rightPath,
        forcedHand: 'right',
        priority: 8,
      });
      continue;
    }

    for (const bn of btnNotes) {
      const pos2D = buttonNormPos(bn.button);
      const tBias = profile.timingOverrides[bn.id] ?? 0;
      const isRealHold = bn.kind === 'hold' && bn.duration > 0.001;
      let hintHand = profile.handOverrides[bn.id];
      if (!hintHand && bn.kind === 'star') {
        const sl = slideByStarKey.get(`${key}_${bn.button}`);
        if (sl && sl.slideSegments?.length) {
          const endBtn = sl.slideSegments[sl.slideSegments.length - 1].endBtn;
          const endPos = buttonNormPos(endBtn);
          if (btnNotes.some((other) => other.id !== bn.id && other.kind === 'hold')) {
            const holdOther = btnNotes.find((other) => other.id !== bn.id && other.kind === 'hold')!;
            const holdX = buttonNormPos(holdOther.button).x;
            if (holdX < 0 && endPos.x >= 0) hintHand = 'right';
            else if (holdX > 0 && endPos.x <= 0) hintHand = 'left';
          }
        }
      }
      const dwell = isRealHold
        ? Math.max(0.02, bn.duration <= 0.06 ? bn.duration - 0.004 : bn.duration - 0.012)
        : profile.tapDwellSec;
      const holdOtherX = isRealHold
        ? computeConcurrentOtherX(bn.time + tBias, bn.time + tBias + dwell, new Set([bn.id]))
        : undefined;
      rawTasks.push({
        id: `btn_${bn.id}`,
        kind: isRealHold ? 'button_hold' : 'button_tap',
        technique: isRealHold ? 'button_hold' : 'button_tap',
        handShape: 'four_finger',
        noteIds: [bn.id],
        startTime: bn.time + tBias,
        endTime: bn.time + tBias + dwell,
        nominalTime: bn.time,
        minStartTime: bn.time + tBias,
        maxStartTime: bn.time + tBias,
        minDuration: dwell,
        button: bn.button,
        start2D: pos2D,
        mid2D: pos2D,
        end2D: pos2D,
        startSkinZ: -profile.pressDepth,
        endSkinZ: -profile.pressDepth,
        spreadRadius: 0.038,
        concurrentOtherX: holdOtherX,
        forcedHand: hintHand,
        priority: isRealHold ? 10 : bn.isBreak ? 9 : 8,
      });
    }

    const thClusters: { cl: ChartNote[]; center2D: Vec2; radiusM: number; maxDur: number }[] = [];
    if (touchHoldNotes.length > 0) {
      const durGroups = new Map<number, ChartNote[]>();
      for (const th of touchHoldNotes) {
        const dk = Math.round(th.duration * 20);
        const arr = durGroups.get(dk) ?? [];
        arr.push(th);
        durGroups.set(dk, arr);
      }
      for (const group of durGroups.values()) {
        for (const cl of clusterSimultaneousTouches(group, 0.090)) {
          const { center2D, radiusM } = computeClusterCircle(cl);
          const maxDur = Math.max(...cl.map((x) => x.duration));
          thClusters.push({ cl, center2D, radiusM, maxDur });
        }
      }
      for (const item of thClusters) {
        const hasC0 = item.cl.some((x) => x.sensorId === 'C0');
        let c2D = item.center2D;
        const spread = Math.max(0.044, Math.min(0.082, item.radiusM + 0.024));
        if (!hasC0) {
          const rCenter = Math.hypot(c2D.x, c2D.y);
          const minSafeR = 0.25 + (spread * 0.88) / CABINET.SCREEN_RADIUS;
          if (rCenter > 0.05 && rCenter < minSafeR) {
            const scaleOut = minSafeR / rCenter;
            c2D = { x: c2D.x * scaleOut, y: c2D.y * scaleOut };
          }
        }
        const thStart = item.cl[0].time + (profile.timingOverrides[item.cl[0].id] ?? 0);
        const thEnd = item.cl[0].time + Math.max(0.025, item.maxDur - 0.015);

        // Universal Mid-Hold C0 Hand-Off:
        // When a sustained center C0 TouchHold (>= 1.0s) spans concurrent notes that switch cleanly from one hemisphere
        // to the opposite hemisphere (e.g. sølips #166 / #198: btn8 -> btn3, btn1 -> btn6), hand off C0 cleanly between
        // Left & Right hands with a 25ms overlap at ±0.115 norm (64.4mm palm separation inside C0 -> 100% continuous hold, 0 clip!)
        let emittedHandoff = false;
        if (item.cl.length === 1 && hasC0 && item.maxDur >= 1.0 && !profile.handOverrides[item.cl[0].id]) {
          const midNotes = nonSlides
            .filter(
              (n) =>
                n.id !== item.cl[0].id &&
                n.time > thStart + 0.05 &&
                n.time < thEnd - 0.05
            )
            .map((n) => ({
              n,
              x:
                n.kind === 'touch' || n.kind === 'touchHold'
                  ? sensorNormPos(n.sensorId!).x
                  : buttonNormPos(n.button).x,
            }))
            .filter((e) => Math.abs(e.x) > 0.12)
            .sort((a, b) => a.n.time - b.n.time);

          if (midNotes.length >= 4) {
            const firstSign = midNotes[0].x > 0 ? 1 : -1;
            let splitAt = -1;
            for (let k = 1; k < midNotes.length; k++) {
              if ((midNotes[k].x > 0 ? 1 : -1) !== firstSign) {
                splitAt = k;
                break;
              }
            }
            if (
              splitAt >= 2 &&
              midNotes.length - splitAt >= 2 &&
              midNotes.slice(splitAt).every((e) => (e.x > 0 ? 1 : -1) === -firstSign)
            ) {
              // Account for any short slide running during the first half before the hemisphere switch
              let prevDoneT = midNotes[splitAt - 1].n.time + 0.015;
              const nextStartT = midNotes[splitAt].n.time;
              for (const sl of slides) {
                const sw = sl.slideWaitTime ?? sl.time;
                const se = sl.slideEndTime ?? sl.time + sl.duration;
                if (sw >= thStart && se <= nextStartT - 0.04 && se > prevDoneT) {
                  prevDoneT = se;
                }
              }
              if (nextStartT - prevDoneT >= 0.075) {
                const handoffT = (prevDoneT + nextStartT) * 0.5;
                const firstHoldSide: HandSide = firstSign < 0 ? 'right' : 'left';
                const secondHoldSide: HandSide = firstHoldSide === 'right' ? 'left' : 'right';
                const pFirst = { x: firstHoldSide === 'left' ? -0.115 : 0.115, y: 0 };
                const pSecond = { x: secondHoldSide === 'left' ? -0.115 : 0.115, y: 0 };
                rawTasks.push({
                  id: `thold_${item.cl[0].id}_a`,
                  kind: 'touch_hold',
                  technique: 'c0_handoff',
                  handShape: 'palm',
                  noteIds: [item.cl[0].id],
                  startTime: thStart,
                  endTime: Math.min(thEnd, handoffT + 0.025),
                  nominalTime: item.cl[0].time,
                  minStartTime: item.cl[0].time - 0.04,
                  maxStartTime: item.cl[0].time + 0.04,
                  minDuration: Math.max(0.05, handoffT + 0.025 - thStart),
                  button: item.cl[0].button,
                  start2D: pFirst,
                  mid2D: pFirst,
                  end2D: pFirst,
                  startSkinZ: profile.touchSkinZ,
                  endSkinZ: profile.touchSkinZ,
                  spreadRadius: spread,
                  forcedHand: firstHoldSide,
                  priority: 10,
                });
                rawTasks.push({
                  id: `thold_${item.cl[0].id}_b`,
                  kind: 'touch_hold',
                  technique: 'c0_handoff',
                  handShape: 'palm',
                  noteIds: [item.cl[0].id],
                  startTime: handoffT,
                  endTime: thEnd,
                  nominalTime: handoffT,
                  minStartTime: handoffT - 0.015,
                  maxStartTime: handoffT + 0.015,
                  minDuration: Math.max(0.05, thEnd - handoffT),
                  button: item.cl[0].button,
                  start2D: pSecond,
                  mid2D: pSecond,
                  end2D: pSecond,
                  startSkinZ: profile.touchSkinZ,
                  endSkinZ: profile.touchSkinZ,
                  spreadRadius: spread,
                  forcedHand: secondHoldSide,
                  priority: 10,
                });
                emittedHandoff = true;
              }
            }
          }
        }

        if (!emittedHandoff) {
          rawTasks.push({
            id: `thold_${item.cl[0].id}`,
            kind: 'touch_hold',
            technique: 'touch_hold',
            handShape: 'palm',
            noteIds: item.cl.map((x) => x.id),
            startTime: thStart,
            endTime: thEnd,
            nominalTime: item.cl[0].time,
            minStartTime: item.cl[0].time - 0.04,
            maxStartTime: item.cl[0].time + 0.04,
            minDuration: Math.max(0.025, item.maxDur - 0.015),
            button: item.cl[0].button,
            start2D: c2D,
            mid2D: c2D,
            end2D: c2D,
            startSkinZ: profile.touchSkinZ,
            endSkinZ: profile.touchSkinZ,
            spreadRadius: spread,
            forcedHand: profile.handOverrides[item.cl[0].id],
            priority: 10,
          });
        }
      }
    }

    const bothHandsOccupied = btnNotes.length + thClusters.length >= 2;
    if (touchNotes.length > 0) {
      const extraNearTouches: ChartNote[] = [];
      if (bothHandsOccupied && bi + 1 < sortedBucketKeys.length) {
        const nextList = buckets.get(sortedBucketKeys[bi + 1])!;
        for (const nn of nextList) {
          if (nn.kind === 'touch' && !consumedNoteIds.has(nn.id) && nn.time - touchNotes[0].time <= 0.015) {
            extraNearTouches.push(nn);
            consumedNoteIds.add(nn.id);
          }
        }
      }
      const allLocalTouches = [...touchNotes, ...extraNearTouches];
      const clusters = clusterSimultaneousTouches(allLocalTouches, 0.090);

      if (bothHandsOccupied && clusters.length >= 2 && thClusters.length === 0) {
        const pts = clusters
          .map((cl) => computeClusterCircle(cl).center2D)
          .sort((a, b) => a.y - b.y);
        const baseT = touchNotes[0].time;
        rawTasks.push({
          id: `touch_line_${allLocalTouches[0].id}`,
          kind: 'sweep_arc',
          technique: 'touch_sweep',
          handShape: 'palm',
          noteIds: allLocalTouches.map((x) => x.id),
          startTime: baseT + 0.032,
          endTime: baseT + 0.125,
          nominalTime: baseT,
          minStartTime: baseT + 0.025,
          maxStartTime: baseT + 0.050,
          minDuration: 0.085,
          button: allLocalTouches[0].button,
          start2D: pts[0],
          mid2D: pts[Math.floor(pts.length / 2)],
          end2D: pts[pts.length - 1],
          startSkinZ: profile.touchSkinZ,
          endSkinZ: profile.touchSkinZ,
          spreadRadius: 0.058,
          path2D: pts,
          priority: 7,
        });
      } else {
        for (let ci = 0; ci < clusters.length; ci++) {
          const cl = clusters[ci];
          const { center2D: rawCenter2D, radiusM } = computeClusterCircle(cl);
          let center2D = { ...rawCenter2D };
          const isSingleTouch = cl.length === 1;
          let spread = isSingleTouch
            ? 0.036
            : Math.max(0.044, Math.min(0.086, radiusM + 0.026));
          let baseT = cl[0].time + (profile.timingOverrides[cl[0].id] ?? 0);
          if (bothHandsOccupied) {
            const hasHoldHere = thClusters.length > 0 || btnNotes.some((b) => b.kind === 'hold' && b.duration > 0.001);
            baseT += hasHoldHere ? -0.075 : ci === 0 ? 0.055 : 0.060;
          }
          // Future-Touch proximity spread shrinking: ONLY for threats strictly outside ±145ms CP window (145..275ms ahead)
          // so we NEVER shrink a cluster below its own sensors or for adjacent CP-window touches!
          const curSensors = new Set(cl.map((x) => x.sensorId!));
          let closestThreatD = Infinity;
          let closestThreatP: Vec2 | null = null;
          for (const fn of nonSlides) {
            if ((fn.kind !== 'touch' && fn.kind !== 'touchHold') || !fn.sensorId) continue;
            const dtF = fn.time - baseT;
            if (dtF < 0.145 || dtF > 0.275) continue;
            if (curSensors.has(fn.sensorId)) continue;
            const fp = sensorNormPos(fn.sensorId);
            const dM = normToMetersDist(center2D, fp);
            if (dM < closestThreatD) {
              closestThreatD = dM;
              closestThreatP = fp;
            }
          }
          if (closestThreatP && closestThreatD < 0.135) {
            const minNeed = isSingleTouch ? 0.018 : radiusM + 0.024;
            const safeCap = Math.max(minNeed, closestThreatD - 0.062);
            spread = Math.min(spread, safeCap);
            if (isSingleTouch && closestThreatD > 0.01) {
              // Tuck single-touch fingertip 16mm away from upcoming adjacent sensor
              const dx = center2D.x - closestThreatP.x;
              const dy = center2D.y - closestThreatP.y;
              const dl = Math.hypot(dx, dy);
              if (dl > 1e-4) {
                const shiftNorm = 0.016 / CABINET.SCREEN_RADIUS;
                center2D = { x: center2D.x + (dx / dl) * shiftNorm, y: center2D.y + (dy / dl) * shiftNorm };
              }
            }
          }
          rawTasks.push({
            id: `touch_${cl[0].id}`,
            kind: 'touch_tap',
            technique: 'touch_tap',
            handShape: isSingleTouch ? (spread <= 0.032 ? 'fingertip' : 'four_finger') : 'palm',
            noteIds: cl.map((x) => x.id),
            startTime: baseT,
            endTime: baseT + 0.012,
            nominalTime: cl[0].time,
            minStartTime: cl[0].time - 0.125,
            maxStartTime: cl[0].time + 0.125,
            minDuration: 0.012,
            button: cl[0].button,
            start2D: center2D,
            mid2D: center2D,
            end2D: center2D,
            startSkinZ: profile.touchSkinZ,
            endSkinZ: profile.touchSkinZ,
            spreadRadius: spread,
            forcedHand: profile.handOverrides[cl[0].id],
            priority: 6,
          });
        }
      }
    }
  }

  // =========================================================================
  // PRE-PASS C: Remaining Slides (with symmetric SCL/SCR direction split & mid2D centroid!)
  // =========================================================================
  const slidesByWaitKey = new Map<string, ChartNote[]>();
  for (const sn of slides) {
    if (consumedSlideIds.has(sn.id)) continue;
    const wk = `${Math.round((sn.slideWaitTime ?? sn.time) * 50)}_${sn.button}`;
    const arr = slidesByWaitKey.get(wk) ?? [];
    arr.push(sn);
    slidesByWaitKey.set(wk, arr);
  }

  const seenSlideTrackKey = new Set<string>();
  for (const sn of slides) {
    if (consumedSlideIds.has(sn.id)) continue;
    let segs = sn.slideSegments!;
    const rawWait = sn.slideWaitTime ?? sn.time;
    let rawEnd = sn.slideEndTime ?? sn.time + sn.duration;
    const trackKey = `${Math.round(rawWait * 100)}_${Math.round(rawEnd * 100)}_${segs
      .map((s) => `${s.shape}:${s.startBtn}:${s.midBtn ?? "-"}:${s.endBtn}:${s.checkpoints.join("/")}`)
      .join('>')}`;
    if (seenSlideTrackKey.has(trackKey)) continue;
    seenSlideTrackKey.add(trackKey);

    // Special handling for WiFi (SF_) 3-branch fan slides:
    // Real maimai DX requires ALL 3 branches (endL, endC, endR spanning ~31cm) to complete!
    //  1. Concurrent Dual-WiFi pair (e.g. PANDORA MAS 141.5s, Xaleid MAS 156s): zero-cross symmetric L/R fan push covering all 6 branches!
    //  2. Single WiFi with both hands free -> authentic Two-Hand "Inverted-V" Dual Fan Push!
    //  3. Single WiFi with one hand busy -> Single-Hand Umbrella Sweep!
    //  Plus: absorb any touches inside the WiFi corridor (fixes 宙天 156s) and use continuous pathTimes for slow WiFis (>0.50s)!
    if (segs.length === 1 && segs[0].shape === 'SF_') {
      const seg = segs[0];
      const endL = (seg.endBtn + 7) % 8;
      const endC = seg.endBtn;
      const endR = (seg.endBtn + 1) % 8;
      const pStart = sensorNormPos(`A${seg.startBtn}`);
      const pEndL = sensorNormPos(`A${endL}`);
      const pEndC = sensorNormPos(`A${endC}`);
      const pEndR = sensorNormPos(`A${endR}`);

      // Helper to absorb path-overlapping Touch notes inside a WiFi's sensor corridor
      const absorbWifiTouches = (targetButtons: number[], tW: number, tE: number): number[] => {
        const absorbedIds: number[] = [];
        const corridorPts = [
          pStart,
          sensorNormPos(`B${seg.startBtn}`),
          { x: 0, y: 0 },
          ...targetButtons.map((b) => sensorNormPos(`B${b}`)),
          ...targetButtons.map((b) => sensorNormPos(`A${b}`)),
        ];
        for (const tn of nonSlides) {
          if (tn.kind !== 'touch' || !tn.sensorId) continue;
          if (tn.time < tW - 0.05 || tn.time > tE + 0.14) continue;
          const tp = sensorNormPos(tn.sensorId);
          if (corridorPts.some((cp) => normToMetersDist(cp, tp) < 0.095)) {
            absorbedIds.push(tn.id);
            consumedNoteIds.add(tn.id);
          }
        }
        if (absorbedIds.length > 0) {
          const absSet = new Set(absorbedIds);
          // Remove already-generated discrete touch_tap / touch_line tasks that only served these absorbed touches
          for (let ri = rawTasks.length - 1; ri >= 0; ri--) {
            const rt = rawTasks[ri];
            if (
              (rt.kind === 'touch_tap' || rt.id.startsWith('touch_line_') || rt.id.startsWith('touch_sweep_')) &&
              rt.noteIds.every((id) => absSet.has(id))
            ) {
              rawTasks.splice(ri, 1);
            }
          }
        }
        return absorbedIds;
      };

      // Check for a concurrent partner WiFi (SF_) overlapping this WiFi -> Zero-Cross Symmetric Dual-WiFi Push!
      const partnerWifi = slides.find(
        (os) =>
          os.id !== sn.id &&
          !consumedSlideIds.has(os.id) &&
          os.slideSegments?.length === 1 &&
          os.slideSegments[0].shape === 'SF_' &&
          Math.abs((os.slideWaitTime ?? os.time) - rawWait) <= 0.25 &&
          (os.slideEndTime ?? os.time) > rawWait + 0.05 &&
          (os.slideWaitTime ?? os.time) < rawEnd - 0.05
      );

      if (partnerWifi) {
        consumedSlideIds.add(partnerWifi.id);
        const pSeg = partnerWifi.slideSegments![0];
        const pRawWait = Math.min(rawWait, partnerWifi.slideWaitTime ?? partnerWifi.time);
        const pRawEnd = Math.max(rawEnd, partnerWifi.slideEndTime ?? partnerWifi.time + partnerWifi.duration);
        const pStart2 = sensorNormPos(`A${pSeg.startBtn}`);
        const allDestBtns = Array.from(
          new Set([
            endL,
            endC,
            endR,
            (pSeg.endBtn + 7) % 8,
            pSeg.endBtn,
            (pSeg.endBtn + 1) % 8,
          ])
        );
        const absorbed = absorbWifiTouches(allDestBtns, pRawWait, pRawEnd);
        const wStart = pRawWait + 0.01;
        const wEnd = Math.max(wStart + 0.16, pRawEnd + 0.015);
        const isSlowWifi = pRawEnd - wStart > 0.50;

        // Assign start keys to L/R with ZERO crossover
        const start1IsLeft = pStart.x < pStart2.x || (Math.abs(pStart.x - pStart2.x) < 0.05 && seg.startBtn >= 4);
        const startL = start1IsLeft ? pStart : pStart2;
        const startR = start1IsLeft ? pStart2 : pStart;
        const bStartL = sensorNormPos(`B${start1IsLeft ? seg.startBtn : pSeg.startBtn}`);
        const bStartR = sensorNormPos(`B${start1IsLeft ? pSeg.startBtn : seg.startBtn}`);

        // Split all unique destination buttons into left hemisphere and right hemisphere (non-crossing!)
        const leftDestBtns = allDestBtns
          .filter((b) => sensorNormPos(`A${b}`).x <= 0.02)
          .sort((a, b) => sensorNormPos(`A${a}`).x - sensorNormPos(`A${b}`).x);
        const rightDestBtns = allDestBtns
          .filter((b) => sensorNormPos(`A${b}`).x > 0.02)
          .sort((a, b) => sensorNormPos(`A${b}`).x - sensorNormPos(`A${a}`).x);
        // Ensure both sides have at least 1 destination
        if (leftDestBtns.length === 0) leftDestBtns.push(endL);
        if (rightDestBtns.length === 0) rightDestBtns.push(endR);

        // Sort each side from closest-to-midline outward or outer-to-inner smoothly
        leftDestBtns.reverse();
        rightDestBtns.reverse();

        const midL = { x: -0.145, y: 0 };
        const midR = { x: 0.145, y: 0 };
        const bDestL = sensorNormPos(`B${leftDestBtns[0]}`);
        const bDestR = sensorNormPos(`B${rightDestBtns[0]}`);
        const endPtsL = leftDestBtns.map((b) => sensorNormPos(`A${b}`));
        const endPtsR = rightDestBtns.map((b) => sensorNormPos(`A${b}`));

        const buildDualPath = (
          stP: Vec2,
          bStP: Vec2,
          midP: Vec2,
          bDstP: Vec2,
          dstPts: Vec2[]
        ): { pts: Vec2[]; times?: number[] } => {
          if (!isSlowWifi) {
            return { pts: [stP, bStP, midP, bDstP, ...dstPts] };
          }
          const midTime = Math.max(wStart + (wEnd - wStart) * 0.5, wEnd - 0.32);
          const tailDur = wEnd - midTime;
          const pts = [stP, bStP, midP, bDstP, ...dstPts];
          const times = [wStart, (wStart + midTime) / 2, midTime, midTime + tailDur * 0.30];
          for (let di = 0; di < dstPts.length; di++) {
            const frac = dstPts.length === 1 ? 1 : (di + 1) / dstPts.length;
            times.push(midTime + tailDur * (0.35 + 0.65 * frac));
          }
          return { pts, times };
        };

        const builtL = buildDualPath(startL, bStartL, midL, bDestL, endPtsL);
        const builtR = buildDualPath(startR, bStartR, midR, bDestR, endPtsR);

        rawTasks.push({
          id: `wifi_dualL_${sn.id}`,
          kind: 'sweep_arc',
          technique: 'wifi_dual',
          handShape: 'wide_palm',
          noteIds: [sn.id, partnerWifi.id, ...absorbed],
          startTime: wStart,
          endTime: wEnd,
          nominalTime: pRawEnd,
          minStartTime: wStart,
          maxStartTime: wStart,
          minDuration: wEnd - wStart,
          button: start1IsLeft ? seg.startBtn : pSeg.startBtn,
          start2D: builtL.pts[0],
          mid2D: midL,
          end2D: builtL.pts[builtL.pts.length - 1],
          startSkinZ: profile.touchSkinZ,
          endSkinZ: profile.touchSkinZ,
          spreadRadius: 0.068,
          path2D: builtL.pts,
          pathTimes: builtL.times,
          forcedHand: 'left',
          priority: 8,
        });
        rawTasks.push({
          id: `wifi_dualR_${sn.id}`,
          kind: 'sweep_arc',
          technique: 'wifi_dual',
          handShape: 'wide_palm',
          noteIds: [sn.id, partnerWifi.id],
          startTime: wStart,
          endTime: wEnd,
          nominalTime: pRawEnd,
          minStartTime: wStart,
          maxStartTime: wStart,
          minDuration: wEnd - wStart,
          button: start1IsLeft ? pSeg.startBtn : seg.startBtn,
          start2D: builtR.pts[0],
          mid2D: midR,
          end2D: builtR.pts[builtR.pts.length - 1],
          startSkinZ: profile.touchSkinZ,
          endSkinZ: profile.touchSkinZ,
          spreadRadius: 0.068,
          path2D: builtR.pts,
          pathTimes: builtR.times,
          forcedHand: 'right',
          priority: 8,
        });
        continue;
      }

      // Absorb path-overlapping touches inside this WiFi corridor (e.g. 宙天 156.2s 6 touches inside WiFi!)
      const absorbed = absorbWifiTouches([endL, endC, endR], rawWait, rawEnd);

      // Check if another sustained task (hold, touchHold, wreath, or other slide) occupies a hand during [rawWait, rawEnd]
      const busyConflict = rawTasks.some(
        (rt) =>
          (rt.kind === 'button_hold' || rt.kind === 'touch_hold' || rt.kind === 'sweep_arc' || rt.kind === 'slide') &&
          rt.endTime >= rawWait - 0.01 &&
          rt.startTime <= rawEnd + 0.02
      );
      const instantTapAtWait = rawTasks.some(
        (rt) =>
          (rt.kind === 'button_tap' || rt.kind === 'inner_tap') &&
          Math.abs(rt.startTime - rawWait) < 0.028
      );

      // Check if an overlapping other slide runs right alongside this WiFi (e.g. bar 166/168 Break Slide ending right at rawWait)
      const otherSlideConcurrent = slides.some(
        (os) =>
          os.id !== sn.id &&
          !consumedSlideIds.has(os.id) &&
          (os.slideEndTime ?? os.time) > rawWait + 0.01 &&
          (os.slideWaitTime ?? os.time) < rawEnd - 0.01
      );

      const useTwoHandPush = !busyConflict && !otherSlideConcurrent;

      if (useTwoHandPush) {
        const wStart = instantTapAtWait ? rawWait + 0.032 : rawWait;
        const wEnd = Math.max(wStart + 0.145, rawEnd + (instantTapAtWait ? 0.045 : 0.015));
        const isSlowWifi = rawEnd - wStart > 0.50;

        // Pick which wing goes to Left hand vs Right hand to avoid arm crossover
        const leftWingFirst =
          Math.abs(pEndL.x - pEndR.x) > 0.14 ? pEndL.x < pEndR.x : pEndL.y < pEndR.y;
        const targetL = leftWingFirst ? pEndL : pEndR;
        const targetR = leftWingFirst ? pEndR : pEndL;

        // Side separation axis perpendicular to main push vector (from left wing toward right wing)
        const sdx = targetR.x - targetL.x;
        const sdy = targetR.y - targetL.y;
        const slen = Math.max(1e-4, Math.hypot(sdx, sdy));
        const sx = sdx / slen;
        const sy = sdy / slen;

        const sepHalf = 0.135; // 0.27 * 0.28m = 75.6mm palm separation at start & center -> ZERO hand clip!
        const startL = { x: pStart.x - sx * sepHalf, y: pStart.y - sy * sepHalf };
        const startR = { x: pStart.x + sx * sepHalf, y: pStart.y + sy * sepHalf };
        const midL = { x: -sx * sepHalf, y: -sy * sepHalf };
        const midR = { x: sx * sepHalf, y: sy * sepHalf };
        // Pass near center branch B_endC before fanning cleanly to outer wings + touching endC
        const bMidL = { x: (pEndC.x * 0.55 + targetL.x * 0.45) * 0.62, y: (pEndC.y * 0.55 + targetL.y * 0.45) * 0.62 };
        const bMidR = { x: (pEndC.x * 0.55 + targetR.x * 0.45) * 0.62, y: (pEndC.y * 0.55 + targetR.y * 0.45) * 0.62 };
        const finL = { x: targetL.x * 0.86 + pEndC.x * 0.14, y: targetL.y * 0.86 + pEndC.y * 0.14 };
        const finR = { x: targetR.x * 0.86 + pEndC.x * 0.14, y: targetR.y * 0.86 + pEndC.y * 0.14 };

        const pathL = [startL, midL, bMidL, finL, targetL];
        const pathR = [startR, midR, bMidR, pEndC, finR, targetR];
        let timesL: number[] | undefined;
        let timesR: number[] | undefined;

        if (isSlowWifi) {
          const td = Math.min(0.34, (wEnd - wStart) * 0.55);
          const mid = wEnd - td;
          timesL = [wStart, mid, mid + td * 0.35, mid + td * 0.72, wEnd];
          timesR = [wStart, mid, mid + td * 0.30, mid + td * 0.58, mid + td * 0.82, wEnd];
        }

        rawTasks.push({
          id: `wifi_L_${sn.id}`,
          kind: 'sweep_arc',
          technique: 'wifi_dual',
          handShape: 'wide_palm',
          noteIds: [sn.id, ...absorbed],
          startTime: wStart,
          endTime: wEnd,
          nominalTime: rawEnd,
          minStartTime: wStart,
          maxStartTime: wStart,
          minDuration: wEnd - wStart,
          button: seg.startBtn,
          start2D: pathL[0],
          mid2D: bMidL,
          end2D: targetL,
          startSkinZ: profile.touchSkinZ,
          endSkinZ: profile.touchSkinZ,
          spreadRadius: 0.068,
          path2D: pathL,
          pathTimes: timesL,
          forcedHand: 'left',
          priority: 8,
        });
        rawTasks.push({
          id: `wifi_R_${sn.id}`,
          kind: 'sweep_arc',
          technique: 'wifi_dual',
          handShape: 'wide_palm',
          noteIds: [sn.id],
          startTime: wStart,
          endTime: wEnd,
          nominalTime: rawEnd,
          minStartTime: wStart,
          maxStartTime: wStart,
          minDuration: wEnd - wStart,
          button: seg.startBtn,
          start2D: pathR[0],
          mid2D: bMidR,
          end2D: targetR,
          startSkinZ: profile.touchSkinZ,
          endSkinZ: profile.touchSkinZ,
          spreadRadius: 0.068,
          path2D: pathR,
          pathTimes: timesR,
          forcedHand: 'right',
          priority: 8,
        });
        continue;
      }

      // Single-hand fallback when the other hand is busy:
      // Authentic Single-Hand "Umbrella Tail Sweep": push startA -> C0 -> wing1 -> endC -> wing2 to physically cover all 3 branches!
      const nearAnyWing = nonSlides.some(
        (tn) =>
          (tn.kind === 'touch' || tn.kind === 'touchHold') &&
          !consumedNoteIds.has(tn.id) &&
          tn.time > rawEnd + 0.05 &&
          tn.time < rawEnd + 0.28 &&
          (normToMetersDist(sensorNormPos(tn.sensorId!), pEndL) < 0.10 ||
            normToMetersDist(sensorNormPos(tn.sensorId!), pEndR) < 0.10)
      );
      const wStart = nearAnyWing ? rawWait + 0.062 : rawWait + 0.010;
      const wEnd = Math.min(rawEnd + 0.175, Math.max(rawEnd + 0.095, wStart + 0.195));
      const isSlow1h = rawEnd - wStart > 0.50;
      let wingFirst = endL;
      let wingLast = endR;
      const nearEndL = nonSlides.some(
        (tn) =>
          (tn.kind === 'touch' || tn.kind === 'touchHold') &&
          !consumedNoteIds.has(tn.id) &&
          tn.time > rawEnd + 0.05 &&
          tn.time < rawEnd + 0.28 &&
          normToMetersDist(sensorNormPos(tn.sensorId!), pEndL) < 0.10
      );
      if (nearEndL) {
        wingFirst = endR;
        wingLast = endL;
      }
      const pWing1A = sensorNormPos(`A${wingFirst}`);
      const pWing2A = sensorNormPos(`A${wingLast}`);
      // If another slide is still in its pre-move early-progress window, WiFi endpoints must use
      // their inner OR alternatives (D left/right, B center) instead of sweeping outer A zones.
      const overlapsWaitingSlide = slides.some((os) => {
        if (os.id === sn.id) return false;
        const gFrom = os.time - 0.05;
        const gTo = os.slideWaitTime ?? os.time;
        return gTo - gFrom > 0.01 && gTo >= wStart && gFrom <= wEnd;
      });
      const altWing = (wing: number) =>
        wing === endL ? sensorNormPos(`D${endC}`) : sensorNormPos(`D${wing}`);
      const pWing1 = overlapsWaitingSlide ? altWing(wingFirst) : pWing1A;
      const pWing2 = overlapsWaitingSlide ? altWing(wingLast) : pWing2A;
      const pEndCForPath = overlapsWaitingSlide ? sensorNormPos(`B${endC}`) : pEndC;
      const umbrellaPath = [
        pStart,
        sensorNormPos(`B${seg.startBtn}`),
        { x: 0, y: 0 },
        sensorNormPos(`B${wingFirst}`),
        pWing1,
        pEndCForPath,
        pWing2,
      ];
      let umbrellaTimes: number[] | undefined;
      if (isSlow1h) {
        const td = Math.min(0.42, (wEnd - wStart) * 0.62);
        const mid = wEnd - td;
        umbrellaTimes = [wStart, (wStart + mid) / 2, mid,
          mid + td * 0.25, mid + td * 0.52, mid + td * 0.78, wEnd];
      }
      rawTasks.push({
        id: `wifi_1h_${sn.id}`,
        kind: 'sweep_arc',
        technique: 'wifi_umbrella',
        handShape: 'palm',
        noteIds: [sn.id, ...absorbed],
        startTime: wStart,
        endTime: wEnd,
        nominalTime: rawEnd,
        minStartTime: rawWait - 0.01,
        maxStartTime: rawEnd + 0.16 - 0.16,
        minDuration: 0.16,
        button: seg.startBtn,
        start2D: pStart,
        mid2D: pEndCForPath,
        end2D: pWing2,
        startSkinZ: profile.touchSkinZ,
        endSkinZ: profile.touchSkinZ,
        spreadRadius: 0.068,
        path2D: umbrellaPath,
        pathTimes: umbrellaTimes,
        priority: 7,
      });
      continue;
    }

    // Two stars can ride the same arc at the same time. Plan the common
    // suffix once and let the beam choose a handoff at the second star.
    let sharedTail = false;
    if (segs.length === 1 && (segs[0].shape === 'SCR' || segs[0].shape === 'SCL') &&
        !profile.slideWindowOverrides?.[sn.id]) {
      const arc = segs[0];
      const next = arcSlides.find(other => {
        const start = other.slideWaitTime ?? other.time;
        const tail = other.slideSegments![0];
        if (consumedSlideIds.has(other.id) || other.slideSegments!.length !== 1 ||
            start < rawWait + 0.25 || start > rawEnd - 0.30 ||
            Math.abs((other.slideEndTime ?? other.time) - rawEnd) > 0.02 ||
            tail.shape !== arc.shape || tail.endBtn !== arc.endBtn) return false;
        const at = (start - rawWait) / (rawEnd - rawWait);
        return normToMetersDist(samplePolyline2D(arc.path2D, at), tail.path2D[0]) < 0.025;
      });
      if (next) {
        const split = next.slideWaitTime ?? next.time;
        const fraction = (split - rawWait) / (rawEnd - rawWait);
        const path2D = arc.path2D.map((_, j) => samplePolyline2D(arc.path2D, fraction * j / (arc.path2D.length - 1)));
        rawEnd = split;
        segs = [{ ...arc, endBtn: next.button, endTime: split, path2D }];
        sharedTail = true;
      }
    }

    const rawDur = Math.max(0.03, rawEnd - rawWait);
    let pathLenM = 0;
    for (const seg of segs) {
      for (let k = 1; k < seg.path2D.length; k++) {
        pathLenM += normToMetersDist(seg.path2D[k - 1], seg.path2D[k]);
      }
    }

    const physMinDur = Math.max(0.065, pathLenM / 5.6);
    let execStart = rawWait;
    let execEnd = rawEnd;
    const customWin = profile.slideWindowOverrides?.[sn.id];
    if (customWin) {
      execStart = customWin[0];
      execEnd = customWin[1];
    } else {
      // Start with the star. A simultaneous second stroke can use the other
      // hand. Only actual scheduling conflicts should displace this window.
      // A two-hand trill can occupy the middle of a long slide. Reserve
      // the first viable slot after the run, including travel from its tail.
      if (rawDur > 0.72) {
        const strikes = nonSlides.filter(n => n.time >= rawWait && n.time < rawEnd &&
          (n.kind === 'tap' || n.kind === 'star'));
        let runStart = 0;
        for (let i = 1; i < strikes.length; i++) {
          const tail = strikes[i];
          const dt = tail.time - strikes[i - 1].time;
          if (dt < 0.025 || dt > 0.105) runStart = i;
          if (i - runStart < 5 || tail.time - strikes[runStart].time < rawDur * 0.35) continue;
          const flight = normToMetersDist(buttonNormPos(tail.button), segs[0].path2D[0]) / 4.5;
          const ready = tail.time + profile.tapDwellSec + Math.max(0.018, flight);
          if (ready + physMinDur <= rawEnd + 0.10) {
            execStart = ready;
            execEnd = Math.max(rawEnd, ready + physMinDur);
          }
        }
      }
      if (rawDur < physMinDur) {
        const extra = physMinDur - rawDur;
        execStart = rawWait - Math.min(0.025, extra * 0.25);
        execEnd = rawEnd + Math.min(0.15, extra * 0.75);
      }
      const winShift = hints?.slideWindowShifts?.get(sn.id);
      if (winShift) {
        execStart = Math.max(rawWait - 0.028, execStart + winShift.startDelta);
        execEnd = Math.min(rawEnd + 0.165, Math.max(execStart + physMinDur, execEnd + winShift.endDelta));
        execStart = Math.min(execStart, Math.max(rawWait - 0.028, execEnd - physMinDur));
      }
      // Universal Lookahead Ghost-Touch Guard
      const cps = sn.slideCheckpoints ?? [];
      for (const tn of nonSlides) {
        if ((tn.kind !== 'touch' && tn.kind !== 'touchHold') || !tn.sensorId || consumedNoteIds.has(tn.id)) continue;
        let hitCpIdx = -1;
        for (let ci = 0; ci < cps.length; ci++) {
          if (cps[ci].includes(tn.sensorId)) {
            hitCpIdx = ci;
            break;
          }
        }
        if (hitCpIdx < 0) continue;
        const frac = cps.length > 1 ? hitCpIdx / (cps.length - 1) : 1;
        const tPass = execStart + (execEnd - execStart) * frac;
        const dtBeforeTouch = tn.time - tPass;
        if (dtBeforeTouch > 0.145 && dtBeforeTouch < 0.270) {
          const targetTPassEarly = tn.time - 0.275;
          const shiftEarly = tPass - targetTPassEarly;
          const newStartEarly = Math.max(rawWait - 0.028, execStart - shiftEarly);
          const newEndEarly = Math.max(newStartEarly + physMinDur * 0.85, execEnd - shiftEarly);
          const checkTPass = newStartEarly + (newEndEarly - newStartEarly) * frac;
          if (tn.time - checkTPass >= 0.268 && newEndEarly >= rawEnd - 0.21) {
            execStart = newStartEarly;
            execEnd = newEndEarly;
          } else if (tn.kind === 'touch') {
            const targetTPassLate = tn.time - 0.095;
            const shiftLate = targetTPassLate - tPass;
            if (execEnd + shiftLate <= rawEnd + 0.175) {
              execStart += shiftLate;
              execEnd += shiftLate;
            }
          }
        }
      }
    }

    // Exchange at each meeting of mirrored paths. Staggered star heads can
    // still share the crossing if their paths stay within one contact patch.
    const points = segs[0].path2D;
    const side = Math.sign(points[0].x);
    const arcPair = segs[0].shape === 'SCL' || segs[0].shape === 'SCR';
    const exchange = !customWin && !sharedTail && rawDur > 0.72 && segs.length === 1 &&
      (arcPair || side * points[points.length - 1].x > 0.14) && points.some(p => side * p.x < -0.14) &&
      slides.some(other => {
        if (other.id === sn.id || other.slideSegments?.length !== 1 || consumedSlideIds.has(other.id) ||
            profile.slideWindowOverrides?.[other.id] || Math.abs((other.slideWaitTime ?? other.time) - rawWait) >
              (arcPair ? Math.min(0.04, rawDur * 0.025 / pathLenM) : 0.005) ||
            Math.abs((other.slideEndTime ?? other.time) - rawEnd) > 0.005) return false;
        const mirror = other.slideSegments[0].path2D;
        return mirror.length === points.length && points.every((p, j) =>
          Math.hypot(p.x + mirror[j].x, p.y - mirror[j].y) < 0.01);
      });
    if (exchange) {
      const endBtn = side * points[points.length - 1].x < 0 ? 7 - segs[0].endBtn : segs[0].endBtn;
      segs = [{ ...segs[0], endBtn, path2D: points.map(p => ({ x: side * Math.max(0.14, Math.abs(p.x)), y: p.y })) }];
    }

    const firstPts = segs[0].path2D;
    const lastPts = segs[segs.length - 1].path2D;
    const lastEndBtn = segs[segs.length - 1].endBtn;
    // For single-segment slides use early-mid centroid (u = 0.22..0.42 so SCL/SCR know their curving hemisphere);
    // for multi-segment one-stroke slides (segs.length >= 2, like 宙天 W-slide 7-5v4-2-4v5-7!), use true full-path centroid!
    let mid2D: Vec2;
    if (segs.length >= 2) {
      let mx = 0;
      let my = 0;
      let mc = 0;
      for (const seg of segs) {
        for (const u of [0.25, 0.5, 0.75]) {
          const sp = samplePolyline2D(seg.path2D, u);
          mx += sp.x;
          my += sp.y;
          mc++;
        }
      }
      mid2D = mc > 0 ? { x: mx / mc, y: my / mc } : firstPts[0];
    } else {
      const q1 = samplePolyline2D(firstPts, 0.22);
      const q2 = samplePolyline2D(firstPts, 0.42);
      mid2D = { x: (q1.x + q2.x) * 0.5, y: (q1.y + q2.y) * 0.5 };
    }

    // Crisp fingertip spread for multi-segment one-stroke slides (0.042m prevents penultimate segment from grazing
    // an adjacent final A-zone 400ms early like raputa #3 SI:7->2 > SCL:2->1!), or when an adjacent outer Tap follows!
    let slideSpread = segs.some((s) => s.shape === 'SF_')
      ? 0.084
      : segs.length >= 2 && rawDur > 1.2
        ? 0.042
        : 0.056;
    const hasAdjNextTap = nonSlides.some(
      (tn) =>
        (tn.kind === 'tap' || tn.kind === 'star' || tn.kind === 'hold') &&
        tn.time >= rawEnd - 0.04 &&
        tn.time <= rawEnd + 0.16 &&
        Math.abs(ringButtonDelta(lastEndBtn, tn.button)) === 1
    );
    if (hasAdjNextTap && slideSpread > 0.044) {
      slideSpread = 0.044;
    }

    // Opposite V paths share the centre. Exchange the outgoing branches
    // there so each hand returns along its own spoke without crossing arms.
    const fold = !customWin && segs.length === 1 && segs[0].shape === 'SV_' && rawDur > 0.72 &&
      slides.some(other => other.id !== sn.id && other.slideSegments?.length === 1 &&
        other.slideSegments[0].shape === 'SV_' && other.button === lastEndBtn &&
        other.slideSegments[0].endBtn === sn.button && !profile.slideWindowOverrides?.[other.id] &&
        Math.abs((other.slideWaitTime ?? other.time) - rawWait) < 0.005 &&
        Math.abs((other.slideEndTime ?? other.time) - rawEnd) < 0.005);
    if (fold) slideSpread = 0.032;
    const scale = (execEnd - execStart) / rawDur;
    const finalEndSensor = `A${fold ? sn.button : lastEndBtn}`;
    const foldedPath = [firstPts[0], { x: firstPts[0].x * 0.18, y: firstPts[0].y * 0.18 }, firstPts[0]];
    const slideTiming = segs.map((seg, idx) => ({
      startTime: execStart + (seg.startTime - rawWait) * scale,
      endTime: execStart + (seg.endTime - rawWait) * scale,
      path2D: fold ? foldedPath : seg.path2D,
      safeHoldU:
        !sharedTail && idx === segs.length - 1
          ? computeSafeSlideHoldU(fold ? foldedPath : seg.path2D, finalEndSensor, slideSpread)
          : undefined,
      finalZoneHoldSec:
        idx === segs.length - 1
          ? (seg.endTime - seg.startTime) * (seg.lastZoneRatio ?? 0.163)
          : undefined,
    }));

    // If two opposite-direction arc slides (SCL + SCR) launch simultaneously from the same star,
    // compare both (L,R) vs (R,L) assignments by total horizontal crossover instead of blindly hardcoding SCL->left!
    let forcedSlideHand = profile.handOverrides[sn.id];
    if (!forcedSlideHand) {
      const wk = `${Math.round(rawWait * 50)}_${sn.button}`;
      const siblings = slidesByWaitKey.get(wk) ?? [];
      if (siblings.length === 2) {
        const s0 = siblings[0].slideSegments![0];
        const s1 = siblings[1].slideSegments![0];
        if ((s0.shape === 'SCL' && s1.shape === 'SCR') || (s0.shape === 'SCR' && s1.shape === 'SCL')) {
          const m0 = samplePolyline2D(s0.path2D, 0.35);
          const m1 = samplePolyline2D(s1.path2D, 0.35);
          const e0 = s0.path2D[s0.path2D.length - 1];
          const e1 = s1.path2D[s1.path2D.length - 1];
          const cross0L1R = Math.max(0, m0.x - m1.x) * 1.5 + Math.max(0, e0.x - e1.x) * 0.6;
          const cross1L0R = Math.max(0, m1.x - m0.x) * 1.5 + Math.max(0, e1.x - e0.x) * 0.6;
          const s0IsLeft = cross0L1R <= cross1L0R;
          const isSn0 = siblings[0].id === sn.id;
          forcedSlideHand = isSn0 ? (s0IsLeft ? 'left' : 'right') : s0IsLeft ? 'right' : 'left';
        }
      }
    }

    const slideOtherX = computeConcurrentOtherX(execStart, execEnd, new Set([sn.id]));

    // Offset simultaneous centre crossings unless the hands exchange paths.
    if (!customWin && !fold && !exchange) {
      const centerMid = samplePolyline2D(firstPts, 0.5);
      const passesCenter = Math.hypot(centerMid.x, centerMid.y) < 0.60;
      if (passesCenter) {
        const collidesCenterSlide = rawTasks.some((rt) => {
          if (rt.kind !== 'slide' || !rt.slideTiming?.length) return false;
          if (Math.abs(rt.startTime - execStart) > 0.030) return false;
          const rtMid = samplePolyline2D(rt.slideTiming[0].path2D, 0.5);
          return Math.hypot(rtMid.x - centerMid.x, rtMid.y - centerMid.y) < 0.55;
        });
        if (collidesCenterSlide && execEnd + 0.042 <= rawEnd + 0.165) {
          const shift = 0.042;
          execStart += shift;
          execEnd += shift;
          for (const st of slideTiming) {
            st.startTime += shift;
            st.endTime += shift;
          }
        }
      }
    }

    rawTasks.push({
      id: `slide_${sn.id}`,
      kind: 'slide',
      technique: 'slide',
      handShape: slideSpread >= 0.065 ? 'wide_palm' : slideSpread <= 0.043 ? 'fingertip' : 'palm',
      noteIds: [sn.id],
      startTime: execStart,
      endTime: execEnd,
      nominalTime: rawEnd,
      minStartTime: customWin ? customWin[0] : rawWait - 0.028,
      maxStartTime: customWin ? customWin[0] : rawEnd + 0.16 - physMinDur,
      minDuration: customWin ? customWin[1] - customWin[0] : physMinDur,
      button: sn.button,
      start2D: firstPts[0],
      mid2D,
      end2D: fold ? firstPts[0] : lastPts[lastPts.length - 1],
      startSkinZ: profile.touchSkinZ,
      endSkinZ: profile.touchSkinZ,
      spreadRadius: slideSpread,
      slideTiming,
      foldedPair: fold,
      slideRawWait: rawWait,
      slideRawEnd: rawEnd,
      slidePathLenM: pathLenM,
      concurrentOtherX: slideOtherX,
      forcedHand: forcedSlideHand,
      linkedPrevSlideId: prevSlideConn.get(sn.id),
      linkedNextSlideId: nextSlideConn.get(sn.id),
      priority: customWin ? 7 : 4,
    });
  }

  // On a long arc crossing the cabinet, allow a change of hand near
  // the centreline if the receiving hand has time to meet the star.
  for (const task of rawTasks.slice()) {
    if (task.kind !== 'slide' || task.slideTiming?.length !== 1 ||
        task.endTime - task.startTime < 2 || task.forcedHand || task.linkedPrevSlideId ||
        task.linkedNextSlideId || task.start2D.x * task.end2D.x >= -0.1 ||
        task.minStartTime === task.maxStartTime) continue;
    const seg = task.slideTiming[0];
    const pts = seg.path2D;
    const mid = pts.findIndex(p => p.x * task.start2D.x <= 0);
    const fraction = mid / (pts.length - 1);
    if (fraction < 0.28 || fraction > 0.72 || pts.slice(mid).some(p => p.x * task.end2D.x < 0)) continue;
    const split = task.startTime + fraction * (task.endTime - task.startTime);
    const concurrent = rawTasks.filter(t => t !== task && t.startTime < task.endTime && t.endTime > task.startTime);
    if (!concurrent.length || concurrent.some(t => t.startTime < split + 0.24 && t.endTime > split - 0.24)) continue;
    const segments = chart.notes[task.noteIds[0] - 1].slideSegments!;
    const endSensor = `A${segments[segments.length - 1].endBtn}`;
    const tail = pts.slice(mid);
    const head = pts.slice(0, mid + 1);
    rawTasks.push({
      ...task, id: task.id + '_relay', startTime: split, slideRawWait: split,
      start2D: tail[0], mid2D: samplePolyline2D(tail, 0.5), minStartTime: split,
      minDuration: task.minDuration * (1 - fraction), slidePathLenM: task.slidePathLenM! * (1 - fraction),
      concurrentOtherX: computeConcurrentOtherX(split, task.endTime, new Set(task.noteIds)),
      slideTiming: [{ ...seg, path2D: tail, startTime: split,
        safeHoldU: computeSafeSlideHoldU(tail, endSensor, task.spreadRadius) }],
    });
    task.endTime = task.nominalTime = task.slideRawEnd = split;
    task.maxStartTime = split - task.minDuration * fraction;
    task.minDuration *= fraction;
    task.slidePathLenM = task.slidePathLenM! * fraction;
    task.end2D = head[mid];
    task.mid2D = samplePolyline2D(head, 0.5);
    task.concurrentOtherX = computeConcurrentOtherX(task.startTime, split, new Set(task.noteIds));
    task.slideTiming = [{ startTime: task.startTime, endTime: split, path2D: head }];
  }

  // Pure inner-screen mode: route ring taps/holds to inner A-zone unless marked as outer fallback.
  applyPureInnerScreenMode(rawTasks, profile);

  // Apply closed-loop feedback hints and precompute slide/sweep exit velocities
  for (const t of rawTasks) {
    if (hints?.shrinkSpreadNoteIds && t.noteIds.some((id) => hints.shrinkSpreadNoteIds!.has(id))) {
      const newSpread =
        t.kind === 'button_tap' || t.kind === 'button_hold'
          ? Math.min(t.spreadRadius, 0.035)
          : Math.min(t.spreadRadius, 0.032);
      t.spreadRadius = newSpread;
      t.handShape = 'fingertip';
      if (t.kind === 'slide' && t.slideTiming && t.slideTiming.length > 0) {
        const lastSeg = t.slideTiming[t.slideTiming.length - 1];
        const noteObj = chart.notes[t.noteIds[0] - 1];
        const endBtn = t.foldedPair ? t.button : noteObj?.slideSegments?.[noteObj.slideSegments.length - 1]?.endBtn ?? t.button;
        lastSeg.safeHoldU = computeSafeSlideHoldU(lastSeg.path2D, `A${endBtn}`, newSpread);
      }
    }
    if (
      hints?.relaxForcedHandNoteIds &&
      t.forcedHand &&
      t.noteIds.some((id) => hints.relaxForcedHandNoteIds!.has(id))
    ) {
      t.preferredHand = t.forcedHand;
      t.forcedHand = undefined;
    }
    if (hints?.forcedHandOverrides) {
      for (const id of t.noteIds) {
        const overrideSide = hints.forcedHandOverrides.get(id);
        if (overrideSide) {
          t.forcedHand = overrideSide;
          t.preferredHand = overrideSide;
          break;
        }
      }
    }
    if (
      hints?.holdProtectNoteIds &&
      (t.kind === 'button_hold' || t.kind === 'inner_hold' || t.kind === 'touch_hold') &&
      t.noteIds.some((id) => hints.holdProtectNoteIds!.has(id))
    ) {
      t.protectHold = true;
    }
    if (hints?.timingShifts && t.kind !== 'slide') {
      if (t.kind === 'sweep_arc' && t.pathTimes && t.pathTimes.length > 1) {
        if (t.noteIds.length === t.pathTimes.length) {
          let changed = false;
          for (let k = 0; k < t.noteIds.length; k++) {
            const sh = hints.timingShifts.get(t.noteIds[k]);
            if (sh !== undefined) {
              t.pathTimes[k] += Math.max(-0.015, Math.min(0.015, sh));
              changed = true;
            }
          }
          if (changed) {
            for (let k = 1; k < t.pathTimes.length; k++) {
              if (t.pathTimes[k] < t.pathTimes[k - 1] + 0.004) {
                t.pathTimes[k] = t.pathTimes[k - 1] + 0.004;
              }
            }
            t.startTime = t.pathTimes[0];
            t.endTime = Math.max(t.startTime + 0.012, t.pathTimes[t.pathTimes.length - 1] + 0.004);
            t.minStartTime = t.startTime;
            t.maxStartTime = t.startTime;
          }
        } else {
          let sum = 0;
          let cnt = 0;
          for (const id of t.noteIds) {
            const sh = hints.timingShifts.get(id);
            if (sh !== undefined) {
              sum += sh;
              cnt++;
            }
          }
          if (cnt > 0) {
            const cl = Math.max(-0.015, Math.min(0.015, sum / cnt));
            t.startTime += cl;
            t.endTime += cl;
            t.minStartTime += cl;
            t.maxStartTime += cl;
            t.pathTimes = t.pathTimes.map((pt) => pt + cl);
          }
        }
      } else {
        let sum = 0;
        let cnt = 0;
        for (const id of t.noteIds) {
          const sh = hints.timingShifts.get(id);
          if (sh !== undefined) {
            sum += sh;
            cnt++;
          }
        }
        if (cnt > 0) {
          const cl = Math.max(-0.015, Math.min(0.015, sum / cnt));
          t.startTime += cl;
          t.endTime += cl;
          t.minStartTime += cl;
          t.maxStartTime += cl;
        }
      }
    }

    if (t.kind === 'slide' && t.slideTiming && t.slideTiming.length > 0) {
      const lastSeg = t.slideTiming[t.slideTiming.length - 1];
      const p0 = samplePolyline2D(lastSeg.path2D, 0.84);
      const p1 = samplePolyline2D(lastSeg.path2D, 1.0);
      const segDur = Math.max(0.02, lastSeg.endTime - lastSeg.startTime);
      const dtTail = segDur * 0.16;
      let vx = (p1.x - p0.x) / dtTail;
      let vy = (p1.y - p0.y) / dtTail;
      const vMag = Math.hypot(vx, vy);
      if (vMag > 12) {
        vx = (vx / vMag) * 12;
        vy = (vy / vMag) * 12;
      }
      if (vMag > 0.05) t.exitVel2D = { x: vx, y: vy };
    } else if (t.kind === 'sweep_arc' && t.path2D && t.path2D.length >= 2) {
      const nP = t.path2D.length;
      const p0 = t.path2D[nP - 2];
      const p1 = t.path2D[nP - 1];
      const dtTail =
        t.pathTimes && t.pathTimes.length === nP
          ? Math.max(0.012, t.pathTimes[nP - 1] - t.pathTimes[nP - 2])
          : Math.max(0.015, (t.endTime - t.startTime) / Math.max(1, nP - 1));
      let vx = (p1.x - p0.x) / dtTail;
      let vy = (p1.y - p0.y) / dtTail;
      const vMag = Math.hypot(vx, vy);
      if (vMag > 12) {
        vx = (vx / vMag) * 12;
        vy = (vy / vMag) * 12;
      }
      if (vMag > 0.05) t.exitVel2D = { x: vx, y: vy };
    }
  }

  // Epsilon-safe sort (1e-4s): eliminates IEEE-754 same-beat Slide/Tap inversions (Schwarzschild, 宙天, raputa #676)!
  rawTasks.sort((a, b) =>
    Math.abs(a.startTime - b.startTime) > 1e-4 ? a.startTime - b.startTime : b.priority - a.priority
  );

  type Step = { indices: number[] };
  const steps: Step[] = [];
  let si = 0;
  while (si < rawTasks.length) {
    const tA = rawTasks[si];
    const tB = si + 1 < rawTasks.length ? rawTasks[si + 1] : null;
    // Never force a same-button launch Tap + Slide ("拍划") onto opposite hands!
    const sameBtnLaunchSlide =
      tB !== null &&
      tA.button === tB.button &&
      ((tA.kind === 'slide' && isRingClickKind(tB.kind)) ||
        (tB.kind === 'slide' && isRingClickKind(tA.kind)));
    if (
      tB !== null &&
      tB.startTime - tA.startTime <= 0.006 &&
      tA.priority >= 4 &&
      tB.priority >= 4 &&
      !sameBtnLaunchSlide &&
      !(tA.forcedHand && tA.forcedHand === tB.forcedHand)
    ) {
      steps.push({ indices: [si, si + 1] });
      si += 2;
    } else {
      steps.push({ indices: [si] });
      si++;
    }
  }

  // Read whole beats before scoring individual taps. A repeated A-B figure
  // or A-(A+B) figure has two stable lanes, even at beginner tempos.
  const beats = steps.map(step => step.indices.map(index => rawTasks[index]));
  const plain = (row: PlannedTask[]) => row.every(t => t.kind === 'button_tap' &&
    !t.forcedHand && !t.preferredHand && chart.notes[t.noteIds[0] - 1]?.kind === 'tap');
  for (let i = 0; i + 2 < beats.length; i++) {
    const first = beats[i];
    if (!plain(first) || !plain(beats[i + 1])) continue;
    const step = beats[i + 1][0].startTime - first[0].startTime;
    if (step < 0.115 || step > 0.60) continue;
    const keys = new Set([...first, ...beats[i + 1]].map(t => t.button));
    if (keys.size !== 2) continue;
    let end = i + 2;
    while (end < beats.length && plain(beats[end]) &&
      Math.abs(beats[end][0].startTime - beats[end - 1][0].startTime - step) < 0.018 &&
      beats[end].every(t => keys.has(t.button))) end++;
    const rows = beats.slice(i, end);
    const chords = rows.filter(row => row.length === 2).length;
    const alternate = step <= 0.32 && rows.length >= 4 && !chords &&
      rows.every((row, k) => !k || row[0].button !== rows[k - 1][0].button);
    if (!alternate && !(chords >= 2 && chords < rows.length)) continue;
    const [keyA, keyB] = keys;
    const a = buttonNormPos(keyA), b = buttonNormPos(keyB);
    // For a vertical pair the outside arm reaches the top key.
    const leftFirst = Math.abs(a.x - b.x) > 0.14 ? a.x < b.x : (a.x < 0) === (a.y > b.y);
    const leftKey = leftFirst ? keyA : keyB;
    for (const row of rows) {
      for (const tap of row) tap.preferredHand = tap.button === leftKey ? 'left' : 'right';
    }
    i = end - 1;
  }

  const BEAM_WIDTH = 20;
  const makeInitHand = (x: number): BeamHandState => ({
    freeTime: -10,
    pos2D: { x, y: 0 },
    lastButton: -1,
    prevButton2: -1,
    lastStart: -10,
    prevStart2: -10,
    lastEnd: -10,
    lastKind: 'none',
    lastNoteId: -1,
    lastProtectHold: false,
    consecutiveFast: 0,
    lastSlideRawWait: 0,
    lastSlideRawEnd: 0,
    lastSlideMinDur: 0,
  });

  let beam: BeamNode[] = [
    {
      cost: 0,
      left: makeInitHand(-0.75),
      right: makeInitHand(0.75),
      parent: null,
      stepIdx: -1,
      choices: [],
    },
  ];

  for (let stepIdx = 0; stepIdx < steps.length; stepIdx++) {
    const step = steps[stepIdx];
    const nextBeam: BeamNode[] = [];

    if (step.indices.length === 1) {
      const ti = step.indices[0];
      const task = rawTasks[ti];
      for (const node of beam) {
        const resL = evalAndAdvanceHand(node.left, node.right, 'left', task);
        if (resL.cost < 1e8) {
          nextBeam.push({
            cost: node.cost + resL.cost,
            left: resL.nextHs,
            right: node.right,
            parent: node,
            stepIdx,
            choices: [{ side: 'left', taskIdx: ti, start: resL.start, end: resL.end }],
          });
        }
        const resR = evalAndAdvanceHand(node.right, node.left, 'right', task);
        if (resR.cost < 1e8) {
          nextBeam.push({
            cost: node.cost + resR.cost,
            left: node.left,
            right: resR.nextHs,
            parent: node,
            stepIdx,
            choices: [{ side: 'right', taskIdx: ti, start: resR.start, end: resR.end }],
          });
        }
      }
    } else {
      const iA = step.indices[0];
      const iB = step.indices[1];
      const tA = rawTasks[iA];
      const tB = rawTasks[iB];
      for (const node of beam) {
        const rLA = evalAndAdvanceHand(node.left, node.right, 'left', tA);
        const rRB = evalAndAdvanceHand(node.right, rLA.nextHs, 'right', tB);
        if (rLA.cost < 1e8 && rRB.cost < 1e8) {
          const pairCross = pairCrossCost(node, tA, tB);
          nextBeam.push({
            cost: node.cost + rLA.cost + rRB.cost + pairCross,
            left: rLA.nextHs,
            right: rRB.nextHs,
            parent: node,
            stepIdx,
            choices: [
              { side: 'left', taskIdx: iA, start: rLA.start, end: rLA.end },
              { side: 'right', taskIdx: iB, start: rRB.start, end: rRB.end },
            ],
          });
        }
        const rRA = evalAndAdvanceHand(node.right, node.left, 'right', tA);
        const rLB = evalAndAdvanceHand(node.left, rRA.nextHs, 'left', tB);
        if (rRA.cost < 1e8 && rLB.cost < 1e8) {
          const pairCross = pairCrossCost(node, tB, tA);
          nextBeam.push({
            cost: node.cost + rRA.cost + rLB.cost + pairCross,
            left: rLB.nextHs,
            right: rRA.nextHs,
            parent: node,
            stepIdx,
            choices: [
              { side: 'right', taskIdx: iA, start: rRA.start, end: rRA.end },
              { side: 'left', taskIdx: iB, start: rLB.start, end: rLB.end },
            ],
          });
        }
      }
    }

    nextBeam.sort((a, b) => a.cost - b.cost);
    const pruned: BeamNode[] = [];
    const seenState = new Set<string>();
    for (const cand of nextBeam) {
      const key = `${cand.left.lastButton}_${cand.left.prevButton2}_${cand.right.lastButton}_${cand.right.prevButton2}_${Math.round(cand.left.freeTime * 40)}_${Math.round(cand.right.freeTime * 40)}`;
      if (seenState.has(key) && pruned.length >= 6) continue;
      seenState.add(key);
      pruned.push(cand);
      if (pruned.length >= BEAM_WIDTH) break;
    }
    beam = pruned.length > 0 ? pruned : nextBeam.slice(0, BEAM_WIDTH);
  }

  const best = beam[0];
  const allChoices: { side: HandSide; taskIdx: number; start: number; end: number }[] = [];
  let cur: BeamNode | null = best;
  while (cur && cur.parent) {
    for (let k = cur.choices.length - 1; k >= 0; k--) {
      allChoices.push(cur.choices[k]);
    }
    cur = cur.parent;
  }
  allChoices.reverse();

  const leftTasks: PlannedTask[] = [];
  const rightTasks: PlannedTask[] = [];

  for (const ch of allChoices) {
    const task = cloneTask(rawTasks[ch.taskIdx]);
    const arr = ch.side === 'left' ? leftTasks : rightTasks;

    if (arr.length > 0) {
      const prev = arr[arr.length - 1];
      const prevLocked = prev.kind === 'slide' && Math.abs(prev.maxStartTime - prev.minStartTime) < 0.001;
      const continuing = prev.kind === 'slide' && task.linkedPrevSlideId === prev.noteIds[0];
      const leaveMargin = Math.max(continuing ? 0.010 : 0.020, normToMetersDist(prev.end2D, task.start2D) / 5.4);
      if (prev.kind === 'slide' && !prevLocked && prev.endTime > ch.start - leaveMargin) {
        const rawWait = prev.slideRawWait!;
        const rawEnd = prev.slideRawEnd!;
        const targetEnd = Math.max(rawEnd - 0.145, ch.start - leaveMargin);
        const targetStart = Math.min(prev.startTime, Math.max(rawWait - 0.028, targetEnd - prev.minDuration));
        if (targetEnd > targetStart + 0.04) {
          remapSlideTiming(prev, targetStart, targetEnd);
        }
      } else if (
        (prev.kind === 'button_tap' || prev.kind === 'inner_tap' || prev.kind === 'touch_tap') &&
        prev.endTime > ch.start - 0.010
      ) {
        prev.endTime = Math.max(prev.startTime + 0.0095, ch.start - 0.010);
      }
    }

    if (task.kind === 'slide') {
      if (ch.start !== task.startTime || ch.end !== task.endTime) {
        remapSlideTiming(task, ch.start, ch.end);
      }
    } else if (task.kind === 'touch_tap') {
      task.startTime = ch.start;
      task.endTime = ch.end;
    }

    if (arr.length > 0 && task.kind === 'button_tap') {
      const prev = arr[arr.length - 1];
      if (prev.kind === 'button_tap' && task.startTime - prev.startTime <= 0.062) {
        const dBtn = ringButtonDelta(prev.button, task.button);
        const prev2 = arr.length >= 2 ? arr[arr.length - 2] : null;
        const prev2IsSameStream =
          prev2 && prev2.kind === 'button_tap' && prev.startTime - prev2.startTime <= 0.065;
        const prevDir = prev2IsSameStream ? ringButtonDelta(prev2!.button, prev.button) : 0;
        if (Math.abs(dBtn) === 1 && (prevDir === 0 || prevDir === dBtn)) {
          task.isSweepLink = true;
          prev.endTime = Math.min(prev.endTime, prev.startTime + 0.0095);
        }
      }
    }

    arr.push(task);
  }

  for (const arr of [leftTasks, rightTasks]) {
    arr.sort((a, b) =>
      Math.abs(a.startTime - b.startTime) > 1e-4 ? a.startTime - b.startTime : b.priority - a.priority
    );
    for (let k = 1; k < arr.length; k++) {
      const prev = arr[k - 1];
      const next = arr[k];
      if (prev.endTime > next.startTime - 0.008) {
        if (prev.kind === 'slide') {
          const rawEnd = prev.slideRawEnd ?? prev.endTime;
          const minSafeEnd = Math.max(prev.startTime + prev.minDuration * 0.85, rawEnd - 0.185);
          if (next.startTime - 0.014 >= minSafeEnd) {
            remapSlideTiming(prev, prev.startTime, next.startTime - 0.014);
          } else {
            // Defer slide cleanly past `next` with realistic flight time AND preserve rawEnd (never collapse a 600ms slide to 95ms!)
            const flightToPrev = Math.max(0.016, normToMetersDist(next.end2D, prev.start2D) / 5.8);
            let slotStart = next.endTime + flightToPrev;
            let nextBoundary = Infinity;
            for (let m = k + 1; m < arr.length; m++) {
              if (arr[m].startTime - slotStart >= prev.minDuration + 0.016) {
                nextBoundary = arr[m].startTime - 0.014;
                break;
              }
              const fDist = Math.max(0.016, normToMetersDist(arr[m].end2D, prev.start2D) / 5.8);
              if (arr[m].endTime + fDist > slotStart) slotStart = arr[m].endTime + fDist;
            }
            const desiredEnd = Math.max(slotStart + prev.minDuration, rawEnd);
            const slotEnd = Math.min(rawEnd + 0.175, Math.min(nextBoundary, desiredEnd));
            if (slotEnd > slotStart + 0.055 && slotEnd <= rawEnd + 0.19) {
              remapSlideTiming(prev, slotStart, slotEnd);
              arr.sort((a, b) =>
                Math.abs(a.startTime - b.startTime) > 1e-4 ? a.startTime - b.startTime : b.priority - a.priority
              );
              k = Math.max(0, k - 1);
              continue;
            } else {
              const clampedEnd = Math.max(prev.startTime + 0.045, next.startTime - 0.010);
              remapSlideTiming(prev, prev.startTime, clampedEnd);
            }
          }
        } else if (prev.kind === 'button_hold' || prev.kind === 'inner_hold' || prev.kind === 'touch_hold') {
          if (prev.protectHold && prev.endTime > next.startTime - 0.008) {
            const nextLimit = arr[k + 1] ? arr[k + 1].startTime - 0.008 : Infinity;
            const shiftLimit = Math.min(0.012, nextLimit - next.endTime);
            if (shiftLimit > 0.002 && next.kind !== 'button_hold' && next.kind !== 'inner_hold' && next.kind !== 'touch_hold') {
              const push = Math.min(shiftLimit, prev.endTime - (next.startTime - 0.008));
              if (push > 0.001) {
                if (next.kind === 'slide') {
                  remapSlideTiming(next, next.startTime + push, next.endTime + push);
                } else {
                  next.startTime += push;
                  next.endTime += push;
                }
              }
            }
          }
          prev.endTime = Math.max(prev.startTime + 0.015, next.startTime - 0.010);
        } else {
          prev.endTime = Math.max(prev.startTime + 0.009, next.startTime - 0.008);
        }
        // Hard invariant: NEVER invert prev.endTime < prev.startTime + 0.008 (eliminates negative-duration jumps!)
        if (prev.endTime > next.startTime - 0.004) {
          const minPrevEnd = prev.startTime + 0.008;
          if (next.startTime - 0.004 >= minPrevEnd) {
            prev.endTime = next.startTime - 0.004;
          } else {
            prev.endTime = minPrevEnd;
            next.startTime = Math.max(next.startTime, prev.endTime + 0.005);
            if (next.endTime < next.startTime + 0.008) {
              next.endTime = next.startTime + 0.008;
            }
          }
        }
      }
    }
  }

  // Select the contact radius only after hand assignment. Travel time is
  // measured between consecutive tasks of the same hand, never across hands.
  for (const tasks of [leftTasks, rightTasks]) {
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      if ((task.technique !== 'ring_sweep' && task.technique !== 'dual_sweep') || !task.path2D || !task.pathTimes) continue;
      // Pure inner-screen mode keeps sweeps on the inner A ring unless a fallback note needs outer buttons.
      const keepInner =
        task.noteIds.some((id) => hints?.innerSweepNoteIds?.has(id)) ||
        (profile.preferInnerScreen && !task.noteIds.some((id) => profile.pureInnerFallbackNoteIds?.has(id)));
      if (keepInner) {
        compensateInnerSweepTriggerTiming(task, chart, tasks[i + 1]);
        continue;
      }
      const prev = tasks[i - 1], next = tasks[i + 1];
      const speed = NAIWA_BODY.DEFAULT_MAX_HAND_SPEED;
      const scale = CABINET.BUTTON_RING_RADIUS / CABINET.SCREEN_RADIUS;
      const pts = task.path2D.map(p => {
        const r = Math.hypot(p.x, p.y);
        return { x: p.x * scale / r, y: p.y * scale / r };
      });
      const last = pts.length - 1;
      const times = task.pathTimes;
      // Check nominal spacing before accounting for the cap footprint.
      const beats = task.noteIds.map(id => chart.notes[id - 1].time);
      if (beats.some((time, k) => k && time - beats[k - 1] < pitch / speed)) continue;
      const enter = prev ? normToMetersDist(prev.end2D, pts[0]) / speed : 0;
      const leave = next ? normToMetersDist(pts[last], next.start2D) / speed : 0;
      const latest = next ? next.startTime - leave : Infinity;
      if (latest < task.endTime) continue;
      // A chord can launch the sweep. Its adjacent key is reached by
      // continuing the press, without lifting and striking a second time.
      const lead = task.technique === 'ring_sweep' && prev?.kind === 'button_tap' && beats.length > 1 &&
        task.startTime - prev.startTime <= slowSweepGap &&
        task.startTime - prev.startTime >= pitch / speed &&
        Math.abs(ringButtonDelta(prev.button, task.button)) === 1 &&
        ringButtonDelta(prev.button, task.button) === ringButtonDelta(task.button, chart.notes[task.noteIds[1] - 1].button);
      if (prev && prev.endTime + enter > task.startTime && !lead) continue;
      // The leading edge triggers before the centre of the palm. Keep
      // enough time for the following stroke and preserve hold releases.
      // For slower sweeps (>65ms/step), apply geometry-accurate cap lead compensation
      // and leave from the contact edge once the final key triggers so slow sweeps stay CP
      // without extending endTime into the next task.
      const maxBeatStep = beats.length >= 2
        ? Math.max(...beats.slice(1).map((t, k) => t - beats[k]))
        : 0;
      const isSlowOuterSweep = maxBeatStep > 0.065 && !lead;
      const hasHoldTail = times.length > beats.length;
      let adjusted: number[];
      if (isSlowOuterSweep) {
        const halfBtnAng = (18.5 * Math.PI) / 180;
        const gloveArcAng = Math.min(0.052, task.spreadRadius * 0.68) / CABINET.BUTTON_RING_RADIUS;
        const triggerFrac = Math.min(0.56, (halfBtnAng + gloveArcAng) / (Math.PI / 4));
        const leadAt = (k: number): number => {
          const stepDt = k > 0 ? beats[k] - beats[k - 1] : beats[1] - beats[0];
          const note = chart.notes[task.noteIds[k] - 1];
          const breakTrim = note?.isBreak ? 0.008 : 0;
          return Math.max(0, Math.min(0.065, stepDt * triggerFrac - breakTrim));
        };
        adjusted = times.map((time, k) => {
          if (k >= beats.length) return time;
          return time + leadAt(k);
        });
        for (let k = 1; k < adjusted.length; k++) {
          if (adjusted[k] < adjusted[k - 1] + 0.008) {
            adjusted[k] = adjusted[k - 1] + 0.008;
          }
        }
      } else {
        adjusted = times.map((time, k) => {
          if (!k || k >= beats.length) return time;
          return time + Math.min(0.020, (beats[k] - beats[k - 1]) * 0.34, latest - task.endTime);
        });
      }
      task.technique = task.technique === 'dual_sweep' ? 'dual_button_sweep' : 'button_sweep';
      const ratio = scale / Math.hypot(task.start2D.x, task.start2D.y);
      task.path2D = pts;
      task.pathTimes = adjusted;
      task.start2D = pts[0];
      task.mid2D = pts[Math.floor(pts.length / 2)];
      if (isSlowOuterSweep && !hasHoldTail) {
        const finalTriggerT = beats[beats.length - 1] + 0.006;
        task.endTime = Math.min(latest, Math.max(task.startTime + 0.02, finalTriggerT));
        const endPt = samplePathWithTimes(pts, adjusted, task.endTime);
        const endR = Math.hypot(endPt.x, endPt.y) || 1;
        task.end2D = { x: (endPt.x * scale) / endR, y: (endPt.y * scale) / endR };
      } else {
        task.end2D = pts[last];
        task.endTime += adjusted[last] - times[last];
      }
      task.startSkinZ = task.endSkinZ = -profile.pressDepth;
      if (lead) {
        task.startTime = Math.max(task.startTime, prev.endTime + pitch / speed);
        task.pathTimes[0] = task.startTime;
        task.isSweepLink = true;
      }
      task.minDuration = task.endTime - task.startTime;
      if (task.exitVel2D) {
        task.exitVel2D = { x: task.exitVel2D.x * ratio, y: task.exitVel2D.y * ratio };
      }
    }
  }

  // Same-button inner jacks must split across hands: one hand on the inner A
  // zone, the other on the outer button, never both hands on the same A zone.
  applyPureInnerJackLayering(leftTasks, rightTasks, profile);

  // Tag realized independent slide chain vs relay outcomes
  const slideHandByNote = new Map<number, HandSide>();
  for (const [side, arr] of [
    ['left' as HandSide, leftTasks] as const,
    ['right' as HandSide, rightTasks] as const,
  ]) {
    for (const t of arr) {
      if (t.kind === 'slide') {
        for (const nid of t.noteIds) slideHandByNote.set(nid, side);
      }
    }
  }
  for (const [side, arr] of [
    ['left' as HandSide, leftTasks] as const,
    ['right' as HandSide, rightTasks] as const,
  ]) {
    for (let k = 0; k < arr.length; k++) {
      const t = arr[k];
      if (t.kind !== 'slide' || t.linkedPrevSlideId === undefined) continue;
      const prev = k > 0 ? arr[k - 1] : null;
      if (
        prev &&
        prev.kind === 'slide' &&
        prev.noteIds.includes(t.linkedPrevSlideId) &&
        t.startTime - prev.endTime <= 0.035
      ) {
        t.technique = 'slide_chain';
      } else if (
        slideHandByNote.has(t.linkedPrevSlideId) &&
        slideHandByNote.get(t.linkedPrevSlideId) !== side
      ) {
        t.technique = 'slide_relay';
      }
    }
  }

  // Mark idle hand retreat (HandPreparation) so an idle resting hand yields when the other hand crosses near its spot!
  for (const [arr, otherArr] of [
    [leftTasks, rightTasks] as const,
    [rightTasks, leftTasks] as const,
  ]) {
    for (let k = 0; k + 1 < arr.length; k++) {
      const prev = arr[k];
      const next = arr[k + 1];
      const gap = next.startTime - prev.endTime;
      if (gap >= 0.22 && gap <= 1.25 && normToMetersDist(prev.end2D, next.start2D) < 0.06) {
        const collidesOther = otherArr.some(
          (ot) =>
            ot.endTime >= prev.endTime + 0.02 &&
            ot.startTime <= next.startTime - 0.02 &&
            Math.min(
              normToMetersDist(prev.end2D, ot.start2D),
              normToMetersDist(prev.end2D, ot.mid2D),
              normToMetersDist(prev.end2D, ot.end2D)
            ) < 0.13
        );
        if (collidesOther) {
          prev.retreatAfter = true;
        }
      }
    }
  }

  // Same-button opposing tangent offset when both hands press/alternate the exact same outer button within 135ms
  for (const lt of leftTasks) {
    if (lt.kind !== 'button_tap' && lt.kind !== 'button_hold') continue;
    for (const rt of rightTasks) {
      if (rt.kind !== 'button_tap' && rt.kind !== 'button_hold') continue;
      if (rt.button !== lt.button) continue;
      if (rt.startTime <= lt.endTime + 0.135 && lt.startTime <= rt.endTime + 0.135) {
        // Offset Left slightly CCW (-0.088 rad) and Right slightly CW (+0.088 rad) on the wide outer button cap!
        const sign = lt.button >= 2 && lt.button <= 5 ? 1 : -1;
        lt.tangentOffsetRad = sign * 0.088;
        rt.tangentOffsetRad = -sign * 0.088;
      }
    }
  }

  // Preview the opposite hand along the actual slide rather than its
  // endpoint. Yield only with the unoccupied hand, within its travel budget.
  const hands: HandTimeline[] = [{ side: 'left', tasks: leftTasks }, { side: 'right', tasks: rightTasks }];
  for (const hand of hands) {
    const other = hands[hand === hands[0] ? 1 : 0];
    const sign = hand.side === 'left' ? -1 : 1;
    for (let k = 1; k < hand.tasks.length; k++) {
      const prev = hand.tasks[k - 1], next = hand.tasks[k];
      const gap = next.startTime - prev.endTime;
      if (gap < 0.15 || gap > 0.9 || prev.retreatAfter) continue;
      const spare = 2.8 * gap - normToMetersDist(prev.end2D, next.start2D);
      if (spare <= 0) continue;
      const mid = prev.endTime + gap / 2;
      const active = evaluateHandTarget(other, mid, profile);
      if (!active.pressing) continue;
      const own = evaluateHandTarget(hand, mid, profile);
      const separation = sign * (own.pos.x - active.pos.x);
      if (separation < 0) prev.clearanceX = sign * Math.min(0.09 - separation, spare * 0.28, 0.20);
    }
  }

  // Authentic early-progress coupling: while a slide waits, ANY other hand touching its live
  // judgement zones advances/skips its queue. Guard all tasks against stealing waiting slides.
  applySlideEarlyProgressGuard(chart, leftTasks, rightTasks);

  let maxPlannedSpeed = 0;
  for (const arr of [leftTasks, rightTasks]) {
    for (let k = 1; k < arr.length; k++) {
      const prev = arr[k - 1];
      const cur = arr[k];
      const dt = Math.max(0.012, cur.startTime - prev.endTime);
      const dist = normToMetersDist(prev.end2D, cur.start2D);
      const spd = dist / dt;
      if (spd > maxPlannedSpeed) maxPlannedSpeed = spd;
    }
  }

  return {
    left: { side: 'left', tasks: leftTasks },
    right: { side: 'right', tasks: rightTasks },
    stats: {
      totalTasks: rawTasks.length,
      leftTasks: leftTasks.length,
      rightTasks: rightTasks.length,
      dualChords: dualChordCount,
      innerLayerTaps: innerLayerCount,
      arcRibbons: arcRibbonCount,
      maxPlannedSpeed,
    },
  };
}

export interface EvaluateHandOptions {}

export function evaluateHandTarget(
  timeline: HandTimeline,
  now: number,
  profile: SongMotionProfile,
  options?: EvaluateHandOptions
): HandPoseTarget {
  const tasks = timeline.tasks;
  const restX = timeline.side === 'left' ? -0.22 : 0.22;
  const restSkinZ = 0.095;
  const skinOff = NAIWA_BODY.PALM_SKIN_OFFSET;
  const restWorld = panelLocalToWorld(restX, -0.04, restSkinZ + skinOff);

  if (tasks.length === 0) {
    return { pos: restWorld, spreadRadius: 0.040, pressing: false };
  }

  let lo = 0;
  let hi = tasks.length - 1;
  let nextIdx = tasks.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tasks[mid].endTime >= now) {
      nextIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  const taskPosWorld = (task: PlannedTask, pt2D: Vec2, skinZ: number): Vec3 => {
    if (task.kind === 'button_tap' || task.kind === 'button_hold') {
      const ang = buttonAngleRad(task.button) + (task.tangentOffsetRad ?? 0);
      return panelLocalToWorld(
        Math.sin(ang) * CABINET.BUTTON_RING_RADIUS,
        Math.cos(ang) * CABINET.BUTTON_RING_RADIUS,
        skinZ + skinOff
      );
    }
    return screenNormToWorld(pt2D, skinZ + skinOff);
  };

  if (nextIdx < tasks.length && now >= tasks[nextIdx].startTime) {
    const task = tasks[nextIdx];
    const dur = Math.max(0.005, task.endTime - task.startTime);
    const u = Math.max(0, Math.min(1, (now - task.startTime) / dur));

    if (task.kind === 'button_tap' || task.kind === 'button_hold') {
      return {
        pos: taskPosWorld(task, task.start2D, -profile.pressDepth),
        spreadRadius: task.spreadRadius,
        pressing: true,
        targetNoteId: task.noteIds[0],
        technique: task.technique,
        handShape: task.handShape,
      };
    }

    if (
      task.kind === 'inner_tap' ||
      task.kind === 'inner_hold' ||
      task.kind === 'dual_chord' ||
      task.kind === 'touch_tap' ||
      task.kind === 'touch_hold'
    ) {
      return {
        pos: taskPosWorld(task, task.start2D, profile.touchSkinZ),
        spreadRadius: task.spreadRadius,
        pressing: true,
        targetNoteId: task.noteIds[0],
        technique: task.technique,
        handShape: task.handShape,
      };
    }

    if (task.kind === 'sweep_arc' && task.path2D) {
      const pt =
        task.pathTimes && task.pathTimes.length === task.path2D.length
          ? samplePathWithTimes(task.path2D, task.pathTimes, now)
          : samplePolyline2D(task.path2D, u);
      if (task.startSkinZ < 0) {
        const angle = Math.atan2(pt.x, pt.y);
        return {
          pos: panelLocalToWorld(Math.sin(angle) * CABINET.BUTTON_RING_RADIUS,
            Math.cos(angle) * CABINET.BUTTON_RING_RADIUS, task.startSkinZ + skinOff),
          pressing: true, spreadRadius: task.spreadRadius, targetNoteId: task.noteIds[0],
          technique: task.technique, handShape: task.handShape,
        };
      }
      return {
        pos: screenNormToWorld(pt, profile.touchSkinZ + skinOff),
        spreadRadius: task.spreadRadius,
        pressing: true,
        targetNoteId: task.noteIds[0],
        technique: task.technique,
        handShape: task.handShape,
      };
    }

    if (task.kind === 'slide' && task.slideTiming) {
      let activeSegIdx = task.slideTiming.length - 1;
      for (let si = 0; si < task.slideTiming.length; si++) {
        if (now <= task.slideTiming[si].endTime) {
          activeSegIdx = si;
          break;
        }
      }
      const activeSeg = task.slideTiming[activeSegIdx];
      const segDur = Math.max(0.005, activeSeg.endTime - activeSeg.startTime);
      let su = Math.max(0, Math.min(1, (now - activeSeg.startTime) / segDur));
      // Follow the star at chart speed unless the finger would enter the
      // destination too early. Ease into the final sensor without stopping.
      if (activeSegIdx === task.slideTiming.length - 1 && activeSeg.safeHoldU !== undefined) {
        const end = task.slideRawEnd ?? activeSeg.endTime;
        const finalZoneHold = activeSeg.finalZoneHoldSec ?? 0.163 * segDur;
        const gate = Math.min(0.96, (end - finalZoneHold - activeSeg.startTime) / segDur);
        const safe = activeSeg.safeHoldU;
        if (gate > safe) {
          const entrySpeed = safe / gate;
          if (su <= gate) {
            su *= entrySpeed;
          } else {
            const t = (su - gate) / (1 - gate);
            su = safe + (1 - gate) * entrySpeed * t + (1 - entrySpeed) * t * t;
          }
        }
      }
      const pt = samplePolyline2D(activeSeg.path2D, su);
      // With mirrored V slides both starting pads are also destinations.
      // Lift across the A/B seam on the inward stroke to avoid holding the
      // opposite final sensor while both B sensors are already active.
      const lift = task.foldedPair && su < 0.5
        ? 0.018 * smoothCurve(1 - Math.abs(Math.hypot(pt.x, pt.y) - 0.58) / 0.18)
        : 0;
      return {
        pos: screenNormToWorld(pt, profile.touchSkinZ + skinOff + lift),
        spreadRadius: task.spreadRadius,
        pressing: true,
        targetNoteId: task.noteIds[0],
        technique: task.technique,
        handShape: task.handShape,
      };
    }
  }

  const computeTimedTransitZ = (
    prevZ: number,
    nextZ: number,
    hoverZ: number,
    tSincePrev: number,
    gapSec: number,
    nextIsTouch: boolean
  ): number => {
    const safeGap = Math.max(1e-4, gapSec);
    const liftDur = Math.min(0.022, safeGap * 0.36);
    const strikeDur = Math.min(nextIsTouch ? 0.009 : 0.015, safeGap * 0.40);
    const tUntilNext = safeGap - tSincePrev;

    if (tSincePrev < liftDur) {
      const w = smoothCurve(tSincePrev / Math.max(0.001, liftDur), 0.4);
      return prevZ + (hoverZ - prevZ) * w;
    }
    if (tUntilNext < strikeDur) {
      const w = smoothCurve(1 - tUntilNext / Math.max(0.001, strikeDur), 0.4);
      return hoverZ + (nextZ - hoverZ) * w;
    }
    return hoverZ;
  };

  if (nextIdx === 0) {
    const first = tasks[0];
    const lead = first.startTime - now;
    if (lead > 0.55) {
      return { pos: restWorld, spreadRadius: 0.040, pressing: false };
    }
    const xyU = smoothCurve(Math.min(1, (0.55 - lead) / 0.48), 0.35);
    const zVal = computeTimedTransitZ(
      restSkinZ,
      first.startSkinZ,
      Math.max(profile.hoverZ, 0.032),
      0.55 - lead,
      0.55,
      first.startSkinZ > 0
    );
    const fromP = panelLocalToWorld(restX, -0.04, zVal + skinOff);
    const targetP = taskPosWorld(first, first.start2D, zVal);
    return {
      pos: {
        x: fromP.x + (targetP.x - fromP.x) * xyU,
        y: fromP.y + (targetP.y - fromP.y) * xyU,
        z: fromP.z + (targetP.z - fromP.z) * xyU,
      },
      spreadRadius: 0.040 + (first.spreadRadius - 0.040) * xyU,
      pressing: false,
      technique: first.technique,
      handShape: first.handShape,
    };
  }

  if (nextIdx >= tasks.length) {
    const last = tasks[tasks.length - 1];
    const after = Math.max(0, now - last.endTime);

    // Release the final cap before crossing the glass on the way home.
    // The other hand may still have a repeat due on this same lane.
    const u = smoothCurve((after - 0.025) / 0.625, 0.32);
    const depth = last.endSkinZ + (restSkinZ - last.endSkinZ) * smoothCurve(after / 0.09, 0.32);
    const fromP = taskPosWorld(last, last.end2D, depth);
    return {
      pos: {
        x: fromP.x + (restWorld.x - fromP.x) * u,
        y: fromP.y + (restWorld.y - fromP.y) * u,
        z: fromP.z + (restWorld.z - fromP.z) * u,
      },
      spreadRadius: last.spreadRadius + (0.040 - last.spreadRadius) * u,
      pressing: false,
    };
  }

  const prev = tasks[nextIdx - 1];
  const next = tasks[nextIdx];
  const gap = Math.max(1e-4, next.startTime - prev.endTime);

  // Seamless continuous slide chain handoff: keep palm on screen glass across linked end/start point!
  if (
    prev.kind === 'slide' &&
    next.kind === 'slide' &&
    ((prev.linkedNextSlideId !== undefined && next.noteIds.includes(prev.linkedNextSlideId)) ||
      (prev.noteIds[0] === next.noteIds[0] && normToMetersDist(prev.end2D, next.start2D) < 0.005)) &&
    gap <= 0.045
  ) {
    const tSincePrev = Math.max(0, Math.min(gap, now - prev.endTime));
    const u = tSincePrev / gap;
    const pt = {
      x: prev.end2D.x + (next.start2D.x - prev.end2D.x) * u,
      y: prev.end2D.y + (next.start2D.y - prev.end2D.y) * u,
    };
    return {
      pos: screenNormToWorld(pt, profile.touchSkinZ + skinOff),
      spreadRadius: next.spreadRadius,
      pressing: true,
      targetNoteId: next.noteIds[0],
      technique: next.technique,
      handShape: next.handShape,
    };
  }

  const repeat = prev.kind === 'button_tap' && next.kind === 'button_tap' && prev.button === next.button;
  if (gap > 0.90 && !(repeat && gap < 1.25 && !prev.retreatAfter)) {
    const sincePrev = now - prev.endTime;
    const untilNext = next.startTime - now;
    if (sincePrev < 0.34) {
      // Lift off panel vertically first (>18mm) before drifting inward toward rest so we never graze inner A-zones!
      const zU = smoothCurve(Math.min(1, sincePrev / 0.065), 0.30);
      const xyU = smoothCurve(Math.max(0, Math.min(1, (sincePrev - 0.020) / 0.32)), 0.32);
      const skinZRet = prev.endSkinZ + (restSkinZ - prev.endSkinZ) * zU;
      const fromP = taskPosWorld(prev, prev.end2D, skinZRet);
      const toP = panelLocalToWorld(restX, -0.04, skinZRet + skinOff);
      return {
        pos: {
          x: fromP.x + (toP.x - fromP.x) * xyU,
          y: fromP.y + (toP.y - fromP.y) * xyU,
          z: fromP.z + (toP.z - fromP.z) * xyU,
        },
        spreadRadius: prev.spreadRadius + (0.040 - prev.spreadRadius) * xyU,
        pressing: false,
      };
    }
    if (untilNext > 0.42) {
      return { pos: restWorld, spreadRadius: 0.040, pressing: false };
    }
    const xyU = smoothCurve(Math.min(1, (0.42 - untilNext) / 0.35), 0.35);
    let zVal = computeTimedTransitZ(
      restSkinZ,
      next.startSkinZ,
      Math.max(profile.hoverZ, 0.032),
      0.42 - untilNext,
      0.42,
      next.startSkinZ > 0
    );
    if ((next.kind === 'button_tap' || next.kind === 'button_hold') && xyU < 0.92) {
      zVal = Math.max(zVal, 0.016);
    }
    const fromP = panelLocalToWorld(restX, -0.04, zVal + skinOff);
    const toP = taskPosWorld(next, next.start2D, zVal);
    return {
      pos: {
        x: fromP.x + (toP.x - fromP.x) * xyU,
        y: fromP.y + (toP.y - fromP.y) * xyU,
        z: fromP.z + (toP.z - fromP.z) * xyU,
      },
      spreadRadius: 0.040 + (next.spreadRadius - 0.040) * xyU,
      pressing: false,
      technique: next.technique,
      handShape: next.handShape,
    };
  }

  // Idle hand retreat when staying stationary at prev.end2D while the other hand crosses near it
  if (prev.retreatAfter && gap >= 0.22 && gap <= 0.90) {
    const sincePrev = now - prev.endTime;
    const untilNext = next.startTime - now;
    const retreatDur = Math.min(0.32, gap * 0.48);
    const approachDur = Math.min(0.36, gap * 0.48);
    if (sincePrev < retreatDur) {
      const zU = smoothCurve(Math.min(1, sincePrev / Math.min(0.055, retreatDur * 0.45)), 0.30);
      const xyU = smoothCurve(sincePrev / retreatDur, 0.30);
      const skinZRet = prev.endSkinZ + (restSkinZ - prev.endSkinZ) * zU;
      const fromP = taskPosWorld(prev, prev.end2D, skinZRet);
      const toP = panelLocalToWorld(restX, -0.04, skinZRet + skinOff);
      return {
        pos: {
          x: fromP.x + (toP.x - fromP.x) * xyU,
          y: fromP.y + (toP.y - fromP.y) * xyU,
          z: fromP.z + (toP.z - fromP.z) * xyU,
        },
        spreadRadius: prev.spreadRadius + (0.040 - prev.spreadRadius) * xyU,
        pressing: false,
      };
    }
    if (untilNext > approachDur) {
      return { pos: restWorld, spreadRadius: 0.040, pressing: false };
    }
    const xyU = smoothCurve(1 - untilNext / approachDur, 0.32);
    let zVal = computeTimedTransitZ(
      restSkinZ,
      next.startSkinZ,
      Math.max(profile.hoverZ, 0.032),
      approachDur - untilNext,
      approachDur,
      next.startSkinZ > 0
    );
    if ((next.kind === 'button_tap' || next.kind === 'button_hold') && xyU < 0.92) {
      zVal = Math.max(zVal, 0.016);
    }
    const fromP = panelLocalToWorld(restX, -0.04, zVal + skinOff);
    const toP = taskPosWorld(next, next.start2D, zVal);
    return {
      pos: {
        x: fromP.x + (toP.x - fromP.x) * xyU,
        y: fromP.y + (toP.y - fromP.y) * xyU,
        z: fromP.z + (toP.z - fromP.z) * xyU,
      },
      spreadRadius: 0.040 + (next.spreadRadius - 0.040) * xyU,
      pressing: false,
      targetNoteId: next.noteIds[0],
      technique: next.technique,
      handShape: next.handShape,
    };
  }

  const tSincePrev = Math.max(0, Math.min(gap, now - prev.endTime));
  const u = tSincePrev / gap;
  const accelFrac = gap < 0.08 ? 0.16 : gap < 0.18 ? 0.22 : 0.32;
  const s = smoothCurve(u, accelFrac);

  // A split run can be assigned back to the same hand. Follow the cap
  // arc straight through the join rather than lifting between its parts.
  if ((prev.technique === 'button_sweep' || next.isSweepLink) && next.technique === 'button_sweep' &&
      gap <= 0.13 && next.path2D && next.path2D.length > 1) {
    const angle = (p: Vec2) => Math.atan2(p.x, p.y);
    const start = angle(prev.end2D);
    const turn = (a: Vec2, b: Vec2) => Math.sin(angle(b) - angle(a));
    const delta = turn(prev.end2D, next.start2D);
    if (Math.abs(Math.abs(delta) - Math.SQRT1_2) < 1e-4 &&
        Math.cos(angle(next.start2D) - start) > 0 &&
        (next.isSweepLink || (prev.path2D && prev.path2D.length > 1 && delta * turn(prev.start2D, prev.path2D[1]) > 0)) &&
        delta * turn(next.start2D, next.path2D[1]) > 0) {
      const theta = start + (prev.tangentOffsetRad ?? 0) * (1 - u) + Math.sign(delta) * Math.PI / 4 * u;
      return {
        pos: panelLocalToWorld(Math.sin(theta) * CABINET.BUTTON_RING_RADIUS,
          Math.cos(theta) * CABINET.BUTTON_RING_RADIUS, skinOff - profile.pressDepth),
        spreadRadius: prev.spreadRadius + (next.spreadRadius - prev.spreadRadius) * u,
        pressing: true, technique: next.technique, handShape: next.handShape,
        targetNoteId: next.noteIds[0],
      };
    }
  }

  if (
    prev.kind === 'button_tap' &&
    next.kind === 'button_tap' &&
    next.isSweepLink &&
    gap <= 0.060
  ) {
    const a0 = buttonAngleRad(prev.button) + (prev.tangentOffsetRad ?? 0);
    const a1 = buttonAngleRad(next.button) + (next.tangentOffsetRad ?? 0);
    let da = a1 - a0;
    while (da > Math.PI) da -= 2 * Math.PI;
    while (da < -Math.PI) da += 2 * Math.PI;
    const ang = a0 + da * s;
    const skinZ = computeTimedTransitZ(prev.endSkinZ, next.startSkinZ, 0.002, tSincePrev, gap, false);
    const sweepR = CABINET.BUTTON_RING_RADIUS - 0.018 * Math.sin(Math.PI * u);
    return {
      pos: panelLocalToWorld(
        Math.sin(ang) * sweepR,
        Math.cos(ang) * sweepR,
        skinZ + skinOff
      ),
      spreadRadius: 0.036,
      pressing: false,
      targetNoteId: next.noteIds[0],
      technique: next.technique,
      handShape: next.handShape,
    };
  }

  const isSamePos = normToMetersDist(prev.end2D, next.start2D) < 0.045;
  const cruiseHoverZ = isSamePos
    ? Math.max(profile.fastHoverZ, Math.min(0.055, 0.016 + 0.054 * gap))
    : Math.min(0.052, Math.max(0.022, Math.min(profile.hoverZ, gap * 0.28)));

  let skinZ = computeTimedTransitZ(
    prev.endSkinZ,
    next.startSkinZ,
    cruiseHoverZ,
    tSincePrev,
    gap,
    next.startSkinZ > 0
  );

  // If leaving an outer button to enter inner screen, clear the 10mm glass threshold vertically BEFORE moving inward
  // so fingers never accidentally graze the adjacent inner A-zone on lift-off!
  const leavingOuterToInner = prev.endSkinZ < 0 && next.startSkinZ > 0 && gap > 0.018;
  const xyStartFrac = leavingOuterToInner ? Math.min(0.32, 0.009 / gap) : 0;
  const xyArriveRatio = gap > 0.04 ? Math.max(0.75, 1 - 0.010 / gap) : 1.0;
  const xyNorm =
    xyArriveRatio > xyStartFrac
      ? Math.max(0, Math.min(1, (u - xyStartFrac) / (xyArriveRatio - xyStartFrac)))
      : u;
  const sXY = smoothCurve(xyNorm, accelFrac);

  // Symmetric outer-button descent guard: ONLY during the descent phase (u > 0.5) when targeting an outer button,
  // keep skinZ >= 15mm until the hand reaches the outer button ring (r >= SCREEN_RADIUS + 0.015), preventing inner A-zone double-hits
  // while preserving 0mm continuity at u = 0 lift-off!
  if ((next.kind === 'button_tap' || next.kind === 'button_hold') && gap > 0.018 && u > 0.50) {
    const prevR = prev.kind === 'button_tap' || prev.kind === 'button_hold'
      ? CABINET.BUTTON_RING_RADIUS
      : Math.hypot(prev.end2D.x, prev.end2D.y) * CABINET.SCREEN_RADIUS;
    const prevAng =
      prev.kind === 'button_tap' || prev.kind === 'button_hold'
        ? buttonAngleRad(prev.button) + (prev.tangentOffsetRad ?? 0)
        : Math.atan2(prev.end2D.x, prev.end2D.y);
    const nextAng = buttonAngleRad(next.button) + (next.tangentOffsetRad ?? 0);
    const lx0 = Math.sin(prevAng) * prevR;
    const ly0 = Math.cos(prevAng) * prevR;
    const lx1 = Math.sin(nextAng) * CABINET.BUTTON_RING_RADIUS;
    const ly1 = Math.cos(nextAng) * CABINET.BUTTON_RING_RADIUS;
    const curR = Math.hypot(lx0 + (lx1 - lx0) * sXY, ly0 + (ly1 - ly0) * sXY);
    if (curR < CABINET.SCREEN_RADIUS + 0.015) {
      skinZ = Math.max(skinZ, 0.015);
    }
  }

  const fromW = taskPosWorld(prev, prev.end2D, skinZ);
  const toW = taskPosWorld(next, next.start2D, skinZ);
  let outX = fromW.x + (toW.x - fromW.x) * sXY;
  let outY = fromW.y + (toW.y - fromW.y) * sXY;
  let outZ = fromW.z + (toW.z - fromW.z) * sXY;

  // Let the elbow draw the hand back toward its own side between strokes.
  // Short streams stay direct. The arc vanishes with zero slope at contact.
  if (gap > 0.15 && !isSamePos) {
    const slack = gap - normToMetersDist(prev.end2D, next.start2D) / 3.5;
    const ease = smoothCurve(Math.min(1, Math.max(0, (slack - 0.06) / 0.52)), 0.4);
    const arc = Math.sin(Math.PI * xyNorm) ** 2 * ease;
    const rest = panelLocalToWorld(restX, -0.04, skinZ + skinOff);
    outX += (rest.x - outX) * arc * 0.42;
    outY += (rest.y - outY) * arc * 0.42;
    outZ += (rest.z - outZ) * arc * 0.42;
    const lift = 0.028 * arc;
    outY += lift * Math.sin(CABINET.PANEL_TILT_RAD);
    outZ += lift * Math.cos(CABINET.PANEL_TILT_RAD);
  }

  if (prev.clearanceX) outX += prev.clearanceX * Math.sin(Math.PI * xyNorm) ** 2;

  // SlideFinish / HandPreparation: carry tangential exit momentum along Hermite u*(1-u)^2 during moderate gaps
  if (gap >= 0.14 && gap <= 0.90 && prev.exitVel2D) {
    const baseDistM = normToMetersDist(prev.end2D, next.start2D);
    if (baseDistM / gap < 3.5) {
      const effDur = Math.min(gap, 0.24);
      if (tSincePrev > 0 && tSincePrev < effDur) {
        const vMag = Math.hypot(prev.exitVel2D.x, prev.exitVel2D.y);
        if (vMag > 0.05) {
          const maxRawNorm = vMag * effDur * (4 / 27);
          const carryScale = Math.min(1, 0.045 / (maxRawNorm + 1e-6));
          const w = tSincePrev * Math.pow(1 - tSincePrev / effDur, 2) * carryScale;
          const off2D = { x: prev.exitVel2D.x * w, y: prev.exitVel2D.y * w };
          const baseOffW = panelLocalToWorld(0, 0, 0);
          const deltaW = panelLocalToWorld(
            off2D.x * CABINET.SCREEN_RADIUS,
            off2D.y * CABINET.SCREEN_RADIUS,
            0
          );
          outX += deltaW.x - baseOffW.x;
          outY += deltaW.y - baseOffW.y;
          outZ += deltaW.z - baseOffW.z;
        }
      }
    }
  }

  return {
    pos: { x: outX, y: outY, z: outZ },
    spreadRadius: prev.spreadRadius + (next.spreadRadius - prev.spreadRadius) * sXY,
    pressing: false,
    targetNoteId: next.noteIds[0],
    technique: next.technique,
    handShape: next.handShape,
  };
}
