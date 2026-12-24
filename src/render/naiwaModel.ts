import * as THREE from 'three';
import { handFrame, NAIWA_BODY as BODY } from '../core/biomechanics';
import { CABINET } from '../core/cabinetGeometry';
import type { SkeletonPose, Vec3 } from '../core/types';

export interface NaiwaRig {
  root: THREE.Group;
  updatePose: (pose: SkeletonPose) => void;
  setFirstPersonMode: (enabled: boolean) => void;
}

const { smoothstep, lerp } = THREE.MathUtils;
const TAU = 2 * Math.PI;
const GOLD = 0xeeb430;
const CUSTARD = 0xf8d34c;
const OLIVE = 0x5b5139;
const BELLY_Y = 0.16;
const BOTTOM = BELLY_Y - BODY.TORSO_RY + 0.002;
const CHEST = BODY.SPINE_H + BODY.CHEST_H;
const TOP = CHEST + BODY.HEAD_H;
const PANEL_IN = new THREE.Vector3(0, -Math.sin(CABINET.PANEL_TILT_RAD), -Math.cos(CABINET.PANEL_TILT_RAD));

function mesh(parent: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material) {
  const part = new THREE.Mesh(geometry, material);
  part.castShadow = true;
  parent.add(part);
  return part;
}

function paint(w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext('2d')!);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  return map;
}

// A row runs from u=0 to u=1. Duplicate the UV meridian but share its lighting.
function grid(cols: number, rows: number, sample: (u: number, v: number, p: THREE.Vector3) => void) {
  const geometry = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(new Float32Array((cols + 1) * (rows + 1) * 3), 3);
  const uv = new THREE.BufferAttribute(new Float32Array(position.count * 2), 2);
  const indices: number[] = [];
  const p = new THREE.Vector3();
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= cols; i++) {
      const k = j * (cols + 1) + i;
      sample(i / cols, j / rows, p);
      position.setXYZ(k, p.x, p.y, p.z);
      uv.setXY(k, i / cols, j / rows);
      if (i < cols && j < rows) {
        const next = k + cols + 1;
        indices.push(k, next, k + 1, k + 1, next, next + 1);
      }
    }
  }
  geometry.setIndex(indices);
  geometry.setAttribute('position', position);
  geometry.setAttribute('uv', uv);
  return geometry;
}

function roundNormals(geometry: THREE.BufferGeometry, cols: number) {
  geometry.computeVertexNormals();
  const n = geometry.getAttribute('normal');
  for (let i = 0; i < n.count; i += cols + 1) {
    const j = i + cols;
    const x = n.getX(i) + n.getX(j), y = n.getY(i) + n.getY(j), z = n.getZ(i) + n.getZ(j);
    const length = Math.hypot(x, y, z) || 1;
    n.setXYZ(i, x / length, y / length, z / length);
    n.setXYZ(j, x / length, y / length, z / length);
  }
}

function tint(geometry: THREE.BufferGeometry, colorAt: (v: number) => THREE.Color) {
  const uv = geometry.getAttribute('uv');
  const color = new THREE.BufferAttribute(new Float32Array(uv.count * 3), 3);
  for (let i = 0; i < uv.count; i++) {
    const c = colorAt(uv.getY(i));
    color.setXYZ(i, c.r, c.g, c.b);
  }
  geometry.setAttribute('color', color);
}

function skinMap() {
  return paint(1024, 768, ctx => {
    const { width, height } = ctx.canvas;
    const row = (y: number) => height * (TOP - y) / (TOP - BOTTOM);
    const base = ctx.createLinearGradient(0, 0, 0, height);
    base.addColorStop(0, '#ffe475');
    base.addColorStop(0.2, '#f8d34c');
    base.addColorStop(0.56, '#f6c844');
    base.addColorStop(0.84, '#eeb430');
    base.addColorStop(1, '#cb8628');
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, width, height);
    // The UV seam is at the spine. The oval wraps around both flanks.
    ctx.save();
    ctx.translate(width / 2, row(0.216));
    ctx.scale(width * 0.225, row(0.055) - row(0.216));
    const patch = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    patch.addColorStop(0, '#fff3d8');
    patch.addColorStop(0.88, '#f7ecd0');
    patch.addColorStop(0.96, '#f5e5c5fa');
    patch.addColorStop(1, '#f5e5c500');
    ctx.fillStyle = patch;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
    const shade = ctx.createLinearGradient(0, row(0.165), 0, row(BOTTOM));
    shade.addColorStop(0, '#a85c1600');
    shade.addColorStop(1, '#a85c163c');
    ctx.fillStyle = shade;
    ctx.fillRect(0, row(0.165), width, height);

    const pixels = ctx.getImageData(0, 0, width, height);
    let seed = 71;
    for (let i = 0; i < pixels.data.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const grain = (seed >>> 29) - 3.5;
      for (let j = 0; j < 3; j++) pixels.data[i + j] += grain;
    }
    ctx.putImageData(pixels, 0, 0);
  });
}

// The face uses the same surface equation as the crown, including the projecting lip.
function dome(y: number) {
  return Math.sqrt(Math.max(0, 1 - (Math.max(0, y - 0.576) / (TOP - 0.576)) ** 2));
}

function headWidth(y: number) {
  return (0.114 + 0.034 * (1 - smoothstep(y, 0.46, 0.607))) * dome(y);
}

function headDepth(y: number, cos: number) {
  const snout = 0.024 * Math.exp(-(((y - 0.539) / 0.044) ** 2));
  return -0.019 - 0.026 * smoothstep(y, 0.46, 0.61)
    - 0.106 * dome(y) * cos - snout * Math.max(0, cos) ** 4;
}

function faceZ(x: number, y: number) {
  return headDepth(y, Math.sqrt(Math.max(0, 1 - (x / headWidth(y)) ** 2)));
}

// The solver clears bone axes. Account for the skin of the bent elbow too,
// in the unit sphere obtained by dividing by the three clearance radii.
const radii = new THREE.Vector3(BODY.TORSO_RX, BODY.TORSO_RY, BODY.TORSO_RZ);
const bellyOrigin = new THREE.Vector3(0, BELLY_Y, -0.03);

function makeContact() {
  const point = new THREE.Vector3(), normal = new THREE.Vector3();
  let compression = 0;
  return {
    measure(arm: THREE.BufferAttribute, center: THREE.Vector3) {
      let nearest = 1.01 ** 2;
      for (let i = 0; i < arm.count; i++) {
        point.fromBufferAttribute(arm, i).sub(center).divide(radii);
        const d = point.lengthSq();
        if (d < nearest) {
          normal.copy(point);
          nearest = d;
        }
      }
      normal.normalize();
      compression = 1.01 - Math.sqrt(nearest);
      return compression > 0;
    },
    depth(unit: THREE.Vector3) {
      return compression * smoothstep(normal.dot(unit), 0.42, 0.78);
    },
  };
}

function makeBody(torso: THREE.Group, limbMaterial: THREE.Material) {
  const cols = 64;
  const body = grid(cols, 80, (u, v, p) => {
    // Spend half the meridians' samples on the snout and crown.
    const y = v < 0.5
      ? lerp(BOTTOM, 0.48, (1 - Math.cos(Math.PI * v)) ** 0.78)
      : lerp(0.48, TOP, Math.sin((v - 0.5) * Math.PI));
    const angle = (u - 0.5) * TAU;
    const c = Math.cos(angle);
    // A broad, nearly level waist flows into the chest. The lower half
    // follows the contact ellipsoid and the upper back rounds into the head.
    const lower = Math.max(0, (BELLY_Y - y) / (BELLY_Y - BOTTOM));
    const section = Math.sqrt(Math.max(0, 1 - lower * lower));
    const blend = smoothstep(y, 0.31, 0.525);
    const chest = smoothstep(y, BELLY_Y, 0.46);
    const width = lerp((BODY.TORSO_RX - 0.002) * section * (1 - 0.065 * chest),
      headWidth(y), blend);
    const depth = (BODY.TORSO_RZ - 0.002) * section * (1 - 0.12 * chest);
    const bellyZ = -0.03 - depth * c;
    p.set(Math.sin(angle) * width, y, lerp(bellyZ, headDepth(y, c), blend));
  });
  const pos = body.getAttribute('position') as THREE.BufferAttribute;
  const uv = body.getAttribute('uv');
  const original = pos.clone();
  for (let i = 0; i < pos.count; i++) uv.setY(i, (pos.getY(i) - BOTTOM) / (TOP - BOTTOM));
  const map = skinMap();
  const skin = new THREE.MeshStandardMaterial({
    map, roughness: 0.94, emissiveMap: map, emissive: 0xffffff, emissiveIntensity: 0.075,
  });
  const shell = mesh(torso, body, skin);
  shell.receiveShadow = true;
  shell.frustumCulled = false;

  const tail = grid(20, 12, (u, t, p) => {
    const r = 0.042 * Math.sqrt(1 - t ** 4) * (1 - 0.52 * t);
    p.set(r * Math.cos(TAU * u), 0.055 - 0.036 * t - r * 0.79 * Math.sin(TAU * u), BODY.TORSO_RZ * 0.88 - 0.10 + 0.105 * t);
  });
  tint(tail, t => new THREE.Color(GOLD).lerp(new THREE.Color(OLIVE), smoothstep(t, 0.49, 1)));
  roundNormals(tail, 20);
  const nub = mesh(torso, tail, limbMaterial);

  // The collision centre is world-aligned even during a deep lean. Blend
  // from that frame to the rotated chest, leaving the face rigid.
  const inv = new THREE.Quaternion();
  const offset = new THREE.Vector3();
  const local = new THREE.Vector3();
  const anchor = new THREE.Vector3();
  const center = new THREE.Vector3();
  const left = makeContact(), right = makeContact();
  pos.setUsage(THREE.DynamicDrawUsage);
  return (pose: SkeletonPose, leftArm: THREE.BufferAttribute, rightArm: THREE.BufferAttribute) => {
    inv.copy(torso.quaternion).invert();
    offset.set((pose.spine.x - pose.pelvis.x) * 0.5, 0, 0);
    center.copy(torso.position).add(offset).add(bellyOrigin);
    const touchL = left.measure(leftArm, center);
    const touchR = right.measure(rightArm, center);
    anchor.copy(pose.chest).sub(torso.position).applyQuaternion(inv);
    anchor.y -= CHEST;
    nub.quaternion.copy(inv);
    nub.position.copy(offset).applyQuaternion(inv);
    for (let i = 0; i < pos.count; i++) {
      const y = original.getY(i);
      const weight = smoothstep(y, 0.24, 0.475);
      local.fromBufferAttribute(original, i);
      if ((touchL || touchR) && weight < 1) {
        local.sub(bellyOrigin).divide(radii);
        const pressure = Math.max(left.depth(local), right.depth(local));
        local.multiplyScalar(1 - pressure).multiply(radii).add(bellyOrigin);
      }
      local.add(offset).applyQuaternion(inv);
      pos.setXYZ(i,
        lerp(local.x, original.getX(i) + anchor.x, weight),
        lerp(local.y, y + anchor.y, weight),
        lerp(local.z, original.getZ(i) + anchor.z, weight));
    }
    pos.needsUpdate = true;
    roundNormals(body, cols);
    return anchor;
  };
}

function eyeMap() {
  return paint(256, 256, ctx => {
    const iris = ctx.createRadialGradient(128, 128, 22, 128, 128, 128);
    iris.addColorStop(0, '#d7efbe');
    iris.addColorStop(0.84, '#9cd486');
    iris.addColorStop(1, '#668a4d');
    ctx.fillStyle = iris;
    ctx.fillRect(0, 0, 256, 256);
    for (const [x, y, r, color] of [
      [128, 137, 67, '#07090b'], [104, 105, 13, '#ffffff'], [149, 157, 6, '#c9edff'],
    ] as const) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
    }
  });
}

function mouthMap() {
  return paint(512, 256, ctx => {
    const dark = ctx.createRadialGradient(256, 98, 28, 256, 138, 255);
    dark.addColorStop(0, '#060305');
    dark.addColorStop(1, '#300f0b');
    ctx.fillStyle = dark;
    ctx.fillRect(0, 0, 512, 256);
    const tongue = ctx.createLinearGradient(0, 168, 0, 252);
    tongue.addColorStop(0, '#cd5866');
    tongue.addColorStop(1, '#7f283e');
    ctx.fillStyle = tongue;
    ctx.beginPath();
    ctx.ellipse(260, 253, 128, 41, -0.06, 0, TAU);
    ctx.fill();

    // Draw a continuous dental arch with scalloped crowns. The opening
    // stretches over the muzzle, so even the edge teeth follow its curvature.
    function arch(count: number, span: number, base: number, height: number) {
      const enamel = ctx.createLinearGradient(0, base, 0, base + height);
      enamel.addColorStop(0, '#bc8f76');
      enamel.addColorStop(0.45, '#fff8e4');
      enamel.addColorStop(1, '#fffefa');
      ctx.fillStyle = enamel;
      const width = span / count;
      ctx.beginPath();
      ctx.moveTo(256 - span / 2, base);
      for (let i = 0; i < count; i++) {
        const x = 256 - span / 2 + width * i;
        const y = base + height * (1 - 0.24 * ((x + width / 2 - 256) / (span / 2)) ** 2);
        ctx.lineTo(x, y - 0.33 * height);
        ctx.bezierCurveTo(x, y + height * 0.11, x + width, y + height * 0.11, x + width, y - height * 0.33);
      }
      ctx.lineTo(256 + span / 2, base);
      ctx.fill();
    }
    arch(8, 422, 10, 46);
    arch(4, 250, 256, -37);
  });
}

function makeFace(torso: THREE.Group) {
  const face = new THREE.Group();
  torso.add(face);
  const eyeMaterial = new THREE.MeshPhysicalMaterial({
    map: eyeMap(), roughness: 0.32, clearcoat: 0.8, clearcoatRoughness: 0.17,
  });
  const lidMaterial = new THREE.MeshStandardMaterial({ color: CUSTARD, roughness: 0.92 });
  const ink = new THREE.MeshBasicMaterial({ color: 0x1b100d });
  const eyes = [-1, 1].map(side => {
    const cx = side * 0.053, cy = 0.606;
    const eye = grid(28, 10, (u, v, p) => {
      const r = v / 0.8;
      const dx = 0.0205 * r * Math.cos(TAU * u);
      const dy = -0.0225 * r * Math.sin(TAU * u);
      const lift = r <= 1 ? 0.003 + 0.008 * (1 - r * r) : 0.003 - 0.004 * ((r - 1) * 4) ** 2;
      p.set(cx + dx, cy + dy, faceZ(cx + dx, cy + dy) - lift);
    });
    const uv = eye.getAttribute('uv');
    for (let i = 0; i < uv.count; i++) {
      const angle = TAU * uv.getX(i), r = Math.min(1, uv.getY(i) / 0.8) * 0.5;
      uv.setXY(i, 0.5 + r * Math.cos(angle), 0.5 - r * Math.sin(angle));
    }
    eye.addGroup(0, 28 * 8 * 6, 0);
    eye.addGroup(28 * 8 * 6, 28 * 2 * 6, 1);
    roundNormals(eye, 28);
    const iris = new THREE.Mesh(eye, [eyeMaterial, lidMaterial]);
    face.add(iris);
    const crescent = grid(24, 2, (u, v, p) => {
      const t = 2 * u - 1;
      const x = cx + 0.024 * t;
      const y = cy + 0.006 - 0.011 * t ** 2 - side * 0.004 * t + (v - 0.5) * 0.0065 * (1 - t ** 4);
      p.set(x, y, faceZ(x, y) - 0.0016);
    });
    crescent.computeVertexNormals();
    const arc = mesh(face, crescent, ink);
    arc.castShadow = false;
    const rest = eye.getAttribute('position').clone();
    const pos = eye.getAttribute('position');
    return (squint: number) => {
      iris.visible = squint < 1;
      arc.visible = squint > 0;
      if (!iris.visible) return;
      for (let i = 0; i < pos.count; i++) {
        const x = rest.getX(i), y = rest.getY(i), t = (x - cx) / 0.024;
        const closedY = cy + 0.006 - 0.011 * t ** 2 - side * 0.004 * t;
        const newY = lerp(y, closedY, squint);
        const lift = faceZ(x, y) - rest.getZ(i);
        pos.setXYZ(i, x, newY, faceZ(x, newY) - lift * (1 - squint));
      }
      pos.needsUpdate = true;
      roundNormals(eye, 28);
    };
  });

  const mouth = grid(36, 14, () => {});
  const map = mouthMap();
  const smile = mesh(face, mouth, new THREE.MeshStandardMaterial({
    map, roughness: 0.94, emissiveMap: map, emissive: 0xffffff, emissiveIntensity: 0.23,
  }));
  smile.castShadow = false;
  smile.frustumCulled = false;
  const pos = mouth.getAttribute('position');
  const uv = mouth.getAttribute('uv');
  let lastOpen = -1, lastSquint = -1;
  return (pose: SkeletonPose, anchor: THREE.Vector3) => {
    face.position.copy(anchor);
    const squint = smoothstep(pose.eyeSquint, 0.24, 0.5);
    if (lastSquint !== squint) {
      for (const update of eyes) update(squint);
      lastSquint = squint;
    }
    const open = smoothstep(pose.mouthOpen, 0.30, 0.98);
    if (open === lastOpen) return;
    lastOpen = open;
    const reveal = smoothstep(open, 0.08, 0.53);

    for (let i = 0; i < pos.count; i++) {
      const u = (i % 37) / 36, v = Math.floor(i / 37) / 14;
      const t = Math.sin((u - 0.5) * Math.PI);
      const h = Math.sqrt(1 - t * t);
      const x = t * lerp(0.052, 0.070, open) * (1 + 0.24 * (v - 0.5) * h);
      const y = 0.551 + lerp(0.006, 0.016, open) * t * t - 0.011 * open
        + (v - 0.5) * (0.004 + 0.086 * open) * h ** 0.72;
      pos.setXYZ(i, x, y, faceZ(x, y) - 0.0012 - 0.0008 * open);
      uv.setXY(i, (1 + t) / 2, lerp(0.5, v, reveal));
    }
    pos.needsUpdate = uv.needsUpdate = true;
    mouth.computeVertexNormals();
  };
}

// Sweep one continuous surface through both bones. Short quadratic fillets
// round the joints, with parallel transport keeping successive rings untwisted.
function makeLimb(root: THREE.Group, material: THREE.Material, arm: boolean) {
  const cols = 16;
  const forearm = BODY.FOREARM_RADIUS;
  // Relative joint coordinate (0 shoulder/hip, 1 elbow/knee, 2 wrist/ankle), radius.
  const rings = arm ? [
    [-1, 0.043], [-0.7, 0.055], [-0.42, 0.061], [-0.2, 0.062], [0, 0.061],
    [0.08, 0.059], [0.17, 0.056], [0.28, 0.053], [0.55, 0.047], [0.77, 0.041],
    [0.84, 0.039], [0.90, 0.037], [0.95, forearm], [1, forearm],
    [1.05, forearm], [1.10, forearm], [1.16, forearm], [1.28, forearm],
    [1.48, 0.035], [1.68, 0.033], [1.8, 0.031], [1.9, 0.029], [2, 0.028], [2.04, 0],
  ] : [
    [-1, 0.042], [-0.7, 0.072], [-0.44, 0.078], [-0.22, 0.079], [0, 0.078],
    [0.09, 0.076], [0.18, 0.072], [0.35, 0.068], [0.55, 0.06], [0.75, 0.05],
    [0.85, 0.047], [0.93, 0.046], [1, 0.045], [1.07, 0.044], [1.15, 0.044],
    [1.32, 0.043], [1.52, 0.039], [1.68, 0.034], [1.8, 0.029], [1.9, 0.025],
    [2, 0.023], [2.055, 0],
  ];
  const shape = grid(cols, rings.length - 1, () => {});
  tint(shape, v => {
    const t = rings[Math.round(v * (rings.length - 1))][0];
    return new THREE.Color(arm ? CUSTARD : GOLD)
      .lerp(new THREE.Color(arm ? GOLD : 0xd99225), smoothstep(t, 0, 1.8))
      .lerp(new THREE.Color(OLIVE), smoothstep(t, arm ? 1.76 : 1.65, 1.97));
  });
  const limb = mesh(root, shape, material);
  limb.frustumCulled = false;
  const pos = shape.getAttribute('position') as THREE.BufferAttribute;
  pos.setUsage(THREE.DynamicDrawUsage);
  const centers = rings.map(() => new THREE.Vector3());
  const base = new THREE.Vector3(), joint = new THREE.Vector3(), end = new THREE.Vector3();
  const tangent = new THREE.Vector3(), prev = new THREE.Vector3();
  const axis = new THREE.Vector3(), cross = new THREE.Vector3();
  const rot = new THREE.Quaternion();
  const circle = Array.from({ length: cols + 1 }, (_, i) => [Math.cos(TAU * i / cols), Math.sin(TAU * i / cols)]);

  function fillet(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3,
    t: number, before: number, after: number) {
    const u = 0.5 + 0.5 * t / (t < 0 ? before : after);
    const wa = before * (1 - u) ** 2, wc = after * u ** 2;
    p.copy(b).multiplyScalar(1 - wa - wc).addScaledVector(a, wa).addScaledVector(c, wc);
  }

  return (start: THREE.Vector3, a: Vec3, b: Vec3, c: Vec3) => {
    base.copy(a);
    joint.copy(b);
    end.copy(c);
    for (let i = 0; i < rings.length; i++) {
      const t = rings[i][0], p = centers[i];
      if (t < -0.44) p.lerpVectors(start, base, t + 1);
      else if (t < 0.18) fillet(p, start, base, joint, t, 0.44, 0.18);
      else if (t < 0.82) p.lerpVectors(base, joint, t);
      else if (t < 1.18) fillet(p, base, joint, end, t - 1, 0.18, 0.18);
      else p.lerpVectors(joint, end, t - 1);
    }
    for (let i = 0; i < rings.length; i++) {
      const p = centers[i], r = rings[i][1];
      tangent.subVectors(centers[Math.min(i + 1, rings.length - 1)], centers[Math.max(i - 1, 0)]).normalize();
      if (i === 0) {
        axis.set(0, 1, 0);
        if (Math.abs(tangent.y) > 0.95) axis.set(1, 0, 0);
        axis.addScaledVector(tangent, -axis.dot(tangent)).normalize();
      } else {
        axis.applyQuaternion(rot.setFromUnitVectors(prev, tangent));
      }
      cross.crossVectors(axis, tangent);
      prev.copy(tangent);
      for (let j = 0; j <= cols; j++) {
        const u = circle[j][0] * r, v = circle[j][1] * r;
        pos.setXYZ(i * (cols + 1) + j,
          p.x + u * axis.x + v * cross.x,
          p.y + u * axis.y + v * cross.y,
          p.z + u * axis.z + v * cross.z);
      }
    }
    pos.needsUpdate = true;
    roundNormals(shape, cols);
    return pos;
  };
}

function makeFoot() {
  // One continuous sole with three round lobes and shallow interdigital webs.
  const foot = grid(64, 20, (u, v, p) => {
    const angle = (u - 0.5) * TAU;
    const s = Math.sin(angle), c = Math.cos(angle);
    const t = 0.5 - 0.5 * Math.cos(Math.PI * v);
    const toe = 0.5 + 0.5 * Math.cos(3 * Math.PI * s);
    const reach = (0.016 * toe - 0.012 * s ** 2) * (1 - smoothstep(t, 0, 0.4));
    const width = lerp(0.064, 0.035, smoothstep(t, 0.22, 0.8));
    const round = Math.sqrt(Math.max(0, 1 - (Math.max(0, t - 0.76) / 0.24) ** 2));
    const arch = 0.022 + 0.036 * Math.exp(-(((t - 0.77) / 0.19) ** 2));
    const h = arch + 0.009 * toe * (1 - smoothstep(t, 0.1, 0.5));
    const tip = Math.sqrt(Math.max(0, 1 - (Math.max(0, 0.15 - t) / 0.15) ** 2));
    const y = -0.038 + 0.009 + (c < 0 ? 0.009 * Math.max(-1, c * 2.6) : (h - 0.009) * c) * tip * round;
    p.set(s * width * round, y, lerp(-0.125, 0.046, t) - reach);
  });
  roundNormals(foot, 64);
  return foot;
}

function cottonMap() {
  const map = paint(128, 128, ctx => {
    ctx.fillStyle = '#f7f9ff';
    ctx.fillRect(0, 0, 128, 128);
    ctx.lineWidth = 1.5;
    for (let y = -4; y < 128; y += 4) {
      for (let x = 0; x < 128; x += 4) {
        ctx.strokeStyle = '#d7dfec';
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + 2, y + 3);
        ctx.lineTo(x + 4, y);
        ctx.stroke();
      }
    }
  });
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(2, 1);
  return map;
}

function makeGloves(root: THREE.Group) {
  const cotton = cottonMap();
  const fabric = new THREE.MeshStandardMaterial({
    map: cotton, bumpMap: cotton, bumpScale: 0.00018, roughness: 0.98,
  });
  const cuffMap = paint(256, 128, ctx => {
    ctx.fillStyle = '#ebf2ff';
    ctx.fillRect(0, 0, 256, 128);
    ctx.fillStyle = '#b2bfd470';
    for (let x = 0; x < 256; x += 8) ctx.fillRect(x, 0, 3, 128);
    ctx.fillStyle = '#2072b7';
    ctx.fillRect(0, 97, 256, 12);
    ctx.fillStyle = '#62d9fa';
    ctx.fillRect(0, 86, 256, 7);
  });
  const ribbing = new THREE.MeshStandardMaterial({
    map: cuffMap, bumpMap: cuffMap, bumpScale: 0.00035, roughness: 0.86,
  });
  const cuff = grid(32, 12, (u, v, p) => {
    const r = 0.034 + 0.002 * Math.sin(v * Math.PI) - 0.034 * (2 * v - 1) ** 16;
    p.set(r * Math.cos(TAU * u), -r * Math.sin(TAU * u), 0.002 - 0.016 * Math.cos(Math.PI * v));
  });
  roundNormals(cuff, 32);
  const sleeve = grid(20, 10, (u, v, p) => {
    const r = 0.030 + 0.005 * smoothstep(v, 0, 0.87) - 0.011 * v ** 8;
    p.set(r * Math.cos(TAU * u), -r * Math.sin(TAU * u) * 0.94, v);
  });
  roundNormals(sleeve, 20);
  const palmShape = new THREE.SphereGeometry(1, 24, 16);
  palmShape.scale(0.041, 0.035, BODY.PALM_SKIN_OFFSET);
  // A rounded fingertip follows the curled centreline, with most of the
  // bend after the first knuckle. Share both poses across the ten digits.
  function digitShape(curl: number) {
    const shape = grid(16, 18, (u, v, p) => {
      const t = 0.5 - 0.5 * Math.cos(v * Math.PI);
      const cap = Math.sqrt(Math.max(0, 1 - (Math.max(0, Math.abs(t - 0.5) - 0.29) / 0.21) ** 2));
      const r = (1 - 0.12 * t) * cap;
      const bend = Math.max(0, (t - 0.24) / 0.76);
      const angle = curl * bend;
      const z = r * Math.sin(TAU * u);
      p.set(r * Math.cos(TAU * u),
        t - 0.76 * (bend - Math.sin(angle) / curl) - z * 0.25 * Math.sin(angle),
        3.04 * (1 - Math.cos(angle)) / curl + z * Math.cos(angle));
    });
    roundNormals(shape, 16);
    return shape;
  }
  const digit = digitShape(0.25), curled = digitShape(1.12);
  digit.morphAttributes.position = [curled.getAttribute('position')];
  digit.morphAttributes.normal = [curled.getAttribute('normal')];

  const panelRotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(-CABINET.PANEL_TILT_RAD, Math.PI, 0));
  const along = new THREE.Vector3();
  const zAxis = new THREE.Vector3(0, 0, 1);
  return (side: number) => {
    const wrist = new THREE.Group(), hand = new THREE.Group();
    root.add(wrist);
    wrist.add(hand);
    mesh(wrist, cuff, ribbing);
    const bridge = mesh(wrist, sleeve, fabric);
    mesh(hand, palmShape, fabric);
    // Thumb, index, middle, ring, little. Pivots remain buried in the palm.
    const fingers = [
      [0.024, -0.01, 0.034, 0.0125, -0.68, -1.21],
      [0.022, 0.016, 0.037, 0.0108, -0.10, -0.48],
      [0.007, 0.021, 0.040, 0.011, -0.02, -0.12],
      [-0.009, 0.019, 0.036, 0.0105, 0.05, 0.21],
      [-0.023, 0.013, 0.031, 0.0098, 0.16, 0.62],
    ].map(([x, y, length, r, closed, open], index) => {
      const finger = mesh(hand, digit, fabric);
      finger.position.set(side * x, y, 0.002);
      finger.scale.set(r, length, r);
      finger.rotation.order = 'ZXY';
      return { finger, closed, open, curl: [0.42, 0.65, 0.74, 0.9, 1][index] };
    });
    return (elbow: Vec3, wr: Vec3, palm: Vec3, spreadRadius: number) => {
      wrist.position.copy(wr);
      along.copy(palm).sub(wrist.position);
      const length = along.length();
      wrist.quaternion.setFromUnitVectors(zAxis, length > 1e-6 ? along.normalize() : PANEL_IN);
      bridge.scale.z = Math.max(0, length - 0.005);
      hand.position.z = length;
      const { heading, lift, clearance } = handFrame(palm, side);
      hand.quaternion.copy(wrist.quaternion).invert().multiply(panelRotation);
      hand.rotateZ(heading);
      // Follow the forearm in flight. Bound pitch by fingertip clearance so
      // the pad settles flat before the glass, including during fast taps.
      const approach = Math.atan2(wr.z - elbow.z, Math.max(0.08, wr.y - elbow.y));
      const pitch = Math.min(Math.max(0, clearance - 0.006) / 0.072,
        (1.08 - 0.22 * approach) * Math.sqrt(lift));
      hand.rotateX(pitch);
      const spread = smoothstep(spreadRadius, 0.036, 0.085);
      for (const { finger, closed, open, curl } of fingers) {
        finger.rotation.z = side * lerp(closed, open, spread);
        finger.rotation.x = -0.065 - curl * (0.08 * (1 - spread) + 0.16 * lift);
        finger.morphTargetInfluences![0] = curl * lift * (1 - 0.55 * spread);
      }
    };
  };
}

export function buildNaiwaModel(): NaiwaRig {
  const root = new THREE.Group();
  const torso = new THREE.Group();
  root.add(torso);
  const skin = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 });
  const updateBody = makeBody(torso, skin);
  const updateFace = makeFace(torso);
  const glove = makeGloves(root);
  const footShape = makeFoot();
  const sole = new THREE.MeshStandardMaterial({ color: OLIVE, roughness: 0.91 });

  let firstPerson = false;
  const legMeshes: THREE.Object3D[] = [];

  function makeSide(side: number) {
    const arm = makeLimb(root, skin, true);
    const legGroup = new THREE.Group();
    root.add(legGroup);
    legMeshes.push(legGroup);
    const leg = makeLimb(legGroup, skin, false);
    const hand = glove(side);
    const foot = mesh(legGroup, footShape, sole);
    foot.rotation.y = -side * 0.27;
    const start = new THREE.Vector3();
    return (pose: SkeletonPose, shoulder: Vec3, elbow: Vec3, wrist: Vec3, palm: Vec3,
      spread: number, hip: Vec3, knee: Vec3, ankle: Vec3) => {
      if (firstPerson) {
        // The torso is hidden in first person. Run the shoulder seam
        // below the camera instead of collapsing four rings to a disk.
        start.copy(shoulder);
        start.y -= 0.15;
        start.z += 0.20;
      } else {
        start.copy(pose.chest).lerp(shoulder, 0.36);
        start.y -= 0.024;
      }
      const armPosition = arm(start, shoulder, elbow, wrist);
      hand(elbow, wrist, palm, spread);
      start.copy(pose.pelvis).lerp(hip, 0.53);
      start.y += 0.128;
      leg(start, hip, knee, ankle);
      foot.position.copy(ankle);
      return armPosition;
    };
  }

  const left = makeSide(-1), right = makeSide(1);
  let lastPose: SkeletonPose | null = null;
  function updatePose(pose: SkeletonPose): void {
    lastPose = pose;
    torso.position.copy(pose.pelvis);
    torso.rotation.set(-pose.torsoPitch, pose.torsoYaw, -pose.torsoRoll, 'YXZ');
    const leftArm = left(pose, pose.leftShoulder, pose.leftElbow, pose.leftWrist, pose.leftPalm, pose.leftSpread,
      pose.leftHip, pose.leftKnee, pose.leftAnkle);
    const rightArm = right(pose, pose.rightShoulder, pose.rightElbow, pose.rightWrist, pose.rightPalm, pose.rightSpread,
      pose.rightHip, pose.rightKnee, pose.rightAnkle);
    updateFace(pose, updateBody(pose, leftArm, rightArm));
  }
  function setFirstPersonMode(enabled: boolean): void {
    firstPerson = enabled;
    torso.visible = !enabled;
    for (const lg of legMeshes) lg.visible = !enabled;
    if (lastPose) updatePose(lastPose);
  }
  return { root, updatePose, setFirstPersonMode };
}
