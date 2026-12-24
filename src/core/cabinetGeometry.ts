import { getOfficialSlideTemplatePath } from './slideBarLookup';
import type { SensorId, SlideShape, TouchRegionGroup, Vec2, Vec3 } from './types';

/**
 * Real-world physical dimensions of a SEGA maimai DX (1P side) cabinet in meters.
 * Coordinate system (right-handed, Three.js):
 *   +X: player's right
 *   +Y: up (y = 0 is arcade floor)
 *   +Z: toward the player
 */
export const CABINET = {
  SCREEN_CENTER: { x: 0, y: 1.21, z: 0.0 } as Vec3,
  PANEL_TILT_RAD: (6 * Math.PI) / 180,
  SCREEN_RADIUS: 0.28,
  BUTTON_RING_RADIUS: 0.312,
  BUTTON_RADIAL_HALF: 0.030,
  BUTTON_MAX_TRAVEL: 0.006,
  BUTTON_TRIGGER_DEPTH: 0.0015,
  BUTTON_RELEASE_DEPTH: 0.0004,
  BEZEL_RADIUS: 0.385,
  /** Realistic capacitive touchscreen activation distance from glass (10mm instead of unreal 22mm hover) */
  TOUCH_HOVER_THRESHOLD: 0.010,
};

const COS_TILT = Math.cos(CABINET.PANEL_TILT_RAD);
const SIN_TILT = Math.sin(CABINET.PANEL_TILT_RAD);

export function panelLocalToWorld(lx: number, ly: number, lz: number): Vec3 {
  const wy = ly * COS_TILT + lz * SIN_TILT + CABINET.SCREEN_CENTER.y;
  const wz = -ly * SIN_TILT + lz * COS_TILT + CABINET.SCREEN_CENTER.z;
  return {
    x: lx + CABINET.SCREEN_CENTER.x,
    y: wy,
    z: wz,
  };
}

export function worldToPanelLocal(p: Vec3): Vec3 {
  const dx = p.x - CABINET.SCREEN_CENTER.x;
  const dy = p.y - CABINET.SCREEN_CENTER.y;
  const dz = p.z - CABINET.SCREEN_CENTER.z;
  return {
    x: dx,
    y: dy * COS_TILT - dz * SIN_TILT,
    z: dy * SIN_TILT + dz * COS_TILT,
  };
}

export function screenNormToWorld(norm: Vec2, lz = 0): Vec3 {
  return panelLocalToWorld(norm.x * CABINET.SCREEN_RADIUS, norm.y * CABINET.SCREEN_RADIUS, lz);
}

export function buttonAngleRad(btn: number): number {
  const idx = ((btn % 8) + 8) % 8;
  return ((idx + 0.5) * Math.PI) / 4;
}

export function cwAngleToDir(angleCw: number): Vec2 {
  return { x: Math.sin(angleCw), y: Math.cos(angleCw) };
}

export function buttonNormPos(
  btn: number,
  radiusScale = CABINET.BUTTON_RING_RADIUS / CABINET.SCREEN_RADIUS
): Vec2 {
  const d = cwAngleToDir(buttonAngleRad(btn));
  return { x: d.x * radiusScale, y: d.y * radiusScale };
}

export function ringNormPos(btn: number): Vec2 {
  return cwAngleToDir(buttonAngleRad(btn));
}

export function buttonWorldPos(btn: number, lz = 0, tangentOffsetRad = 0): Vec3 {
  const a = buttonAngleRad(btn) + tangentOffsetRad;
  const d = cwAngleToDir(a);
  return panelLocalToWorld(
    d.x * CABINET.BUTTON_RING_RADIUS,
    d.y * CABINET.BUTTON_RING_RADIUS,
    lz
  );
}

export interface TouchSensorSpec {
  id: SensorId;
  group: TouchRegionGroup;
  index: number;
  centerNorm: Vec2;
  radiusNorm: number;
  angleCw: number;
  radialCenter: number;
  radialMin: number;
  radialMax: number;
  angularHalfSpan: number;
}

export const ALL_SENSOR_IDS: SensorId[] = [];
export const SENSOR_SPECS: Record<SensorId, TouchSensorSpec> = {};

function initSensors() {
  SENSOR_SPECS['C0'] = {
    id: 'C0',
    group: 'C',
    index: 0,
    centerNorm: { x: 0, y: 0 },
    radiusNorm: 0.24,
    angleCw: 0,
    radialCenter: 0,
    radialMin: 0,
    radialMax: 0.24,
    angularHalfSpan: Math.PI,
  };
  ALL_SENSOR_IDS.push('C0');

  for (let i = 0; i < 8; i++) {
    const btnAng = buttonAngleRad(i);
    const gapAng = (i * Math.PI) / 4;

    const aDir = cwAngleToDir(btnAng);
    const aId = `A${i}`;
    SENSOR_SPECS[aId] = {
      id: aId,
      group: 'A',
      index: i,
      centerNorm: { x: aDir.x * 0.78, y: aDir.y * 0.78 },
      radiusNorm: 0.20,
      angleCw: btnAng,
      radialCenter: 0.78,
      radialMin: 0.58,
      radialMax: 1.01,
      angularHalfSpan: (17 * Math.PI) / 180,
    };
    ALL_SENSOR_IDS.push(aId);

    const bId = `B${i}`;
    SENSOR_SPECS[bId] = {
      id: bId,
      group: 'B',
      index: i,
      centerNorm: { x: aDir.x * 0.41, y: aDir.y * 0.41 },
      radiusNorm: 0.18,
      angleCw: btnAng,
      radialCenter: 0.41,
      radialMin: 0.22,
      radialMax: 0.58,
      angularHalfSpan: (20 * Math.PI) / 180,
    };
    ALL_SENSOR_IDS.push(bId);

    const dDir = cwAngleToDir(gapAng);
    const dId = `D${i}`;
    SENSOR_SPECS[dId] = {
      id: dId,
      group: 'D',
      index: i,
      centerNorm: { x: dDir.x * 0.80, y: dDir.y * 0.80 },
      radiusNorm: 0.16,
      angleCw: gapAng,
      radialCenter: 0.80,
      radialMin: 0.62,
      radialMax: 1.01,
      angularHalfSpan: (12 * Math.PI) / 180,
    };
    ALL_SENSOR_IDS.push(dId);

    const eId = `E${i}`;
    SENSOR_SPECS[eId] = {
      id: eId,
      group: 'E',
      index: i,
      centerNorm: { x: dDir.x * 0.55, y: dDir.y * 0.55 },
      radiusNorm: 0.16,
      angleCw: gapAng,
      radialCenter: 0.55,
      radialMin: 0.36,
      radialMax: 0.70,
      angularHalfSpan: (15 * Math.PI) / 180,
    };
    ALL_SENSOR_IDS.push(eId);
  }
}

initSensors();

export function sensorNormPos(id: SensorId): Vec2 {
  const s = SENSOR_SPECS[id];
  if (!s) return { x: 0, y: 0 };
  return s.centerNorm;
}

export function sensorWorldPos(id: SensorId, lz = 0): Vec3 {
  return screenNormToWorld(sensorNormPos(id), lz);
}

export function angleDiff(a: number, b: number): number {
  let d = (a - b) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

export function detectTouchedSensors(pNorm: Vec2, contactRadiusMeters: number): SensorId[] {
  const rContactNorm = contactRadiusMeters / CABINET.SCREEN_RADIUS;
  const hit: SensorId[] = [];
  const pr = Math.hypot(pNorm.x, pNorm.y);
  if (pr > 1.03 + rContactNorm) return hit;

  for (const id of ALL_SENSOR_IDS) {
    const s = SENSOR_SPECS[id];
    if (s.group === 'C') {
      if (pr <= s.radialMax + rContactNorm * 0.85) hit.push(id);
      continue;
    }
    const distToCenter = Math.hypot(pNorm.x - s.centerNorm.x, pNorm.y - s.centerNorm.y);
    if (distToCenter <= s.radiusNorm * 0.82 + rContactNorm * 0.85) {
      hit.push(id);
      continue;
    }
    if (
      pr >= Math.max(0.05, s.radialMin - rContactNorm * 0.55) &&
      pr <= s.radialMax + rContactNorm * 0.55
    ) {
      const pAng = Math.atan2(pNorm.x, pNorm.y);
      const da = Math.abs(angleDiff(pAng, s.angleCw));
      const extraAng = (rContactNorm * 0.65) / Math.max(0.25, pr);
      if (da <= s.angularHalfSpan + extraAng) {
        hit.push(id);
      }
    }
  }
  return hit;
}

/** Resample a 2D polyline uniformly by arc length so parameter u in [0, 1] maps linearly to distance! */
function resampleUniformArcLength(rawPts: Vec2[], numSamples = 32): Vec2[] {
  if (rawPts.length <= 2) return rawPts;
  const cum: number[] = [0];
  for (let i = 1; i < rawPts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(rawPts[i].x - rawPts[i - 1].x, rawPts[i].y - rawPts[i - 1].y));
  }
  const total = cum[cum.length - 1];
  if (total < 1e-6) return rawPts;

  const out: Vec2[] = [];
  let segIdx = 0;
  for (let k = 0; k <= numSamples; k++) {
    const targetD = (k / numSamples) * total;
    while (segIdx < cum.length - 2 && cum[segIdx + 1] < targetD) {
      segIdx++;
    }
    const segLen = Math.max(1e-7, cum[segIdx + 1] - cum[segIdx]);
    const f = Math.max(0, Math.min(1, (targetD - cum[segIdx]) / segLen));
    out.push({
      x: rawPts[segIdx].x + (rawPts[segIdx + 1].x - rawPts[segIdx].x) * f,
      y: rawPts[segIdx].y + (rawPts[segIdx + 1].y - rawPts[segIdx].y) * f,
    });
  }
  return out;
}

type QueueSensor = { group: 'A' | 'B' | 'C' | 'D'; offset: number };

const mod8 = (n: number) => ((n % 8) + 8) % 8;

function sensorAt(startBtn: number, spec: QueueSensor, mirror = false): SensorId {
  if (spec.group === 'C') return 'C0';
  const offset = mirror ? -spec.offset : spec.offset;
  return `${spec.group}${mod8(startBtn + offset)}`;
}

function makeQueue(
  startBtn: number,
  template: QueueSensor[][],
  mirror = false
): SensorId[][] {
  return template.map((seg) => seg.map((spec) => sensorAt(startBtn, spec, mirror)));
}

const A = (offset: number): QueueSensor => ({ group: 'A', offset });
const B = (offset: number): QueueSensor => ({ group: 'B', offset });
const C = (): QueueSensor => ({ group: 'C', offset: 0 });
const D = (offset: number): QueueSensor => ({ group: 'D', offset });

const ARC_LAST_RATIO: Record<number, number> = {
  1: 0.465,
  2: 0.233,
  3: 0.155,
  4: 0.116,
  5: 0.093,
  6: 0.078,
  7: 0.066,
  8: 0.058,
};

const LOOP_LAST_RATIO: Record<number, number> = {
  0: 0.092,
  1: 0.084,
  2: 0.082,
  3: 0.075,
  4: 0.169,
  5: 0.144,
  6: 0.125,
  7: 0.102,
};

// Authentic SEGA maimai DX grand-loop (pp/qq) zone queues for start button 1 (0-based index 0).
// Keys are the end-button offset (end - start) mod 8 on the CCW (pp) side.
const GRAND_LOOP_TABLE: Record<number, { zones: QueueSensor[][]; ratio: number }> = {
  0: {
    zones: [[A(0)], [B(0)], [C()], [B(3)], [A(2)], [A(1)], [A(0)]],
    ratio: 0.073,
  },
  1: {
    zones: [[A(0)], [B(0)], [C()], [B(3)], [A(2)], [A(1)]],
    ratio: 0.087,
  },
  2: {
    zones: [[A(0)], [B(0)], [C()], [B(3)], [A(2)]],
    ratio: 0.151,
  },
  3: {
    zones: [[A(0)], [B(0)], [C()], [B(3)], [A(2)], [A(1)], [B(0)], [C()], [B(3)], [A(3)]],
    ratio: 0.070,
  },
  4: {
    zones: [[A(0)], [B(0)], [C()], [B(3)], [A(2)], [A(1)], [B(0)], [C()], [B(4)], [A(4)]],
    ratio: 0.070,
  },
  5: {
    zones: [
      [A(0)], [B(0)], [C()], [B(3)], [A(2)], [A(1)], [B(0)],
      [B(-1), C()], [B(-2), B(-3)], [A(-3)],
    ],
    ratio: 0.071,
  },
  6: {
    zones: [
      [A(0)], [B(0)], [C()], [B(3)], [A(2)], [A(1)], [B(0)],
      [B(-1)], [A(-2)],
    ],
    ratio: 0.081,
  },
  7: {
    zones: [
      [A(0)], [B(0)], [C()], [B(3)], [A(2)], [A(1)],
      [A(0), B(0)], [A(-1)],
    ],
    ratio: 0.060,
  },
};

// Authentic SEGA maimai DX grand V (SVB) zone queues for start button 1 with corner at button 7 (offset -2).
// Key is the end-button offset (end - start) mod 8 in that base orientation.
const GRAND_V_TABLE: Record<number, { zones: QueueSensor[][]; ratio: number }> = {
  1: {
    zones: [[A(0)], [A(-1), B(-1)], [A(-2)], [B(-1)], [B(0)], [A(1)]],
    ratio: 0.095,
  },
  2: {
    zones: [[A(0)], [A(-1), B(-1)], [A(-2)], [B(-2)], [C()], [B(2)], [A(2)]],
    ratio: 0.095,
  },
  3: {
    zones: [[A(0)], [A(-1), B(-1)], [A(-2)], [B(-3)], [B(-4)], [A(3)]],
    ratio: 0.102,
  },
  4: {
    zones: [[A(0)], [A(-1), B(-1)], [A(-2)], [A(-3), B(-3)], [A(4)]],
    ratio: 0.096,
  },
};

/**
 * Authentic SEGA maimai DX WiFi (w) three parallel judgement queues.
 * Only WiFi uses D zones at its two outer branch endings.
 */
export function buildWifiBranches(startBtn: number, endBtn: number): SensorId[][][] {
  const d = mod8(endBtn - startBtn);
  return [
    // Left branch: A-start -> B+1 -> B+2 -> (A end-1 / D end)
    makeQueue(startBtn, [[A(0)], [B(1)], [B(2)], [A(d - 1), D(d)]]),
    // Center branch: A-start -> B-start -> C -> (B end / A end) merged final segment
    makeQueue(startBtn, [[A(0)], [B(0)], [C()], [B(d), A(d)]]),
    // Right branch: A-start -> B-1 -> B-2 -> (A end+1 / D end+1)
    makeQueue(startBtn, [[A(0)], [B(-1)], [B(-2)], [A(d + 1), D(d + 1)]]),
  ];
}

function buildFallbackQueue(
  shape: SlideShape,
  startBtn: number,
  endBtn: number,
  path2D: Vec2[]
): { checkpoints: SensorId[][]; lastZoneRatio: number } {
  // Restricted geometric fallback for rare/non-standard combinations:
  // normal slides only use A, B, C sensor zones (never D/E).
  const checkpoints: SensorId[][] = [];
  let lastPrimary: SensorId | null = null;
  for (const pt of path2D) {
    let bestId: SensorId = 'C0';
    let bestDist = Infinity;
    for (const id of ALL_SENSOR_IDS) {
      const spec = SENSOR_SPECS[id];
      if (spec.group !== 'A' && spec.group !== 'B' && spec.group !== 'C') continue;
      const d = Math.hypot(pt.x - spec.centerNorm.x, pt.y - spec.centerNorm.y);
      if (d < bestDist) {
        bestDist = d;
        bestId = id;
      }
    }
    if (bestId !== lastPrimary) {
      checkpoints.push([bestId]);
      lastPrimary = bestId;
    }
  }
  const startA = `A${startBtn}`;
  const endA = `A${endBtn}`;
  if (checkpoints.length === 0 || checkpoints[0][0] !== startA) {
    checkpoints.unshift([startA]);
  }
  if (checkpoints[checkpoints.length - 1][0] !== endA) {
    checkpoints.push([endA]);
  }
  void shape;
  return { checkpoints, lastZoneRatio: 0.163 };
}

/**
 * Build authentic maimai DX slide judgement queues (1~2 candidate sensors per segment)
 * and final-zone distance ratio for tail timing.
 */
export function buildSlideJudgementQueue(
  shape: SlideShape,
  startBtn: number,
  endBtn: number,
  midBtn: number | undefined,
  path2D: Vec2[]
): { checkpoints: SensorId[][]; lastZoneRatio: number } {
  const d = mod8(endBtn - startBtn);

  if (shape === 'SF_') {
    const branches = buildWifiBranches(startBtn, endBtn);
    // WiFi center branch is used as the canonical display queue; judging uses all 3 branches.
    return { checkpoints: branches[1], lastZoneRatio: 0.163 };
  }

  if (shape === 'SI_') {
    const delta = d <= 4 ? d : d - 8;
    const abs = Math.abs(delta);
    if (abs === 2) {
      const dir = Math.sign(delta);
      return {
        checkpoints: makeQueue(startBtn, [[A(0)], [A(dir), B(dir)], [A(2 * dir)]]),
        lastZoneRatio: 0.192,
      };
    }
    if (abs === 3) {
      const dir = Math.sign(delta);
      return {
        checkpoints: makeQueue(startBtn, [[A(0)], [B(dir)], [B(2 * dir)], [A(3 * dir)]]),
        lastZoneRatio: 0.179,
      };
    }
    if (abs === 4) {
      return {
        checkpoints: makeQueue(startBtn, [[A(0)], [B(0)], [C()], [B(d)], [A(d)]]),
        lastZoneRatio: 0.163,
      };
    }
    return buildFallbackQueue(shape, startBtn, endBtn, path2D);
  }

  if (shape === 'SCL' || shape === 'SCR') {
    const dir = shape === 'SCL' ? -1 : 1;
    let steps = mod8(dir * d); // directional steps in travel direction
    if (steps === 0) steps = 8;
    const cps: SensorId[][] = [];
    for (let k = 0; k <= steps; k++) {
      cps.push(makeQueue(startBtn, [[A(dir * k)]])[0]);
    }
    return { checkpoints: cps, lastZoneRatio: ARC_LAST_RATIO[steps] ?? 0.058 };
  }

  if (shape === 'SV_') {
    return {
      checkpoints: makeQueue(startBtn, [[A(0)], [B(0)], [C()], [B(d)], [A(d)]]),
      lastZoneRatio: 0.163,
    };
  }

  if (shape === 'SXL' || shape === 'SXR') {
    const dir = shape === 'SXL' ? -1 : 1;
    const steps = mod8(dir * d);
    const L = steps >= 4 ? steps : steps + 8;
    const template: QueueSensor[][] = [[A(0)]];
    for (let k = 0; k <= L - 2; k++) {
      template.push([B(dir * (1 + k))]);
    }
    template.push([A(d)]);
    return {
      checkpoints: makeQueue(startBtn, template),
      lastZoneRatio: LOOP_LAST_RATIO[steps] ?? 0.09,
    };
  }

  if (shape === 'SPP' || shape === 'SQQ') {
    const key = shape === 'SPP' ? d : mod8(-d);
    const row = GRAND_LOOP_TABLE[key];
    if (row) {
      return {
        checkpoints: makeQueue(startBtn, row.zones, shape === 'SQQ'),
        lastZoneRatio: row.ratio,
      };
    }
    return buildFallbackQueue(shape, startBtn, endBtn, path2D);
  }

  if (shape === 'SVB') {
    const relMid = mod8((midBtn ?? ((startBtn + 2) % 8)) - startBtn);
    let mirror = false;
    let key = d;
    if (relMid === 6) {
      mirror = false;
      key = d;
    } else if (relMid === 2) {
      mirror = true;
      key = mod8(-d);
    } else {
      return buildFallbackQueue(shape, startBtn, endBtn, path2D);
    }
    const row = GRAND_V_TABLE[key];
    if (row) {
      return {
        checkpoints: makeQueue(startBtn, row.zones, mirror),
        lastZoneRatio: row.ratio,
      };
    }
    return buildFallbackQueue(shape, startBtn, endBtn, path2D);
  }

  if (shape === 'SLL' || shape === 'SLR') {
    if (d === 4) {
      const base: QueueSensor[][] = [
        [A(0)],
        [B(-1)],
        [B(-2)],
        [C()],
        [B(2)],
        [B(3)],
        [A(4)],
      ];
      return {
        checkpoints: makeQueue(startBtn, base, shape === 'SLR'),
        lastZoneRatio: 0.105,
      };
    }
    return buildFallbackQueue(shape, startBtn, endBtn, path2D);
  }

  return buildFallbackQueue(shape, startBtn, endBtn, path2D);
}

export function buildSlideGeometry(
  shape: SlideShape,
  startBtn: number,
  endBtn: number,
  midBtn?: number
): { path2D: Vec2[]; checkpoints: SensorId[][]; lastZoneRatio: number } {
  const R_END = 0.80; // aligned cleanly with A-zone centers (0.78)
  const a0 = buttonAngleRad(startBtn);
  const a1 = buttonAngleRad(endBtn);
  const p0 = { x: Math.sin(a0) * R_END, y: Math.cos(a0) * R_END };
  const p1 = { x: Math.sin(a1) * R_END, y: Math.cos(a1) * R_END };

  const rawPts: Vec2[] = [];
  const N = 32;

  if (shape === 'SI_' || shape === 'SF_') {
    for (let i = 0; i <= N; i++) {
      const u = i / N;
      rawPts.push({ x: p0.x + (p1.x - p0.x) * u, y: p0.y + (p1.y - p0.y) * u });
    }
  } else if (shape === 'SCR' || shape === 'SCL') {
    let delta = a1 - a0;
    if (shape === 'SCR') {
      while (delta <= 0.001) delta += 2 * Math.PI;
    } else {
      while (delta >= -0.001) delta -= 2 * Math.PI;
    }
    const rArc = 0.78;
    for (let i = 0; i <= N; i++) {
      const u = i / N;
      const a = a0 + delta * u;
      rawPts.push({ x: Math.sin(a) * rArc, y: Math.cos(a) * rArc });
    }
  } else if (shape === 'SV_') {
    const half = N / 2;
    for (let i = 0; i <= N; i++) {
      if (i <= half) {
        const u = i / half;
        rawPts.push({ x: p0.x * (1 - u), y: p0.y * (1 - u) });
      } else {
        const u = (i - half) / half;
        rawPts.push({ x: p1.x * u, y: p1.y * u });
      }
    }
  } else if (shape === 'SVB') {
    // Grand V via intermediate rim button midBtn (e.g. 1V35 -> p0 -> pMid -> p1)
    const am = buttonAngleRad(midBtn ?? ((startBtn + 2) % 8));
    const pm = { x: Math.sin(am) * R_END, y: Math.cos(am) * R_END };
    const half = N / 2;
    for (let i = 0; i <= N; i++) {
      if (i <= half) {
        const u = i / half;
        rawPts.push({ x: p0.x + (pm.x - p0.x) * u, y: p0.y + (pm.y - p0.y) * u });
      } else {
        const u = (i - half) / half;
        rawPts.push({ x: pm.x + (p1.x - pm.x) * u, y: pm.y + (p1.y - pm.y) * u });
      }
    }
  } else if (shape === 'SLR' || shape === 'SLL') {
    const dir = shape === 'SLR' ? 1 : -1;
    const w1a = a0 + dir * (Math.PI / 2);
    const w2a = a1 + dir * (Math.PI / 2);
    const w1 = { x: Math.sin(w1a) * 0.36, y: Math.cos(w1a) * 0.36 };
    const w2 = { x: Math.sin(w2a) * 0.36, y: Math.cos(w2a) * 0.36 };
    const pts = [p0, w1, w2, p1];
    for (let seg = 0; seg < 3; seg++) {
      const steps = 10;
      for (let i = 0; i < steps; i++) {
        const u = i / steps;
        rawPts.push({
          x: pts[seg].x + (pts[seg + 1].x - pts[seg].x) * u,
          y: pts[seg].y + (pts[seg + 1].y - pts[seg].y) * u,
        });
      }
    }
    rawPts.push(p1);
  } else if (shape === 'SPP' || shape === 'SQQ') {
    // Authentic pp/qq grand loop: crosses the centre toward the far side, then sweeps the outer ring.
    // Use the official SEGA arrow template polyline so hand motion matches the real track.
    const tpl = getOfficialSlideTemplatePath(shape, startBtn, endBtn);
    if (tpl && tpl.length >= 2) {
      for (const pt of tpl) rawPts.push(pt);
    } else {
      for (let i = 0; i <= N; i++) {
        const u = i / N;
        rawPts.push({ x: p0.x + (p1.x - p0.x) * u, y: p0.y + (p1.y - p0.y) * u });
      }
    }
  } else if (shape === 'SXL' || shape === 'SXR') {
    // Authentic SEGA maimai DX inner-loop geometry (p/q) around center (r = 0.275)
    // with exact-tangent entry & exit tails.
    const dir = shape === 'SXR' ? 1 : -1;
    const rLoop = 0.275;
    // Exact geometric 90° tangency angle from outer radius R_END to inner circle rLoop!
    const phi = Math.acos(Math.min(0.95, rLoop / R_END));
    const entryA = a0 + dir * phi;
    const exitA = a1 - dir * phi;
    let dA = exitA - entryA;
    if (dir > 0) {
      while (dA <= 0.15) dA += 2 * Math.PI;
    } else {
      while (dA >= -0.15) dA -= 2 * Math.PI;
    }
    const pEntry = { x: Math.sin(entryA) * rLoop, y: Math.cos(entryA) * rLoop };
    const pExit = { x: Math.sin(entryA + dA) * rLoop, y: Math.cos(entryA + dA) * rLoop };
    for (let i = 0; i < 8; i++) {
      const u = i / 8;
      rawPts.push({ x: p0.x + (pEntry.x - p0.x) * u, y: p0.y + (pEntry.y - p0.y) * u });
    }
    for (let i = 0; i <= 20; i++) {
      const u = i / 20;
      const a = entryA + dA * u;
      rawPts.push({ x: Math.sin(a) * rLoop, y: Math.cos(a) * rLoop });
    }
    for (let i = 1; i <= 8; i++) {
      const u = i / 8;
      rawPts.push({ x: pExit.x + (p1.x - pExit.x) * u, y: pExit.y + (p1.y - pExit.y) * u });
    }
  }

  const path2D = resampleUniformArcLength(rawPts, 32);
  const queue = buildSlideJudgementQueue(shape, startBtn, endBtn, midBtn, path2D);

  return { path2D, checkpoints: queue.checkpoints, lastZoneRatio: queue.lastZoneRatio };
}

export function samplePolyline2D(pts: Vec2[], u: number): Vec2 {
  if (pts.length === 0) return { x: 0, y: 0 };
  if (pts.length === 1) return pts[0];
  const clamped = Math.max(0, Math.min(1, u));
  const scaled = clamped * (pts.length - 1);
  const idx = Math.min(pts.length - 2, Math.floor(scaled));
  const f = scaled - idx;
  return {
    x: pts[idx].x + (pts[idx + 1].x - pts[idx].x) * f,
    y: pts[idx].y + (pts[idx + 1].y - pts[idx].y) * f,
  };
}
