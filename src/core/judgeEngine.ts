import { ringNormPos, sensorNormPos } from './cabinetGeometry';
import type {
  ChartNote,
  HardwareState,
  JudgeEvent,
  JudgeTimingTag,
  JudgementGrade,
  ParsedChart,
  ScoreSnapshot,
  SensorId,
} from './types';

const F = 1 / 60;
export const JUDGE_WINDOWS = {
  TAP_CP: 1.0 * F, // 16.67ms
  TAP_P_HIGH: 2.0 * F, // 33.33ms
  TAP_P_LOW: 3.0 * F, // 50.00ms
  TAP_G_HIGH: 4.0 * F, // 66.67ms
  TAP_G_MID: 5.0 * F, // 83.33ms
  TAP_G_LOW: 6.0 * F, // 100.00ms
  TAP_GOOD: 9.0 * F, // 150.00ms

  // Authentic asymmetric SEGA maimai DX Touch windows:
  // Touch NEVER produces Fast Perfect / Fast Great / Fast Good!
  //   Early:  [-150ms, 0]       -> CRITICAL PERFECT (earlier than -150ms is NOT registered!)
  //   Late:   (0, +150ms]       -> CRITICAL PERFECT
  //           (+150, +175ms]    -> PERFECT_HIGH (10.5F)
  //           (+175, +200ms]    -> PERFECT_LOW  (12F)
  //           (+200, +216.67ms] -> GREAT_HIGH   (13F)
  //           (+216.67, +233.33]-> GREAT_MID    (14F)
  //           (+233.33, +250ms] -> GREAT_LOW    (15F)
  //           (+250, +300ms]    -> GOOD         (18F)
  TOUCH_EARLY_MAX: 9.0 * F, // -150.00ms (earliest valid touch!)
  TOUCH_CP: 9.0 * F, // +150.00ms
  TOUCH_P_HIGH: 10.5 * F, // +175.00ms
  TOUCH_P_LOW: 12.0 * F, // +200.00ms
  TOUCH_G_HIGH: 13.0 * F, // +216.67ms
  TOUCH_G_MID: 14.0 * F, // +233.33ms
  TOUCH_G_LOW: 15.0 * F, // +250.00ms
  TOUCH_GOOD: 18.0 * F, // +300.00ms

  // Authentic maimai DX Slide tail judgement (60 FPS frame units).
  // Base table is shifted 3 frames late by the game's 50ms judge compensation;
  // the CRITICAL window is further expanded by W/4 on both sides (W = final-zone dwell time).
  SLIDE_CRIT_EARLY: 14.0 * F,
  SLIDE_CRIT_LATE: 17.0 * F,
  SLIDE_GREAT1_EARLY: 18.0 * F,
  SLIDE_GREAT2_EARLY: 22.0 * F,
  SLIDE_GREAT3_EARLY: 26.0 * F,
  SLIDE_GREAT2_LATE: 22.0 * F,
  SLIDE_GREAT3_LATE: 26.0 * F,
  SLIDE_MISS_LATE: 36.0 * F, // 600ms after slide end
};

const GRADE_RANK: Record<JudgementGrade, number> = {
  CRITICAL: 7,
  PERFECT_HIGH: 6,
  PERFECT_LOW: 5,
  GREAT_HIGH: 4,
  GREAT_MID: 3,
  GREAT_LOW: 2,
  GOOD: 1,
  MISS: 0,
};

function worseGrade(a: JudgementGrade, b: JudgementGrade): JudgementGrade {
  return GRADE_RANK[a] <= GRADE_RANK[b] ? a : b;
}

interface NoteRuntimeState {
  note: ChartNote;
  judged: boolean;
  grade?: JudgementGrade;
  headHit: boolean;
  headGrade?: JudgementGrade;
  headDeltaSec: number;
  heldTimeSec: number;
  evalStartSec: number;
  evalEndSec: number;
  slideCursor: number;
  slideQueues?: SlideQueueRuntime[];
  slideCompletedAt?: number;
}

function classifyTapDelta(absDt: number, isEx: boolean): JudgementGrade | null {
  if (absDt > JUDGE_WINDOWS.TAP_GOOD) return null;
  if (isEx) return 'CRITICAL';
  if (absDt <= JUDGE_WINDOWS.TAP_CP) return 'CRITICAL';
  if (absDt <= JUDGE_WINDOWS.TAP_P_HIGH) return 'PERFECT_HIGH';
  if (absDt <= JUDGE_WINDOWS.TAP_P_LOW) return 'PERFECT_LOW';
  if (absDt <= JUDGE_WINDOWS.TAP_G_HIGH) return 'GREAT_HIGH';
  if (absDt <= JUDGE_WINDOWS.TAP_G_MID) return 'GREAT_MID';
  if (absDt <= JUDGE_WINDOWS.TAP_G_LOW) return 'GREAT_LOW';
  return 'GOOD';
}

function classifyTouchDelta(delta: number, isEx: boolean): JudgementGrade | null {
  // Real SEGA maimai DX: Touch CANNOT be judged earlier than -150ms, and ALL hits in [-150ms, +150ms] are CRITICAL!
  if (delta < -JUDGE_WINDOWS.TOUCH_EARLY_MAX || delta > JUDGE_WINDOWS.TOUCH_GOOD) return null;
  if (isEx) return 'CRITICAL';
  if (delta <= JUDGE_WINDOWS.TOUCH_CP) return 'CRITICAL';
  if (delta <= JUDGE_WINDOWS.TOUCH_P_HIGH) return 'PERFECT_HIGH';
  if (delta <= JUDGE_WINDOWS.TOUCH_P_LOW) return 'PERFECT_LOW';
  if (delta <= JUDGE_WINDOWS.TOUCH_G_HIGH) return 'GREAT_HIGH';
  if (delta <= JUDGE_WINDOWS.TOUCH_G_MID) return 'GREAT_MID';
  if (delta <= JUDGE_WINDOWS.TOUCH_G_LOW) return 'GREAT_LOW';
  return 'GOOD';
}

interface SlideQueueRuntime {
  segments: SensorId[][];
  cursor: number;
  /** Specific sensor currently held inside the first remaining segment ("resolved halfway") */
  enteredZone: SensorId | null;
  completed: boolean;
  /** Segment indices whose skip is disabled while the segment has not yet been entered */
  protectedIndices: Set<number>;
}

/**
 * Authentic maimai DX Slide tail timing:
 * - No PERFECT for slides.
 * - Reference is when the guide star enters the final judgement zone: t0 = endT - W.
 * - CRITICAL extends early to max(14, 11 + W/4) frames and late to 17 + W/4 frames.
 */
function classifySlideDelta(deltaSec: number, lastZoneDurationSec: number): JudgementGrade {
  const deltaFrames = deltaSec / F;
  const wFrames = Math.max(0, lastZoneDurationSec) / F;
  const earlyCrit = Math.min(36, Math.max(14, 11 + wFrames / 4));
  const lateCrit = Math.min(36, 17 + wFrames / 4);

  if (deltaFrames >= -earlyCrit && deltaFrames <= lateCrit) return 'CRITICAL';

  if (deltaFrames < -earlyCrit) {
    if (deltaFrames >= -18) return 'GREAT_HIGH';
    if (deltaFrames >= -22) return 'GREAT_MID';
    if (deltaFrames >= -26) return 'GREAT_LOW';
    return 'GOOD';
  }

  if (deltaFrames <= 22) return 'GREAT_MID';
  if (deltaFrames <= 26) return 'GREAT_LOW';
  return 'GOOD';
}

function scoreForNote(note: ChartNote, grade: JudgementGrade): { base: number; bonus: number; dx: number } {
  const dx =
    grade === 'CRITICAL'
      ? 3
      : grade === 'PERFECT_HIGH' || grade === 'PERFECT_LOW'
        ? 2
        : grade === 'GREAT_HIGH' || grade === 'GREAT_MID' || grade === 'GREAT_LOW'
          ? 1
          : 0;

  if (note.isBreak) {
    switch (grade) {
      case 'CRITICAL':
        return { base: 2500, bonus: 100, dx };
      case 'PERFECT_HIGH':
        return { base: 2500, bonus: 75, dx };
      case 'PERFECT_LOW':
        return { base: 2500, bonus: 50, dx };
      case 'GREAT_HIGH':
        return { base: 2000, bonus: 40, dx };
      case 'GREAT_MID':
        return { base: 1500, bonus: 40, dx };
      case 'GREAT_LOW':
        return { base: 1250, bonus: 40, dx };
      case 'GOOD':
        return { base: 1000, bonus: 30, dx };
      case 'MISS':
        return { base: 0, bonus: 0, dx: 0 };
    }
  }

  const maxBase =
    note.kind === 'slide'
      ? 1500
      : note.kind === 'hold' || note.kind === 'touchHold'
        ? 1000
        : 500;

  switch (grade) {
    case 'CRITICAL':
    case 'PERFECT_HIGH':
    case 'PERFECT_LOW':
      return { base: maxBase, bonus: 0, dx };
    case 'GREAT_HIGH':
    case 'GREAT_MID':
    case 'GREAT_LOW':
      return { base: Math.round(maxBase * 0.8), bonus: 0, dx };
    case 'GOOD':
      return { base: Math.round(maxBase * 0.5), bonus: 0, dx };
    case 'MISS':
      return { base: 0, bonus: 0, dx: 0 };
  }
}

export function achievementToRank(ach: number): string {
  if (ach >= 100.5) return 'SSS+';
  if (ach >= 100.0) return 'SSS';
  if (ach >= 99.5) return 'SS+';
  if (ach >= 99.0) return 'SS';
  if (ach >= 98.0) return 'S+';
  if (ach >= 97.0) return 'S';
  if (ach >= 94.0) return 'AAA';
  if (ach >= 90.0) return 'AA';
  if (ach >= 80.0) return 'A';
  if (ach >= 75.0) return 'BBB';
  if (ach >= 70.0) return 'BB';
  if (ach >= 60.0) return 'B';
  if (ach >= 50.0) return 'C';
  return 'D';
}

/**
 * Authentic maimai DX judgement and scoring engine:
 * - Supports BOTH outer mechanical buttons (0..7) AND inner screen A0..A7 capacitive zones for Tap/Star/Hold!
 * - Each physical rising edge ('down') is consumed by AT MOST ONE note (zero double-judging).
 * - Hold release only downgrades grade (never upgrades a GOOD head to GREAT).
 * - Slide uses authentic SEGA A/B/C judgement-zone queues (WiFi adds D at the two outer endings),
 *   enter/leave segment resolution, same-frame multi-skip, skip protection, last-zone-only tail rescue,
 *   and authentic Slide tail windows with CRITICAL expansion by W/4 and no PERFECT grades.
 */
export class MaimaiJudgeEngine {
  private chart: ParsedChart;
  private states: NoteRuntimeState[] = [];
  private baseScore = 0;
  private breakBonus = 0;
  private dxScore = 0;
  private combo = 0;
  private maxCombo = 0;
  private judgedCount = 0;
  private counts = { critical: 0, perfect: 0, great: 0, good: 0, miss: 0 };
  private breakNonCritical = 0;
  private fastCount = 0;
  private lateCount = 0;
  private allEvents: JudgeEvent[] = [];
  /** Track last ring-note hit timestamp & source per lane (0..7) for same-stroke inner-A -> outer-button debounce */
  private lastLaneInnerHitTime: number[] = Array(8).fill(-10);
  private lastLaneBtnHitTime: number[] = Array(8).fill(-10);

  constructor(chart: ParsedChart) {
    this.chart = chart;
    this.reset();
  }

  reset(): void {
    this.states = this.chart.notes.map((note) => {
      const holdHeadGrace = Math.min(0.05, note.duration * 0.25);
      const holdTailGrace = Math.min(0.06, note.duration * 0.35);

      let slideQueues: SlideQueueRuntime[] | undefined;
      if (note.kind === 'slide') {
        if (note.wifiBranches && note.wifiBranches.length > 0) {
          slideQueues = note.wifiBranches.map((segments) => ({
            segments,
            cursor: 0,
            enteredZone: null,
            completed: false,
            protectedIndices: new Set<number>(),
          }));
        } else {
          const segments = note.slideCheckpoints ?? [];
          const protectedIndices = new Set<number>();
          // Standard/chain Slide with total judgement segments <= 3: cannot skip the penultimate segment.
          if (segments.length >= 2 && segments.length <= 3) {
            protectedIndices.add(segments.length - 2);
          }
          // Standalone Grand V: every 3-zone arm's middle OR segment (A/B) cannot be skipped untouched.
          if (note.slideSegments?.length === 1 && note.slideSegments[0].shape === 'SVB') {
            for (let i = 0; i < segments.length; i++) {
              if (segments[i].length > 1) protectedIndices.add(i);
            }
          }
          slideQueues = [
            {
              segments,
              cursor: 0,
              enteredZone: null,
              completed: false,
              protectedIndices,
            },
          ];
        }
      }

      return {
        note,
        judged: false,
        headHit: false,
        headDeltaSec: 0,
        heldTimeSec: 0,
        evalStartSec: note.time + holdHeadGrace,
        evalEndSec: Math.max(note.time + holdHeadGrace, note.time + note.duration - holdTailGrace),
        slideCursor: 0,
        slideQueues,
      };
    });
    this.baseScore = 0;
    this.breakBonus = 0;
    this.dxScore = 0;
    this.combo = 0;
    this.maxCombo = 0;
    this.judgedCount = 0;
    this.counts = { critical: 0, perfect: 0, great: 0, good: 0, miss: 0 };
    this.breakNonCritical = 0;
    this.fastCount = 0;
    this.lateCount = 0;
    this.allEvents = [];
    this.lastLaneInnerHitTime.fill(-10);
    this.lastLaneBtnHitTime.fill(-10);
  }

  getRuntimeState(noteId: number): { judged: boolean; headHit: boolean; slideCursor: number } | undefined {
    const s = this.states[noteId - 1];
    if (s && s.note.id === noteId) return s;
    return this.states.find((x) => x.note.id === noteId);
  }

  getAllEvents(): JudgeEvent[] {
    return this.allEvents;
  }

  isAPPlusPace(): boolean {
    return (
      this.judgedCount > 0 &&
      this.counts.miss === 0 &&
      this.counts.good === 0 &&
      this.counts.great === 0 &&
      this.breakNonCritical === 0
    );
  }

  private isSensorActiveForSlide(sid: SensorId, now: number): boolean {
    const isOuterA = sid.startsWith('A');
    const aIdx = isOuterA ? parseInt(sid.slice(1), 10) : -1;
    for (const st of this.states) {
      if (st.judged || st.note.kind !== 'slide') continue;
      const waitT = st.note.slideWaitTime ?? st.note.time;
      const endT = st.note.slideEndTime ?? st.note.time + st.note.duration;
      if (now < waitT - 0.04 || now > endT + 0.08) continue;
      if (st.note.wifiBranches) {
        for (const br of st.note.wifiBranches) {
          for (const cp of br) if (cp.includes(sid)) return true;
        }
        continue;
      }
      const cps = st.note.slideCheckpoints ?? [];
      for (const cp of cps) {
        if (cp.includes(sid)) return true;
        // Also protect immediate neighboring A-zones grazed by a sliding palm!
        if (isOuterA && aIdx >= 0) {
          for (const s of cp) {
            if (s.startsWith('A')) {
              const sIdx = parseInt(s.slice(1), 10);
              const d = (((aIdx - sIdx) % 8) + 8) % 8;
              if (d === 1 || d === 7) return true;
            }
          }
        }
      }
    }
    return false;
  }

  /**
   * Authentic Slide judgement queue advancement for one path:
   * - First remaining segment: enter on first active zone; resolve when that specific sensor is released.
   * - Final segment: resolves immediately while any of its zones is active (no release required).
   * - Skip rule: if the second remaining segment is active, the first is removed immediately,
   *   provided skip is allowed (unprotected, or protected but already entered this frame).
   * - The loop repeats within the same frame for chained skips/domino resolutions.
   */
  private advanceSlideQueue(queue: SlideQueueRuntime, sensors: HardwareState['sensors']): void {
    const isActive = (zones: SensorId[]) => zones.some((id) => Boolean(sensors[id]));
    const segs = queue.segments;

    while (queue.cursor < segs.length) {
      const cur = segs[queue.cursor];

      // Final segment: merely touching any candidate zone completes the queue immediately.
      if (queue.cursor === segs.length - 1) {
        if (isActive(cur)) queue.cursor++;
        break;
      }

      if (queue.enteredZone !== null) {
        // Leaving the exact sensor that entered this segment resolves the segment.
        if (!sensors[queue.enteredZone]) {
          queue.cursor++;
          queue.enteredZone = null;
          continue;
        }
      } else {
        const touched = cur.find((id) => Boolean(sensors[id]));
        if (touched) queue.enteredZone = touched;
      }

      // Skip check against the second remaining segment.
      const next = segs[queue.cursor + 1];
      if (next) {
        const protectedSeg = queue.protectedIndices.has(queue.cursor);
        const canSkip = !protectedSeg || queue.enteredZone !== null;
        if (canSkip && isActive(next)) {
          queue.cursor++;
          queue.enteredZone = null;
          continue;
        }
      }

      break;
    }

    queue.completed = queue.cursor >= segs.length;
  }

  private getSlideTiming(note: ChartNote): { t0: number; lastZoneDuration: number; endT: number } {
    const endT = note.slideEndTime ?? note.time + note.duration;
    let lastZoneDuration: number;
    if (note.wifiBranches) {
      const waitT = note.slideWaitTime ?? note.time;
      lastZoneDuration = Math.max(0, endT - waitT) * 0.163;
    } else {
      const lastSeg = note.slideSegments?.[note.slideSegments.length - 1];
      if (lastSeg) {
        const r = lastSeg.lastZoneRatio ?? 0.163;
        lastZoneDuration = Math.max(0, lastSeg.endTime - lastSeg.startTime) * r;
      } else {
        lastZoneDuration = Math.max(0, endT - (note.slideWaitTime ?? note.time)) * 0.163;
      }
    }
    return { t0: endT - lastZoneDuration, lastZoneDuration, endT };
  }

  private onlyLastSlideSegmentLeft(st: NoteRuntimeState): boolean {
    const queues = st.slideQueues;
    if (!queues || queues.length === 0) return false;
    return queues.every((q) => Math.max(0, q.segments.length - q.cursor) <= 1);
  }

  private findBestRingNoteOnLane(
    btn: number,
    now: number,
    maxWindowSec = JUDGE_WINDOWS.TAP_GOOD
  ): NoteRuntimeState | null {
    for (const st of this.states) {
      const n = st.note;
      if (st.judged) continue;
      if (n.kind !== 'tap' && n.kind !== 'star' && n.kind !== 'hold') continue;
      if (n.kind === 'hold' && st.headHit) continue;
      if (n.button !== btn) continue;
      const delta = now - n.time;
      if (delta < -maxWindowSec) break;
      if (Math.abs(delta) <= maxWindowSec) {
        return st;
      }
    }
    return null;
  }

  private consumeRingNoteOnLane(
    btn: number,
    now: number,
    events: JudgeEvent[],
    maxWindowSec = JUDGE_WINDOWS.TAP_GOOD,
    source: 'button' | 'innerA' = 'button'
  ): boolean {
    const best = this.findBestRingNoteOnLane(btn, now, maxWindowSec);
    if (!best) return false;
    const delta = now - best.note.time;
    // Same-stroke physical debounce: if the same lane just consumed a hit via inner A-zone within 28ms
    // (or outer button within 28ms), suppress early GOOD/GREAT echo from the same single stroke crossing A<->button!
    if (
      source === 'button' &&
      now - this.lastLaneInnerHitTime[btn] < 0.028 &&
      delta < -JUDGE_WINDOWS.TAP_P_LOW
    ) {
      return false;
    }
    if (
      source === 'innerA' &&
      now - this.lastLaneBtnHitTime[btn] < 0.028 &&
      delta < -JUDGE_WINDOWS.TAP_P_LOW
    ) {
      return false;
    }

    const grade = classifyTapDelta(Math.abs(delta), best.note.isEx);
    if (!grade) return false;

    if (source === 'innerA') this.lastLaneInnerHitTime[btn] = now;
    else this.lastLaneBtnHitTime[btn] = now;

    if (best.note.kind === 'hold') {
      if (best.note.duration <= 0.001) {
        events.push(this.finalizeNote(best, grade, delta, now));
      } else {
        best.headHit = true;
        best.headGrade = grade;
        best.headDeltaSec = delta;
      }
    } else {
      events.push(this.finalizeNote(best, grade, delta, now));
    }
    return true;
  }

  step(now: number, dt: number, hw: HardwareState): JudgeEvent[] {
    const events: JudgeEvent[] = [];
    const consumedSensorDown = new Set<SensorId>();

    // 1. Handle physical outer button rising edges
    for (let btn = 0; btn < 8; btn++) {
      if (hw.buttonEdges[btn] === 'down') {
        this.consumeRingNoteOnLane(btn, now, events, JUDGE_WINDOWS.TAP_GOOD, 'button');
      }
    }

    // 2. Handle capacitive touch rising edges:
    //    For A0..A7 sensors, compare candidate Touch vs candidate Ring Tap by |delta| so a future Touch 190ms away
    //    NEVER steals a sensor edge from an on-beat Ring Tap 20ms away!
    for (const sid of Object.keys(hw.sensorEdges)) {
      if (hw.sensorEdges[sid] !== 'down') continue;

      let matchedTouch: NoteRuntimeState | null = null;
      for (const st of this.states) {
        const n = st.note;
        if (st.judged) continue;
        if (n.kind !== 'touch' && n.kind !== 'touchHold') continue;
        if (n.kind === 'touchHold' && st.headHit) continue;
        if (n.sensorId !== sid) continue;
        const delta = now - n.time;
        if (delta < -JUDGE_WINDOWS.TOUCH_EARLY_MAX) break;
        if (delta <= JUDGE_WINDOWS.TOUCH_GOOD) {
          matchedTouch = st;
          break;
        }
      }

      let matchedRingBtn = -1;
      let matchedRing: NoteRuntimeState | null = null;
      let ringMaxWin = JUDGE_WINDOWS.TAP_GOOD;
      if (sid.startsWith('A')) {
        const btn = parseInt(sid.slice(1), 10);
        if (!Number.isNaN(btn) && btn >= 0 && btn < 8) {
          const usedBySlide = this.isSensorActiveForSlide(sid, now);
          ringMaxWin = usedBySlide ? JUDGE_WINDOWS.TAP_P_HIGH : JUDGE_WINDOWS.TAP_GOOD;
          matchedRing = this.findBestRingNoteOnLane(btn, now, ringMaxWin);
          if (matchedRing) matchedRingBtn = btn;
        }
      }

      // Pick whichever candidate is closer to its beat (prefer Touch only on ties)
      const preferRing =
        matchedRing !== null &&
        (matchedTouch === null ||
          Math.abs(now - matchedRing.note.time) + 0.015 < Math.abs(now - matchedTouch.note.time));

      if (preferRing && matchedRingBtn >= 0) {
        if (this.consumeRingNoteOnLane(matchedRingBtn, now, events, ringMaxWin, 'innerA')) {
          consumedSensorDown.add(sid);
          continue;
        }
      }

      if (matchedTouch) {
        const delta = now - matchedTouch.note.time;
        const grade = classifyTouchDelta(delta, matchedTouch.note.isEx);
        if (grade) {
          consumedSensorDown.add(sid);
          if (matchedTouch.note.kind === 'touchHold') {
            matchedTouch.headHit = true;
            matchedTouch.headGrade = grade;
            matchedTouch.headDeltaSec = delta;
          } else {
            events.push(this.finalizeNote(matchedTouch, grade, delta, now));
          }
          continue;
        }
      }

      if (matchedRingBtn >= 0) {
        if (this.consumeRingNoteOnLane(matchedRingBtn, now, events, ringMaxWin, 'innerA')) {
          consumedSensorDown.add(sid);
        }
      }
    }

    // 3. Update active Holds, TouchHolds, Slides, and Miss timeouts
    for (const st of this.states) {
      if (st.judged) continue;
      const n = st.note;

      if (n.time - now > 1.0) break;

      if (n.kind === 'tap' || n.kind === 'star') {
        if (now - n.time > JUDGE_WINDOWS.TAP_GOOD) {
          events.push(this.finalizeNote(st, 'MISS', now - n.time, now));
        }
      } else if (n.kind === 'touch') {
        if (now - n.time > JUDGE_WINDOWS.TOUCH_GOOD) {
          events.push(this.finalizeNote(st, 'MISS', now - n.time, now));
        }
      } else if (n.kind === 'hold' || n.kind === 'touchHold') {
        const windowMiss = n.kind === 'hold' ? JUDGE_WINDOWS.TAP_GOOD : JUDGE_WINDOWS.TOUCH_GOOD;
        if (!st.headHit) {
          if (now - n.time > windowMiss) {
            events.push(this.finalizeNote(st, 'MISS', now - n.time, now));
          }
        } else {
          // Hold stays active if either mechanical button OR corresponding inner A-zone is held!
          const isHeld =
            n.kind === 'hold'
              ? hw.buttons[n.button] || Boolean(hw.sensors[`A${n.button}`])
              : Boolean(hw.sensors[n.sensorId!]);
          const segStart = Math.max(now - dt, st.evalStartSec);
          const segEnd = Math.min(now, st.evalEndSec);
          if (segEnd > segStart && isHeld) {
            st.heldTimeSec += segEnd - segStart;
          }
          if (now >= n.time + n.duration) {
            const evalTotal = Math.max(0, st.evalEndSec - st.evalStartSec);
            const ratio = evalTotal <= 0.005 ? 1.0 : Math.min(1, st.heldTimeSec / evalTotal);
            const finalGrade = this.combineHoldGrade(st.headGrade!, ratio);
            events.push(this.finalizeNote(st, finalGrade, st.headDeltaSec, now));
          }
        }
      } else if (n.kind === 'slide') {
        const endT = n.slideEndTime ?? n.time + n.duration;
        const queues = st.slideQueues ?? [];
        // Authentic maimai DX: Slide progress starts being recorded 50ms before the star-head time,
        // including early sliding during the wait beat.
        const progressStart = n.time - 0.05;

        if (now >= progressStart && queues.length > 0) {
          for (const q of queues) {
            if (!q.completed) this.advanceSlideQueue(q, hw.sensors);
          }

          if (n.wifiBranches && queues.length > 1) {
            let minFraction = 1;
            for (const q of queues) {
              const total = Math.max(1, q.segments.length);
              minFraction = Math.min(minFraction, q.cursor / total);
            }
            const displayTotal = n.slideCheckpoints?.length ?? 4;
            st.slideCursor = minFraction * displayTotal;
          } else if (queues[0]) {
            st.slideCursor = queues[0].cursor;
          }

          if (queues.length > 0 && queues.every((q) => q.completed)) {
            if (st.slideCompletedAt === undefined) st.slideCompletedAt = now;
            // Authentic earliest settlement guard: hold an ultra-early completion until
            // the wait-start minus 33 frames (550ms) checkpoint before displaying judgement.
            const earliestSettle = (n.slideWaitTime ?? n.time) - 0.55;
            if (now >= earliestSettle) {
              const { t0, lastZoneDuration } = this.getSlideTiming(n);
              const delta = st.slideCompletedAt - t0;
              const grade = classifySlideDelta(delta, lastZoneDuration);
              events.push(this.finalizeNote(st, grade, delta, now));
              continue;
            }
          }
        }

        if (now - endT > JUDGE_WINDOWS.SLIDE_MISS_LATE) {
          const { t0 } = this.getSlideTiming(n);
          const rescued = this.onlyLastSlideSegmentLeft(st);
          const delta = rescued ? now - t0 : now - endT;
          events.push(this.finalizeNote(st, rescued ? 'GOOD' : 'MISS', delta, now));
        }
      }
    }

    return events;
  }

  private combineHoldGrade(head: JudgementGrade, holdRatio: number): JudgementGrade {
    // Authentic maimai DX hold rule: releasing early can ONLY downgrade, NEVER upgrade head judgement!
    let holdCap: JudgementGrade = 'CRITICAL';
    if (holdRatio >= 0.85) holdCap = 'CRITICAL';
    else if (holdRatio >= 0.65) holdCap = 'PERFECT_LOW';
    else if (holdRatio >= 0.40) holdCap = 'GREAT_HIGH';
    else if (holdRatio >= 0.15) holdCap = 'GOOD';
    else holdCap = 'MISS';
    return worseGrade(head, holdCap);
  }

  private finalizeNote(
    st: NoteRuntimeState,
    grade: JudgementGrade,
    deltaSec: number,
    now: number
  ): JudgeEvent {
    st.judged = true;
    st.grade = grade;

    const sc = scoreForNote(st.note, grade);
    this.baseScore += sc.base;
    this.breakBonus += sc.bonus;
    this.dxScore += sc.dx;
    this.judgedCount++;

    if (st.note.isBreak && grade !== 'CRITICAL') {
      this.breakNonCritical++;
    }

    if (grade === 'MISS') {
      this.combo = 0;
      this.counts.miss++;
    } else {
      this.combo++;
      if (this.combo > this.maxCombo) this.maxCombo = this.combo;
      if (grade === 'CRITICAL') this.counts.critical++;
      else if (grade === 'PERFECT_HIGH' || grade === 'PERFECT_LOW') this.counts.perfect++;
      else if (grade === 'GREAT_HIGH' || grade === 'GREAT_MID' || grade === 'GREAT_LOW')
        this.counts.great++;
      else if (grade === 'GOOD') this.counts.good++;
    }

    let timing: JudgeTimingTag = 'EXACT';
    if (grade !== 'CRITICAL' && grade !== 'MISS') {
      if (deltaSec < -0.002) {
        timing = 'FAST';
        this.fastCount++;
      } else if (deltaSec > 0.002) {
        timing = 'LATE';
        this.lateCount++;
      }
    }

    let screenPos = ringNormPos(st.note.button);
    if (st.note.kind === 'touch' || st.note.kind === 'touchHold') {
      screenPos = sensorNormPos(st.note.sensorId!);
    } else if (st.note.kind === 'slide' && st.note.slideSegments?.length) {
      const lastSeg = st.note.slideSegments[st.note.slideSegments.length - 1];
      screenPos = ringNormPos(lastSeg.endBtn);
    }

    const ev: JudgeEvent = {
      noteId: st.note.id,
      kind: st.note.kind,
      isBreak: st.note.isBreak,
      isEx: st.note.isEx,
      hasFirework: st.note.hasFirework,
      grade,
      timing,
      deltaMs: deltaSec * 1000,
      time: now,
      screenPos,
      button: st.note.button,
      sensorId: st.note.sensorId,
    };
    this.allEvents.push(ev);
    return ev;
  }

  getScore(): ScoreSnapshot {
    const basePart =
      this.chart.summary.baseMaxScore > 0
        ? (this.baseScore / this.chart.summary.baseMaxScore) * 100
        : 0;
    const bonusPart =
      this.chart.summary.breakBonusMax > 0
        ? (this.breakBonus / this.chart.summary.breakBonusMax) * 1.0
        : 0;
    const achievement = basePart + bonusPart;

    return {
      achievement,
      baseScore: this.baseScore,
      baseMaxScore: this.chart.summary.baseMaxScore,
      breakBonus: this.breakBonus,
      breakBonusMax: this.chart.summary.breakBonusMax,
      dxScore: this.dxScore,
      dxScoreMax: this.chart.summary.totalNotes * 3,
      combo: this.combo,
      maxCombo: this.maxCombo,
      judgedCount: this.judgedCount,
      totalNotes: this.chart.summary.totalNotes,
      counts: { ...this.counts },
      fastCount: this.fastCount,
      lateCount: this.lateCount,
      rank: achievementToRank(achievement),
      isAPPlusPace: this.isAPPlusPace(),
    };
  }
}
