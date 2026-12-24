import { DEFAULT_PERTURBATION } from './biomechanics';
import { CABINET } from './cabinetGeometry';
import type { ChoreographyPlan, PlannedTask } from './choreographer';
import { buildVerifiedChoreography, evaluatePlan } from './feedbackPlanner';
import type { SongMotionProfile } from '../songProfiles/xaleid_remaster';
import {
  HAND_SHAPE_LABELS,
  TECHNIQUE_LABELS,
  type ChartNote,
  type HandShapeKind,
  type HandSide,
  type ParsedChart,
  type PlanDiagnostics,
  type TechniqueTag,
  type Vec2,
} from './types';

export type ChoreographySourceMode = 'auto' | 'authored';

export interface AuthoredChoreographyFile {
  version: 1;
  chartSha256: string;
  difficulty: string;
  notes: number;
  left: PlannedTask[];
  right: PlannedTask[];
}

export interface ResolvedChoreography {
  mode: ChoreographySourceMode;
  plan: ChoreographyPlan;
  diagnostics: PlanDiagnostics;
}

export interface AuthoredChoreographyMetaPeek {
  version?: number;
  chartSha256?: string;
  difficulty?: string;
  notes?: number;
}

const VALID_TASK_KINDS = new Set<PlannedTask['kind']>([
  'button_tap',
  'inner_tap',
  'dual_chord',
  'button_hold',
  'touch_tap',
  'touch_hold',
  'slide',
  'sweep_arc',
]);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const OVERLAP_EPS_SEC = 1e-6;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Pure TypeScript FIPS 180-4 SHA-256 fallback used when Web Crypto SubtleCrypto
 * is unavailable (e.g. non-localhost HTTP LAN origins).
 */
export function sha256HexSync(data: Uint8Array): string {
  const len = data.length;
  const totalLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(data);
  padded[len] = 0x80;

  const view = new DataView(padded.buffer);
  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;
  view.setUint32(totalLen - 8, bitLenHi, false);
  view.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return bytesToHex(out);
}

/**
 * Compute lowercase hex SHA-256 of raw chart bytes.
 * Uses Web Crypto SubtleCrypto on secure origins (HTTPS / localhost) and falls back
 * transparently to the built-in FIPS 180-4 implementation on non-secure HTTP origins.
 */
export async function computeSha256Hex(data: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      const digest = await subtle.digest('SHA-256', copy);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Fallback if SubtleCrypto rejects in a restricted context
    }
  }
  return sha256HexSync(data);
}

/**
 * Best-effort read-only peek of header metadata for UI difficulty pre-selection
 * during multi-file drop. Never suppresses validation in `parseAuthoredPlan`.
 */
export function peekAuthoredChoreographyMeta(raw: string): AuthoredChoreographyMetaPeek | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    return {
      version: typeof parsed.version === 'number' ? parsed.version : undefined,
      chartSha256: typeof parsed.chartSha256 === 'string' ? parsed.chartSha256 : undefined,
      difficulty: typeof parsed.difficulty === 'string' ? parsed.difficulty : undefined,
      notes: typeof parsed.notes === 'number' ? parsed.notes : undefined,
    };
  } catch {
    return null;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function parseVec2(v: unknown, label: string): Vec2 {
  if (!isPlainObject(v) || !isFiniteNumber(v.x) || !isFiniteNumber(v.y)) {
    throw new Error(`${label} 必须为有限数值的 {x, y} 坐标`);
  }
  return { x: v.x, y: v.y };
}

function parsePolyline2D(v: unknown, label: string): Vec2[] {
  if (!Array.isArray(v) || v.length < 2) {
    throw new Error(`${label} 必须为至少包含 2 个点的有效轨迹数组`);
  }
  return v.map((pt, idx) => parseVec2(pt, `${label}[${idx}]`));
}

function isWifiNote(note: ChartNote): boolean {
  if (note.kind !== 'slide') return false;
  if (note.wifiBranches && note.wifiBranches.length > 0) return true;
  if (note.slideSegments?.some((seg) => seg.shape === 'SF_')) return true;
  return false;
}

function isValidHandSide(v: unknown): v is HandSide {
  return v === 'left' || v === 'right';
}

function validateAndCloneTask(
  rawTask: unknown,
  side: HandSide,
  index: number,
  noteById: Map<number, ChartNote>
): PlannedTask {
  const prefix = `${side}[${index}]`;
  if (!isPlainObject(rawTask)) {
    throw new Error(`${prefix} 必须为任务对象`);
  }

  if (typeof rawTask.id !== 'string' || rawTask.id.trim().length === 0) {
    throw new Error(`${prefix}.id 必须为非空字符串`);
  }
  const taskTag = `${prefix}(${rawTask.id})`;

  if (typeof rawTask.kind !== 'string' || !VALID_TASK_KINDS.has(rawTask.kind as PlannedTask['kind'])) {
    throw new Error(`${taskTag}.kind 非法：${String(rawTask.kind)}`);
  }
  const kind = rawTask.kind as PlannedTask['kind'];

  if (
    typeof rawTask.technique !== 'string' ||
    !Object.prototype.hasOwnProperty.call(TECHNIQUE_LABELS, rawTask.technique)
  ) {
    throw new Error(`${taskTag}.technique 非法：${String(rawTask.technique)}`);
  }
  const technique = rawTask.technique as TechniqueTag;

  if (
    typeof rawTask.handShape !== 'string' ||
    !Object.prototype.hasOwnProperty.call(HAND_SHAPE_LABELS, rawTask.handShape)
  ) {
    throw new Error(`${taskTag}.handShape 非法：${String(rawTask.handShape)}`);
  }
  const handShape = rawTask.handShape as HandShapeKind;

  if (!Array.isArray(rawTask.noteIds) || rawTask.noteIds.length === 0) {
    throw new Error(`${taskTag}.noteIds 必须为非空音符 ID 数组`);
  }
  const noteIds: number[] = [];
  const seenInTask = new Set<number>();
  for (let i = 0; i < rawTask.noteIds.length; i++) {
    const nid = rawTask.noteIds[i];
    if (typeof nid !== 'number' || !Number.isInteger(nid)) {
      throw new Error(`${taskTag}.noteIds[${i}] 必须为整数音符 ID`);
    }
    if (seenInTask.has(nid)) {
      throw new Error(`${taskTag}.noteIds 包含重复音符 ID #${nid}`);
    }
    seenInTask.add(nid);
    const note = noteById.get(nid);
    if (!note) {
      throw new Error(`${taskTag}.noteIds 引用了谱面中不存在的音符 ID #${nid}`);
    }
    if (note.kind === 'slide' && kind !== 'slide' && kind !== 'sweep_arc') {
      throw new Error(
        `${taskTag} 将滑星音符 #${nid} 绑定到了非滑动任务类型 "${kind}"（滑星必须使用 slide 或 sweep_arc）`
      );
    }
    if (kind === 'slide' && note.kind !== 'slide') {
      throw new Error(
        `${taskTag} 为 slide 任务，但绑定了非滑星音符 #${nid} (${note.kind})；星头与普通音符须独立成任务`
      );
    }
    noteIds.push(nid);
  }

  if (!isFiniteNumber(rawTask.startTime) || !isFiniteNumber(rawTask.endTime)) {
    throw new Error(`${taskTag} 的 startTime/endTime 必须为有限数值`);
  }
  if (rawTask.endTime <= rawTask.startTime) {
    throw new Error(
      `${taskTag} 时间区间非法：endTime (${rawTask.endTime}) 必须大于 startTime (${rawTask.startTime})`
    );
  }
  if (!isFiniteNumber(rawTask.nominalTime)) {
    throw new Error(`${taskTag}.nominalTime 必须为有限数值`);
  }
  if (!isFiniteNumber(rawTask.minStartTime) || !isFiniteNumber(rawTask.maxStartTime)) {
    throw new Error(`${taskTag} 的 minStartTime/maxStartTime 必须为有限数值`);
  }
  if (rawTask.minStartTime > rawTask.maxStartTime + OVERLAP_EPS_SEC) {
    throw new Error(
      `${taskTag} 的 minStartTime (${rawTask.minStartTime}) 大于 maxStartTime (${rawTask.maxStartTime})`
    );
  }
  if (!isFiniteNumber(rawTask.minDuration) || rawTask.minDuration < 0) {
    throw new Error(`${taskTag}.minDuration 必须为非负有限数值`);
  }

  if (
    typeof rawTask.button !== 'number' ||
    !Number.isInteger(rawTask.button) ||
    rawTask.button < 0 ||
    rawTask.button > 7
  ) {
    throw new Error(`${taskTag}.button 必须为 0..7 的整数`);
  }

  const start2D = parseVec2(rawTask.start2D, `${taskTag}.start2D`);
  const mid2D = parseVec2(rawTask.mid2D, `${taskTag}.mid2D`);
  const end2D = parseVec2(rawTask.end2D, `${taskTag}.end2D`);

  if (!isFiniteNumber(rawTask.startSkinZ) || !isFiniteNumber(rawTask.endSkinZ)) {
    throw new Error(`${taskTag} 的 startSkinZ/endSkinZ 必须为有限数值`);
  }
  if (!isFiniteNumber(rawTask.spreadRadius) || rawTask.spreadRadius <= 0) {
    throw new Error(`${taskTag}.spreadRadius 必须为正有限数值`);
  }
  if (!isFiniteNumber(rawTask.priority)) {
    throw new Error(`${taskTag}.priority 必须为有限数值`);
  }

  let path2D: Vec2[] | undefined;
  if (rawTask.path2D !== undefined) {
    path2D = parsePolyline2D(rawTask.path2D, `${taskTag}.path2D`);
  }
  if (kind === 'sweep_arc' && !path2D) {
    throw new Error(`${taskTag} 为 sweep_arc 任务，必须提供有效的 path2D 轨迹`);
  }

  let pathTimes: number[] | undefined;
  if (rawTask.pathTimes !== undefined) {
    if (!path2D) {
      throw new Error(`${taskTag} 提供了 pathTimes，但缺少 path2D`);
    }
    if (!Array.isArray(rawTask.pathTimes) || rawTask.pathTimes.length !== path2D.length) {
      throw new Error(
        `${taskTag}.pathTimes 长度必须与 path2D 一致（期望 ${path2D.length}）`
      );
    }
    pathTimes = [];
    for (let i = 0; i < rawTask.pathTimes.length; i++) {
      const pt = rawTask.pathTimes[i];
      if (!isFiniteNumber(pt)) {
        throw new Error(`${taskTag}.pathTimes[${i}] 必须为有限数值`);
      }
      if (i > 0 && pt < pathTimes[i - 1]) {
        throw new Error(
          `${taskTag}.pathTimes 非单调递增：索引 ${i} (${pt}) < 索引 ${i - 1} (${pathTimes[i - 1]})`
        );
      }
      pathTimes.push(pt);
    }
    if (
      pathTimes[0] > rawTask.endTime + 1e-3 ||
      pathTimes[pathTimes.length - 1] < rawTask.startTime - 1e-3
    ) {
      throw new Error(`${taskTag}.pathTimes 时间范围与任务窗口 [${rawTask.startTime}, ${rawTask.endTime}] 脱节`);
    }
  }

  let slideTiming: PlannedTask['slideTiming'];
  if (rawTask.slideTiming !== undefined) {
    if (!Array.isArray(rawTask.slideTiming) || rawTask.slideTiming.length === 0) {
      throw new Error(`${taskTag}.slideTiming 必须为非空分段数组`);
    }
    slideTiming = rawTask.slideTiming.map((rawSeg, segIdx) => {
      const segLabel = `${taskTag}.slideTiming[${segIdx}]`;
      if (!isPlainObject(rawSeg)) {
        throw new Error(`${segLabel} 必须为分段对象`);
      }
      if (!isFiniteNumber(rawSeg.startTime) || !isFiniteNumber(rawSeg.endTime)) {
        throw new Error(`${segLabel} 的 startTime/endTime 必须为有限数值`);
      }
      if (rawSeg.endTime <= rawSeg.startTime) {
        throw new Error(
          `${segLabel} 时间区间非法：endTime (${rawSeg.endTime}) 必须大于 startTime (${rawSeg.startTime})`
        );
      }
      const segPath = parsePolyline2D(rawSeg.path2D, `${segLabel}.path2D`);
      let safeHoldU: number | undefined;
      if (rawSeg.safeHoldU !== undefined) {
        if (!isFiniteNumber(rawSeg.safeHoldU) || rawSeg.safeHoldU < 0 || rawSeg.safeHoldU > 1) {
          throw new Error(`${segLabel}.safeHoldU 必须位于 [0, 1] 之间`);
        }
        safeHoldU = rawSeg.safeHoldU;
      }
      return {
        startTime: rawSeg.startTime,
        endTime: rawSeg.endTime,
        path2D: segPath,
        ...(safeHoldU !== undefined ? { safeHoldU } : {}),
      };
    });
    for (let i = 1; i < slideTiming.length; i++) {
      if (slideTiming[i].startTime < slideTiming[i - 1].endTime - OVERLAP_EPS_SEC) {
        throw new Error(
          `${taskTag}.slideTiming 分段 ${i} 开始时间 (${slideTiming[i].startTime}) 早于前一段结束时间 (${slideTiming[i - 1].endTime})`
        );
      }
    }
    if (
      slideTiming[0].startTime > rawTask.endTime + 1e-3 ||
      slideTiming[slideTiming.length - 1].endTime < rawTask.startTime - 1e-3
    ) {
      throw new Error(`${taskTag}.slideTiming 时间范围与任务窗口 [${rawTask.startTime}, ${rawTask.endTime}] 脱节`);
    }
  }
  if (kind === 'slide' && !slideTiming) {
    throw new Error(`${taskTag} 为 slide 任务，必须提供有效的 slideTiming 轨迹分段`);
  }

  let forcedHand: HandSide | undefined;
  if (rawTask.forcedHand !== undefined) {
    if (!isValidHandSide(rawTask.forcedHand)) {
      throw new Error(`${taskTag}.forcedHand 必须为 "left" 或 "right"`);
    }
    if (rawTask.forcedHand !== side) {
      throw new Error(
        `${taskTag}.forcedHand ("${rawTask.forcedHand}") 与所在时间轴 "${side}" 冲突`
      );
    }
    forcedHand = rawTask.forcedHand;
  }

  let preferredHand: HandSide | undefined;
  if (rawTask.preferredHand !== undefined) {
    if (!isValidHandSide(rawTask.preferredHand)) {
      throw new Error(`${taskTag}.preferredHand 必须为 "left" 或 "right"`);
    }
    preferredHand = rawTask.preferredHand;
  }

  if (rawTask.slideRawWait !== undefined && !isFiniteNumber(rawTask.slideRawWait)) {
    throw new Error(`${taskTag}.slideRawWait 必须为有限数值`);
  }
  if (rawTask.slideRawEnd !== undefined && !isFiniteNumber(rawTask.slideRawEnd)) {
    throw new Error(`${taskTag}.slideRawEnd 必须为有限数值`);
  }
  if (
    rawTask.slidePathLenM !== undefined &&
    (!isFiniteNumber(rawTask.slidePathLenM) || rawTask.slidePathLenM < 0)
  ) {
    throw new Error(`${taskTag}.slidePathLenM 必须为非负有限数值`);
  }
  if (rawTask.concurrentOtherX !== undefined && !isFiniteNumber(rawTask.concurrentOtherX)) {
    throw new Error(`${taskTag}.concurrentOtherX 必须为有限数值`);
  }
  if (rawTask.tangentOffsetRad !== undefined && !isFiniteNumber(rawTask.tangentOffsetRad)) {
    throw new Error(`${taskTag}.tangentOffsetRad 必须为有限数值`);
  }

  for (const linkField of ['linkedPrevSlideId', 'linkedNextSlideId'] as const) {
    const val = rawTask[linkField];
    if (val !== undefined) {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        throw new Error(`${taskTag}.${linkField} 必须为整数音符 ID`);
      }
      const linkedNote = noteById.get(val);
      if (!linkedNote || linkedNote.kind !== 'slide') {
        throw new Error(`${taskTag}.${linkField} 引用了无效的非滑星音符 ID #${val}`);
      }
    }
  }

  for (const boolField of ['protectHold', 'retreatAfter', 'isSweepLink'] as const) {
    if (rawTask[boolField] !== undefined && typeof rawTask[boolField] !== 'boolean') {
      throw new Error(`${taskTag}.${boolField} 必须为布尔值`);
    }
  }

  const exitVel2D =
    rawTask.exitVel2D !== undefined
      ? parseVec2(rawTask.exitVel2D, `${taskTag}.exitVel2D`)
      : undefined;

  const cloned: PlannedTask = {
    id: rawTask.id,
    kind,
    technique,
    handShape,
    noteIds,
    startTime: rawTask.startTime,
    endTime: rawTask.endTime,
    nominalTime: rawTask.nominalTime,
    minStartTime: rawTask.minStartTime,
    maxStartTime: rawTask.maxStartTime,
    minDuration: rawTask.minDuration,
    button: rawTask.button,
    start2D,
    mid2D,
    end2D,
    startSkinZ: rawTask.startSkinZ,
    endSkinZ: rawTask.endSkinZ,
    spreadRadius: rawTask.spreadRadius,
    priority: rawTask.priority,
  };

  if (path2D !== undefined) cloned.path2D = path2D;
  if (pathTimes !== undefined) cloned.pathTimes = pathTimes;
  if (slideTiming !== undefined) cloned.slideTiming = slideTiming;
  if (rawTask.slideRawWait !== undefined) cloned.slideRawWait = rawTask.slideRawWait;
  if (rawTask.slideRawEnd !== undefined) cloned.slideRawEnd = rawTask.slideRawEnd;
  if (rawTask.slidePathLenM !== undefined) cloned.slidePathLenM = rawTask.slidePathLenM;
  if (rawTask.concurrentOtherX !== undefined) cloned.concurrentOtherX = rawTask.concurrentOtherX;
  if (forcedHand !== undefined) cloned.forcedHand = forcedHand;
  if (preferredHand !== undefined) cloned.preferredHand = preferredHand;
  if (rawTask.linkedPrevSlideId !== undefined) cloned.linkedPrevSlideId = rawTask.linkedPrevSlideId as number;
  if (rawTask.linkedNextSlideId !== undefined) cloned.linkedNextSlideId = rawTask.linkedNextSlideId as number;
  if (rawTask.protectHold !== undefined) cloned.protectHold = rawTask.protectHold as boolean;
  if (rawTask.retreatAfter !== undefined) cloned.retreatAfter = rawTask.retreatAfter as boolean;
  if (exitVel2D !== undefined) cloned.exitVel2D = exitVel2D;
  if (rawTask.tangentOffsetRad !== undefined) cloned.tangentOffsetRad = rawTask.tangentOffsetRad;
  if (rawTask.isSweepLink !== undefined) cloned.isSweepLink = rawTask.isSweepLink as boolean;

  return cloned;
}

function validateHandTimeline(
  rawList: unknown,
  side: HandSide,
  noteById: Map<number, ChartNote>
): PlannedTask[] {
  if (!Array.isArray(rawList)) {
    throw new Error(`choreography.json 缺少有效的 ${side} 任务数组`);
  }
  const tasks: PlannedTask[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const task = validateAndCloneTask(rawList[i], side, i, noteById);
    if (i > 0) {
      const prev = tasks[i - 1];
      if (task.startTime < prev.startTime) {
        throw new Error(
          `${side} 时间轴未按时间顺序排列：${task.id} (start=${task.startTime.toFixed(4)}s) 早于前一项 ${prev.id} (start=${prev.startTime.toFixed(4)}s)`
        );
      }
      if (prev.endTime > task.startTime + OVERLAP_EPS_SEC) {
        throw new Error(
          `${side} 时间轴存在同手重叠：${prev.id} 结束于 ${prev.endTime.toFixed(4)}s，与 ${task.id} 开始于 ${task.startTime.toFixed(4)}s 重叠`
        );
      }
    }
    tasks.push(task);
  }
  return tasks;
}

function rebuildPlanStats(leftTasks: PlannedTask[], rightTasks: PlannedTask[]): ChoreographyPlan['stats'] {
  let dualChords = 0;
  let innerLayerTaps = 0;
  let arcRibbons = 0;
  let maxPlannedSpeed = 0;

  for (const arr of [leftTasks, rightTasks]) {
    for (let k = 0; k < arr.length; k++) {
      const t = arr[k];
      if (t.kind === 'dual_chord' || t.technique === 'dual_chord') dualChords++;
      if (t.kind === 'inner_tap' || t.technique === 'inner_layer') innerLayerTaps++;
      if (t.technique === 'arc_ribbon') arcRibbons++;
      if (k > 0) {
        const prev = arr[k - 1];
        const dt = Math.max(0.012, t.startTime - prev.endTime);
        const dist = Math.hypot(t.start2D.x - prev.end2D.x, t.start2D.y - prev.end2D.y) * CABINET.SCREEN_RADIUS;
        const spd = dist / dt;
        if (spd > maxPlannedSpeed) maxPlannedSpeed = spd;
      }
    }
  }

  return {
    totalTasks: leftTasks.length + rightTasks.length,
    leftTasks: leftTasks.length,
    rightTasks: rightTasks.length,
    dualChords,
    innerLayerTaps,
    arcRibbons,
    maxPlannedSpeed,
  };
}

/**
 * Parse and strictly validate an authored `choreography.json` against the parsed chart
 * and raw chart file SHA-256. Preserves the exact authored task timelines without
 * reordering, modifying, or dropping any tasks, and rebuilds `stats` from the validated data.
 */
export function parseAuthoredPlan(
  raw: string,
  chart: ParsedChart,
  chartSha256: string
): ChoreographyPlan {
  if (typeof chartSha256 !== 'string' || !SHA256_HEX_RE.test(chartSha256)) {
    throw new Error(`期望的谱面 SHA-256 参数无效：${String(chartSha256)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `choreography.json 解析失败：${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error('choreography.json 顶层必须为 JSON 对象');
  }

  if (parsed.version !== 1) {
    throw new Error(`choreography.json version 不支持：期望 1，实际为 ${String(parsed.version)}`);
  }

  if (typeof parsed.chartSha256 !== 'string' || !SHA256_HEX_RE.test(parsed.chartSha256)) {
    throw new Error(`choreography.json chartSha256 必须为 64 位小写十六进制字符串`);
  }
  if (parsed.chartSha256 !== chartSha256) {
    throw new Error(
      `choreography.json 谱面哈希不匹配：文件记录 ${parsed.chartSha256.slice(0, 12)}...，当前谱面为 ${chartSha256.slice(0, 12)}...`
    );
  }

  if (typeof parsed.difficulty !== 'string' || parsed.difficulty !== chart.difficulty) {
    throw new Error(
      `choreography.json 难度不匹配：文件记录 "${String(parsed.difficulty)}"，当前谱面难度为 "${chart.difficulty}"`
    );
  }

  if (
    typeof parsed.notes !== 'number' ||
    !Number.isInteger(parsed.notes) ||
    parsed.notes !== chart.notes.length
  ) {
    throw new Error(
      `choreography.json 音符数不匹配：文件记录 ${String(parsed.notes)}，当前谱面解析出 ${chart.notes.length} 个音符`
    );
  }

  const noteById = new Map<number, ChartNote>();
  for (const n of chart.notes) {
    noteById.set(n.id, n);
  }

  const leftTasks = validateHandTimeline(parsed.left, 'left', noteById);
  const rightTasks = validateHandTimeline(parsed.right, 'right', noteById);

  const countsByNote = new Map<number, { left: number; right: number }>();
  for (const task of leftTasks) {
    for (const nid of task.noteIds) {
      const entry = countsByNote.get(nid) ?? { left: 0, right: 0 };
      entry.left++;
      countsByNote.set(nid, entry);
    }
  }
  for (const task of rightTasks) {
    for (const nid of task.noteIds) {
      const entry = countsByNote.get(nid) ?? { left: 0, right: 0 };
      entry.right++;
      countsByNote.set(nid, entry);
    }
  }

  const missingNotes: ChartNote[] = [];
  const duplicateErrors: string[] = [];

  for (const note of chart.notes) {
    const counts = countsByNote.get(note.id) ?? { left: 0, right: 0 };
    const total = counts.left + counts.right;
    if (total === 0) {
      missingNotes.push(note);
      continue;
    }
    if (isWifiNote(note)) {
      if (counts.left > 1 || counts.right > 1) {
        duplicateErrors.push(
          `Wi-Fi 音符 #${note.id} 同手重复绑定（左 ${counts.left} 次 / 右 ${counts.right} 次，每手最多 1 项）`
        );
      }
    } else if (total > 1) {
      duplicateErrors.push(
        `音符 #${note.id} (${note.kind} @ ${note.time.toFixed(3)}s) 重复绑定（左 ${counts.left} 次 / 右 ${counts.right} 次）`
      );
    }
  }

  if (missingNotes.length > 0) {
    const sample = missingNotes
      .slice(0, 6)
      .map((n) => `#${n.id}(${n.kind}@${n.time.toFixed(2)}s)`)
      .join(', ');
    const more = missingNotes.length > 6 ? ` 等共 ${missingNotes.length} 个` : '';
    throw new Error(`choreography.json 缺失音符任务覆盖：${sample}${more}`);
  }

  if (duplicateErrors.length > 0) {
    const sample = duplicateErrors.slice(0, 4).join('；');
    const more = duplicateErrors.length > 4 ? ` 等共 ${duplicateErrors.length} 处` : '';
    throw new Error(`choreography.json 存在非法重复音符绑定：${sample}${more}`);
  }

  return {
    left: { side: 'left', tasks: leftTasks },
    right: { side: 'right', tasks: rightTasks },
    stats: rebuildPlanStats(leftTasks, rightTasks),
  };
}

/**
 * Resolve choreography for a locally imported chart:
 * - When `authoredChoreographyRaw` is provided: strictly validates and uses the authored plan
 *   as-is, completely skipping automatic choreography/optimization/repair, and runs read-only
 *   `evaluatePlan` diagnostics. Never falls back to auto mode on error.
 * - When omitted/empty: uses the original `buildVerifiedChoreography` automatic pipeline.
 */
export function resolveLocalChoreography(
  chart: ParsedChart,
  profile: SongMotionProfile,
  options?: {
    chartSha256?: string;
    authoredChoreographyRaw?: string | null;
    speedCap?: number;
    includeAudits?: boolean;
    pureInnerScreen?: boolean;
  }
): ResolvedChoreography {
  const speedCap = options?.speedCap ?? 4.5;
  const includeAudits = options?.includeAudits ?? true;
  const authoredRaw = options?.authoredChoreographyRaw;

  if (authoredRaw !== undefined && authoredRaw !== null) {
    if (!options?.chartSha256) {
      throw new Error('缺少原始谱面字节 SHA-256，无法校验 choreography.json');
    }
    const plan = parseAuthoredPlan(authoredRaw, chart, options.chartSha256);
    const diagnostics = evaluatePlan(chart, plan, profile, DEFAULT_PERTURBATION, {
      speedCap,
      includeAudits,
    });
    return {
      mode: 'authored',
      plan,
      diagnostics,
    };
  }

  const verified = buildVerifiedChoreography(chart, profile, {
    speedCap,
    includeAudits,
    pureInnerScreen: Boolean(options?.pureInnerScreen),
  });
  return {
    mode: 'auto',
    plan: verified.plan,
    diagnostics: verified.diagnostics,
  };
}
