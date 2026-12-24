import { CABINET } from './cabinetGeometry';
import type { ChoreographyPlan } from './choreographer';
import type { HandSide, ParsedChart, SlideConnection, SlideConnectionOutcome, Vec2 } from './types';

function dist2DNorm(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Identify nominal 1-to-1 connections between independent sequential slides
 * where the previous slide's end button and endpoint coincide with the next slide's
 * start button and nominal wait time (mirroring MaiPlay's SlideConnections.Analyze).
 * Forking and converging branches are excluded so the beam search handles them freely.
 */
export function analyzeSlideConnections(chart: ParsedChart): SlideConnection[] {
  const slides = chart.notes
    .filter(
      (n) =>
        n.kind === 'slide' &&
        !n.wifiBranches &&
        n.slideSegments !== undefined &&
        n.slideSegments.length > 0
    )
    .sort((a, b) => (a.slideWaitTime ?? a.time) - (b.slideWaitTime ?? b.time));

  const byStartBtn = new Map<number, typeof slides>();
  for (const s of slides) {
    const startBtn = s.slideSegments![0].startBtn;
    const arr = byStartBtn.get(startBtn) ?? [];
    arr.push(s);
    byStartBtn.set(startBtn, arr);
  }

  const candidates: SlideConnection[] = [];
  for (const before of slides) {
    const beforeSegs = before.slideSegments!;
    const prevLast = beforeSegs[beforeSegs.length - 1];
    const beforeWait = before.slideWaitTime ?? before.time;
    const beforeEnd = before.slideEndTime ?? before.time + before.duration;
    const prevEndPt = prevLast.path2D[prevLast.path2D.length - 1];

    const nextCandidates = byStartBtn.get(prevLast.endBtn);
    if (!nextCandidates) continue;

    for (const after of nextCandidates) {
      const afterWait = after.slideWaitTime ?? after.time;
      if (afterWait > beforeEnd + 0.036) break;
      if (after.id === before.id || afterWait <= beforeWait + 1e-4) continue;
      if (Math.abs(afterWait - beforeEnd) > 0.035) continue;

      const afterFirst = after.slideSegments![0];
      const nextStartPt = afterFirst.path2D[0];
      if (!prevEndPt || !nextStartPt) continue;
      if (dist2DNorm(prevEndPt, nextStartPt) > 0.08) continue;

      candidates.push({
        previousId: before.id,
        nextId: after.id,
        time: beforeEnd,
      });
    }
  }

  const outCount = new Map<number, number>();
  const inCount = new Map<number, number>();
  for (const c of candidates) {
    outCount.set(c.previousId, (outCount.get(c.previousId) ?? 0) + 1);
    inCount.set(c.nextId, (inCount.get(c.nextId) ?? 0) + 1);
  }

  return candidates.filter(
    (c) => outCount.get(c.previousId) === 1 && inCount.get(c.nextId) === 1
  );
}

/**
 * Measure realized continuity and relay outcomes for all nominal slide connections
 * across the scheduled Left/Right hand timelines.
 */
export function measureSlideConnections(
  chart: ParsedChart,
  plan: ChoreographyPlan
): SlideConnectionOutcome[] {
  const connections = analyzeSlideConnections(chart);
  if (connections.length === 0) return [];

  interface SlideRef {
    side: HandSide;
    index: number;
    startTime: number;
    endTime: number;
    start2D: Vec2;
    end2D: Vec2;
  }

  const byNoteId = new Map<number, SlideRef | 'ambiguous'>();
  for (const tl of [plan.left, plan.right]) {
    for (let idx = 0; idx < tl.tasks.length; idx++) {
      const task = tl.tasks[idx];
      if (task.kind !== 'slide') continue;
      for (const nid of task.noteIds) {
        if (byNoteId.has(nid)) {
          byNoteId.set(nid, 'ambiguous');
        } else {
          byNoteId.set(nid, {
            side: tl.side,
            index: idx,
            startTime: task.startTime,
            endTime: task.endTime,
            start2D: task.start2D,
            end2D: task.end2D,
          });
        }
      }
    }
  }

  const outcomes: SlideConnectionOutcome[] = [];
  for (const link of connections) {
    const prevRaw = byNoteId.get(link.previousId);
    const nextRaw = byNoteId.get(link.nextId);
    const prev = prevRaw && prevRaw !== 'ambiguous' ? prevRaw : undefined;
    const next = nextRaw && nextRaw !== 'ambiguous' ? nextRaw : undefined;

    if (!prev || !next) {
      outcomes.push({
        previousId: link.previousId,
        nextId: link.nextId,
        time: link.time,
        previousHand: prev?.side,
        nextHand: next?.side,
        contactGapSec: 0,
        endpointDistanceMm: 0,
        continuous: false,
        isRelay: false,
      });
      continue;
    }

    const gapSec = Math.max(0, next.startTime - prev.endTime);
    const distMm = dist2DNorm(prev.end2D, next.start2D) * CABINET.SCREEN_RADIUS * 1000;
    const isAdjacentSameHand = prev.side === next.side && next.index === prev.index + 1;
    const continuous = isAdjacentSameHand && gapSec <= 0.015;
    const isRelay = prev.side !== next.side;

    outcomes.push({
      previousId: link.previousId,
      nextId: link.nextId,
      time: link.time,
      previousHand: prev.side,
      nextHand: next.side,
      contactGapSec: gapSec,
      endpointDistanceMm: distMm,
      continuous,
      isRelay,
    });
  }

  return outcomes;
}
