import { buildSlideGeometry, buildWifiBranches } from './cabinetGeometry';
import type {
  BpmPoint,
  ChartNote,
  ParsedChart,
  SensorId,
  SlideSegment,
  SlideShape,
} from './types';

export interface SimaiDifficultyInfo {
  diffIndex: number;
  difficulty: 'EASY' | 'BASIC' | 'ADVANCED' | 'EXPERT' | 'MASTER' | 'Re:MASTER' | 'UTAGE';
  level: string;
  designer: string;
}

export interface SimaiMetadata {
  title: string;
  artist: string;
  wholeBpm: number;
  audioOffsetSec: number;
  difficulties: SimaiDifficultyInfo[];
}

const SIMAI_DIFF_NAMES: Record<number, SimaiDifficultyInfo['difficulty']> = {
  1: 'EASY',
  2: 'BASIC',
  3: 'ADVANCED',
  4: 'EXPERT',
  5: 'MASTER',
  6: 'Re:MASTER',
  7: 'UTAGE',
};

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Inspect a simai maidata.txt file to extract metadata and all available &inote_1..7 charts. */
export function inspectSimaiMaidata(maidataText: string): SimaiMetadata {
  const src = stripBom(maidataText);
  const getField = (key: string): string => {
    const m = src.match(new RegExp(`^&${key}=(.*)$`, 'm'));
    return m ? m[1].trim() : '';
  };

  const title = getField('title') || 'Untitled Simai';
  const artist = getField('artist') || '';
  const wholeBpm = parseFloat(getField('wholebpm')) || 120;
  const audioOffsetSec = parseFloat(getField('first')) || 0;

  const difficulties: SimaiDifficultyInfo[] = [];
  for (const idx of [1, 2, 3, 4, 5, 6, 7]) {
    const marker = `&inote_${idx}=`;
    const startIdx = src.indexOf(marker);
    if (startIdx < 0) continue;
    const afterStart = src.slice(startIdx + marker.length);
    const nextKeyMatch = afterStart.match(/\r?\n&[a-zA-Z0-9_]+=/);
    const rawSection =
      nextKeyMatch && nextKeyMatch.index !== undefined
        ? afterStart.slice(0, nextKeyMatch.index)
        : afterStart;
    const cleaned = rawSection.replace(/\|\|[^\r\n]*/g, '').replace(/\s+/g, '');
    if (cleaned.length < 4 || !/[1-8ABCDE]/.test(cleaned)) continue;
    difficulties.push({
      diffIndex: idx,
      difficulty: SIMAI_DIFF_NAMES[idx] ?? 'MASTER',
      level: getField(`lv_${idx}`) || '?',
      designer: getField(`des_${idx}`) || getField('des') || '',
    });
  }

  return { title, artist, wholeBpm, audioOffsetSec, difficulties };
}

/**
 * Full-spec simai (maidata.txt) parser matching official SEGA maimai DX chart semantics.
 * Supports:
 *  - Dynamic BPM changes `(bpm)` and measure subdivisions `{div}`
 *  - Tap, Break (`b`), EX (`x`), Star, Hold (`h[div:cnt]` & `h[wait##dur]` & 0-length `h`)
 *  - Touch (`A1..E8`, `C`/`C1`/`C2`, firework `f`) & TouchHold (`Ch[div:cnt]`)
 *  - All Slide shapes: `-`, `<`, `>`, `^`, `v`, `V`, `p`, `q`, `pp`, `qq`, `s`, `z`, `w`
 *  - Multi-segment chain slides (`1-5-3[8:1]`, `1>3[16:3]<5[16:3]`), same-star branching (`*`),
 *    Break/EX slides (`b`/`x` before or after `[dur]`), and pseudo-each (`` ` ``).
 */
export function parseSimaiChart(
  maidataText: string,
  difficultyIndex: number, // 5 = MASTER, 6 = Re:MASTER
  metaOverride?: Partial<{
    title: string;
    artist: string;
    difficulty: string;
    level: string;
    audioOffsetSec: number;
  }>
): ParsedChart {
  const src = stripBom(maidataText);
  const getField = (key: string): string => {
    const m = src.match(new RegExp(`^&${key}=(.*)$`, 'm'));
    return m ? m[1].trim() : '';
  };

  const title = metaOverride?.title || getField('title') || 'Unknown';
  const artist = metaOverride?.artist || getField('artist') || '';
  const diffName =
    metaOverride?.difficulty ||
    SIMAI_DIFF_NAMES[difficultyIndex] ||
    `LV_${difficultyIndex}`;
  const level = metaOverride?.level || getField(`lv_${difficultyIndex}`) || '?';
  const audioOffsetSec =
    metaOverride?.audioOffsetSec ?? (parseFloat(getField('first')) || 0);

  // Extract &inote_<difficultyIndex>=... up to next top-level &key= or EOF
  const marker = `&inote_${difficultyIndex}=`;
  const startIdx = src.indexOf(marker);
  if (startIdx < 0) {
    throw new Error(`Missing &inote_${difficultyIndex} in maidata.txt for ${title}`);
  }
  const afterStart = src.slice(startIdx + marker.length);
  const nextKeyMatch = afterStart.match(/\r?\n&[a-zA-Z0-9_]+=/);
  const rawSection = nextKeyMatch && nextKeyMatch.index !== undefined
    ? afterStart.slice(0, nextKeyMatch.index)
    : afterStart;
  const rawBody = rawSection
    .replace(/\|\|[^\r\n]*/g, '')
    .replace(/\r?\n/g, '')
    .replace(/\s+/g, '');

  const bpms: BpmPoint[] = [];
  const notes: ChartNote[] = [];
  let nextId = 1;

  let curBpm = parseFloat(getField('wholebpm')) || 120;
  let curDiv = 4;
  let curTime = audioOffsetSec;
  let stepIndex = 0;
  let curMeasure = 0;

  // Helper: map simai arc symbol `<` or `>` to SCL (CCW) or SCR (CW) depending on startBtn (0..7)
  // Per official simai specification:
  //   `<`: CCW (SCL) if startBtn in {0,1,6,7} (keys 1,2,7,8 — top half); CW (SCR) if startBtn in {2,3,4,5} (keys 3,4,5,6 — bottom half)!
  //   `>`: CW (SCR) if startBtn in {0,1,6,7} (keys 1,2,7,8 — top half); CCW (SCL) if startBtn in {2,3,4,5} (keys 3,4,5,6 — bottom half)!
  function simaiArcToShape(sym: '<' | '>' | '^', startBtn: number, endBtn: number): SlideShape {
    const isTopHalf = startBtn === 0 || startBtn === 1 || startBtn === 6 || startBtn === 7;
    if (sym === '<') return isTopHalf ? 'SCL' : 'SCR';
    if (sym === '>') return isTopHalf ? 'SCR' : 'SCL';
    // `^`: shortest arc direction
    const cw = (((endBtn - startBtn) % 8) + 8) % 8;
    return cw <= 4 ? 'SCR' : 'SCL';
  }

  function parseBracketDuration(
    bracketContent: string,
    bpm: number,
    isSlide: boolean
  ): { waitSec: number; durSec: number } {
    const defaultWait = isSlide ? 60 / bpm : 0;
    if (!bracketContent) return { waitSec: defaultWait, durSec: 0 };

    // Case 1: waitSec##durSec (or ##durSec)
    if (bracketContent.includes('##')) {
      const [wStr, dStr] = bracketContent.split('##');
      const waitSec = wStr ? parseFloat(wStr) : defaultWait;
      if (dStr.includes(':')) {
        const [divS, cntS] = dStr.split(':');
        const div = parseFloat(divS) || 4;
        const cnt = parseFloat(cntS) || 0;
        return { waitSec, durSec: (240 / bpm) * (cnt / div) };
      }
      return { waitSec, durSec: parseFloat(dStr) || 0 };
    }

    // Case 2: bpm#div:cnt or #durSec
    if (bracketContent.includes('#')) {
      const [lhs, rhs] = bracketContent.split('#');
      if (!lhs) {
        return { waitSec: defaultWait, durSec: parseFloat(rhs) || 0 };
      }
      const refBpm = parseFloat(lhs) || bpm;
      if (rhs.includes(':')) {
        const [divS, cntS] = rhs.split(':');
        const div = parseFloat(divS) || 4;
        const cnt = parseFloat(cntS) || 0;
        return { waitSec: 60 / refBpm, durSec: (240 / refBpm) * (cnt / div) };
      }
      return { waitSec: 60 / refBpm, durSec: parseFloat(rhs) || 0 };
    }

    // Case 3: standard div:cnt
    if (bracketContent.includes(':')) {
      const [divS, cntS] = bracketContent.split(':');
      const div = parseFloat(divS) || 4;
      const cnt = parseFloat(cntS) || 0;
      return { waitSec: defaultWait, durSec: (240 / bpm) * (cnt / div) };
    }

    return { waitSec: defaultWait, durSec: parseFloat(bracketContent) || 0 };
  }

  // Parse one single note token (no `/` or `` ` `` at top level)
  function parseNoteToken(token: string, hitTime: number, bpm: number, barNum: number): void {
    if (!token || token === 'E') return;

    // 1. Touch or TouchHold: starts with A..E
    if (/^[ABCDE]/.test(token)) {
      const region = token[0];
      let idx = 0;
      let rest = token.slice(1);
      if (region === 'C') {
        if (rest.startsWith('1') || rest.startsWith('2')) rest = rest.slice(1);
        idx = 0;
      } else {
        idx = parseInt(rest[0], 10) - 1;
        if (Number.isNaN(idx) || idx < 0 || idx > 7) return;
        rest = rest.slice(1);
      }
      const sensorId: SensorId = region === 'C' ? 'C0' : `${region}${idx}`;
      const hasFirework = rest.includes('f');
      const isHold = rest.includes('h');
      let durSec = 0;
      const bm = rest.match(/\[([^\]]*)\]/);
      if (isHold && bm) {
        durSec = parseBracketDuration(bm[1], bpm, false).durSec;
      }
      notes.push({
        id: nextId++,
        kind: isHold ? 'touchHold' : 'touch',
        isBreak: false,
        isEx: false,
        isEach: false,
        time: hitTime,
        duration: durSec,
        button: idx,
        sensorId,
        hasFirework,
        bar: barNum,
        tick: 0,
        rawOp: isHold ? 'NMTHO' : 'NMTTP',
      });
      return;
    }

    // 2. Shorthand simultaneous two-digit taps like "18" or "27" (pure 2 digits without modifiers)
    if (/^[1-8]{2}$/.test(token)) {
      for (const ch of token) {
        const b = parseInt(ch, 10) - 1;
        notes.push({
          id: nextId++,
          kind: 'tap',
          isBreak: false,
          isEx: false,
          isEach: false,
          time: hitTime,
          duration: 0,
          button: b,
          bar: barNum,
          tick: 0,
          rawOp: 'NMTAP',
        });
      }
      return;
    }

    // 3. Ring note starting with 1..8
    if (!/^[1-8]/.test(token)) return;
    const startBtn = parseInt(token[0], 10) - 1;
    let rest = token.slice(1);

    // Check if it's a Slide (contains any slide shape symbol)
    const hasSlide = /[-<>^vVpqszw]|pp|qq/.test(rest.replace(/\[[^\]]*\]/g, ''));
    if (hasSlide) {
      // Split head modifiers before first slide symbol
      const firstSlideIdx = rest.search(/[-<>^vVpqszw]/);
      const headMods = rest.slice(0, firstSlideIdx);
      const slideRest = rest.slice(firstSlideIdx);

      const headNoStar = headMods.includes('?') || headMods.includes('!');
      const headBreak = headMods.includes('b');
      const headEx = headMods.includes('x');

      if (!headNoStar) {
        notes.push({
          id: nextId++,
          kind: 'star',
          isBreak: headBreak,
          isEx: headEx,
          isEach: false,
          time: hitTime,
          duration: 0,
          button: startBtn,
          bar: barNum,
          tick: 0,
          rawOp: headBreak ? 'BRSTR' : 'NMSTR',
        });
      }

      // Same-star multi-slides separated by `*`
      const branches = slideRest.split('*');
      for (const br of branches) {
        parseSlideBranch(startBtn, br, hitTime, bpm, barNum);
      }
      return;
    }

    // 4. Ring Tap or Hold
    const isBreak = rest.includes('b');
    const isEx = rest.includes('x');
    const isHold = rest.includes('h');
    const isStar = rest.includes('$');
    if (isHold) {
      const bm = rest.match(/\[([^\]]*)\]/);
      const durSec = bm ? parseBracketDuration(bm[1], bpm, false).durSec : 0;
      notes.push({
        id: nextId++,
        kind: 'hold',
        isBreak,
        isEx,
        isEach: false,
        time: hitTime,
        duration: durSec,
        button: startBtn,
        bar: barNum,
        tick: 0,
        rawOp: isBreak ? 'BRHLD' : 'NMHLD',
      });
    } else {
      notes.push({
        id: nextId++,
        kind: isStar ? 'star' : 'tap',
        isBreak,
        isEx,
        isEach: false,
        time: hitTime,
        duration: 0,
        button: startBtn,
        bar: barNum,
        tick: 0,
        rawOp: isBreak ? (isStar ? 'BRSTR' : 'BRTAP') : isStar ? 'NMSTR' : 'NMTAP',
      });
    }
  }

  function parseSlideBranch(
    rootStartBtn: number,
    branchStr: string,
    hitTime: number,
    bpm: number,
    barNum: number
  ): void {
    // Parse one or more chained segments: e.g. "-5[8:1]" or "<3[8:2]>5[8:2]b" or "-5-3[8:1]"
    interface ParsedSegSpec {
      shape: SlideShape;
      startBtn: number;
      endBtn: number;
      midBtn?: number;
      bracket?: string;
    }

    const segSpecs: ParsedSegSpec[] = [];
    let curBtn = rootStartBtn;
    let pos = 0;
    let slideBreak = false;
    let slideEx = false;

    while (pos < branchStr.length) {
      const ch = branchStr[pos];
      if (ch === 'b') {
        slideBreak = true;
        pos++;
        continue;
      }
      if (ch === 'x') {
        slideEx = true;
        pos++;
        continue;
      }

      let shape: SlideShape | null = null;
      let midBtn: number | undefined;
      let endBtn = curBtn;

      if (branchStr.startsWith('pp', pos)) {
        shape = 'SPP';
        pos += 2;
      } else if (branchStr.startsWith('qq', pos)) {
        shape = 'SQQ';
        pos += 2;
      } else if (ch === '-') {
        shape = 'SI_';
        pos++;
      } else if (ch === '<' || ch === '>' || ch === '^') {
        pos++;
        const eb = parseInt(branchStr[pos], 10) - 1;
        endBtn = eb;
        shape = simaiArcToShape(ch, curBtn, eb);
        pos++;
      } else if (ch === 'v') {
        shape = 'SV_';
        pos++;
      } else if (ch === 'V') {
        shape = 'SVB';
        pos++;
        midBtn = parseInt(branchStr[pos], 10) - 1;
        pos++;
      } else if (ch === 'p') {
        shape = 'SXL';
        pos++;
      } else if (ch === 'q') {
        shape = 'SXR';
        pos++;
      } else if (ch === 's') {
        shape = 'SLL';
        pos++;
      } else if (ch === 'z') {
        shape = 'SLR';
        pos++;
      } else if (ch === 'w') {
        shape = 'SF_';
        pos++;
      } else {
        pos++;
        continue;
      }

      // Read endBtn if not already consumed by </>/^
      if (shape !== 'SCL' && shape !== 'SCR') {
        endBtn = parseInt(branchStr[pos], 10) - 1;
        pos++;
      }
      if (
        Number.isNaN(endBtn) ||
        endBtn < 0 ||
        endBtn > 7 ||
        (midBtn !== undefined && (Number.isNaN(midBtn) || midBtn < 0 || midBtn > 7))
      ) {
        continue;
      }

      // Consume any b/x immediately before bracket
      while (pos < branchStr.length && (branchStr[pos] === 'b' || branchStr[pos] === 'x')) {
        if (branchStr[pos] === 'b') slideBreak = true;
        if (branchStr[pos] === 'x') slideEx = true;
        pos++;
      }

      // Optional `[duration]` bracket attached to this segment (or shared at the end of chain)
      let bracket: string | undefined;
      if (pos < branchStr.length && branchStr[pos] === '[') {
        const closeIdx = branchStr.indexOf(']', pos);
        if (closeIdx > pos) {
          bracket = branchStr.slice(pos + 1, closeIdx);
          pos = closeIdx + 1;
        }
      }

      while (pos < branchStr.length && (branchStr[pos] === 'b' || branchStr[pos] === 'x')) {
        if (branchStr[pos] === 'b') slideBreak = true;
        if (branchStr[pos] === 'x') slideEx = true;
        pos++;
      }

      segSpecs.push({ shape, startBtn: curBtn, endBtn, midBtn, bracket });
      curBtn = endBtn;
    }

    if (segSpecs.length === 0) return;

    // Resolve timing across segments (handles both per-segment `[dur]` AND chain-end shared `[dur]`)
    const geoms = segSpecs.map((sp) => buildSlideGeometry(sp.shape, sp.startBtn, sp.endBtn, sp.midBtn));
    const segLengths = geoms.map((g) => {
      let l = 0;
      for (let i = 1; i < g.path2D.length; i++) {
        l += Math.hypot(g.path2D[i].x - g.path2D[i - 1].x, g.path2D[i].y - g.path2D[i - 1].y);
      }
      return Math.max(0.05, l);
    });

    const segments: SlideSegment[] = [];
    const allCheckpoints: SensorId[][] = [];

    let curSegStart = hitTime + 60 / bpm;
    let firstWaitTime = curSegStart;

    let idx = 0;
    while (idx < segSpecs.length) {
      // Find next segment that carries a `[bracket]`
      let endGroup = idx;
      while (endGroup < segSpecs.length && !segSpecs[endGroup].bracket) {
        endGroup++;
      }
      if (endGroup >= segSpecs.length) endGroup = segSpecs.length - 1;
      const bStr = segSpecs[endGroup].bracket ?? '';
      const { waitSec, durSec } = parseBracketDuration(bStr, bpm, true);
      if (idx === 0) {
        curSegStart = hitTime + waitSec;
        firstWaitTime = curSegStart;
      }

      // Distribute durSec proportionally by geometric arc length across [idx..endGroup]
      let groupLen = 0;
      for (let k = idx; k <= endGroup; k++) groupLen += segLengths[k];
      for (let k = idx; k <= endGroup; k++) {
        const sp = segSpecs[k];
        const g = geoms[k];
        const segDur = Math.max(0.015, durSec * (segLengths[k] / groupLen));
        const segEnd = curSegStart + segDur;
        segments.push({
          shape: sp.shape,
          startBtn: sp.startBtn,
          endBtn: sp.endBtn,
          midBtn: sp.midBtn,
          startTime: curSegStart,
          endTime: segEnd,
          path2D: g.path2D,
          checkpoints: g.checkpoints,
          lastZoneRatio: g.lastZoneRatio,
        });
        for (let ci = 0; ci < g.checkpoints.length; ci++) {
          const cp = g.checkpoints[ci];
          if (ci === 0 && allCheckpoints.length > 0 && allCheckpoints[allCheckpoints.length - 1][0] === cp[0]) {
            continue;
          }
          allCheckpoints.push(cp);
        }
        curSegStart = segEnd;
      }
      idx = endGroup + 1;
    }

    const totalEnd = segments[segments.length - 1].endTime;
    const isWifi = segments.length === 1 && segments[0].shape === 'SF_';

    notes.push({
      id: nextId++,
      kind: 'slide',
      isBreak: slideBreak,
      isEx: slideEx,
      isEach: false,
      time: hitTime,
      duration: Math.max(0.02, totalEnd - firstWaitTime),
      button: rootStartBtn,
      slideWaitTime: firstWaitTime,
      slideEndTime: totalEnd,
      slideSegments: segments,
      slideCheckpoints: allCheckpoints,
      wifiBranches: isWifi
        ? buildWifiBranches(segments[0].startBtn, segments[0].endBtn)
        : undefined,
      bar: barNum,
      tick: 0,
      rawOp: `${slideBreak ? 'BR' : 'NM'}${segments[0].shape}`,
    });
  }

  // Main tokenizer scanning comma-delimited steps in `rawBody`
  let cursor = 0;
  let tokenBuf = '';

  const flushStep = (stepStr: string) => {
    const barNum = Math.floor(curMeasure + 1e-6);
    // Strip inline `(bpm)` and `{div}` changes while updating timeline state
    let s = stepStr;
    while (s.length > 0) {
      if (s[0] === '(') {
        const end = s.indexOf(')');
        if (end > 0) {
          const newBpm = parseFloat(s.slice(1, end));
          if (!Number.isNaN(newBpm) && newBpm > 0) {
            curBpm = newBpm;
            bpms.push({ tick: stepIndex * 96, time: curTime, bpm: curBpm });
          }
          s = s.slice(end + 1);
          continue;
        }
      }
      if (s[0] === '{') {
        const end = s.indexOf('}');
        if (end > 0) {
          const newDiv = parseFloat(s.slice(1, end));
          if (!Number.isNaN(newDiv) && newDiv > 0) curDiv = newDiv;
          s = s.slice(end + 1);
          continue;
        }
      }
      break;
    }

    if (s && s !== 'E') {
      // Handle pseudo-each (`) with 1/60s offset if present, and simultaneous `/` groups
      const pseudoParts = s.split('`');
      pseudoParts.forEach((pp, pIdx) => {
        const tHit = curTime + pIdx * (1 / 60);
        const eachParts = pp.split('/');
        for (const ep of eachParts) {
          // Handle mid-token `(bpm)` or `{div}` rare edge cases
          const cleaned = ep.replace(/\([^)]*\)/g, '').replace(/\{[^}]*\}/g, '');
          if (cleaned) parseNoteToken(cleaned, tHit, curBpm, barNum);
        }
      });
    }

    curTime += 240 / (curBpm * curDiv);
    curMeasure += 1 / Math.max(1, curDiv);
    stepIndex++;
  };

  while (cursor < rawBody.length) {
    const ch = rawBody[cursor];
    if (ch === ',') {
      flushStep(tokenBuf);
      tokenBuf = '';
    } else if (
      ch === 'E' &&
      tokenBuf === '' &&
      (cursor === rawBody.length - 1 || !/[1-8]/.test(rawBody[cursor + 1]))
    ) {
      break;
    } else {
      tokenBuf += ch;
    }
    cursor++;
  }
  if (tokenBuf && tokenBuf !== 'E') {
    flushStep(tokenBuf);
  }

  if (bpms.length === 0) {
    bpms.push({ tick: 0, time: audioOffsetSec, bpm: curBpm });
  }

  // Sort chronologically and reassign sequential 1-based IDs
  notes.sort((a, b) => a.time - b.time || a.id - b.id);
  notes.forEach((n, i) => {
    n.id = i + 1;
  });

  // Tag simultaneous "Each" notes
  const byTimeBucket = new Map<number, ChartNote[]>();
  for (const n of notes) {
    if (n.kind === 'slide') continue;
    const key = Math.round(n.time * 1000);
    const list = byTimeBucket.get(key) ?? [];
    list.push(n);
    byTimeBucket.set(key, list);
  }
  for (const list of byTimeBucket.values()) {
    const nonTouch = list.filter((n) => n.kind !== 'touch' && n.kind !== 'touchHold');
    if (nonTouch.length >= 2) {
      for (const n of nonTouch) n.isEach = true;
    }
    const touches = list.filter((n) => n.kind === 'touch' || n.kind === 'touchHold');
    if (touches.length >= 2) {
      for (const n of touches) n.isEach = true;
    }
  }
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

  // Official DX score summary
  let tapCount = 0;
  let holdCount = 0;
  let slideCount = 0;
  let breakCount = 0;
  let maxEndSec = 0;

  for (const n of notes) {
    const endT = n.kind === 'slide' ? (n.slideEndTime ?? n.time) : n.time + n.duration;
    if (endT > maxEndSec) maxEndSec = endT;

    if (n.isBreak) breakCount++;
    else if (n.kind === 'tap' || n.kind === 'star' || n.kind === 'touch') tapCount++;
    else if (n.kind === 'hold' || n.kind === 'touchHold') holdCount++;
    else if (n.kind === 'slide') slideCount++;
  }

  const baseMaxScore =
    tapCount * 500 + holdCount * 1000 + slideCount * 1500 + breakCount * 2500;
  const breakBonusMax = breakCount * 100;

  return {
    title,
    artist,
    difficulty: diffName,
    level,
    audioOffsetSec,
    resolution: 384,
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
