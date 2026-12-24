import { CABINET, panelLocalToWorld, worldToPanelLocal } from './cabinetGeometry';
import type {
  BiomechanicsMetrics,
  BiomechanicsViolation,
  HandPoseTarget,
  PerturbationConfig,
  SkeletonPose,
  Vec3,
} from './types';

function vAdd(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}
function vSub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}
function vScale(a: Vec3, s: number): Vec3 {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}
function vDot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}
function vCross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}
function vLen(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z);
}
function vNorm(a: Vec3): Vec3 {
  const l = vLen(a);
  if (l < 1e-8) return { x: 0, y: 1, z: 0 };
  return { x: a.x / l, y: a.y / l, z: a.z / l };
}
function vDist(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}
function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** Rodrigues rotation of vector v around unit axis k by angle rad */
function rotateAroundAxis(v: Vec3, k: Vec3, angleRad: number): Vec3 {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const kxv = vCross(k, v);
  const kdv = vDot(k, v);
  return {
    x: v.x * c + kxv.x * s + k.x * kdv * (1 - c),
    y: v.y * c + kxv.y * s + k.y * kdv * (1 - c),
    z: v.z * c + kxv.z * s + k.z * kdv * (1 - c),
  };
}

export function segmentSegmentDistance(a: Vec3, b: Vec3, c: Vec3, d: Vec3): number {
  return vLen(segmentSeparation(a, b, c, d));
}

function segmentSeparation(a: Vec3, b: Vec3, c: Vec3, d: Vec3): Vec3 {
  const u = vSub(b, a);
  const v = vSub(d, c);
  const w = vSub(a, c);
  const aDot = vDot(u, u);
  const bDot = vDot(u, v);
  const cDot = vDot(v, v);
  const dDot = vDot(u, w);
  const eDot = vDot(v, w);
  const D = aDot * cDot - bDot * bDot;
  let sN: number,
    sD = D;
  let tN: number,
    tD = D;
  const EPS = 1e-7;

  if (D < EPS) {
    sN = 0;
    sD = 1;
    tN = eDot;
    tD = cDot;
  } else {
    sN = bDot * eDot - cDot * dDot;
    tN = aDot * eDot - bDot * dDot;
    if (sN < 0) {
      sN = 0;
      tN = eDot;
      tD = cDot;
    } else if (sN > sD) {
      sN = sD;
      tN = eDot + bDot;
      tD = cDot;
    }
  }

  if (tN < 0) {
    tN = 0;
    if (-dDot < 0) sN = 0;
    else if (-dDot > aDot) sN = sD;
    else {
      sN = -dDot;
      sD = aDot;
    }
  } else if (tN > tD) {
    tN = tD;
    if (-dDot + bDot < 0) sN = 0;
    else if (-dDot + bDot > aDot) sN = sD;
    else {
      sN = -dDot + bDot;
      sD = aDot;
    }
  }

  const sc = Math.abs(sN) < EPS ? 0 : sN / sD;
  const tc = Math.abs(tN) < EPS ? 0 : tN / tD;
  return vSub(vAdd(a, vScale(u, sc)), vAdd(c, vScale(v, tc)));
}

// Use the same in-plane direction for arm IK and the glove. At contact the
// heel trails the fingertips. As the palm lifts, the wrist straightens out.
export function handFrame(palm: Vec3, side: number) {
  const local = worldToPanelLocal(palm);
  const heading = Math.atan2(0.85 * (local.x - side * NAIWA_BODY.SHOULDER_HALF_W),
    Math.max(0.17, 0.31 + 0.45 * local.y));
  const clearance = Math.max(0, local.z - NAIWA_BODY.PALM_SKIN_OFFSET);
  const t = clamp((clearance - 0.008) / 0.085, 0, 1);
  const lift = t * t * (3 - 2 * t);
  const trail = 0.040 - 0.026 * lift;
  const depth = Math.sqrt((NAIWA_BODY.L_HAND) ** 2 - trail ** 2);
  const wrist = panelLocalToWorld(local.x - trail * Math.sin(heading),
    local.y - trail * Math.cos(heading), local.z + depth);
  return { wrist, heading, lift, clearance };
}

function pointSegmentDistance(p: Vec3, a: Vec3, b: Vec3): number {
  const ab = vSub(b, a);
  const lenSq = vDot(ab, ab);
  if (lenSq < 1e-8) return vDist(p, a);
  const t = clamp(vDot(vSub(p, a), ab) / lenSq, 0, 1);
  return vDist(p, vAdd(a, vScale(ab, t)));
}

function solveTwoBoneIK(
  root: Vec3,
  target: Vec3,
  L1: number,
  L2: number,
  poleDir: Vec3,
  minBendAngleDeg = 8,
  maxBendAngleDeg = 145
): { mid: Vec3; end: Vec3; bendDeg: number; clampedReach: boolean } {
  const toTarget = vSub(target, root);
  const rawDist = vLen(toTarget);
  const dir = vNorm(toTarget);

  const minRad = (minBendAngleDeg * Math.PI) / 180;
  const maxRad = (maxBendAngleDeg * Math.PI) / 180;
  const maxDist = Math.sqrt(L1 * L1 + L2 * L2 + 2 * L1 * L2 * Math.cos(minRad));
  const minDist = Math.sqrt(
    Math.max(0.01, L1 * L1 + L2 * L2 + 2 * L1 * L2 * Math.cos(maxRad))
  );

  let clampedReach = false;
  let dist = rawDist;
  if (dist > maxDist) {
    dist = maxDist;
    clampedReach = true;
  } else if (dist < minDist) {
    dist = minDist;
    clampedReach = true;
  }

  const end = vAdd(root, vScale(dir, dist));
  const cosAlpha = clamp((L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist), -1, 1);
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));

  const poleProj = vSub(poleDir, vScale(dir, vDot(poleDir, dir)));
  const bendAxis = vLen(poleProj) > 1e-5 ? vNorm(poleProj) : { x: 0, y: -1, z: 0 };

  const mid = vAdd(
    root,
    vAdd(vScale(dir, L1 * cosAlpha), vScale(bendAxis, L1 * sinAlpha))
  );

  const vUpper = vNorm(vSub(mid, root));
  const vFore = vNorm(vSub(end, mid));
  const bendDeg = (Math.acos(clamp(vDot(vUpper, vFore), -1, 1)) * 180) / Math.PI;

  return { mid, end, bendDeg, clampedReach };
}

export const NAIWA_BODY = {
  STAND_Z: 0.415,
  PELVIS_Y: 0.78,
  SPINE_H: 0.22,
  CHEST_H: 0.24,
  HEAD_H: 0.21,
  SHOULDER_HALF_W: 0.176,
  HIP_HALF_W: 0.135,
  FOOT_HALF_W: 0.17,
  L_UPPER_ARM: 0.25,
  L_FOREARM: 0.23,
  L_HAND: 0.054,
  L_THIGH: 0.42,
  L_SHIN: 0.40,
  PALM_SKIN_OFFSET: 0.018,
  /** Rendered forearm capsule radius 36mm with 4mm clearance between sleeves */
  FOREARM_RADIUS: 0.036,
  MIN_FOREARM_AXIS_DIST: 0.076,
  TORSO_RX: 0.238,
  TORSO_RY: 0.225,
  TORSO_RZ: 0.202,
  DEFAULT_MAX_HAND_SPEED: 7.5,
  MIN_ELBOW_DEG: 8,
  MAX_ELBOW_DEG: 145,
  MIN_HAND_SEPARATION: 0.066,
};

export const DEFAULT_PERTURBATION: PerturbationConfig = {
  disableLeftHand: false,
  disableRightHand: false,
  maxHandSpeed: NAIWA_BODY.DEFAULT_MAX_HAND_SPEED,
  standOffsetX: 0,
  standOffsetZ: 0,
  timingBiasMs: 0,
};

/**
 * Biomechanical body & kinematics solver with:
 *  - True forearm-to-forearm & palm-to-palm capsule collision avoidance via arm swivel-angle layering!
 *  - Continuous velocity & acceleration telemetry (audits both palm separation AND forearm axis clearance >= 64mm!)
 *  - Zero cabinet glass / torso clipping and strict elbow ROM [8°, 145°].
 */
export class NaiwaBiomechanics {
  private prevLeftPalm: Vec3;
  private prevRightPalm: Vec3;
  private prevLeftVel: Vec3 = { x: 0, y: 0, z: 0 };
  private prevRightVel: Vec3 = { x: 0, y: 0, z: 0 };
  private layerL = 0;
  private layerR = 0;
  private prevSwivelL = 0;
  private prevSwivelR = 0;
  private prevPelvisX = 0;
  private prevPelvisY = NAIWA_BODY.PELVIS_Y;
  private prevTorsoYaw = 0;
  private prevTorsoPitch = 0.04;
  private prevTorsoRoll = 0;
  private prevMouthOpen = 0.25;
  private prevEyeSquint = 0.0;
  private initialized = false;
  private metrics: BiomechanicsMetrics;

  constructor() {
    this.prevLeftPalm = panelLocalToWorld(-0.22, -0.05, 0.12);
    this.prevRightPalm = panelLocalToWorld(0.22, -0.05, 0.12);
    this.metrics = this.freshMetrics();
  }

  private freshMetrics(): BiomechanicsMetrics {
    return {
      leftHandSpeed: 0,
      rightHandSpeed: 0,
      peakLeftHandSpeed: 0,
      peakRightHandSpeed: 0,
      peakAcceleration: 0,
      leftElbowDeg: 45,
      rightElbowDeg: 45,
      minPanelClearanceMm: 999,
      minTorsoClearanceMm: 999,
      minHandDistanceMm: 999,
      minForearmAxisMm: 999,
      violationCount: 0,
      violationsByType: {
        SPEED: 0,
        JOINT_ROM: 0,
        PANEL_CLIP: 0,
        TORSO_CLIP: 0,
        HAND_CLIP: 0,
        REACH: 0,
      },
      recentViolations: [],
    };
  }

  reset(): void {
    this.prevLeftPalm = panelLocalToWorld(-0.22, -0.05, 0.12);
    this.prevRightPalm = panelLocalToWorld(0.22, -0.05, 0.12);
    this.prevLeftVel = { x: 0, y: 0, z: 0 };
    this.prevRightVel = { x: 0, y: 0, z: 0 };
    this.layerL = this.layerR = 0;
    this.prevSwivelL = 0;
    this.prevSwivelR = 0;
    this.prevPelvisX = 0;
    this.prevPelvisY = NAIWA_BODY.PELVIS_Y;
    this.prevTorsoYaw = 0;
    this.prevTorsoPitch = 0.04;
    this.prevTorsoRoll = 0;
    this.prevMouthOpen = 0.25;
    this.prevEyeSquint = 0.0;
    this.initialized = false;
    this.metrics = this.freshMetrics();
  }

  getMetrics(): BiomechanicsMetrics {
    return this.metrics;
  }

  private recordViolation(v: BiomechanicsViolation): void {
    this.metrics.violationCount++;
    this.metrics.violationsByType[v.type]++;
    this.metrics.recentViolations.push(v);
    if (this.metrics.recentViolations.length > 24) {
      this.metrics.recentViolations.shift();
    }
  }

  private enforcePanelNonClipping(p: Vec3): { pos: Vec3; clearanceMm: number } {
    const local = worldToPanelLocal(p);
    const r = Math.hypot(local.x, local.y);
    const inButtonRing =
      r >= CABINET.SCREEN_RADIUS - 0.025 && r <= CABINET.BEZEL_RADIUS + 0.025;
    const minSkinZ = inButtonRing ? -CABINET.BUTTON_MAX_TRAVEL : 0.0;
    const minPalmZ = minSkinZ + NAIWA_BODY.PALM_SKIN_OFFSET;
    const clampedZ = Math.max(local.z, minPalmZ);
    const clearanceMm = (clampedZ - minPalmZ) * 1000;
    return {
      pos: panelLocalToWorld(local.x, local.y, clampedZ),
      clearanceMm,
    };
  }

  private clampToSpeed(prev: Vec3, desired: Vec3, maxStep: number): Vec3 {
    const d = vSub(desired, prev);
    const len = vLen(d);
    if (len <= maxStep || len < 1e-8) return desired;
    return vAdd(prev, vScale(d, maxStep / len));
  }

  solve(
    now: number,
    dt: number,
    leftTarget: HandPoseTarget,
    rightTarget: HandPoseTarget,
    perturbation: PerturbationConfig,
    excitement: { combo: number; recentBreak: number; isLaughing: boolean }
  ): SkeletonPose {
    const safeDt = Math.max(1 / 240, dt);
    const standZ = NAIWA_BODY.STAND_Z + perturbation.standOffsetZ;
    const standX = perturbation.standOffsetX;

    let desiredL = perturbation.disableLeftHand
      ? { x: standX - 0.34, y: 0.92, z: standZ - 0.08 }
      : { ...leftTarget.pos };
    let desiredR = perturbation.disableRightHand
      ? { x: standX + 0.34, y: 0.92, z: standZ - 0.08 }
      : { ...rightTarget.pos };

    desiredL = this.enforcePanelNonClipping(desiredL).pos;
    desiredR = this.enforcePanelNonClipping(desiredR).pos;

    // Smooth proactive depth layering:
    //  - When hands approach within 105mm, build a Z-axis overpass (non-pressing hand or upper hand lifts in +Z!)
    //    so two airborne hands NEVER deadlock head-on in XY (fixes BLACKBOX 6-Miss deadlock & sølips #254)!
    //  - Never push an outer-button pressing hand inward into r <= 0.288m glass!
    const desiredSep = vDist(desiredL, desiredR);
    if (desiredSep < 0.095) {
      const localL = worldToPanelLocal(desiredL);
      const localR = worldToPanelLocal(desiredR);
      const tBlend = Math.max(0, Math.min(1, (0.095 - desiredSep) / 0.038));
      const targetSep = 0.068;
      const need = Math.max(0, targetSep - desiredSep) + 0.008 * tBlend;
      if (leftTarget.pressing && !rightTarget.pressing) {
        localR.z += need;
      } else if (rightTarget.pressing && !leftTarget.pressing) {
        localL.z += need;
      } else if (!leftTarget.pressing && !rightTarget.pressing) {
        // Both airborne: build clean Z-axis vertical overpass (right hand lifts behind left hand by >= 64mm!)
        // Millimetric depth noise must not swap the overpass every frame.
        const previousDepth = worldToPanelLocal(this.prevRightPalm).z - worldToPanelLocal(this.prevLeftPalm).z;
        const rightHigher = Math.abs(previousDepth) > 0.012 ? previousDepth > 0 : localR.z >= localL.z;
        const zGap = Math.sqrt(Math.max(0, targetSep ** 2 - (localL.x - localR.x) ** 2 - (localL.y - localR.y) ** 2));
        if (rightHigher) localR.z = Math.max(localR.z, localL.z + zGap);
        else localL.z = Math.max(localL.z, localR.z + zGap);
      } else {
        // Both pressing: separate tangentially (never pushing an outer button hand radially inward into A-zone!)
        const dx = localR.x - localL.x;
        const dy = localR.y - localL.y;
        const d2 = Math.hypot(dx, dy);
        if (d2 > 1e-4) {
          localL.x -= (dx / d2) * need * 0.5;
          localL.y -= (dy / d2) * need * 0.5;
          localR.x += (dx / d2) * need * 0.5;
          localR.y += (dy / d2) * need * 0.5;
        } else {
          localL.x -= need * 0.5;
          localR.x += need * 0.5;
        }
        localR.z += Math.min(0.004, need * 0.15);
      }
      desiredL = this.enforcePanelNonClipping(panelLocalToWorld(localL.x, localL.y, localL.z)).pos;
      desiredR = this.enforcePanelNonClipping(panelLocalToWorld(localR.x, localR.y, localR.z)).pos;
    }

    if (!this.initialized) {
      this.prevLeftPalm = { ...desiredL };
      this.prevRightPalm = { ...desiredR };
      this.initialized = true;
    }

    // Hard human speed ceiling — with Z-lift priority during high-speed non-pressing transits so hands never drag
    // across the 10mm capacitive glass while crossing the screen!
    const maxStep = perturbation.maxHandSpeed * safeDt;
    const clampWithZPriority = (prev: Vec3, desired: Vec3, isPressing: boolean): Vec3 => {
      const d = vSub(desired, prev);
      const len = vLen(d);
      if (len <= maxStep || len < 1e-8) return desired;
      if (!isPressing) {
        const locPrev = worldToPanelLocal(prev);
        const locDes = worldToPanelLocal(desired);
        const minSafeZ = NAIWA_BODY.PALM_SKIN_OFFSET + 0.015; // 15mm > 10mm capacitive glass threshold
        if (locPrev.z < minSafeZ && locDes.z >= minSafeZ) {
          const dzNeed = Math.min(maxStep * 0.55, minSafeZ - locPrev.z);
          const xyBudget = Math.sqrt(Math.max(1e-6, maxStep * maxStep - dzNeed * dzNeed));
          const dx = locDes.x - locPrev.x;
          const dy = locDes.y - locPrev.y;
          const dxy = Math.hypot(dx, dy);
          const s = dxy > xyBudget ? xyBudget / dxy : 1;
          return panelLocalToWorld(locPrev.x + dx * s, locPrev.y + dy * s, locPrev.z + dzNeed);
        }
      }
      return vAdd(prev, vScale(d, maxStep / len));
    };

    let palmL = clampWithZPriority(this.prevLeftPalm, desiredL, leftTarget.pressing);
    let palmR = clampWithZPriority(this.prevRightPalm, desiredR, rightTarget.pressing);

    // Post-clamp palm separation safety: non-pressing hand yields in +Z (overpass!) instead of freezing both hands!
    const postSep = vDist(palmL, palmR);
    if (postSep < 0.056) {
      const prevSep = vDist(this.prevLeftPalm, this.prevRightPalm);
      const localL = worldToPanelLocal(palmL);
      const localR = worldToPanelLocal(palmR);
      const need = 0.062 - postSep;
      if (leftTarget.pressing && !rightTarget.pressing) {
        localR.z += need;
      } else if (rightTarget.pressing && !leftTarget.pressing) {
        localL.z += need;
      } else if (!leftTarget.pressing && !rightTarget.pressing) {
        // Yield right hand in +Z overpass so both hands keep moving without deadlock!
        localR.z += need;
      } else {
        const dx = localR.x - localL.x;
        const dy = localR.y - localL.y;
        const d2 = Math.hypot(dx, dy);
        if (d2 > 1e-4) {
          localL.x -= (dx / d2) * need * 0.5;
          localL.y -= (dy / d2) * need * 0.5;
          localR.x += (dx / d2) * need * 0.5;
          localR.y += (dy / d2) * need * 0.5;
        } else {
          localL.x -= need * 0.5;
          localR.x += need * 0.5;
        }
        localR.z += Math.min(0.005, need * 0.2);
      }
      const sepL = this.enforcePanelNonClipping(panelLocalToWorld(localL.x, localL.y, localL.z)).pos;
      const sepR = this.enforcePanelNonClipping(panelLocalToWorld(localR.x, localR.y, localR.z)).pos;
      palmL = this.clampToSpeed(this.prevLeftPalm, sepL, maxStep);
      palmR = this.clampToSpeed(this.prevRightPalm, sepR, maxStep);
      const retrySep = vDist(palmL, palmR);
      if (retrySep < 0.054 && prevSep >= 0.054) {
        // Only brake the non-pressing hand if one hand is pressing; if BOTH are pressing (e.g. crossing slides),
        // side-step perpendicular to their relative motion in XY so they smoothly pass each other without freezing!
        if (leftTarget.pressing && !rightTarget.pressing) {
          palmR = this.prevRightPalm;
        } else if (rightTarget.pressing && !leftTarget.pressing) {
          palmL = this.prevLeftPalm;
        } else if (leftTarget.pressing && rightTarget.pressing) {
          const lLoc = worldToPanelLocal(palmL);
          const rLoc = worldToPanelLocal(palmR);
          const vRelX = (palmR.x - this.prevRightPalm.x) - (palmL.x - this.prevLeftPalm.x);
          const vRelY = (palmR.y - this.prevRightPalm.y) - (palmL.y - this.prevLeftPalm.y);
          const vLen2 = Math.hypot(vRelX, vRelY);
          // Perpendicular unit vector in panel XY
          const px = vLen2 > 1e-5 ? -vRelY / vLen2 : 0;
          const py = vLen2 > 1e-5 ? vRelX / vLen2 : 1;
          const sidePush = (0.058 - retrySep) * 0.6;
          palmL = this.clampToSpeed(
            this.prevLeftPalm,
            this.enforcePanelNonClipping(panelLocalToWorld(lLoc.x - px * sidePush, lLoc.y - py * sidePush, lLoc.z)).pos,
            maxStep
          );
          palmR = this.clampToSpeed(
            this.prevRightPalm,
            this.enforcePanelNonClipping(panelLocalToWorld(rLoc.x + px * sidePush, rLoc.y + py * sidePush, rLoc.z)).pos,
            maxStep
          );
        } else {
          const alpha = Math.max(0, Math.min(1, (prevSep - 0.0545) / Math.max(1e-4, prevSep - retrySep)));
          if (!leftTarget.pressing && !rightTarget.pressing && alpha < 0.08) {
            // True airborne head-on deadlock (alpha ~ 0, e.g. 宙天 92.25s, sølips 56.0s):
            // build Z overpass while advancing right hand in XY toward desiredR to prevent vertical bounce deadlock!
            const prevLLoc = worldToPanelLocal(this.prevLeftPalm);
            const prevRLoc = worldToPanelLocal(this.prevRightPalm);
            const locDesR = worldToPanelLocal(desiredR);
            const dz =
              prevRLoc.z < prevLLoc.z + 0.064
                ? Math.min(maxStep * 0.75, prevLLoc.z + 0.066 - prevRLoc.z)
                : 0;
            const xyBudget = Math.sqrt(Math.max(0, maxStep * maxStep - dz * dz));
            const dx = locDesR.x - prevRLoc.x;
            const dy = locDesR.y - prevRLoc.y;
            const dxy = Math.hypot(dx, dy);
            const s = dxy > xyBudget && dxy > 1e-6 ? xyBudget / dxy : 1;
            const newZ =
              prevRLoc.z < prevLLoc.z + 0.064
                ? prevRLoc.z + dz
                : Math.max(prevRLoc.z, prevLLoc.z + 0.064);
            const liftR = this.enforcePanelNonClipping(
              panelLocalToWorld(prevRLoc.x + dx * s, prevRLoc.y + dy * s, newZ)
            ).pos;
            palmL = this.prevLeftPalm;
            palmR = this.clampToSpeed(this.prevRightPalm, liftR, maxStep);
          } else {
            palmL = vAdd(this.prevLeftPalm, vScale(vSub(palmL, this.prevLeftPalm), alpha));
            palmR = vAdd(this.prevRightPalm, vScale(vSub(palmR, this.prevRightPalm), alpha));
          }
        }
      }
    }

    // Responsive torso & pelvis posture (actively leans & shifts toward far cross-panel reaches so arms never over-extend!)
    const avgHandX = (palmL.x + palmR.x) * 0.5;
    const avgHandY = (palmL.y + palmR.y) * 0.5;
    // Detect single-arm cross-panel reach (e.g. Left reaching > +0.10 or Right reaching < -0.10)
    const reachPullX =
      Math.max(0, palmL.x - 0.10) * 0.70 - Math.max(0, -0.10 - palmR.x) * 0.70;
    const targetPelvisX = standX + clamp(avgHandX * 0.52 + reachPullX, -0.25, 0.25);
    const targetPelvisY = NAIWA_BODY.PELVIS_Y + clamp((avgHandY - 1.21) * 0.18, -0.065, 0.065);

    const reachDiffZ = palmL.z - palmR.z;
    const farReachLean = Math.max(
      0,
      Math.max(palmL.x - 0.08, -0.08 - palmR.x) * 0.45 + Math.max(0, Math.max(palmL.y, palmR.y) - 1.35) * 0.50
    );
    const targetYaw = clamp((palmL.x + palmR.x) * 0.48 + reachDiffZ * 0.55, -0.58, 0.58);
    const targetPitch = clamp(0.10 + (1.22 - avgHandY) * 0.22 + farReachLean, -0.08, 0.46);
    const targetRoll = clamp(avgHandX * 0.20, -0.24, 0.24);

    const torsoAlpha = 1 - Math.exp(-16 * safeDt);
    this.prevPelvisX += (targetPelvisX - this.prevPelvisX) * torsoAlpha;
    this.prevPelvisY += (targetPelvisY - this.prevPelvisY) * torsoAlpha;
    this.prevTorsoYaw += (targetYaw - this.prevTorsoYaw) * torsoAlpha;
    this.prevTorsoPitch += (targetPitch - this.prevTorsoPitch) * torsoAlpha;
    this.prevTorsoRoll += (targetRoll - this.prevTorsoRoll) * torsoAlpha;

    const pelvis: Vec3 = { x: this.prevPelvisX, y: this.prevPelvisY, z: standZ };
    const sinP = Math.sin(this.prevTorsoPitch);
    const cosP = Math.cos(this.prevTorsoPitch);
    const sinR = Math.sin(this.prevTorsoRoll);

    const spine: Vec3 = {
      x: pelvis.x + NAIWA_BODY.SPINE_H * sinR * 0.5,
      y: pelvis.y + NAIWA_BODY.SPINE_H * cosP,
      z: pelvis.z - NAIWA_BODY.SPINE_H * sinP,
    };
    const chest: Vec3 = {
      x: spine.x + NAIWA_BODY.CHEST_H * sinR * 0.6,
      y: spine.y + NAIWA_BODY.CHEST_H * cosP,
      z: spine.z - NAIWA_BODY.CHEST_H * sinP,
    };
    const neck: Vec3 = { x: chest.x, y: chest.y + 0.08, z: chest.z - 0.015 };
    const head: Vec3 = { x: neck.x, y: neck.y + NAIWA_BODY.HEAD_H * 0.65, z: neck.z - 0.01 };

    const cosY = Math.cos(this.prevTorsoYaw);
    const sinY = Math.sin(this.prevTorsoYaw);
    const shW = NAIWA_BODY.SHOULDER_HALF_W;
    const leftShoulder: Vec3 = {
      x: chest.x - shW * cosY,
      y: chest.y - 0.015,
      z: chest.z - shW * sinY,
    };
    const rightShoulder: Vec3 = {
      x: chest.x + shW * cosY,
      y: chest.y - 0.015,
      z: chest.z + shW * sinY,
    };

    const bellyCenter: Vec3 = {
      x: (pelvis.x + spine.x) * 0.5,
      y: pelvis.y + 0.16,
      z: pelvis.z - 0.03,
    };

    const pushOutOfTorso = (p: Vec3, pad: number): { pos: Vec3; clearanceMm: number } => {
      const rx = NAIWA_BODY.TORSO_RX + pad;
      const ry = NAIWA_BODY.TORSO_RY + pad;
      const rz = NAIWA_BODY.TORSO_RZ + pad;
      const dx = (p.x - bellyCenter.x) / rx;
      const dy = (p.y - bellyCenter.y) / ry;
      const dz = (p.z - bellyCenter.z) / rz;
      const q = Math.hypot(dx, dy, dz);
      if (q < 1.0 && q > 1e-5) {
        const s = 1.01 / q;
        return {
          pos: {
            x: bellyCenter.x + dx * s * rx,
            y: bellyCenter.y + dy * s * ry,
            z: bellyCenter.z + dz * s * rz,
          },
          clearanceMm: 0.5,
        };
      }
      return { pos: p, clearanceMm: (q - 1.0) * Math.min(rx, ry, rz) * 1000 };
    };

    const maxArmReach = (NAIWA_BODY.L_UPPER_ARM + NAIWA_BODY.L_FOREARM) * 0.985;

    // Start leaning during the approach, not on the first contact frame.
    // Leave the last few centimetres to the shoulder girdle on each side.
    const rawWristL = handFrame(palmL, -1).wrist;
    const rawWristR = handFrame(palmR, 1).wrist;
    const reach = (shoulder: Vec3, wrist: Vec3) => {
      const delta = vSub(wrist, shoulder);
      const excess = Math.max(0, vLen(delta) - maxArmReach + 0.020);
      return vScale(vNorm(delta), excess * 0.76);
    };
    const lean = vAdd(reach(leftShoulder, rawWristL), reach(rightShoulder, rawWristR));
    if (vLen(lean) > 0) {
      const shiftX = clamp(lean.x, -0.16, 0.16);
      const shiftY = clamp(lean.y, -0.065, 0.07);
      const shiftZ = clamp(lean.z, Math.min(0, 0.235 - chest.z), 0.02);
      pelvis.x = clamp(pelvis.x + shiftX * 0.78, standX - 0.30, standX + 0.30);
      spine.x += shiftX * 0.90;
      spine.y += shiftY * 0.6;
      spine.z += shiftZ * 0.55;
      chest.x += shiftX;
      chest.y += shiftY;
      chest.z += shiftZ;
      neck.x += shiftX;
      neck.y += shiftY;
      neck.z += shiftZ;
      head.x += shiftX;
      head.y += shiftY;
      head.z += shiftZ;
      leftShoulder.x += shiftX;
      leftShoulder.y += shiftY;
      leftShoulder.z += shiftZ;
      rightShoulder.x += shiftX;
      rightShoulder.y += shiftY;
      rightShoulder.z += shiftZ;
      bellyCenter.x = (pelvis.x + spine.x) * 0.5;
      bellyCenter.z = pelvis.z - 0.03;
    }

    const torsoL = pushOutOfTorso(palmL, 0.03);
    const torsoR = pushOutOfTorso(palmR, 0.03);
    palmL = this.clampToSpeed(this.prevLeftPalm, this.enforcePanelNonClipping(torsoL.pos).pos, maxStep);
    palmR = this.clampToSpeed(this.prevRightPalm, this.enforcePanelNonClipping(torsoR.pos).pos, maxStep);

    const followWrist = (shoulder: Vec3, wrist: Vec3) => {
      const delta = vSub(wrist, shoulder);
      const forward = clamp(vLen(delta) - maxArmReach + 0.008, 0, 0.075);
      const offset = vScale(vNorm(delta), forward);
      shoulder.x += offset.x;
      shoulder.y += offset.y;
      shoulder.z += offset.z;
    };
    const wristL = handFrame(palmL, -1).wrist;
    const wristR = handFrame(palmR, 1).wrist;
    followWrist(leftShoulder, wristL);
    followWrist(rightShoulder, wristR);

    // Analytic 2-Bone Arm IK with Natural Depth-Layered Forearm Collision Avoidance!
    const upperSide = palmL.y >= palmR.y ? 'left' : 'right';
    // Blend through the crossing instead of flipping both wrists at equal height.
    const crossing = clamp((palmL.x - palmR.x + 0.13) / 0.14, 0, 1);
    // Preserve the over/under order until the wrists have uncrossed.
    const leftAbove = crossing > 0.55 && Math.abs(this.layerL - this.layerR) > 0.22
      ? (this.layerL > this.layerR ? 1 : 0)
      : leftTarget.pressing !== rightTarget.pressing
      ? (leftTarget.pressing ? 0 : 1)
      : clamp(0.5 + (palmL.y - palmR.y) / 0.12, 0, 1);
    const follow = 1 - Math.exp(-32 * safeDt);
    this.layerL += (crossing * leftAbove - this.layerL) * follow;
    this.layerR += (crossing * (1 - leftAbove) - this.layerR) * follow;

    // Safe reach-aware ergonomic wrist depth layering on crossovers:
    // Apply natural wrist angle layering for forearm clearance, capped so we NEVER trigger clampedReach on pressing hands!
    const applyReachSafeOffset = (shoulder: Vec3, wrist: Vec3, delta: Vec3): Vec3 => {
      const cand = vAdd(wrist, delta);
      if (vDist(shoulder, cand) <= maxArmReach) return cand;
      // Scale offset down to stay strictly inside arm reach envelope
      const curD = vDist(shoulder, wrist);
      const room = Math.max(0, maxArmReach - curD);
      const dLen = vLen(delta);
      if (room < 0.002 || dLen < 1e-5) return wrist;
      return vAdd(wrist, vScale(delta, Math.min(1, room / dLen)));
    };

    const layer = (side: number, weight: number) => ({
      x: side * 0.015 * weight, y: 0.035 * weight, z: 0.025 * weight,
    });
    let wristTargetL = applyReachSafeOffset(leftShoulder, wristL, layer(-1, this.layerL));
    let wristTargetR = applyReachSafeOffset(rightShoulder, wristR, layer(1, this.layerR));

    const basePoleL = vNorm({ x: -0.75, y: -0.52, z: 0.40 });
    const basePoleR = vNorm({ x: 0.75, y: -0.52, z: 0.40 });

    const solveWithSwivel = (swL: number, swR: number) => {
      const axisL = vNorm(vSub(wristTargetL, leftShoulder));
      const axisR = vNorm(vSub(wristTargetR, rightShoulder));
      const pL = rotateAroundAxis(basePoleL, axisL, swL);
      const pR = rotateAroundAxis(basePoleR, axisR, swR);
      const iL = solveTwoBoneIK(
        leftShoulder,
        wristTargetL,
        NAIWA_BODY.L_UPPER_ARM,
        NAIWA_BODY.L_FOREARM,
        pL,
        NAIWA_BODY.MIN_ELBOW_DEG,
        NAIWA_BODY.MAX_ELBOW_DEG
      );
      const iR = solveTwoBoneIK(
        rightShoulder,
        wristTargetR,
        NAIWA_BODY.L_UPPER_ARM,
        NAIWA_BODY.L_FOREARM,
        pR,
        NAIWA_BODY.MIN_ELBOW_DEG,
        NAIWA_BODY.MAX_ELBOW_DEG
      );
      const eL = this.enforcePanelNonClipping(iL.mid).pos;
      const eR = this.enforcePanelNonClipping(iR.mid).pos;
      const fDist = segmentSegmentDistance(eL, iL.end, eR, iR.end);
      const uDist = segmentSegmentDistance(leftShoulder, eL, rightShoulder, eR);
      const crossDist = Math.min(
        fDist,
        segmentSegmentDistance(eL, iL.end, rightShoulder, eR),
        segmentSegmentDistance(eR, iR.end, leftShoulder, eL),
        uDist
      );
      const torsoClear = Math.min(
        pointSegmentDistance(bellyCenter, eL, iL.end) - NAIWA_BODY.TORSO_RZ - 0.010,
        pointSegmentDistance(bellyCenter, eR, iR.end) - NAIWA_BODY.TORSO_RZ - 0.010
      );
      return { iL, iR, eL, eR, fDist, crossDist, torsoClear };
    };

    // Start from smoothly decayed swivel toward neutral (0, 0)
    const decay = Math.exp(-8 * safeDt);
    const swivelStep = 14 * safeDt;
    let targetSwL = this.prevSwivelL * decay;
    let targetSwR = this.prevSwivelR * decay;
    let sol = solveWithSwivel(targetSwL, targetSwR);

    // Search swivel angles whenever forearm separation < 84mm OR elbow/forearm approaches belly < 10mm!
    if (sol.crossDist < NAIWA_BODY.MIN_FOREARM_AXIS_DIST + 0.008 || sol.torsoClear < 0.010) {
      let bestSol = sol;
      let bestSwL = targetSwL;
      let bestSwR = targetSwR;
      // Search only poses reachable from the last frame. Switching directly
      // between opposite elbow poles can move the elbow through the camera.
      const candidates = (prev: number) => [
        prev, Math.max(-1.35, prev - swivelStep), Math.min(1.35, prev + swivelStep),
      ];
      for (const sL of candidates(this.prevSwivelL)) {
        for (const sR of candidates(this.prevSwivelR)) {
          const cand = solveWithSwivel(sL, sR);
          const scoreCand =
            Math.min(cand.crossDist, 0.085) * 24 +
            Math.min(cand.torsoClear, 0.025) * 18 -
            (Math.abs(sL - this.prevSwivelL) + Math.abs(sR - this.prevSwivelR)) * 0.10 -
            (Math.abs(sL) + Math.abs(sR)) * 0.06;
          const scoreBest =
            Math.min(bestSol.crossDist, 0.085) * 24 +
            Math.min(bestSol.torsoClear, 0.025) * 18 -
            (Math.abs(bestSwL - this.prevSwivelL) + Math.abs(bestSwR - this.prevSwivelR)) * 0.10 -
            (Math.abs(bestSwL) + Math.abs(bestSwR)) * 0.06;
          if (scoreCand > scoreBest) {
            bestSol = cand;
            bestSwL = sL;
            bestSwR = sR;
          }
        }
      }
      sol = bestSol;
      targetSwL = bestSwL;
      targetSwR = bestSwR;
    }

    // Separate along the closest points, not a fixed upward direction that
    // can push the lower forearm into the other one during a crossover.
    for (let i = 0; i < 12 && sol.fDist < NAIWA_BODY.MIN_FOREARM_AXIS_DIST; i++) {
      const delta = segmentSeparation(sol.eL, sol.iL.end, sol.eR, sol.iR.end);
      const axis = sol.fDist > 1e-5 ? vNorm(delta) : { x: 0, y: 0, z: upperSide === 'left' ? 1 : -1 };
      const offset = vScale(axis, NAIWA_BODY.MIN_FOREARM_AXIS_DIST + 0.004 - sol.fDist);
      const share = leftTarget.pressing === rightTarget.pressing ? 0.5 : leftTarget.pressing ? 0.2 : 0.8;
      wristTargetL = applyReachSafeOffset(leftShoulder, wristTargetL, vScale(offset, share));
      wristTargetR = applyReachSafeOffset(rightShoulder, wristTargetR, vScale(offset, share - 1));
      sol = solveWithSwivel(targetSwL, targetSwR);
    }

    // If the wrists reached their travel limits, use the smallest extra
    // swivel that clears both forearms. Keep the contact points fixed.
    if (sol.fDist < 2 * NAIWA_BODY.FOREARM_RADIUS) {
      const baseL = targetSwL, baseR = targetSwR;
      let bestCost = Infinity;
      for (let ring = 1; ring <= 12; ring++) {
        for (let l = -ring; l <= ring; l++) {
          for (let r = -ring; r <= ring; r++) {
            if (Math.max(Math.abs(l), Math.abs(r)) !== ring) continue;
            const sl = clamp(baseL + l * 0.18, -1.35, 1.35);
            const sr = clamp(baseR + r * 0.18, -1.35, 1.35);
            const cand = solveWithSwivel(sl, sr);
            const cost = (sl - this.prevSwivelL) ** 2 + (sr - this.prevSwivelR) ** 2;
            if (cand.fDist >= NAIWA_BODY.MIN_FOREARM_AXIS_DIST && cost < bestCost) {
              bestCost = cost;
              sol = cand;
              targetSwL = sl;
              targetSwR = sr;
            }
          }
        }
        if (bestCost < Infinity) break;
      }
    }
    this.prevSwivelL = targetSwL;
    this.prevSwivelR = targetSwR;

    const ikL = sol.iL;
    const ikR = sol.iR;
    const elbowL = sol.eL;
    const elbowR = sol.eR;

    let actualPalmL = palmL;
    if (ikL.clampedReach) {
      const hd = vNorm(vSub(palmL, ikL.end));
      actualPalmL = this.clampToSpeed(
        this.prevLeftPalm,
        this.enforcePanelNonClipping(vAdd(ikL.end, vScale(hd, NAIWA_BODY.L_HAND))).pos,
        maxStep
      );
    }
    let actualPalmR = palmR;
    if (ikR.clampedReach) {
      const hd = vNorm(vSub(palmR, ikR.end));
      actualPalmR = this.clampToSpeed(
        this.prevRightPalm,
        this.enforcePanelNonClipping(vAdd(ikR.end, vScale(hd, NAIWA_BODY.L_HAND))).pos,
        maxStep
      );
    }

    // Final palm-to-palm safety guard after IK reach clamping (exact binary-search alpha -> strictly >= 54mm, zero speed overshoot!)
    if (vDist(actualPalmL, actualPalmR) < 0.054 && vDist(this.prevLeftPalm, this.prevRightPalm) >= 0.054) {
      let loA = 0,
        hiA = 1;
      for (let it = 0; it < 8; it++) {
        const midA = (loA + hiA) * 0.5;
        const tL = vAdd(this.prevLeftPalm, vScale(vSub(actualPalmL, this.prevLeftPalm), midA));
        const tR = vAdd(this.prevRightPalm, vScale(vSub(actualPalmR, this.prevRightPalm), midA));
        if (vDist(tL, tR) >= 0.054) loA = midA;
        else hiA = midA;
      }
      actualPalmL = vAdd(this.prevLeftPalm, vScale(vSub(actualPalmL, this.prevLeftPalm), loA));
      actualPalmR = vAdd(this.prevRightPalm, vScale(vSub(actualPalmR, this.prevRightPalm), loA));
    }

    // Foot-planted Leg IK
    const leftHip: Vec3 = { x: pelvis.x - NAIWA_BODY.HIP_HALF_W, y: pelvis.y - 0.04, z: pelvis.z };
    const rightHip: Vec3 = { x: pelvis.x + NAIWA_BODY.HIP_HALF_W, y: pelvis.y - 0.04, z: pelvis.z };
    const leftAnkle: Vec3 = { x: standX - NAIWA_BODY.FOOT_HALF_W, y: 0.05, z: standZ + 0.02 };
    const rightAnkle: Vec3 = { x: standX + NAIWA_BODY.FOOT_HALF_W, y: 0.05, z: standZ + 0.02 };

    const legIkL = solveTwoBoneIK(leftHip, leftAnkle, NAIWA_BODY.L_THIGH, NAIWA_BODY.L_SHIN, { x: -0.12, y: 0, z: -1 }, 5, 135);
    const legIkR = solveTwoBoneIK(rightHip, rightAnkle, NAIWA_BODY.L_THIGH, NAIWA_BODY.L_SHIN, { x: 0.12, y: 0, z: -1 }, 5, 135);

    // Strict Biomechanical Audit (covers speed, acceleration, elbow ROM, panel, torso, palm, AND forearm capsule!)
    const velL = vScale(vSub(actualPalmL, this.prevLeftPalm), 1 / safeDt);
    const velR = vScale(vSub(actualPalmR, this.prevRightPalm), 1 / safeDt);
    const speedL = vLen(velL);
    const speedR = vLen(velR);
    const accL = vLen(vSub(velL, this.prevLeftVel)) / safeDt;
    const accR = vLen(vSub(velR, this.prevRightVel)) / safeDt;
    const peakAccFrame = Math.max(accL, accR);

    this.metrics.leftHandSpeed = speedL;
    this.metrics.rightHandSpeed = speedR;
    if (speedL > this.metrics.peakLeftHandSpeed) this.metrics.peakLeftHandSpeed = speedL;
    if (speedR > this.metrics.peakRightHandSpeed) this.metrics.peakRightHandSpeed = speedR;
    if (peakAccFrame > this.metrics.peakAcceleration) this.metrics.peakAcceleration = peakAccFrame;
    this.metrics.leftElbowDeg = ikL.bendDeg;
    this.metrics.rightElbowDeg = ikR.bendDeg;

    const minPanel = Math.min(
      this.enforcePanelNonClipping(actualPalmL).clearanceMm,
      this.enforcePanelNonClipping(actualPalmR).clearanceMm
    );
    if (minPanel < this.metrics.minPanelClearanceMm) this.metrics.minPanelClearanceMm = minPanel;

    const forearmTorsoL = (pointSegmentDistance(bellyCenter, elbowL, ikL.end) - NAIWA_BODY.TORSO_RZ) * 1000;
    const forearmTorsoR = (pointSegmentDistance(bellyCenter, elbowR, ikR.end) - NAIWA_BODY.TORSO_RZ) * 1000;
    const minTorso = Math.min(torsoL.clearanceMm, torsoR.clearanceMm, forearmTorsoL, forearmTorsoR);
    if (minTorso < this.metrics.minTorsoClearanceMm) this.metrics.minTorsoClearanceMm = minTorso;

    const finalHandDistMm = vDist(actualPalmL, actualPalmR) * 1000;
    const forearmDistMm = segmentSegmentDistance(elbowL, ikL.end, elbowR, ikR.end) * 1000;
    if (finalHandDistMm < this.metrics.minHandDistanceMm) this.metrics.minHandDistanceMm = finalHandDistMm;
    if (forearmDistMm < this.metrics.minForearmAxisMm) this.metrics.minForearmAxisMm = forearmDistMm;

    const speedTol = perturbation.maxHandSpeed + 0.08;
    if (speedL > speedTol) {
      this.recordViolation({ time: now, type: 'SPEED', detail: 'Left hand speed', value: speedL, limit: perturbation.maxHandSpeed });
    }
    if (speedR > speedTol) {
      this.recordViolation({ time: now, type: 'SPEED', detail: 'Right hand speed', value: speedR, limit: perturbation.maxHandSpeed });
    }
    if (
      ikL.bendDeg < NAIWA_BODY.MIN_ELBOW_DEG - 0.5 ||
      ikL.bendDeg > NAIWA_BODY.MAX_ELBOW_DEG + 0.5 ||
      ikR.bendDeg < NAIWA_BODY.MIN_ELBOW_DEG - 0.5 ||
      ikR.bendDeg > NAIWA_BODY.MAX_ELBOW_DEG + 0.5
    ) {
      this.recordViolation({ time: now, type: 'JOINT_ROM', detail: 'Elbow ROM', value: Math.min(ikL.bendDeg, ikR.bendDeg), limit: NAIWA_BODY.MIN_ELBOW_DEG });
    }
    if (minPanel < -0.5) {
      this.recordViolation({ time: now, type: 'PANEL_CLIP', detail: 'Panel clip', value: minPanel, limit: 0 });
    }
    const forearmLimit = 2000 * NAIWA_BODY.FOREARM_RADIUS;
    const armOverlap = forearmDistMm < forearmLimit;
    if (finalHandDistMm < 52 || armOverlap) {
      this.recordViolation({
        time: now,
        type: 'HAND_CLIP',
        detail: armOverlap ? 'Forearm capsule overlap' : 'Palms too close',
        value: armOverlap ? forearmDistMm : finalHandDistMm,
        limit: armOverlap ? forearmLimit : 52,
      });
    }
    const reachErrL = leftTarget.pressing && ikL.clampedReach ? vDist(actualPalmL, palmL) * 1000 : 0;
    const reachErrR = rightTarget.pressing && ikR.clampedReach ? vDist(actualPalmR, palmR) * 1000 : 0;
    if (reachErrL > 4 || reachErrR > 4) {
      this.recordViolation({
        time: now,
        type: 'REACH',
        detail: reachErrL >= reachErrR ? 'Left arm reach clamped while pressing' : 'Right arm reach clamped while pressing',
        value: Math.max(reachErrL, reachErrR),
        limit: 4,
      });
    }

    this.prevLeftPalm = { ...actualPalmL };
    this.prevRightPalm = { ...actualPalmR };
    this.prevLeftVel = velL;
    this.prevRightVel = velR;

    // Facial animation
    const targetMouth = excitement.isLaughing
      ? 0.92 + 0.08 * Math.sin(now * 26)
      : clamp(0.24 + excitement.recentBreak * 0.58 + Math.min(0.22, (speedL + speedR) * 0.025), 0.16, 0.96);
    const targetSquint = excitement.isLaughing
      ? 1.0
      : clamp(excitement.recentBreak * 0.92, 0, 0.96);
    const exprAlpha = 1 - Math.exp(-10 * safeDt);
    this.prevMouthOpen += (targetMouth - this.prevMouthOpen) * exprAlpha;
    this.prevEyeSquint += (targetSquint - this.prevEyeSquint) * exprAlpha;

    const lookAt: Vec3 = {
      x: (actualPalmL.x + actualPalmR.x) * 0.35,
      y: clamp((actualPalmL.y + actualPalmR.y) * 0.4 + 0.24, 0.95, 1.48),
      z: 0,
    };

    return {
      pelvis,
      spine,
      chest,
      neck,
      head,
      headLookAt: lookAt,
      torsoYaw: this.prevTorsoYaw,
      torsoPitch: this.prevTorsoPitch,
      torsoRoll: this.prevTorsoRoll,
      leftShoulder,
      leftElbow: elbowL,
      leftWrist: ikL.end,
      leftPalm: actualPalmL,
      leftSpread: leftTarget.spreadRadius,
      rightShoulder,
      rightElbow: elbowR,
      rightWrist: ikR.end,
      rightPalm: actualPalmR,
      rightSpread: rightTarget.spreadRadius,
      leftHip,
      leftKnee: legIkL.mid,
      leftAnkle,
      rightHip,
      rightKnee: legIkR.mid,
      rightAnkle,
      mouthOpen: this.prevMouthOpen,
      eyeSquint: this.prevEyeSquint,
    };
  }
}
