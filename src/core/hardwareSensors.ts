import {
  ALL_SENSOR_IDS,
  CABINET,
  angleDiff,
  buttonAngleRad,
  detectTouchedSensors,
  worldToPanelLocal,
} from './cabinetGeometry';
import type { HardwareState, SensorId, Vec2, Vec3 } from './types';

export interface HandPhysicalContact {
  palmWorld: Vec3;
  spreadRadius: number;
  active: boolean;
}

/**
 * Simulates the physical maimai DX cabinet hardware sensors purely from 3D hand geometry.
 * ZERO knowledge of chart, notes, or choreography intent.
 * - 8 mechanical outer ring buttons (independent depression + hysteresis)
 * - 33 capacitive touch zones on the circular glass (strict 10mm glass proximity)
 * Note: Per real SEGA maimai DX hardware, both outer buttons AND inner A0..A7 capacitive zones
 * are independent physical inputs that can trigger Tap/Hold/Star judgements!
 */
export class CabinetHardwareSensors {
  private prevButtons: boolean[] = Array(8).fill(false);
  private prevSensors: Record<SensorId, boolean> = {};
  private buttonDepth: number[] = Array(8).fill(0);

  constructor() {
    for (const id of ALL_SENSOR_IDS) {
      this.prevSensors[id] = false;
    }
  }

  reset(): void {
    this.prevButtons.fill(false);
    this.buttonDepth.fill(0);
    for (const id of ALL_SENSOR_IDS) {
      this.prevSensors[id] = false;
    }
  }

  update(left: HandPhysicalContact, right: HandPhysicalContact): HardwareState {
    const PALM_SKIN_OFFSET = 0.018;

    const newButtons = Array<boolean>(8).fill(false);
    const newDepth = Array<number>(8).fill(0);
    const newSensors: Record<SensorId, boolean> = {};
    for (const id of ALL_SENSOR_IDS) {
      newSensors[id] = false;
    }

    const hands = [left, right];
    let leftContact2D: Vec2 | null = null;
    let rightContact2D: Vec2 | null = null;
    let leftTouchingPanel = false;
    let rightTouchingPanel = false;

    for (let hi = 0; hi < 2; hi++) {
      const h = hands[hi];
      if (!h.active) continue;
      const local = worldToPanelLocal(h.palmWorld);
      const skinZ = local.z - PALM_SKIN_OFFSET;
      const r = Math.hypot(local.x, local.y);
      const norm2D: Vec2 = {
        x: local.x / CABINET.SCREEN_RADIUS,
        y: local.y / CABINET.SCREEN_RADIUS,
      };

      const isNearPanel = skinZ <= CABINET.TOUCH_HOVER_THRESHOLD;
      if (hi === 0) {
        leftContact2D = norm2D;
        leftTouchingPanel = isNearPanel;
      } else {
        rightContact2D = norm2D;
        rightTouchingPanel = isNearPanel;
      }

      // 1. Physical outer mechanical ring buttons (each button cap has independent angular span ±18.5°)
      const pen = -skinZ;
      if (pen > 0 && r >= CABINET.SCREEN_RADIUS - 0.015 && r <= CABINET.BEZEL_RADIUS + 0.025) {
        const handAng = Math.atan2(local.x, local.y);
        const halfBtnAng = (18.5 * Math.PI) / 180;
        // Effective contact arc width (scaled slightly when open hand bridges two adjacent caps for paired chords!)
        const gloveArcAng = Math.min(0.052, h.spreadRadius * 0.68) / Math.max(0.25, r);

        for (let b = 0; b < 8; b++) {
          const bAng = buttonAngleRad(b);
          const da = Math.abs(angleDiff(handAng, bAng));
          const dr = Math.abs(r - CABINET.BUTTON_RING_RADIUS);
          if (da <= halfBtnAng + gloveArcAng && dr <= CABINET.BUTTON_RADIAL_HALF + 0.028) {
            // Attenuate press depth near very tip edge of hand spread so grazing gaps feels physical
            const edgeFactor = da <= halfBtnAng ? 1.0 : Math.max(0.45, 1 - (da - halfBtnAng) / Math.max(0.01, gloveArcAng));
            const effPen = pen * edgeFactor;
            const dNorm = Math.max(0, Math.min(1, effPen / CABINET.BUTTON_MAX_TRAVEL));
            if (dNorm > newDepth[b]) newDepth[b] = dNorm;
            const threshold = this.prevButtons[b]
              ? CABINET.BUTTON_RELEASE_DEPTH
              : CABINET.BUTTON_TRIGGER_DEPTH;
            if (effPen >= threshold) {
              newButtons[b] = true;
            }
          }
        }
      }

      // 2. Capacitive circular glass touchscreen (strictly inside glass radius <= SCREEN_RADIUS + 0.008 & skinZ <= 10mm)
      if (skinZ <= CABINET.TOUCH_HOVER_THRESHOLD && r <= CABINET.SCREEN_RADIUS + 0.008) {
        const hitIds = detectTouchedSensors(norm2D, h.spreadRadius);
        for (const sid of hitIds) {
          newSensors[sid] = true;
        }
      }
    }

    const buttonEdges: ('none' | 'down' | 'up')[] = Array(8).fill('none');
    for (let b = 0; b < 8; b++) {
      if (newButtons[b] && !this.prevButtons[b]) buttonEdges[b] = 'down';
      else if (!newButtons[b] && this.prevButtons[b]) buttonEdges[b] = 'up';
      this.prevButtons[b] = newButtons[b];
      this.buttonDepth[b] = newDepth[b];
    }

    const sensorEdges: Record<SensorId, 'none' | 'down' | 'up'> = {};
    for (const id of ALL_SENSOR_IDS) {
      if (newSensors[id] && !this.prevSensors[id]) sensorEdges[id] = 'down';
      else if (!newSensors[id] && this.prevSensors[id]) sensorEdges[id] = 'up';
      else sensorEdges[id] = 'none';
      this.prevSensors[id] = newSensors[id];
    }

    return {
      buttons: newButtons,
      buttonEdges,
      buttonDepth: [...this.buttonDepth],
      sensors: newSensors,
      sensorEdges,
      leftContact2D,
      rightContact2D,
      leftTouchingPanel,
      rightTouchingPanel,
    };
  }
}
