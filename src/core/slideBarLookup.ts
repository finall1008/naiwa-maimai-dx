import slideBarsData from './slideBars.json';
import type { SlideShape, SlideSegment, Vec2 } from './types';

interface RawBar {
  x: number;
  y: number;
  r: number;
}

const SLIDE_BARS = slideBarsData as Record<string, RawBar[]>;
const MIRROR_KEYS = [0, 1, 8, 7, 6, 5, 4, 3, 2];

export interface OfficialSlideArrow {
  x: number;
  y: number;
  /** Forward tangent angle in Canvas Y-down radians (atan2(dy, dx)) */
  angle: number;
}

function mirrorKey(k: number): number {
  return MIRROR_KEYS[k] ?? k;
}

function relativeEnd(startPos: number, endPos: number): number {
  return ((((endPos - startPos) % 8) + 8) % 8) + 1;
}

function lerpAngle(a: number, b: number, t: number): number {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

function resolveTemplate(
  shape: SlideShape,
  startBtn: number,
  endBtn: number,
  midBtn?: number
): { key: string; mirror: boolean } | null {
  const startPos = startBtn + 1; // 1..8
  const endPos = endBtn + 1; // 1..8
  const rel = relativeEnd(startPos, endPos);

  switch (shape) {
    case 'SI_': {
      if (rel < 3 || rel > 7) return null;
      const normRel = rel > 5 ? 10 - rel : rel;
      return { key: `line${normRel}`, mirror: normRel !== rel };
    }
    case 'SCR':
      return { key: `circle${rel}`, mirror: false };
    case 'SCL':
      return { key: `circle${mirrorKey(rel)}`, mirror: true };
    case 'SV_':
      return rel === 5 ? { key: 'line5', mirror: false } : { key: `v${rel}`, mirror: false };
    case 'SVB': {
      const midPos = (midBtn ?? (startBtn + 2) % 8) + 1;
      const leftCorner = ((startPos + 5) % 8) + 1;
      const rightCorner = ((startPos + 1) % 8) + 1;
      if (midPos === leftCorner && rel >= 2 && rel <= 5) {
        return { key: `L${rel}`, mirror: false };
      }
      const mRel = ((8 - (rel - 1)) % 8) + 1;
      if (midPos === rightCorner && mRel >= 2 && mRel <= 5) {
        return { key: `L${mRel}`, mirror: true };
      }
      return null;
    }
    case 'SXR':
      return { key: `pq${mirrorKey(rel)}`, mirror: true };
    case 'SXL':
      return { key: `pq${rel}`, mirror: false };
    case 'SQQ':
      return { key: `ppqq${mirrorKey(rel)}`, mirror: true };
    case 'SPP':
      return { key: `ppqq${rel}`, mirror: false };
    case 'SLL':
      return { key: 's', mirror: false };
    case 'SLR':
      return { key: 's', mirror: true };
    default:
      return null;
  }
}

/** Official SEGA arrow-template path in normalized screen coordinates (x right, y up). */
export function getOfficialSlideTemplatePath(
  shape: SlideShape,
  startBtn: number,
  endBtn: number,
  midBtn?: number
): Vec2[] | null {
  const tpl = resolveTemplate(shape, startBtn, endBtn, midBtn);
  if (!tpl) return null;
  const bars = SLIDE_BARS[tpl.key];
  if (!bars || bars.length < 2) return null;

  const startPos = startBtn + 1;
  const startRotation = ((startPos - (tpl.mirror ? 0 : 1)) * Math.PI) / 4;
  const cosR = Math.cos(startRotation);
  const sinR = Math.sin(startRotation);

  return bars.map((bar) => {
    const bx = tpl.mirror ? -bar.x : bar.x;
    const by = bar.y;
    return {
      x: bx * cosR - by * sinR,
      y: -(bx * sinR + by * cosR),
    };
  });
}

/**
 * Transform official SEGA maimai DX unit-circle slide arrow templates (`slideBars.json`)
 * directly into 2D Canvas pixel space (cx, cy, R). Zero radial distortion: straight slides
 * are mathematically razor-straight, and p/q/pp/qq/s/z/V loops match real arcade geometry 1:1!
 */
export function getOfficialSlideArrows(
  seg: SlideSegment,
  cx: number,
  cy: number,
  R: number
): OfficialSlideArrow[] | null {
  const tpl = resolveTemplate(seg.shape, seg.startBtn, seg.endBtn, seg.midBtn);
  if (!tpl) return null;
  const bars = SLIDE_BARS[tpl.key];
  if (!bars || bars.length === 0) return null;

  const startPos = seg.startBtn + 1;
  const startRotation = ((startPos - (tpl.mirror ? 0 : 1)) * Math.PI) / 4;
  const cosR = Math.cos(startRotation);
  const sinR = Math.sin(startRotation);

  const isCircle = tpl.key.startsWith('circle');
  const isLine = tpl.key.startsWith('line');
  const lastBar = bars[bars.length - 1];
  const firstX = tpl.mirror ? -bars[0].x : bars[0].x;
  const firstY = bars[0].y;
  const lastX = tpl.mirror ? -lastBar.x : lastBar.x;
  const lineDx = lastX - firstX;
  const lineDy = lastBar.y - firstY;
  const lineLen2 = lineDx * lineDx + lineDy * lineDy || 1;

  const out: OfficialSlideArrow[] = bars.map((bar) => {
    let bx = tpl.mirror ? -bar.x : bar.x;
    let by = bar.y;
    if (isCircle) {
      const ang = Math.atan2(by, bx);
      const snapped = Math.round((ang * 32) / Math.PI) * (Math.PI / 32);
      bx = Math.cos(snapped) * 0.96;
      by = Math.sin(snapped) * 0.96;
    } else if (isLine) {
      const t = ((bx - firstX) * lineDx + (by - firstY) * lineDy) / lineLen2;
      bx = firstX + t * lineDx;
      by = firstY + t * lineDy;
    }
    const baked = (tpl.mirror ? Math.PI - bar.r : bar.r) + startRotation;
    return {
      x: cx + R * (bx * cosR - by * sinR),
      y: cy + R * (bx * sinR + by * cosR),
      angle: Math.atan2(Math.sin(baked), Math.cos(baked)),
    };
  });

  // Smooth tangents along high-curvature loops & arcs (matches official game arrow orientation)
  const isCurved =
    isCircle ||
    seg.shape === 'SXL' ||
    seg.shape === 'SXR' ||
    seg.shape === 'SPP' ||
    seg.shape === 'SQQ';
  if (isCurved && out.length >= 2) {
    const segAng: number[] = [];
    for (let i = 0; i < out.length - 1; i++) {
      segAng.push(Math.atan2(out[i + 1].y - out[i].y, out[i + 1].x - out[i].x));
    }
    segAng.push(segAng[segAng.length - 1]);
    out[0].angle = segAng[0];
    for (let i = 1; i < out.length - 1; i++) {
      out[i].angle = lerpAngle(out[i - 1].angle, segAng[i], 0.5);
    }
    out[out.length - 1].angle = segAng[segAng.length - 1];
  }

  return out;
}
