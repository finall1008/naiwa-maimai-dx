import { DEFAULT_PERTURBATION, NaiwaBiomechanics } from './biomechanics';
import { buttonWorldPos, sensorWorldPos, worldToPanelLocal } from './cabinetGeometry';
import {
  buildChoreography,
  evaluateHandTarget,
  type ChoreographyHints,
  type ChoreographyPlan,
  type HandTimeline,
  type PlannedTask,
} from './choreographer';
import { CabinetHardwareSensors } from './hardwareSensors';
import { MaimaiJudgeEngine } from './judgeEngine';
import {
  PlayabilityTelemetryTracker,
  auditPlayability,
  type PlayabilityTelemetry,
} from './playabilityAudit';
import { measureSlideConnections } from './slideConnections';
import { ArmOcclusionTracker, auditVisualReadability } from './visualAudit';
import type { SongMotionProfile } from '../songProfiles/xaleid_remaster';
import type {
  ArmOcclusionEvent,
  DiagnosticIssue,
  HandSide,
  IssueReason,
  JudgeEvent,
  JudgementGrade,
  ParsedChart,
  PerturbationConfig,
  PlanDiagnostics,
  Vec3,
} from './types';

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function findTaskAtTime(tl: HandTimeline, now: number, toleranceSec = 0.03): PlannedTask | undefined {
  let best: PlannedTask | undefined;
  let bestMargin = Infinity;
  for (const t of tl.tasks) {
    if (t.endTime < now - toleranceSec) continue;
    if (t.startTime > now + toleranceSec) break;
    if (now >= t.startTime && now <= t.endTime) {
      return t;
    }
    const margin = Math.min(Math.abs(now - t.startTime), Math.abs(now - t.endTime));
    if (margin < bestMargin) {
      bestMargin = margin;
      best = t;
    }
  }
  return best;
}

function findOwnerTask(
  plan: ChoreographyPlan,
  noteId: number
): { side: HandSide; timeline: HandTimeline; idx: number; task: PlannedTask } | undefined {
  for (const tl of [plan.left, plan.right]) {
    for (let i = 0; i < tl.tasks.length; i++) {
      if (tl.tasks[i].noteIds.includes(noteId)) {
        return { side: tl.side, timeline: tl, idx: i, task: tl.tasks[i] };
      }
    }
  }
  return undefined;
}

function computeHygiene(plan: ChoreographyPlan, profile: SongMotionProfile) {
  let overlaps = 0;
  let boundaryJumps = 0;
  let maxJumpMm = 0;
  for (const tl of [plan.left, plan.right]) {
    for (let i = 1; i < tl.tasks.length; i++) {
      if (tl.tasks[i - 1].endTime > tl.tasks[i].startTime + 1e-6) overlaps++;
    }
    for (const t of tl.tasks) {
      for (const edge of [t.startTime, t.endTime]) {
        const a = evaluateHandTarget(tl, edge - 1e-6, profile).pos;
        const b = evaluateHandTarget(tl, edge + 1e-6, profile).pos;
        const dMm = dist3(a, b) * 1000;
        if (dMm > maxJumpMm) maxJumpMm = dMm;
        if (dMm > 5.0) boundaryJumps++;
      }
    }
  }

  let singleHandIdleTrills = 0;
  for (const [tl, other] of [
    [plan.left, plan.right],
    [plan.right, plan.left],
  ] as const) {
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
        if (!otherBusy) singleHandIdleTrills++;
      }
    }
  }

  return { overlaps, boundaryJumps, maxJumpMm, singleHandIdleTrills };
}

function classifyIssueReason(ev: JudgeEvent): IssueReason {
  if (ev.grade === 'MISS') return 'missed_timeout';
  if ((ev.kind === 'hold' || ev.kind === 'touchHold') && Math.abs(ev.deltaMs) <= 16.7) {
    return 'hold_short';
  }
  if (ev.deltaMs < -16.67) return 'early_graze';
  if (ev.isBreak && ev.grade !== 'CRITICAL' && Math.abs(ev.deltaMs) <= 50) {
    return 'break_off_cp';
  }
  return 'late_arrival';
}

function noteWorldPos(chart: ParsedChart, ev: JudgeEvent): Vec3 {
  if (ev.kind === 'touch' || ev.kind === 'touchHold') {
    return sensorWorldPos(ev.sensorId!, 0);
  }
  if (ev.kind === 'slide') {
    const n = chart.notes[ev.noteId - 1];
    const endBtn = n?.slideSegments?.[n.slideSegments.length - 1]?.endBtn ?? ev.button;
    return sensorWorldPos(`A${endBtn}`, 0);
  }
  return buttonWorldPos(ev.button, 0);
}

export interface EvaluatePlanOptions {
  /** Whether to attach Playability & Visual Readability audit reports (default: true). */
  includeAudits?: boolean;
  /** Speed-cap stress test ceiling in m/s (default: 4.5). */
  speedCap?: number;
  /** Screen approach window in seconds for visual audit (default: 0.58). */
  approachTimeSec?: number;
}

interface SimulationRunResult {
  diag: PlanDiagnostics;
  playTelemetry?: PlayabilityTelemetry;
  armOcclusions?: ArmOcclusionEvent[];
  events?: JudgeEvent[];
}

function simulatePlan(
  chart: ParsedChart,
  plan: ChoreographyPlan,
  profile: SongMotionProfile,
  perturbation: PerturbationConfig,
  captureTelemetry: boolean,
  approachTimeSec: number,
  collectEvents = false
): SimulationRunResult {
  const hygiene = computeHygiene(plan, profile);
  const sensors = new CabinetHardwareSensors();
  const judge = new MaimaiJudgeEngine(chart);
  const bio = new NaiwaBiomechanics();
  const playTracker = captureTelemetry ? new PlayabilityTelemetryTracker(chart) : null;
  const occTracker = captureTelemetry ? new ArmOcclusionTracker(chart, approachTimeSec) : null;

  const dt = 1 / 120;
  const totalSteps = Math.ceil((chart.durationSec + 1.0) / dt);
  let recentBreak = 0;

  let prevL: Vec3 | null = null;
  let prevR: Vec3 | null = null;
  let leftDistanceM = 0;
  let rightDistanceM = 0;
  let crossoverDurationSec = 0;

  const problems: DiagnosticIssue[] = [];
  const collectedEvents: JudgeEvent[] = [];

  for (let i = 0; i <= totalSteps; i++) {
    const now = i * dt;
    const planTime = now - perturbation.timingBiasMs / 1000;
    const tL = evaluateHandTarget(plan.left, planTime, profile);
    const tR = evaluateHandTarget(plan.right, planTime, profile);

    const pose = bio.solve(now, dt, tL, tR, perturbation, {
      combo: judge.getScore().combo,
      recentBreak,
      isLaughing: false,
    });

    if (prevL) leftDistanceM += dist3(pose.leftPalm, prevL);
    if (prevR) rightDistanceM += dist3(pose.rightPalm, prevR);
    prevL = pose.leftPalm;
    prevR = pose.rightPalm;

    const locL = worldToPanelLocal(pose.leftPalm);
    const locR = worldToPanelLocal(pose.rightPalm);
    if (locL.x > locR.x + 0.03) {
      crossoverDurationSec += dt;
    }

    const hw = sensors.update(
      { palmWorld: pose.leftPalm, spreadRadius: pose.leftSpread, active: !perturbation.disableLeftHand },
      { palmWorld: pose.rightPalm, spreadRadius: pose.rightSpread, active: !perturbation.disableRightHand }
    );
    const evs = judge.step(now, dt, hw);
    if (collectEvents) collectedEvents.push(...evs);
    recentBreak = Math.max(0, recentBreak - dt * 2.5);

    if (playTracker) {
      playTracker.sample(now, dt, pose, locL, locR, tL, tR, evs, judge);
    }
    if (occTracker) {
      occTracker.sample(now, dt, pose, judge);
    }

    for (const ev of evs) {
      if (ev.isBreak && ev.grade === 'CRITICAL') recentBreak = 1.0;

      const isProblem =
        ev.grade === 'MISS' ||
        ev.grade === 'GOOD' ||
        ev.grade === 'GREAT_HIGH' ||
        ev.grade === 'GREAT_MID' ||
        ev.grade === 'GREAT_LOW' ||
        (ev.isBreak && ev.grade !== 'CRITICAL');
      if (!isProblem) continue;

      const reason = classifyIssueReason(ev);
      let culpritSide: HandSide | undefined;
      let culpritTaskId: string | undefined;
      let culpritNoteIds: number[] | undefined;

      if (reason === 'missed_timeout') {
        const owner = findOwnerTask(plan, ev.noteId);
        if (owner) {
          culpritSide = owner.side;
          const prevTask = owner.idx > 0 ? owner.timeline.tasks[owner.idx - 1] : undefined;
          if (prevTask && owner.task.startTime - prevTask.endTime <= 0.08) {
            culpritTaskId = prevTask.id;
            culpritNoteIds = [...prevTask.noteIds];
          } else {
            culpritTaskId = owner.task.id;
            culpritNoteIds = [...owner.task.noteIds];
          }
        }
      } else {
        const refPos = noteWorldPos(chart, ev);
        const dL = dist3(pose.leftPalm, refPos);
        const dR = dist3(pose.rightPalm, refPos);
        const lBias = tL.pressing && !tR.pressing ? -0.08 : 0;
        const rBias = tR.pressing && !tL.pressing ? -0.08 : 0;
        const side: HandSide = dL + lBias <= dR + rBias ? 'left' : 'right';
        culpritSide = side;
        const tl = side === 'left' ? plan.left : plan.right;
        const activeTask = findTaskAtTime(tl, planTime, 0.035);
        if (activeTask) {
          culpritTaskId = activeTask.id;
          culpritNoteIds = [...activeTask.noteIds];
        } else {
          const owner = findOwnerTask(plan, ev.noteId);
          if (owner) {
            culpritSide = owner.side;
            culpritTaskId = owner.task.id;
            culpritNoteIds = [...owner.task.noteIds];
          }
        }
      }

      problems.push({
        noteId: ev.noteId,
        time: ev.time,
        kind: ev.kind,
        button: ev.button,
        sensorId: ev.sensorId,
        isBreak: ev.isBreak,
        grade: ev.grade,
        deltaMs: ev.deltaMs,
        reason,
        culpritSide,
        culpritTaskId,
        culpritNoteIds,
      });
    }
  }

  const score = judge.getScore();
  const bioMetrics = bio.getMetrics();
  const isAPPlus = score.isAPPlusPace && score.judgedCount === score.totalNotes;
  const allCriticalPerfect = isAPPlus && score.counts.perfect === 0;
  const isExecutable =
    bioMetrics.violationCount === 0 && hygiene.overlaps === 0 && hygiene.boundaryJumps === 0;
  const isSolved = isAPPlus && isExecutable;

  const techniqueCounts: Record<string, number> = {};
  for (const tl of [plan.left, plan.right]) {
    for (const t of tl.tasks) {
      techniqueCounts[t.technique] = (techniqueCounts[t.technique] ?? 0) + 1;
    }
  }

  const slideConnections = measureSlideConnections(chart, plan);

  const diag: PlanDiagnostics = {
    isAPPlus,
    allCriticalPerfect,
    isExecutable,
    isSolved,
    score,
    bio: bioMetrics,
    hygiene,
    motion: {
      leftDistanceM,
      rightDistanceM,
      crossoverDurationSec,
    },
    problems,
    slideConnections,
    techniqueCounts,
    repair: {
      roundsRun: 0,
      initialProblems: problems.length,
      finalProblems: problems.length,
      appliedFixes: [],
    },
  };

  return {
    diag,
    playTelemetry: playTracker?.finalize(),
    armOcclusions: occTracker?.finalize(),
    events: collectEvents ? collectedEvents : undefined,
  };
}

function attachAudits(
  chart: ParsedChart,
  plan: ChoreographyPlan,
  profile: SongMotionProfile,
  perturbation: PerturbationConfig,
  run: SimulationRunResult,
  speedCap: number,
  approachTimeSec: number
): void {
  const effectiveRun =
    run.playTelemetry && run.armOcclusions
      ? run
      : simulatePlan(chart, plan, profile, perturbation, true, approachTimeSec);

  const stressPerturb: PerturbationConfig = {
    ...perturbation,
    maxHandSpeed: speedCap,
  };
  const stressRun = simulatePlan(chart, plan, profile, stressPerturb, false, approachTimeSec);

  run.diag.playability = auditPlayability(
    chart,
    plan,
    run.diag,
    effectiveRun.playTelemetry!,
    stressRun.diag,
    { speedCap }
  );
  run.diag.visual = auditVisualReadability(chart, effectiveRun.armOcclusions!, {
    approachTimeSec,
  });
}

/**
 * Run a full 120Hz hardware + biomechanics + judgement simulation for `plan`
 * and attribute every non-AP+ / score-losing event back to its responsible hand and task.
 */
export function evaluatePlan(
  chart: ParsedChart,
  plan: ChoreographyPlan,
  profile: SongMotionProfile,
  perturbation: PerturbationConfig = DEFAULT_PERTURBATION,
  options?: EvaluatePlanOptions
): PlanDiagnostics {
  const includeAudits = options?.includeAudits ?? true;
  const speedCap = options?.speedCap ?? 4.5;
  const approachTimeSec = options?.approachTimeSec ?? 0.58;

  const run = simulatePlan(chart, plan, profile, perturbation, includeAudits, approachTimeSec);
  if (includeAudits) {
    attachAudits(chart, plan, profile, perturbation, run, speedCap, approachTimeSec);
  }
  return run.diag;
}

function cloneHints(src: ChoreographyHints): ChoreographyHints {
  return {
    shrinkSpreadNoteIds: src.shrinkSpreadNoteIds ? new Set(src.shrinkSpreadNoteIds) : new Set(),
    timingShifts: src.timingShifts ? new Map(src.timingShifts) : new Map(),
    relaxForcedHandNoteIds: src.relaxForcedHandNoteIds
      ? new Set(src.relaxForcedHandNoteIds)
      : new Set(),
    forcedHandOverrides: src.forcedHandOverrides ? new Map(src.forcedHandOverrides) : new Map(),
    slideWindowShifts: src.slideWindowShifts ? new Map(src.slideWindowShifts) : new Map(),
    innerSweepNoteIds: new Set(src.innerSweepNoteIds),
    breakSweepNoteIds: src.breakSweepNoteIds ? new Set(src.breakSweepNoteIds) : new Set(),
    holdProtectNoteIds: src.holdProtectNoteIds ? new Set(src.holdProtectNoteIds) : new Set(),
  };
}

function isBetterEval(cand: PlanDiagnostics, best: PlanDiagnostics): boolean {
  if (cand.bio.violationCount > best.bio.violationCount) return false;
  if (cand.hygiene.overlaps > 0 || cand.hygiene.boundaryJumps > 0) return false;

  if (cand.bio.violationCount < best.bio.violationCount) return true;
  if (cand.problems.length !== best.problems.length) {
    return cand.problems.length < best.problems.length;
  }
  if (cand.score.counts.miss !== best.score.counts.miss) {
    return cand.score.counts.miss < best.score.counts.miss;
  }
  if (cand.score.achievement > best.score.achievement + 1e-6) return true;
  if (cand.score.achievement + 1e-6 < best.score.achievement) return false;
  return cand.score.dxScore > best.score.dxScore;
}

function findTaskById(plan: ChoreographyPlan, taskId?: string): PlannedTask | undefined {
  if (!taskId) return undefined;
  for (const tl of [plan.left, plan.right]) {
    const found = tl.tasks.find((t) => t.id === taskId);
    if (found) return found;
  }
  return undefined;
}

function clampVal(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function buildRepairCandidates(
  plan: ChoreographyPlan,
  diag: PlanDiagnostics,
  baseHints: ChoreographyHints
): {
  route1: ChoreographyHints;
  route1Desc: string[];
  route2: ChoreographyHints;
  route2Desc: string[];
} {
  const route1 = cloneHints(baseHints);
  const route2 = cloneHints(baseHints);
  const route1Desc: string[] = [];
  const route2Desc: string[] = [];

  for (const prob of diag.problems) {
    const culpritTask = findTaskById(plan, prob.culpritTaskId);
    const culpritIds = prob.culpritNoteIds ?? [prob.noteId];
    const owner = findOwnerTask(plan, prob.noteId);

    if (prob.reason === 'early_graze') {
      if (culpritIds.includes(prob.noteId)) {
        const shift = clampVal((-prob.deltaMs / 1000) * 0.72, 0.004, 0.015);
        route1.timingShifts!.set(prob.noteId, (route1.timingShifts!.get(prob.noteId) ?? 0) + shift);
        route1.shrinkSpreadNoteIds!.add(prob.noteId);
        route1Desc.push(`时移+${(shift * 1000).toFixed(0)}ms并缩掌(#${prob.noteId})`);

        route2.timingShifts!.set(prob.noteId, (route2.timingShifts!.get(prob.noteId) ?? 0) + shift);
        route2.shrinkSpreadNoteIds!.add(prob.noteId);
        if (culpritTask?.kind === 'sweep_arc') {
          route2.breakSweepNoteIds!.add(prob.noteId);
          route2Desc.push(`拆出扫尾精准点按(#${prob.noteId})`);
        } else {
          route2Desc.push(`时移+${(shift * 1000).toFixed(0)}ms并缩掌(#${prob.noteId})`);
        }
      } else {
        for (const cid of culpritIds) {
          route1.shrinkSpreadNoteIds!.add(cid);
          route2.shrinkSpreadNoteIds!.add(cid);
        }
        route1Desc.push(`异音缩掌(${culpritIds.slice(0, 2).join(',')})`);
        route2Desc.push(`异音缩掌(${culpritIds.slice(0, 2).join(',')})`);

        if (culpritTask?.kind === 'slide') {
          const slideId = culpritTask.noteIds[0];
          route1.slideWindowShifts!.set(slideId, { startDelta: -0.020, endDelta: -0.045 });
          route2.slideWindowShifts!.set(slideId, { startDelta: -0.020, endDelta: -0.045 });
          route1Desc.push(`滑条提前离区(#${slideId})`);
          route2Desc.push(`滑条提前离区(#${slideId})`);
        } else if (culpritTask?.kind === 'button_tap' && prob.culpritSide) {
          const altSide: HandSide = prob.culpritSide === 'left' ? 'right' : 'left';
          for (const cid of culpritIds) {
            if (!route1.forcedHandOverrides!.has(cid)) {
              route1.forcedHandOverrides!.set(cid, altSide);
              route1Desc.push(`换手避让(#${cid}->${altSide})`);
            }
            route2.relaxForcedHandNoteIds!.add(cid);
          }
          route2Desc.push(`解除硬锁(${culpritIds.slice(0, 2).join(',')})`);
        }
      }
    } else if (prob.reason === 'break_off_cp') {
      if (prob.deltaMs < 0) {
        const shift = clampVal((-prob.deltaMs / 1000) * 0.72, 0.004, 0.015);
        route1.timingShifts!.set(prob.noteId, (route1.timingShifts!.get(prob.noteId) ?? 0) + shift);
        route1.shrinkSpreadNoteIds!.add(prob.noteId);
        route2.timingShifts!.set(prob.noteId, (route2.timingShifts!.get(prob.noteId) ?? 0) + shift);
        route2.shrinkSpreadNoteIds!.add(prob.noteId);
        route1Desc.push(`绝赞时移+${(shift * 1000).toFixed(0)}ms(#${prob.noteId})`);
        route2Desc.push(`绝赞时移+${(shift * 1000).toFixed(0)}ms(#${prob.noteId})`);
      } else {
        const shift = clampVal((-prob.deltaMs / 1000) * 0.65, -0.014, -0.004);
        route1.timingShifts!.set(prob.noteId, (route1.timingShifts!.get(prob.noteId) ?? 0) + shift);
        route2.timingShifts!.set(prob.noteId, (route2.timingShifts!.get(prob.noteId) ?? 0) + shift);
        route1Desc.push(`绝赞提前${(-shift * 1000).toFixed(0)}ms(#${prob.noteId})`);
        route2Desc.push(`绝赞提前${(-shift * 1000).toFixed(0)}ms(#${prob.noteId})`);
        if (owner && owner.idx > 0) {
          for (const pid of owner.timeline.tasks[owner.idx - 1].noteIds) {
            route1.relaxForcedHandNoteIds!.add(pid);
            route2.relaxForcedHandNoteIds!.add(pid);
          }
        }
      }
    } else if (prob.reason === 'hold_short') {
      route1.holdProtectNoteIds!.add(prob.noteId);
      route2.holdProtectNoteIds!.add(prob.noteId);
      route1Desc.push(`长按保护(#${prob.noteId})`);
      route2Desc.push(`长按保护(#${prob.noteId})`);
    } else {
      // If real sensor replay rejects a cap sweep, try the shorter A-ring
      // path before splitting the stroke. Only a verified improvement wins.
      for (const task of [owner?.task, culpritTask, owner?.timeline.tasks[owner.idx - 1]]) {
        if (task?.technique !== 'button_sweep' && task?.technique !== 'dual_button_sweep') continue;
        route1.innerSweepNoteIds!.add(task.noteIds[0]);
        route1Desc.push(`改走内屏连扫(#${task.noteIds[0]})`);
      }
      // missed_timeout / late_arrival
      if (culpritTask?.kind === 'slide') {
        const slideId = culpritTask.noteIds[0];
        route1.slideWindowShifts!.set(slideId, { startDelta: -0.025, endDelta: -0.055 });
        route2.slideWindowShifts!.set(slideId, { startDelta: -0.025, endDelta: -0.055 });
        route1Desc.push(`滑条提前收尾(#${slideId})`);
        route2Desc.push(`滑条提前收尾(#${slideId})`);
      }

      route2.relaxForcedHandNoteIds!.add(prob.noteId);
      for (const cid of culpritIds) {
        route2.relaxForcedHandNoteIds!.add(cid);
      }
      if (culpritTask?.kind === 'sweep_arc') {
        for (const cid of culpritIds) route2.breakSweepNoteIds!.add(cid);
        route2Desc.push(`拆解干扰扫键(#${culpritIds[0]})`);
      } else {
        route2Desc.push(`解除占手硬锁(#${prob.noteId})`);
      }

      if (owner) {
        for (let k = owner.idx - 1; k >= 0; k--) {
          const pt = owner.timeline.tasks[k];
          if (owner.task.startTime - pt.endTime > 0.25) break;
          for (const pid of pt.noteIds) route2.relaxForcedHandNoteIds!.add(pid);
          if (pt.kind === 'sweep_arc') {
            for (const pid of pt.noteIds) route2.breakSweepNoteIds!.add(pid);
          }
        }
      }
    }
  }

  return { route1, route1Desc, route2, route2Desc };
}

export interface BuildVerifiedOptions {
  maxRounds?: number;
  enableFeedback?: boolean;
  includeAudits?: boolean;
  speedCap?: number;
  approachTimeSec?: number;
  /** Pure inner-screen mode with automatic outer-button fallback wherever inner-only loses score. */
  pureInnerScreen?: boolean;
}

/**
 * Universal closed-loop planner: builds choreography, simulates 120Hz hardware & biomechanics,
 * and if any problem remains, runs up to `maxRounds` of generic attribute-guided repair
 * keeping strictly non-regressing improvements across all motion and score constraints.
 */
const PURE_INNER_GRADE_RANK: Record<JudgementGrade, number> = {
  CRITICAL: 7,
  PERFECT_HIGH: 6,
  PERFECT_LOW: 5,
  GREAT_HIGH: 4,
  GREAT_MID: 3,
  GREAT_LOW: 2,
  GOOD: 1,
  MISS: 0,
};

function collectPlanGrades(events: JudgeEvent[]): Map<number, JudgementGrade> {
  const grades = new Map<number, JudgementGrade>();
  for (const ev of events) {
    const prev = grades.get(ev.noteId);
    if (!prev || PURE_INNER_GRADE_RANK[ev.grade] > PURE_INNER_GRADE_RANK[prev]) {
      grades.set(ev.noteId, ev.grade);
    }
  }
  return grades;
}

/**
 * Pure inner-screen mode with per-location automatic outer-button fallback:
 * 1. Keep the standard outer plan as the score/judgement reference.
 * 2. Build a pure-inner plan (ring taps/holds -> inner A-zone; sweeps stay on inner A ring).
 * 3. Simulate and locate every note whose judgement/score got worse than the reference.
 * 4. Mark only those problematic notes as outer-button fallbacks and re-plan.
 * 5. Repeat until all remaining notes are pure-inner and the score matches the reference.
 */
function buildVerifiedPureInnerChoreography(
  chart: ParsedChart,
  profile: SongMotionProfile,
  options?: BuildVerifiedOptions
): { plan: ChoreographyPlan; diagnostics: PlanDiagnostics } {
  const approachTimeSec = options?.approachTimeSec ?? 0.58;
  const maxPasses = 10;
  const baseProfile: SongMotionProfile = {
    ...profile,
    preferInnerScreen: false,
    pureInnerFallbackNoteIds: undefined,
  };

  const baseline = buildVerifiedCore(chart, baseProfile, {
    ...options,
    pureInnerScreen: false,
    includeAudits: false,
  });
  const baselineEvents =
    simulatePlan(
      chart,
      baseline.plan,
      baseProfile,
      DEFAULT_PERTURBATION,
      false,
      approachTimeSec,
      true
    ).events ?? [];
  const baselineGrades = collectPlanGrades(baselineEvents);

  const fallback = new Set<number>();
  let lastResult = baseline;

  for (let pass = 0; pass < maxPasses; pass++) {
    const innerProfile: SongMotionProfile = {
      ...baseProfile,
      preferInnerScreen: true,
      pureInnerFallbackNoteIds: new Set(fallback),
    };
    const inner = buildVerifiedCore(chart, innerProfile, {
      ...options,
      pureInnerScreen: false,
    });
    const innerEvents =
      simulatePlan(
        chart,
        inner.plan,
        innerProfile,
        DEFAULT_PERTURBATION,
        false,
        approachTimeSec,
        true
      ).events ?? [];
    const innerGrades = collectPlanGrades(innerEvents);

    const worseNotes: number[] = [];
    for (const [id, baseGrade] of baselineGrades) {
      const innerGrade = innerGrades.get(id);
      if (!innerGrade || PURE_INNER_GRADE_RANK[innerGrade] < PURE_INNER_GRADE_RANK[baseGrade]) {
        worseNotes.push(id);
      }
    }
    const scoreWorse =
      inner.diagnostics.score.achievement < baseline.diagnostics.score.achievement - 1e-6 ||
      inner.diagnostics.score.dxScore < baseline.diagnostics.score.dxScore;
    const clean =
      worseNotes.length === 0 &&
      !scoreWorse &&
      inner.diagnostics.bio.violationCount === 0;
    lastResult = inner;
    if (clean) return inner;

    let changed = false;
    for (const id of worseNotes) {
      if (!fallback.has(id)) {
        fallback.add(id);
        changed = true;
      }
    }
    if (!changed && inner.diagnostics.bio.violationCount > 0) {
      for (const tl of [inner.plan.left, inner.plan.right]) {
        for (const task of tl.tasks) {
          const innerDriven =
            task.technique === 'inner_screen' ||
            task.technique === 'ring_sweep' ||
            task.technique === 'dual_sweep' ||
            task.kind === 'inner_hold' ||
            task.kind === 'inner_tap';
          if (!innerDriven) continue;
          for (const id of task.noteIds) {
            if (baselineGrades.has(id) && !fallback.has(id)) {
              fallback.add(id);
              changed = true;
            }
          }
        }
      }
    }
    if (!changed) break;
  }

  return lastResult;
}

export function buildVerifiedChoreography(
  chart: ParsedChart,
  profile: SongMotionProfile,
  options?: BuildVerifiedOptions
): { plan: ChoreographyPlan; diagnostics: PlanDiagnostics } {
  if (options?.pureInnerScreen) {
    return buildVerifiedPureInnerChoreography(chart, profile, options);
  }
  return buildVerifiedCore(chart, profile, options);
}

function buildVerifiedCore(
  chart: ParsedChart,
  profile: SongMotionProfile,
  options?: BuildVerifiedOptions
): { plan: ChoreographyPlan; diagnostics: PlanDiagnostics } {
  const maxRounds = options?.maxRounds ?? 2;
  const enableFeedback = options?.enableFeedback ?? true;
  const includeAudits = options?.includeAudits ?? true;
  const speedCap = options?.speedCap ?? 4.5;
  const approachTimeSec = options?.approachTimeSec ?? 0.58;

  let bestPlan = buildChoreography(chart, profile);
  let bestRun = simulatePlan(
    chart,
    bestPlan,
    profile,
    DEFAULT_PERTURBATION,
    includeAudits,
    approachTimeSec
  );
  let bestDiag = bestRun.diag;
  const initialProblems = bestDiag.problems.length;

  if (
    !enableFeedback ||
    (bestDiag.problems.length === 0 &&
      bestDiag.bio.violationCount === 0 &&
      bestDiag.hygiene.overlaps === 0 &&
      bestDiag.hygiene.boundaryJumps === 0)
  ) {
    if (includeAudits) {
      attachAudits(
        chart,
        bestPlan,
        profile,
        DEFAULT_PERTURBATION,
        bestRun,
        speedCap,
        approachTimeSec
      );
    }
    return { plan: bestPlan, diagnostics: bestDiag };
  }

  let currentHints: ChoreographyHints = {};
  const appliedFixes: string[] = [];
  let roundsRun = 0;

  for (let round = 1; round <= maxRounds; round++) {
    if (bestDiag.problems.length === 0 && bestDiag.bio.violationCount === 0) break;
    roundsRun = round;

    const { route1, route1Desc, route2, route2Desc } = buildRepairCandidates(
      bestPlan,
      bestDiag,
      currentHints
    );

    let improved = false;
    const candidates: { hints: ChoreographyHints; desc: string[] }[] = [
      { hints: route1, desc: route1Desc },
      { hints: route2, desc: route2Desc },
    ];

    for (const cand of candidates) {
      if (cand.desc.length === 0) continue;
      const candPlan = buildChoreography(chart, profile, cand.hints);
      const candRun = simulatePlan(
        chart,
        candPlan,
        profile,
        DEFAULT_PERTURBATION,
        false,
        approachTimeSec
      );
      if (isBetterEval(candRun.diag, bestDiag)) {
        bestPlan = candPlan;
        bestRun = candRun;
        bestDiag = candRun.diag;
        currentHints = cand.hints;
        appliedFixes.push(...Array.from(new Set(cand.desc)));
        improved = true;
      }
    }

    if (!improved) break;
  }

  bestDiag.repair = {
    roundsRun,
    initialProblems,
    finalProblems: bestDiag.problems.length,
    appliedFixes: Array.from(new Set(appliedFixes)),
  };

  if (includeAudits) {
    attachAudits(
      chart,
      bestPlan,
      profile,
      DEFAULT_PERTURBATION,
      bestRun,
      speedCap,
      approachTimeSec
    );
  }

  return { plan: bestPlan, diagnostics: bestDiag };
}
