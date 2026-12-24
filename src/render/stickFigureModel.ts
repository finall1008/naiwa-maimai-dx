import * as THREE from 'three';
import type { SkeletonPose, Vec3 } from '../core/types';
import type { NaiwaRig } from './naiwaModel';

const UP = new THREE.Vector3(0, 1, 0);

function v3(p: Vec3): THREE.Vector3 {
  return new THREE.Vector3(p.x, p.y, p.z);
}

/**
 * Minimalist articulated stick figure that consumes the exact same SkeletonPose
 * as Naiwa, so motion / first-person / timing / judge behavior are identical.
 */
export function buildStickFigureModel(): NaiwaRig {
  const root = new THREE.Group();

  const bodyGroup = new THREE.Group();
  const legsGroup = new THREE.Group();
  const armsGroup = new THREE.Group();
  root.add(bodyGroup, legsGroup, armsGroup);

  const lineMat = new THREE.MeshStandardMaterial({
    color: 0xe8f0ff,
    roughness: 0.72,
    metalness: 0.05,
    emissive: 0x20314d,
    emissiveIntensity: 0.38,
  });
  const headMat = new THREE.MeshStandardMaterial({
    color: 0xf8fafc,
    roughness: 0.66,
    metalness: 0.02,
    emissive: 0x2b3b57,
    emissiveIntensity: 0.24,
  });
  const eyeMat = new THREE.MeshBasicMaterial({ color: 0x101827 });
  const handLeftMat = new THREE.MeshStandardMaterial({
    color: 0xfb7ab8,
    roughness: 0.58,
    emissive: 0x6b1e48,
    emissiveIntensity: 0.28,
  });
  const handRightMat = new THREE.MeshStandardMaterial({
    color: 0x67d7ff,
    roughness: 0.58,
    emissive: 0x174e6b,
    emissiveIntensity: 0.28,
  });

  function makeSegment(parent: THREE.Group, radius: number, mat: THREE.Material = lineMat): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 1, 10), mat);
    mesh.castShadow = true;
    mesh.frustumCulled = false;
    parent.add(mesh);
    return mesh;
  }

  function makeJoint(parent: THREE.Group, radius: number, mat: THREE.Material = lineMat): THREE.Mesh {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 14, 10), mat);
    mesh.castShadow = true;
    mesh.frustumCulled = false;
    parent.add(mesh);
    return mesh;
  }

  const dirTmp = new THREE.Vector3();
  function setSegment(mesh: THREE.Mesh, a: Vec3, b: Vec3): void {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-5) {
      mesh.visible = false;
      return;
    }
    mesh.visible = true;
    mesh.position.set((a.x + b.x) * 0.5, (a.y + b.y) * 0.5, (a.z + b.z) * 0.5);
    mesh.scale.set(1, len, 1);
    dirTmp.set(dx / len, dy / len, dz / len);
    mesh.quaternion.setFromUnitVectors(UP, dirTmp);
  }

  function setPoint(mesh: THREE.Object3D, p: Vec3): void {
    mesh.position.set(p.x, p.y, p.z);
  }

  // Torso / head (hidden in first-person view so the camera is unobstructed)
  const torso = makeSegment(bodyGroup, 0.05);
  const shoulderBar = makeSegment(bodyGroup, 0.026);
  const neck = makeSegment(bodyGroup, 0.022);
  const pelvisJoint = makeJoint(bodyGroup, 0.055);

  const headGroup = new THREE.Group();
  bodyGroup.add(headGroup);
  const head = makeJoint(headGroup, 0.118, headMat);
  head.position.set(0, 0, 0);
  const eyeL = makeJoint(headGroup, 0.017, eyeMat);
  const eyeR = makeJoint(headGroup, 0.017, eyeMat);
  eyeL.position.set(-0.043, 0.022, 0.108);
  eyeR.position.set(0.043, 0.022, 0.108);
  const mouth = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.008, 0.012), eyeMat);
  mouth.position.set(0, -0.038, 0.115);
  headGroup.add(mouth);

  // Arms & colored hands (kept visible in first-person)
  const upperArmL = makeSegment(armsGroup, 0.032);
  const upperArmR = makeSegment(armsGroup, 0.032);
  const forearmL = makeSegment(armsGroup, 0.027);
  const forearmR = makeSegment(armsGroup, 0.027);
  const shoulderLJoint = makeJoint(armsGroup, 0.04);
  const shoulderRJoint = makeJoint(armsGroup, 0.04);
  const elbowLJoint = makeJoint(armsGroup, 0.036);
  const elbowRJoint = makeJoint(armsGroup, 0.036);
  const wristLJoint = makeJoint(armsGroup, 0.03);
  const wristRJoint = makeJoint(armsGroup, 0.03);
  const handL = makeJoint(armsGroup, 0.052, handLeftMat);
  const handR = makeJoint(armsGroup, 0.052, handRightMat);

  // Legs
  const thighL = makeSegment(legsGroup, 0.039);
  const thighR = makeSegment(legsGroup, 0.039);
  const shinL = makeSegment(legsGroup, 0.033);
  const shinR = makeSegment(legsGroup, 0.033);
  const footL = makeSegment(legsGroup, 0.03);
  const footR = makeSegment(legsGroup, 0.03);
  const hipLJoint = makeJoint(legsGroup, 0.043);
  const hipRJoint = makeJoint(legsGroup, 0.043);
  const kneeLJoint = makeJoint(legsGroup, 0.038);
  const kneeRJoint = makeJoint(legsGroup, 0.038);
  const ankleLJoint = makeJoint(legsGroup, 0.032);
  const ankleRJoint = makeJoint(legsGroup, 0.032);

  let firstPerson = false;
  let lastPose: SkeletonPose | null = null;

  function updatePose(pose: SkeletonPose): void {
    lastPose = pose;

    // Body
    setSegment(torso, pose.pelvis, pose.chest);
    setSegment(shoulderBar, pose.leftShoulder, pose.rightShoulder);
    setSegment(neck, pose.neck, pose.head);
    setPoint(pelvisJoint, pose.pelvis);
    setPoint(headGroup, pose.head);
    const look = v3(pose.headLookAt);
    if (look.distanceToSquared(headGroup.position) > 1e-6) {
      headGroup.lookAt(look);
    }

    // Arms
    setSegment(upperArmL, pose.leftShoulder, pose.leftElbow);
    setSegment(upperArmR, pose.rightShoulder, pose.rightElbow);
    setSegment(forearmL, pose.leftElbow, pose.leftWrist);
    setSegment(forearmR, pose.rightElbow, pose.rightWrist);
    setPoint(shoulderLJoint, pose.leftShoulder);
    setPoint(shoulderRJoint, pose.rightShoulder);
    setPoint(elbowLJoint, pose.leftElbow);
    setPoint(elbowRJoint, pose.rightElbow);
    setPoint(wristLJoint, pose.leftWrist);
    setPoint(wristRJoint, pose.rightWrist);
    setPoint(handL, pose.leftPalm);
    setPoint(handR, pose.rightPalm);
    const spreadScaleL = 0.92 + Math.min(0.28, Math.max(0, pose.leftSpread - 0.04) * 5.5);
    const spreadScaleR = 0.92 + Math.min(0.28, Math.max(0, pose.rightSpread - 0.04) * 5.5);
    handL.scale.setScalar(spreadScaleL);
    handR.scale.setScalar(spreadScaleR);

    // Legs
    setSegment(thighL, pose.leftHip, pose.leftKnee);
    setSegment(thighR, pose.rightHip, pose.rightKnee);
    setSegment(shinL, pose.leftKnee, pose.leftAnkle);
    setSegment(shinR, pose.rightKnee, pose.rightAnkle);
    const toeL: Vec3 = {
      x: pose.leftAnkle.x,
      y: pose.leftAnkle.y - 0.02,
      z: pose.leftAnkle.z - 0.11,
    };
    const toeR: Vec3 = {
      x: pose.rightAnkle.x,
      y: pose.rightAnkle.y - 0.02,
      z: pose.rightAnkle.z - 0.11,
    };
    setSegment(footL, pose.leftAnkle, toeL);
    setSegment(footR, pose.rightAnkle, toeR);
    setPoint(hipLJoint, pose.leftHip);
    setPoint(hipRJoint, pose.rightHip);
    setPoint(kneeLJoint, pose.leftKnee);
    setPoint(kneeRJoint, pose.rightKnee);
    setPoint(ankleLJoint, pose.leftAnkle);
    setPoint(ankleRJoint, pose.rightAnkle);
  }

  function setFirstPersonMode(enabled: boolean): void {
    firstPerson = enabled;
    bodyGroup.visible = !firstPerson;
    legsGroup.visible = !firstPerson;
    armsGroup.visible = true;
    if (lastPose) updatePose(lastPose);
  }

  return { root, updatePose, setFirstPersonMode };
}
