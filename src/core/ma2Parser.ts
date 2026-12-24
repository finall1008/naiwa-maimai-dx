import { buildSlideGeometry, buildWifiBranches } from './cabinetGeometry';
import type {
  BpmPoint,
  ChartNote,
  ParsedChart,
  SensorId,
  SlideSegment,
  SlideShape,
} from './types';

interface RawSlideRef {
  note: ChartNote;
  endTick: number;
  endBtn: number;
}

const LEGACY_OP_MAP: Record<string, string> = {
  BRK: 'BRTAP',
  XTP: 'EXTAP',
  XHO: 'EXHLD',
  BST: 'BRSTR',
  XST: 'EXSTR',
};

const BARE_KINDS = new Set([
  'TAP', 'STR', 'HLD', 'TTP', 'THO',
  'SI_', 'SCL', 'SCR', 'SUL', 'SUR', 'SSL', 'SSR',
  'SV_', 'SXL', 'SXR', 'SLL', 'SLR', 'SF_',
]);

/**
 * Map official SEGA .ma2 slide opcodes to internal SlideShape + optional midBtn (for grand V SLL/SLR).
 *  - SUL / SUR -> p / q inner loop (SXL / SXR)
 *  - SXL / SXR -> pp / qq outer loop (SPP / SQQ)
 *  - SSL / SSR -> s / z lightning (SLL / SLR)
 *  - SLL / SLR -> grand V via (startBtn - 2) or (startBtn + 2) (SVB)
 */
function mapMa2SlideOp(
  body: string,
  startBtn: number
): { shape: SlideShape; midBtn?: number } | null {
  switch (body) {
    case 'SI_':
      return { shape: 'SI_' };
    case 'SCL':
      return { shape: 'SCL' };
    case 'SCR':
      return { shape: 'SCR' };
    case 'SF_':
      return { shape: 'SF_' };
    case 'SV_':
      return { shape: 'SV_' };
    case 'SUL':
      return { shape: 'SXL' };
    case 'SUR':
      return { shape: 'SXR' };
    case 'SXL':
      return { shape: 'SPP' };
    case 'SXR':
      return { shape: 'SQQ' };
    case 'SSL':
      return { shape: 'SLL' };
    case 'SSR':
      return { shape: 'SLR' };
    case 'SLL':
      return { shape: 'SVB', midBtn: (startBtn + 6) % 8 };
    case 'SLR':
      return { shape: 'SVB', midBtn: (startBtn + 2) % 8 };
    default:
      return null;
  }
}

/**
 * Parse official SEGA maimai DX .ma2 format with exact BPM change timeline,
 * chain slides (CN*), Break/EX flags, Each (simultaneous) tagging, and DX max score verification.
 */
export function parseMa2Chart(
  ma2Text: string,
  meta: {
    title: string;
    artist: string;
    difficulty: string;
    level: string;
    audioOffsetSec: number;
  }
): ParsedChart {
  const lines = ma2Text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let resolution = 384;
  let defaultBpm = 120;
  const rawBpms: { tick: number; bpm: number }[] = [];

  for (const line of lines) {
    const p = line.split(/\s+/);
    if (p[0] === 'RESOLUTION') {
      const r = parseInt(p[1], 10);
      if (r > 0) resolution = r;
    } else if (p[0] === 'BPM_DEF') {
      const b = parseFloat(p[1]);
      if (b > 0) defaultBpm = b;
    } else if (p[0] === 'BPM') {
      const bar = parseInt(p[1], 10);
      const tick = parseInt(p[2], 10);
      const bpm = parseFloat(p[3]);
      if (!Number.isNaN(bar) && !Number.isNaN(tick) && bpm > 0) {
        rawBpms.push({ tick: bar * resolution + tick, bpm });
      }
    }
  }

  rawBpms.sort((a, b) => a.tick - b.tick);
  if (rawBpms.length === 0 || rawBpms[0].tick > 0) {
    rawBpms.unshift({ tick: 0, bpm: defaultBpm });
  }

  // Deduplicate same-tick BPM entries keeping the last one
  const bpms: BpmPoint[] = [];
  const ticksPerBeat = resolution / 4; // 96 for 384 res (4/4)
  for (let i = 0; i < rawBpms.length; i++) {
    const cur = rawBpms[i];
    if (bpms.length > 0 && bpms[bpms.length - 1].tick === cur.tick) {
      bpms[bpms.length - 1].bpm = cur.bpm;
      continue;
    }
    if (bpms.length === 0) {
      bpms.push({ tick: cur.tick, time: meta.audioOffsetSec, bpm: cur.bpm });
    } else {
      const prev = bpms[bpms.length - 1];
      const dt = ((cur.tick - prev.tick) / ticksPerBeat) * (60 / prev.bpm);
      bpms.push({ tick: cur.tick, time: prev.time + dt, bpm: cur.bpm });
    }
  }

  function tickToSec(tick: number): number {
    let idx = 0;
    for (let i = 1; i < bpms.length; i++) {
      if (bpms[i].tick <= tick) idx = i;
      else break;
    }
    const seg = bpms[idx];
    return seg.time + ((tick - seg.tick) / ticksPerBeat) * (60 / seg.bpm);
  }

  const notes: ChartNote[] = [];
  const activeSlideChains: RawSlideRef[] = [];
  let nextId = 1;

  for (const line of lines) {
    const p = line.split(/\s+/);
    let op = p[0];
    if (!op) continue;
    if (op in LEGACY_OP_MAP) {
      op = LEGACY_OP_MAP[op];
    } else if (BARE_KINDS.has(op)) {
      op = 'NM' + op;
    }
    if (op.length !== 5) continue;

    const prefix = op.slice(0, 2); // NM, BR, EX, BX, CN
    const body = op.slice(2);

    if (
      prefix !== 'NM' &&
      prefix !== 'BR' &&
      prefix !== 'EX' &&
      prefix !== 'BX' &&
      prefix !== 'CN'
    ) {
      continue;
    }

    const bar = parseInt(p[1], 10);
    const localTick = parseInt(p[2], 10);
    if (Number.isNaN(bar) || Number.isNaN(localTick)) continue;
    const absTick = bar * resolution + localTick;
    const time = tickToSec(absTick);
    const isBreak = prefix === 'BR' || prefix === 'BX';
    const isEx = prefix === 'EX' || prefix === 'BX';

    if (body === 'TAP' || body === 'STR') {
      const button = parseInt(p[3], 10);
      notes.push({
        id: nextId++,
        kind: body === 'STR' ? 'star' : 'tap',
        isBreak,
        isEx,
        isEach: false,
        time,
        duration: 0,
        button,
        bar,
        tick: localTick,
        rawOp: op,
      });
    } else if (body === 'HLD') {
      const button = parseInt(p[3], 10);
      const durTicks = parseInt(p[4], 10);
      const endTime = tickToSec(absTick + durTicks);
      notes.push({
        id: nextId++,
        kind: 'hold',
        isBreak,
        isEx,
        isEach: false,
        time,
        duration: durTicks <= 0 ? 0 : Math.max(0.005, endTime - time),
        button,
        bar,
        tick: localTick,
        rawOp: op,
      });
    } else if (body === 'TTP') {
      // NMTTP bar tick index regionGroup fireworkFlag size
      const idx = parseInt(p[3], 10);
      const region = p[4]; // A, B, C, D, E
      const firework = parseInt(p[5], 10) === 1;
      const sensorId: SensorId = region === 'C' ? 'C0' : `${region}${idx}`;
      notes.push({
        id: nextId++,
        kind: 'touch',
        isBreak,
        isEx,
        isEach: false,
        time,
        duration: 0,
        button: idx,
        sensorId,
        hasFirework: firework,
        bar,
        tick: localTick,
        rawOp: op,
      });
    } else if (body === 'THO') {
      // NMTHO bar tick index durTicks regionGroup fireworkFlag size
      const idx = parseInt(p[3], 10);
      const durTicks = parseInt(p[4], 10);
      const region = p[5];
      const firework = parseInt(p[6], 10) === 1;
      const endTime = tickToSec(absTick + durTicks);
      const sensorId: SensorId = region === 'C' ? 'C0' : `${region}${idx}`;
      notes.push({
        id: nextId++,
        kind: 'touchHold',
        isBreak,
        isEx,
        isEach: false,
        time,
        duration: Math.max(0.01, endTime - time),
        button: idx,
        sensorId,
        hasFirework: firework,
        bar,
        tick: localTick,
        rawOp: op,
      });
    } else {
      const startBtn = parseInt(p[3], 10);
      const slideMap = mapMa2SlideOp(body, startBtn);
      if (!slideMap) continue;
      const { shape, midBtn } = slideMap;
      const waitTicks = parseInt(p[4], 10);
      const durTicks = parseInt(p[5], 10);
      const endBtn = parseInt(p[6], 10);
      const startMoveTick = absTick + waitTicks;
      const endTick = startMoveTick + durTicks;
      const startMoveTime = tickToSec(startMoveTick);
      const endTime = tickToSec(endTick);
      const geom = buildSlideGeometry(shape, startBtn, endBtn, midBtn);

      const seg: SlideSegment = {
        shape,
        startBtn,
        endBtn,
        midBtn,
        startTime: startMoveTime,
        endTime,
        path2D: geom.path2D,
        checkpoints: geom.checkpoints,
        lastZoneRatio: geom.lastZoneRatio,
      };

      if (prefix === 'CN') {
        // Attach to earliest open slide tail matching endTick & endBtn (matches official SEGA CN chaining order)
        let matched: RawSlideRef | undefined;
        for (let i = 0; i < activeSlideChains.length; i++) {
          const cand = activeSlideChains[i];
          if (Math.abs(cand.endTick - absTick) <= 2 && cand.endBtn === startBtn) {
            matched = cand;
            break;
          }
        }
        // Fallback: same endTick even if button jumps (rare ma2 quirk)
        if (!matched) {
          for (let i = 0; i < activeSlideChains.length; i++) {
            const cand = activeSlideChains[i];
            if (Math.abs(cand.endTick - absTick) <= 2) {
              matched = cand;
              break;
            }
          }
        }
        if (matched) {
          matched.note.slideSegments!.push(seg);
          matched.note.slideEndTime = endTime;
          // Merge checkpoints avoiding duplicate consecutive identical primary zone
          const prevCps = matched.note.slideCheckpoints!;
          for (let ci = 0; ci < seg.checkpoints.length; ci++) {
            const cp = seg.checkpoints[ci];
            if (ci === 0 && prevCps.length > 0 && prevCps[prevCps.length - 1][0] === cp[0]) {
              continue;
            }
            prevCps.push(cp);
          }
          matched.endTick = endTick;
          matched.endBtn = endBtn;
        } else {
          // If truly orphaned, treat as standalone normal slide
          const slideNote: ChartNote = {
            id: nextId++,
            kind: 'slide',
            isBreak: false,
            isEx: false,
            isEach: false,
            time,
            duration: endTime - startMoveTime,
            button: startBtn,
            slideWaitTime: startMoveTime,
            slideEndTime: endTime,
            slideSegments: [seg],
            slideCheckpoints: [...seg.checkpoints],
            bar,
            tick: localTick,
            rawOp: op,
          };
          notes.push(slideNote);
          activeSlideChains.push({ note: slideNote, endTick, endBtn });
        }
      } else {
        const slideNote: ChartNote = {
          id: nextId++,
          kind: 'slide',
          isBreak,
          isEx,
          isEach: false,
          time,
          duration: endTime - startMoveTime,
          button: startBtn,
          slideWaitTime: startMoveTime,
          slideEndTime: endTime,
          slideSegments: [seg],
          slideCheckpoints: [...seg.checkpoints],
          wifiBranches: shape === 'SF_' ? buildWifiBranches(startBtn, endBtn) : undefined,
          bar,
          tick: localTick,
          rawOp: op,
        };
        notes.push(slideNote);
        activeSlideChains.push({ note: slideNote, endTick, endBtn });
      }
    }
  }

  // Sort notes chronologically
  notes.sort((a, b) => a.time - b.time || a.id - b.id);

  // Mark "Each" (simultaneous notes at the same tick/time)
  const byTimeBucket = new Map<number, ChartNote[]>();
  for (const n of notes) {
    if (n.kind === 'slide') continue;
    const key = Math.round(n.time * 1000);
    const list = byTimeBucket.get(key) ?? [];
    list.push(n);
    byTimeBucket.set(key, list);
  }
  for (const list of byTimeBucket.values()) {
    if (list.length >= 2) {
      // Only mark non-break notes as yellow Each (breaks keep red-gold tint)
      const nonTouch = list.filter((n) => n.kind !== 'touch' && n.kind !== 'touchHold');
      if (nonTouch.length >= 2) {
        for (const n of nonTouch) n.isEach = true;
      }
      const touches = list.filter((n) => n.kind === 'touch' || n.kind === 'touchHold');
      if (touches.length >= 2) {
        for (const n of touches) n.isEach = true;
      }
    }
  }
  // Mark simultaneous slides (same slideWaitTime)
  const slidesByStart = new Map<number, ChartNote[]>();
  for (const n of notes) {
    if (n.kind !== 'slide') continue;
    const key = Math.round((n.slideWaitTime ?? n.time) * 1000);
    const list = slidesByStart.get(key) ?? [];
    list.push(n);
    slidesByStart.set(key, list);
  }
  for (const list of slidesByStart.values()) {
    if (list.length >= 2) {
      for (const n of list) n.isEach = true;
    }
  }

  // Compute official DX score totals
  let tapCount = 0;
  let holdCount = 0;
  let slideCount = 0;
  let breakCount = 0;
  let maxEndSec = 0;

  for (const n of notes) {
    const endT =
      n.kind === 'slide'
        ? n.slideEndTime ?? n.time
        : n.time + n.duration;
    if (endT > maxEndSec) maxEndSec = endT;

    if (n.isBreak) {
      breakCount++;
    } else if (n.kind === 'tap' || n.kind === 'star' || n.kind === 'touch') {
      tapCount++;
    } else if (n.kind === 'hold' || n.kind === 'touchHold') {
      holdCount++;
    } else if (n.kind === 'slide') {
      slideCount++;
    }
  }

  const baseMaxScore =
    tapCount * 500 + holdCount * 1000 + slideCount * 1500 + breakCount * 2500;
  const breakBonusMax = breakCount * 100;

  return {
    title: meta.title,
    artist: meta.artist,
    difficulty: meta.difficulty,
    level: meta.level,
    audioOffsetSec: meta.audioOffsetSec,
    resolution,
    bpms,
    notes,
    durationSec: maxEndSec + 3.0,
    summary: {
      totalNotes: notes.length,
      tapCount,
      holdCount,
      slideCount,
      breakCount,
      baseMaxScore,
      breakBonusMax,
    },
  };
}
