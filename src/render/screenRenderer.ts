import {
  ALL_SENSOR_IDS,
  SENSOR_SPECS,
  buttonAngleRad,
  cwAngleToDir,
  ringNormPos,
  samplePolyline2D,
  sensorNormPos,
} from '../core/cabinetGeometry';
import { getOfficialSlideArrows, type OfficialSlideArrow } from '../core/slideBarLookup';
import type {
  ChartNote,
  HardwareState,
  JudgeEvent,
  JudgementGrade,
  ParsedChart,
  ScoreSnapshot,
} from '../core/types';
import type { MaimaiJudgeEngine } from '../core/judgeEngine';

interface PopupEffect {
  time: number;
  grade: JudgementGrade;
  isBreak: boolean;
  x: number;
  y: number;
  button: number;
  isTouch: boolean;
}

const SKIN_NAMES = [
  'tap',
  'tap_break',
  'tap_each',
  'tap_ex',
  'hold',
  'hold_break',
  'hold_each',
  'hold_ex',
  'star',
  'star_break',
  'star_each',
  'star_ex',
  'star_double',
  'star_double_break',
  'star_double_each',
  'star_double_ex',
  'slide',
  'slide_break',
  'slide_each',
  'touch',
  'touch_each',
  'touch_point',
  'touch_point_each',
  'touchhold_0',
  'touchhold_1',
  'touchhold_2',
  'touchhold_3',
  'touchhold_border',
] as const;

export type NoteSpeedValue = number | 'SONIC';
/** Original-style default speed (BUDDiES UI default for detailed settings is usually 4.50, but the simulator baseline was 7.50). */
export const DEFAULT_NOTE_SPEED = 7.5;
/** Map original 1.00~10.00 / SONIC speed setting to visual approach time. */
export function noteSpeedToApproachSec(value: NoteSpeedValue): number {
  if (value === 'SONIC') return 0.09;
  const clamped = Number.isFinite(value) ? Math.max(1, Math.min(10, value)) : DEFAULT_NOTE_SPEED;
  return (0.58 * DEFAULT_NOTE_SPEED) / clamped;
}

const MAIN_SCREEN_SIZE = 1024;
const TOP_SCREEN_W = 1024;
const TOP_SCREEN_H = 576;

export class MaimaiScreenRenderer {
  readonly mainCanvas: HTMLCanvasElement;
  readonly mainCtx: CanvasRenderingContext2D;
  readonly topCanvas: HTMLCanvasElement;
  readonly topCtx: CanvasRenderingContext2D;

  /** Logical drawing coordinates stay 1024-based; mobile backs the canvases at reduced resolution. */
  private readonly renderScale: number;
  private readonly mainBgCanvas: HTMLCanvasElement;
  private readonly mainBgCtx: CanvasRenderingContext2D;
  private mainBgDirty = true;

  private skins: Record<string, HTMLImageElement> = {};
  private skinsLoaded = false;
  private jacketImg: HTMLImageElement | null = null;
  private popups: PopupEffect[] = [];
  private showSensors = false;
  private tapApproachTimeSec = 0.58; // 7.50 -> 0.58s; TAP SPEED governs Tap/Hold/Star/Slide/Break
  private touchApproachTimeSec = 0.58; // TOUCH SPEED governs Touch/TouchHold

  setNoteSpeeds(tapSpeed: NoteSpeedValue, touchSpeed: NoteSpeedValue): void {
    this.tapApproachTimeSec = noteSpeedToApproachSec(tapSpeed);
    this.touchApproachTimeSec = noteSpeedToApproachSec(touchSpeed);
  }

  constructor() {
    const mobile =
      window.matchMedia('(max-width: 820px)').matches || navigator.maxTouchPoints > 0;
    this.renderScale = mobile ? 0.25 : 1;

    this.mainCanvas = document.createElement('canvas');
    this.mainCanvas.width = Math.round(MAIN_SCREEN_SIZE * this.renderScale);
    this.mainCanvas.height = Math.round(MAIN_SCREEN_SIZE * this.renderScale);
    this.mainCtx = this.mainCanvas.getContext('2d')!;

    this.topCanvas = document.createElement('canvas');
    this.topCanvas.width = Math.round(TOP_SCREEN_W * this.renderScale);
    this.topCanvas.height = Math.round(TOP_SCREEN_H * this.renderScale);
    this.topCtx = this.topCanvas.getContext('2d')!;

    this.mainBgCanvas = document.createElement('canvas');
    this.mainBgCanvas.width = this.mainCanvas.width;
    this.mainBgCanvas.height = this.mainCanvas.height;
    this.mainBgCtx = this.mainBgCanvas.getContext('2d')!;
  }

  async loadAssets(jacketUrl: string): Promise<void> {
    const loadImg = (url: string): Promise<HTMLImageElement | null> => {
      if (!url) return Promise.resolve(null);
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = url;
      });
    };

    if (this.skinsLoaded) {
      this.jacketImg = await loadImg(jacketUrl);
      this.mainBgDirty = true;
      return;
    }

    const [jacket, ...loadedSkins] = await Promise.all([
      loadImg(jacketUrl),
      ...SKIN_NAMES.map((name) => loadImg(`/assets/skins/${name}.png`)),
    ]);
    this.jacketImg = jacket;
    this.mainBgDirty = true;
    SKIN_NAMES.forEach((name, idx) => {
      if (loadedSkins[idx]) this.skins[name] = loadedSkins[idx]!;
    });
    this.skinsLoaded = true;
  }

  setShowSensors(v: boolean): void {
    this.showSensors = v;
  }

  resetEffects(): void {
    this.popups = [];
  }

  pushEvents(events: JudgeEvent[]): void {
    for (const ev of events) {
      this.popups.push({
        time: ev.time,
        grade: ev.grade,
        isBreak: ev.isBreak,
        x: ev.screenPos.x,
        y: ev.screenPos.y,
        button: ev.button,
        isTouch: ev.kind === 'touch' || ev.kind === 'touchHold',
      });
    }
    if (this.popups.length > 96) {
      this.popups.splice(0, this.popups.length - 96);
    }
  }

  private buildMainBackground(): void {
    const ctx = this.mainBgCtx;
    const W = MAIN_SCREEN_SIZE;
    const cx = W * 0.5;
    const cy = W * 0.5;
    const R = W * 0.455;
    ctx.setTransform(this.renderScale, 0, 0, this.renderScale, 0, 0);
    ctx.clearRect(0, 0, W, W);

    // 1. Background jacket + dim overlay
    if (this.jacketImg) {
      ctx.drawImage(this.jacketImg, 0, 0, W, W);
      ctx.fillStyle = 'rgba(8, 12, 26, 0.72)';
      ctx.fillRect(0, 0, W, W);
    } else {
      const bg = ctx.createRadialGradient(cx, cy, 40, cx, cy, W * 0.5);
      bg.addColorStop(0, '#162044');
      bg.addColorStop(1, '#070a18');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, W);
    }

    // Subtle kaleidoscopic prism glow ring
    const prismGrad = ctx.createRadialGradient(cx, cy, R * 0.78, cx, cy, W * 0.5);
    prismGrad.addColorStop(0, 'rgba(90, 200, 255, 0)');
    prismGrad.addColorStop(0.75, 'rgba(120, 170, 255, 0.08)');
    prismGrad.addColorStop(1, 'rgba(180, 110, 255, 0.28)');
    ctx.fillStyle = prismGrad;
    ctx.fillRect(0, 0, W, W);

    // 3. Outer judgement ring + idle sensor markers (pressed state is drawn per frame)
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(240, 248, 255, 0.85)';
    ctx.lineWidth = 6;
    ctx.stroke();
    for (let b = 0; b < 8; b++) {
      const rp = ringNormPos(b);
      const px = cx + rp.x * R;
      const py = cy - rp.y * R;
      ctx.beginPath();
      ctx.arc(px, py, 13, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(18, 28, 56, 0.7)';
      ctx.stroke();
    }
    this.mainBgDirty = false;
  }

  renderMainScreen(
    now: number,
    chart: ParsedChart,
    judge: MaimaiJudgeEngine,
    hw: HardwareState,
    score: ScoreSnapshot
  ): void {
    const ctx = this.mainCtx;
    const W = MAIN_SCREEN_SIZE;
    const H = MAIN_SCREEN_SIZE;
    const cx = W * 0.5;
    const cy = H * 0.5;
    const R = W * 0.455; // judgement ring radius in pixels

    if (this.mainBgDirty) this.buildMainBackground();

    ctx.save();
    ctx.setTransform(this.renderScale, 0, 0, this.renderScale, 0, 0);
    // 1. Cached background (jacket + dim + prism glow + judgement ring + idle markers)
    ctx.drawImage(this.mainBgCanvas, 0, 0, W, H);

    // Helper: normalized [-1, 1] (y up) -> canvas px
    const toPx = (nx: number, ny: number) => ({
      x: cx + nx * R,
      y: cy - ny * R,
    });

    // 2. Optional 33 capacitive touch sensor overlay + live glove contact footprints
    if (this.showSensors) {
      for (const id of ALL_SENSOR_IDS) {
        const spec = SENSOR_SPECS[id];
        const active = hw.sensors[id];
        const p = toPx(spec.centerNorm.x, spec.centerNorm.y);
        const rad = spec.radiusNorm * R * 0.78;
        ctx.beginPath();
        ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
        ctx.fillStyle = active ? 'rgba(0, 255, 220, 0.36)' : 'rgba(120, 170, 255, 0.07)';
        ctx.fill();
        ctx.strokeStyle = active ? 'rgba(100, 255, 240, 0.9)' : 'rgba(150, 190, 255, 0.25)';
        ctx.lineWidth = active ? 3 : 1.5;
        ctx.stroke();

        ctx.fillStyle = active ? '#ffffff' : 'rgba(180, 210, 255, 0.55)';
        ctx.font = 'bold 16px monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(id, p.x, p.y);
      }
    }

    // 3. Active sensor markers (idle ring + dots live in the cached background)
    for (let b = 0; b < 8; b++) {
      if (!hw.buttons[b]) continue;
      const rp = ringNormPos(b);
      const p = toPx(rp.x, rp.y);
      ctx.beginPath();
      ctx.arc(p.x, p.y, 19, 0, Math.PI * 2);
      ctx.fillStyle = '#7ef9ff';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(18, 28, 56, 0.7)';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(p.x, p.y, 38, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(126, 249, 255, 0.85)';
      ctx.lineWidth = 6;
      ctx.stroke();
    }

    // 4. Center display (Combo + Achievement)
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (score.combo > 0) {
      ctx.fillStyle = 'rgba(255, 232, 130, 0.92)';
      ctx.font = '900 84px "Arial Black", system-ui, sans-serif';
      ctx.fillText(String(score.combo), cx, cy - 16);
      ctx.fillStyle = 'rgba(200, 225, 255, 0.75)';
      ctx.font = 'bold 22px system-ui, sans-serif';
      ctx.fillText('COMBO', cx, cy + 36);
    }
    ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
    ctx.font = '700 28px monospace';
    ctx.fillText(`${score.achievement.toFixed(4)}%`, cx, cy + 74);

    // 5. Render Slide tracks first (underneath notes) — appear slightly earlier than star head just like real maimai DX!
    const approach = this.tapApproachTimeSec;
    for (const n of chart.notes) {
      if (n.kind !== 'slide') continue;
      const st = judge.getRuntimeState(n.id);
      if (st?.judged) continue;
      const appearT = n.time - approach - 0.26;
      const endT = (n.slideEndTime ?? n.time) + 0.6;
      if (now < appearT || now > endT) continue;
      this.drawSlide(ctx, n, now, st?.slideCursor ?? 0, cx, cy, R);
    }

    // 6. Render Each connecting arcs for simultaneous approaching ring notes
    const visibleRingNotes: ChartNote[] = [];
    for (const n of chart.notes) {
      if (n.kind === 'slide') continue;
      const st = judge.getRuntimeState(n.id);
      if (st?.judged) continue;
      const tEnd = n.time + n.duration + 0.2;
      if (now < n.time - approach || now > tEnd) continue;
      if (n.kind === 'tap' || n.kind === 'star' || n.kind === 'hold') {
        visibleRingNotes.push(n);
      }
    }

    // Draw bold golden connecting arcs for simultaneous Each pairs (matching real maimai DX!)
    for (let i = 0; i < visibleRingNotes.length; i++) {
      const a = visibleRingNotes[i];
      if (!a.isEach) continue;
      for (let j = i + 1; j < visibleRingNotes.length; j++) {
        const b = visibleRingNotes[j];
        if (Math.abs(a.time - b.time) > 0.002) break;
        const u = 1 - (a.time - now) / approach;
        if (u < 0 || u > 1.05) continue;
        const rad = R * (0.18 + 0.82 * Math.min(1.05, u));
        const angA = buttonAngleRad(a.button) - Math.PI / 2;
        const angB = buttonAngleRad(b.button) - Math.PI / 2;
        let diff = angB - angA;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, angA, angA + diff, diff < 0);
        ctx.strokeStyle = a.isBreak && b.isBreak ? 'rgba(255, 145, 45, 0.88)' : 'rgba(255, 224, 70, 0.85)';
        ctx.lineWidth = 8;
        ctx.stroke();
      }
    }

    // 7. Render Touch & TouchHold notes (TOUCH SPEED)
    const touchApproach = this.touchApproachTimeSec;
    for (const n of chart.notes) {
      if (n.kind !== 'touch' && n.kind !== 'touchHold') continue;
      const st = judge.getRuntimeState(n.id);
      if (st?.judged) continue;
      const tEnd = n.time + n.duration + 0.26;
      if (now < n.time - touchApproach || now > tEnd) continue;
      this.drawTouchNote(ctx, n, now, Boolean(st?.headHit), toPx, R);
    }

    // 8. Render Ring Notes (Hold, Tap, Star)
    for (const n of visibleRingNotes) {
      const st = judge.getRuntimeState(n.id);
      this.drawRingNote(ctx, n, now, Boolean(st?.headHit), cx, cy, R);
    }

    // 9. Render Judgement popups & hit bursts
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const p = this.popups[i];
      const age = now - p.time;
      if (age < 0 || age > 0.42) continue;
      const alpha = Math.max(0, 1 - age / 0.42);
      const pos = toPx(p.x, p.y);

      // Burst ring
      ctx.save();
      ctx.globalAlpha = alpha;
      const burstR = 24 + age * 140;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, burstR, 0, Math.PI * 2);
      ctx.strokeStyle =
        p.grade === 'MISS'
          ? '#888899'
          : p.isBreak
            ? '#ff9d2e'
            : p.grade === 'CRITICAL'
              ? '#ffe85c'
              : '#7ef9ff';
      ctx.lineWidth = p.isBreak ? 8 * alpha : 5 * alpha;
      ctx.stroke();

      // Label slightly pulled inward from ring so never clipped
      const lx = cx + (pos.x - cx) * 0.76;
      const ly = cy + (pos.y - cy) * 0.76 - age * 30;
      ctx.font = p.isBreak ? '900 36px system-ui, sans-serif' : '900 28px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const text =
        p.grade === 'CRITICAL'
          ? 'CRITICAL'
          : p.grade === 'PERFECT_HIGH' || p.grade === 'PERFECT_LOW'
            ? 'PERFECT'
            : p.grade === 'GREAT_HIGH' || p.grade === 'GREAT_MID' || p.grade === 'GREAT_LOW'
              ? 'GREAT'
              : p.grade;
      ctx.fillStyle =
        p.grade === 'CRITICAL'
          ? '#fff066'
          : p.grade === 'PERFECT_HIGH' || p.grade === 'PERFECT_LOW'
            ? '#ffb84d'
            : p.grade === 'GREAT_HIGH' || p.grade === 'GREAT_MID' || p.grade === 'GREAT_LOW'
              ? '#ff66b2'
              : p.grade === 'GOOD'
                ? '#55ee77'
                : '#a0a8b8';
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.lineWidth = 5;
      ctx.strokeText(text, lx, ly);
      ctx.fillText(text, lx, ly);
      ctx.restore();
    }

    // 10. Optional live physical contact circles (when sensor overlay is on)
    if (this.showSensors) {
      const drawFootprint = (pt: { x: number; y: number } | null, touching: boolean, color: string) => {
        if (!pt) return;
        const p = toPx(pt.x, pt.y);
        ctx.beginPath();
        ctx.arc(p.x, p.y, touching ? 34 : 18, 0, Math.PI * 2);
        ctx.strokeStyle = color;
        ctx.lineWidth = touching ? 5 : 2;
        ctx.stroke();
      };
      drawFootprint(hw.leftContact2D, hw.leftTouchingPanel, '#ff55aa');
      drawFootprint(hw.rightContact2D, hw.rightTouchingPanel, '#55ddff');
    }

    ctx.restore();
  }

  private drawSlide(
    ctx: CanvasRenderingContext2D,
    n: ChartNote,
    now: number,
    cursor: number,
    cx: number,
    cy: number,
    R: number
  ): void {
    const segs = n.slideSegments!;
    const waitT = n.slideWaitTime ?? n.time;
    const endT = n.slideEndTime ?? n.time + n.duration;
    const totalCps = n.slideCheckpoints?.length ?? 1;
    const progressDone = Math.min(1, cursor / Math.max(1, totalCps));
    const fadeIn = Math.min(1, Math.max(0, (now - (n.time - this.tapApproachTimeSec - 0.26)) / 0.26));

    ctx.save();
    ctx.globalAlpha = 0.88 * fadeIn;

    const strokeColor = n.isBreak ? '#ff7733' : n.isEach ? '#ffd944' : '#35d8ff';
    const glowColor = n.isBreak ? 'rgba(255, 110, 40, 0.5)' : 'rgba(60, 220, 255, 0.45)';

    // Special authentic WiFi fan rendering for SF_ slides (3 diverging rays + progressive signal bars + 3 guide stars!)
    if (segs.length === 1 && segs[0].shape === 'SF_') {
      const seg = segs[0];
      const aStart = buttonAngleRad(seg.startBtn);
      const pStart = { x: cx + Math.sin(aStart) * R * 0.88, y: cy - Math.cos(aStart) * R * 0.88 };
      const endBtns = [(seg.endBtn + 7) % 8, seg.endBtn, (seg.endBtn + 1) % 8];
      const pEnds = endBtns.map((b) => {
        const a = buttonAngleRad(b);
        return { x: cx + Math.sin(a) * R * 0.88, y: cy - Math.cos(a) * R * 0.88 };
      });

      const wifiFill = n.isBreak
        ? 'rgba(255, 120, 45, 0.24)'
        : n.isEach
          ? 'rgba(255, 220, 70, 0.24)'
          : 'rgba(55, 220, 255, 0.24)';

      // Draw translucent fan polygon from current progressDone to 3 endpoints
      const lerpPt = (a: { x: number; y: number }, b: { x: number; y: number }, t: number) => ({
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
      });
      const pCutL = lerpPt(pStart, pEnds[0], progressDone);
      const pCutR = lerpPt(pStart, pEnds[2], progressDone);

      if (progressDone < 0.99) {
        ctx.beginPath();
        ctx.moveTo(pCutL.x, pCutL.y);
        ctx.lineTo(pEnds[0].x, pEnds[0].y);
        ctx.lineTo(pEnds[1].x, pEnds[1].y);
        ctx.lineTo(pEnds[2].x, pEnds[2].y);
        ctx.lineTo(pCutR.x, pCutR.y);
        ctx.closePath();
        ctx.fillStyle = wifiFill;
        ctx.fill();

        // Draw 9 chunky authentic transverse WiFi signal wave bars expanding from start to endpoints
        for (let barIdx = 1; barIdx <= 9; barIdx++) {
          const uBar = barIdx / 10;
          if (uBar < progressDone) continue;
          const bL = lerpPt(pStart, pEnds[0], uBar);
          const bC = lerpPt(pStart, pEnds[1], uBar);
          const bR = lerpPt(pStart, pEnds[2], uBar);
          ctx.beginPath();
          ctx.moveTo(bL.x, bL.y);
          ctx.lineTo(bC.x, bC.y);
          ctx.lineTo(bR.x, bR.y);
          ctx.strokeStyle = glowColor;
          ctx.lineWidth = 18 + uBar * 16;
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
          ctx.stroke();

          ctx.strokeStyle = strokeColor;
          ctx.lineWidth = 10 + uBar * 11;
          ctx.stroke();

          ctx.strokeStyle = 'rgba(255,255,255,0.88)';
          ctx.lineWidth = 3 + uBar * 3;
          ctx.stroke();
        }

        // Draw 3 glowing guide rays along left, center, and right branches
        for (const pEnd of pEnds) {
          const p0 = lerpPt(pStart, pEnd, progressDone);
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(pEnd.x, pEnd.y);
          ctx.strokeStyle = glowColor;
          ctx.lineWidth = 22;
          ctx.stroke();
          ctx.strokeStyle = strokeColor;
          ctx.lineWidth = 8;
          ctx.stroke();
        }
      }

      // Draw 3 parallel guide stars: sit spinning & growing at start during [n.time, waitT], then launch along 3 fan branches!
      if (now >= n.time - 0.01 && now <= endT + 0.15) {
        const isWaiting = now < waitT;
        const waitFrac = isWaiting
          ? Math.max(0, Math.min(1, (now - n.time) / Math.max(0.05, waitT - n.time)))
          : 1;
        const u = isWaiting
          ? 0
          : Math.max(0, Math.min(1, (now - seg.startTime) / Math.max(0.01, seg.endTime - seg.startTime)));
        const starImg = n.isBreak
          ? this.skins['star_break']
          : n.isEach
            ? this.skins['star_each']
            : this.skins['star'];
        const sz = isWaiting ? 76 + 32 * waitFrac : 108;
        const targets = isWaiting ? [pEnds[1]] : pEnds;
        for (const pEnd of targets) {
          const gp = lerpPt(pStart, pEnd, u);
          ctx.save();
          ctx.translate(gp.x, gp.y);
          ctx.rotate(now * 6);
          if (starImg) {
            ctx.drawImage(starImg, -sz / 2, -sz / 2, sz, sz);
          } else {
            ctx.fillStyle = strokeColor;
            ctx.beginPath();
            ctx.arc(0, 0, sz * 0.34, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        }
      }

      ctx.restore();
      return;
    }

    // Authentic 1:1 SEGA maimai DX slide arrows from official `slideBars.json` unit-circle templates!
    // Guarantees razor-straight lines (zero banana warp) and authentic p/q/pp/qq/s/z/V/circle shapes!
    const segArrowChains: OfficialSlideArrow[][] = [];
    const allArrows: OfficialSlideArrow[] = [];
    for (const seg of segs) {
      let arrows = getOfficialSlideArrows(seg, cx, cy, R);
      if (!arrows || arrows.length === 0) {
        // Pure linear fallback (never warps straight chords!)
        const rawPx = seg.path2D.map((p) => ({ x: cx + p.x * R * 1.15, y: cy - p.y * R * 1.15 }));
        arrows = [];
        for (let i = 0; i < rawPx.length; i += 2) {
          const prev = rawPx[Math.max(0, i - 1)];
          const next = rawPx[Math.min(rawPx.length - 1, i + 1)];
          arrows.push({
            x: rawPx[i].x,
            y: rawPx[i].y,
            angle: Math.atan2(next.y - prev.y, next.x - prev.x),
          });
        }
      }
      segArrowChains.push(arrows);
      for (const a of arrows) allArrows.push(a);
    }

    const chevronImg = n.isBreak
      ? this.skins['slide_break']
      : n.isEach
        ? this.skins['slide_each']
        : this.skins['slide'];

    const startArrowIdx = Math.floor(progressDone * allArrows.length);
    if (startArrowIdx < allArrows.length) {
      // Soft under-glow ribbon along remaining arrows
      if (startArrowIdx < allArrows.length - 1) {
        ctx.beginPath();
        ctx.moveTo(allArrows[startArrowIdx].x, allArrows[startArrowIdx].y);
        for (let i = startArrowIdx + 1; i < allArrows.length; i++) {
          ctx.lineTo(allArrows[i].x, allArrows[i].y);
        }
        ctx.strokeStyle = glowColor;
        ctx.lineWidth = 36;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
      }

      // Stamp official chunky chevron sprite (`slide.png` is 51x94 pointing -X -> rotate +PI!)
      const chevW = 36;
      const chevH = 68;
      for (let i = startArrowIdx; i < allArrows.length; i++) {
        const sp = allArrows[i];
        ctx.save();
        ctx.translate(sp.x, sp.y);
        if (chevronImg) {
          ctx.rotate(sp.angle + Math.PI);
          ctx.drawImage(chevronImg, -chevW / 2, -chevH / 2, chevW, chevH);
        } else {
          ctx.rotate(sp.angle);
          ctx.beginPath();
          ctx.moveTo(16, 0);
          ctx.lineTo(-12, -20);
          ctx.lineTo(-4, 0);
          ctx.lineTo(-12, 20);
          ctx.closePath();
          ctx.fillStyle = strokeColor;
          ctx.fill();
        }
        ctx.restore();
      }
    }

    // Guide star: sits spinning & growing at exact start point during [n.time, waitT], then glides along the exact official arrow chain!
    if (now >= n.time - 0.01 && now <= endT + 0.15) {
      const isWaiting = now < waitT;
      const waitFrac = isWaiting
        ? Math.max(0, Math.min(1, (now - n.time) / Math.max(0.05, waitT - n.time)))
        : 1;
      let guideSegIdx = 0;
      let u = 0;
      if (!isWaiting) {
        guideSegIdx = segs.length - 1;
        for (let si = 0; si < segs.length; si++) {
          if (now <= segs[si].endTime) {
            guideSegIdx = si;
            break;
          }
        }
        const guideSeg = segs[guideSegIdx];
        u = Math.max(
          0,
          Math.min(1, (now - guideSeg.startTime) / Math.max(0.01, guideSeg.endTime - guideSeg.startTime))
        );
      }
      const chain = segArrowChains[guideSegIdx];
      let px: number;
      let py: number;
      if (chain && chain.length >= 2) {
        const scaled = u * (chain.length - 1);
        const idx0 = Math.min(chain.length - 2, Math.floor(scaled));
        const f = scaled - idx0;
        px = chain[idx0].x + (chain[idx0 + 1].x - chain[idx0].x) * f;
        py = chain[idx0].y + (chain[idx0 + 1].y - chain[idx0].y) * f;
      } else {
        const gp = samplePolyline2D(segs[guideSegIdx].path2D, u);
        px = cx + gp.x * R;
        py = cy - gp.y * R;
      }
      const starImg = n.isBreak
        ? this.skins['star_break']
        : n.isEach
          ? this.skins['star_each']
          : this.skins['star'];
      const sz = isWaiting ? 80 + 38 * waitFrac : 118;
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(now * 6);
      if (starImg) {
        ctx.drawImage(starImg, -sz / 2, -sz / 2, sz, sz);
      } else {
        ctx.fillStyle = strokeColor;
        ctx.beginPath();
        ctx.arc(0, 0, sz * 0.34, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    ctx.restore();
  }

  private drawTouchNote(
    ctx: CanvasRenderingContext2D,
    n: ChartNote,
    now: number,
    headHit: boolean,
    toPx: (nx: number, ny: number) => { x: number; y: number },
    _R: number
  ): void {
    const sn = sensorNormPos(n.sensorId!);
    const p = toPx(sn.x, sn.y);
    const u = Math.max(0, Math.min(1.2, 1 - (n.time - now) / this.touchApproachTimeSec));
    const fadeIn = Math.min(1, u * 4.5);
    const spread = Math.max(0, 1 - Math.min(1, u)) * 54;

    ctx.save();
    ctx.globalAlpha = fadeIn;
    ctx.translate(p.x, p.y);

    if (n.kind === 'touchHold') {
      const progress = headHit ? Math.max(0, Math.min(1, (now - n.time) / Math.max(0.01, n.duration))) : 0;
      const borderImg = this.skins['touchhold_border'];
      const borderSize = 158;
      if (borderImg) {
        ctx.drawImage(borderImg, -borderSize / 2, -borderSize / 2, borderSize, borderSize);
      }
      // 4 authentic red/yellow/green/blue TouchHold petals pointing inward!
      const petalW = 78;
      const petalH = 57;
      for (let k = 0; k < 4; k++) {
        const pImg = this.skins[`touchhold_${k}`];
        ctx.save();
        ctx.rotate((k * Math.PI) / 2);
        ctx.translate(0, -(30 + (headHit ? 0 : spread)));
        ctx.rotate(Math.PI); // tip points inward toward center!
        if (pImg) {
          ctx.drawImage(pImg, -petalW / 2, -petalH / 2, petalW, petalH);
        }
        ctx.restore();
      }
      if (progress > 0) {
        const gaugeR = 68;
        ctx.beginPath();
        ctx.arc(0, 0, gaugeR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * progress);
        ctx.strokeStyle = '#ffee55';
        ctx.lineWidth = 14;
        ctx.lineCap = 'round';
        ctx.stroke();
      }
    } else {
      // Authentic maimai DX Touch: 4 chunky cyan/yellow petals (`touch.png` / `touch_each.png`) converging inward!
      const petalImg = n.isEach ? this.skins['touch_each'] : this.skins['touch'];
      const petalW = 84;
      const petalH = 62;
      for (let k = 0; k < 4; k++) {
        ctx.save();
        ctx.rotate((k * Math.PI) / 2);
        ctx.translate(0, -(32 + spread));
        ctx.rotate(Math.PI); // tip points inward!
        if (petalImg) {
          ctx.drawImage(petalImg, -petalW / 2, -petalH / 2, petalW, petalH);
        } else {
          ctx.beginPath();
          ctx.moveTo(0, -26);
          ctx.lineTo(26, 14);
          ctx.lineTo(-26, 14);
          ctx.closePath();
          ctx.fillStyle = n.isEach ? '#ffd944' : '#35d8ff';
          ctx.fill();
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 4;
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // Center point (`touch_point.png` / `touch_point_each.png`)
    const ptImg = n.isEach ? this.skins['touch_point_each'] : this.skins['touch_point'];
    if (ptImg) {
      ctx.drawImage(ptImg, -17, -17, 34, 34);
    } else {
      ctx.beginPath();
      ctx.arc(0, 0, 11, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
    }
    ctx.restore();
  }

  private drawRingNote(
    ctx: CanvasRenderingContext2D,
    n: ChartNote,
    now: number,
    headHit: boolean,
    cx: number,
    cy: number,
    R: number
  ): void {
    const dir = cwAngleToDir(buttonAngleRad(n.button));
    const uHead = 1 - (n.time - now) / this.tapApproachTimeSec;
    if (uHead < 0) return;

    const rScale = (u: number) => R * (0.18 + 0.82 * Math.max(0, Math.min(1.12, u)));
    // Real maimai DX growth curve: notes scale rapidly to FULL 100% size over first ~26% of approach,
    // then fly boldly to the judgement ring at full authentic arcade size (~118-124px on 1024px screen)!
    const growFrac = Math.min(1, uHead / 0.26);
    const sizeScale = 0.28 + 0.72 * growFrac;

    if (n.kind === 'hold') {
      const uTail = 1 - (n.time + n.duration - now) / this.tapApproachTimeSec;
      const rHead = headHit ? R : rScale(uHead);
      const rTail = rScale(Math.max(0, uTail));
      if (rHead < rTail) return;

      const ang = buttonAngleRad(n.button);
      const holdImg = n.isBreak
        ? this.skins['hold_break']
        : n.isEach
          ? this.skins['hold_each']
          : this.skins['hold'];
      const exImg = n.isEx ? this.skins['hold_ex'] : undefined;

      const drawW = 114 * sizeScale;
      const capH = 54 * sizeScale; // hexagonal top/bottom cap length matching hold.png (122x200, cap ~62px)
      const bodyLen = Math.max(0, rHead - rTail);

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(ang); // +0 rad points UP (-Y), matching buttonAngleRad(b)!

      const drawNineSliceHold = (img: HTMLImageElement, w: number, cH: number) => {
        const sw = img.width; // 122
        const sh = img.height; // 200
        const srcCap = 62;
        const srcMid = sh - srcCap * 2; // 76
        // Head is at y = -rHead (further out along -Y), Tail is at y = -rTail (closer to center)
        // Outer hexagonal cap centered around -rHead
        ctx.drawImage(img, 0, 0, sw, srcCap, -w / 2, -rHead - cH * 0.5, w, cH);
        // Stretched body between head and tail
        if (bodyLen > 1) {
          ctx.drawImage(img, 0, srcCap, sw, srcMid, -w / 2, -rHead + cH * 0.5, w, bodyLen);
        }
        // Inner hexagonal cap centered around -rTail
        ctx.drawImage(img, 0, sh - srcCap, sw, srcCap, -w / 2, -rTail + cH * 0.5, w, cH);
      };

      if (holdImg) {
        if (headHit) {
          ctx.shadowColor = '#fff27a';
          ctx.shadowBlur = 22;
        }
        drawNineSliceHold(holdImg, drawW, capH);
        if (exImg) {
          ctx.globalCompositeOperation = 'lighter';
          ctx.globalAlpha = 0.7;
          drawNineSliceHold(exImg, drawW * 1.06, capH * 1.04);
        }
      } else {
        const color = n.isBreak ? '#ff6a2b' : n.isEach ? '#ffd83d' : '#ff5ea8';
        ctx.beginPath();
        ctx.moveTo(0, -rTail);
        ctx.lineTo(0, -rHead);
        ctx.strokeStyle = headHit ? '#fff399' : color;
        ctx.lineWidth = 68 * sizeScale;
        ctx.lineCap = 'round';
        ctx.stroke();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 46 * sizeScale;
        ctx.stroke();
        ctx.strokeStyle = color;
        ctx.lineWidth = 30 * sizeScale;
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    const r = rScale(uHead);
    const px = cx + dir.x * r;
    const py = cy - dir.y * r;
    const baseSize = n.kind === 'star' ? 124 : 118;
    const size = baseSize * sizeScale;

    let img: HTMLImageElement | undefined;
    let exImg: HTMLImageElement | undefined;
    if (n.kind === 'star') {
      img = n.isBreak
        ? this.skins['star_break']
        : n.isEach
          ? this.skins['star_each']
          : this.skins['star'];
      exImg = n.isEx ? this.skins['star_ex'] : undefined;
    } else {
      img = n.isBreak
        ? this.skins['tap_break']
        : n.isEach
          ? this.skins['tap_each']
          : this.skins['tap'];
      exImg = n.isEx ? this.skins['tap_ex'] : undefined;
    }

    ctx.save();
    ctx.translate(px, py);
    if (n.kind === 'star') {
      ctx.rotate(now * 5.2);
    }
    if (img) {
      ctx.drawImage(img, -size / 2, -size / 2, size, size);
      if (exImg) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = 0.72;
        const exSz = size * 1.08;
        ctx.drawImage(exImg, -exSz / 2, -exSz / 2, exSz, exSz);
      }
    } else {
      ctx.beginPath();
      ctx.arc(0, 0, size * 0.44, 0, Math.PI * 2);
      ctx.fillStyle = n.isBreak ? '#ff6a2b' : n.isEach ? '#ffd83d' : '#ff5ea8';
      ctx.fill();
      ctx.lineWidth = 8;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }
    ctx.restore();
  }

  /**
   * Render the 16:9 upper sub-screen of the maimai DX 2027 CiRCLE cabinet.
   */
  renderTopScreen(now: number, chart: ParsedChart, score: ScoreSnapshot): void {
    const ctx = this.topCtx;
    const W = TOP_SCREEN_W;
    const H = TOP_SCREEN_H;

    ctx.save();
    ctx.setTransform(this.renderScale, 0, 0, this.renderScale, 0, 0);

    // Prism aurora gradient background
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#121a3d');
    bg.addColorStop(0.5, '#1d2d6b');
    bg.addColorStop(1, '#2f1a55');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    // Top CiRCLE header bar
    const hdr = ctx.createLinearGradient(0, 0, W, 0);
    hdr.addColorStop(0, '#38d9ff');
    hdr.addColorStop(0.5, '#b86bff');
    hdr.addColorStop(1, '#ff5ea8');
    ctx.fillStyle = hdr;
    ctx.fillRect(0, 0, W, 14);

    // Jacket cover card on left
    const jx = 42,
      jy = 56,
      js = 250;
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fillRect(jx - 6, jy - 6, js + 12, js + 12);
    if (this.jacketImg) {
      ctx.drawImage(this.jacketImg, jx, jy, js, js);
    }

    // Difficulty badge (Re:MASTER lavender-purple vs MASTER deep purple)
    const isReM = chart.difficulty.toLowerCase().includes('re');
    ctx.fillStyle = isReM ? '#e7d5ff' : '#a855f7';
    ctx.fillRect(jx, jy + js + 18, 250, 52);
    ctx.fillStyle = isReM ? '#6a1cb8' : '#ffffff';
    ctx.font = '900 26px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${chart.difficulty}  Lv.${chart.level}`, jx + 125, jy + js + 44);

    // Title & artist
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    ctx.font = '900 44px system-ui, sans-serif';
    ctx.fillText(chart.title, 330, 96);
    ctx.fillStyle = '#a8c6ff';
    ctx.font = '600 26px system-ui, sans-serif';
    ctx.fillText(`${chart.artist}  ·  maimai DX 2027 CiRCLE`, 330, 144);

    // Big Achievement Rate readout
    ctx.fillStyle = score.achievement >= 100.9999 ? '#fff066' : '#ffffff';
    ctx.font = '900 94px monospace';
    ctx.fillText(`${score.achievement.toFixed(4)}%`, 326, 258);

    // Rank badge (authentic maimai DX AP+ = 0 Great/Good/Miss and all Breaks CP; ordinary Perfects allowed!)
    const isAPPlus = score.isAPPlusPace;
    ctx.fillStyle = isAPPlus ? '#ffdd33' : '#55e6ff';
    ctx.font = '900 40px system-ui, sans-serif';
    ctx.fillText(`${score.rank}${isAPPlus ? '  AP+' : ''}`, 330, 336);

    // DX Score & Judgement breakdown
    ctx.font = '700 24px monospace';
    ctx.fillStyle = '#ffe875';
    ctx.fillText(`CRITICAL ${score.counts.critical}`, 330, 412);
    ctx.fillStyle = '#ffba52';
    ctx.fillText(`PERFECT  ${score.counts.perfect}`, 330, 446);
    ctx.fillStyle = '#ff72b6';
    ctx.fillText(`GREAT    ${score.counts.great}`, 330, 480);

    ctx.fillStyle = '#6cf08a';
    ctx.fillText(`GOOD     ${score.counts.good}`, 620, 412);
    ctx.fillStyle = '#a6b0c4';
    ctx.fillText(`MISS     ${score.counts.miss}`, 620, 446);
    ctx.fillStyle = '#7de8ff';
    ctx.fillText(`DX SCORE ${score.dxScore}/${score.dxScoreMax}`, 620, 480);

    // Progress bar at bottom
    const prog = Math.max(0, Math.min(1, now / Math.max(1, chart.durationSec)));
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.fillRect(42, H - 38, W - 84, 14);
    ctx.fillStyle = hdr;
    ctx.fillRect(42, H - 38, (W - 84) * prog, 14);

    ctx.restore();
  }
}
