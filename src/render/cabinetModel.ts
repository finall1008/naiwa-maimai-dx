import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { CABINET, buttonAngleRad } from '../core/cabinetGeometry';
import type { HardwareState } from '../core/types';

export interface CabinetRig {
  root: THREE.Group;
  screenTexture: THREE.CanvasTexture;
  topTexture: THREE.CanvasTexture;
  updateVisuals: (hw: HardwareState, now: number, bpm: number) => void;
}

const TAU = 2 * Math.PI;
const PITCH = 1.03;
const R = CABINET.BUTTON_RING_RADIUS;
const HALF = CABINET.BUTTON_RADIAL_HALF;
const CAP_ANGLE = 18.5 * Math.PI / 180; // Same contact arc as hardwareSensors.
const MONITOR_Y = 0.606;
const FACE_Z = -0.026;
type Paint = CanvasRenderingContext2D;

function texture(w: number, h: number, draw: (c: Paint) => void) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext('2d')!);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  return map;
}

function display(canvas: HTMLCanvasElement) {
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.minFilter = THREE.LinearFilter;
  map.generateMipmaps = false;
  return map;
}

function lit(map: THREE.Texture) {
  return new THREE.MeshBasicMaterial({ map, toneMapped: false });
}

function gradient(c: Paint, w: number, h: number, colors: string[]) {
  const g = c.createLinearGradient(0, 0, w, h);
  colors.forEach((color, i) => g.addColorStop(i / (colors.length - 1), color));
  return g;
}

function label(c: Paint, text: string, x: number, y: number, size: number,
  ink: string | CanvasGradient, outline = '', stroke = 2) {
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.font = '900 ' + size + 'px "Arial Black", "PingFang SC", sans-serif';
  c.lineJoin = 'round';
  if (outline) {
    c.lineWidth = stroke;
    c.strokeStyle = outline;
    c.strokeText(text, x, y);
  }
  c.fillStyle = ink;
  c.fillText(text, x, y);
}

function tile(c: Paint, x: number, y: number, w: number, h: number, radius: number,
  fill: string | CanvasGradient) {
  c.fillStyle = fill;
  c.beginPath();
  c.roundRect(x, y, w, h, radius);
  c.fill();
}

function star(c: Paint, x: number, y: number, r: number, color: string) {
  c.beginPath();
  for (let j = 0; j < 10; j++) {
    const a = j * Math.PI / 5;
    const l = j % 2 ? r * 0.47 : r;
    c.lineTo(x + Math.sin(a) * l, y - Math.cos(a) * l);
  }
  c.closePath();
  c.fillStyle = color;
  c.fill();
}

const rainbow = ['#ff3561', '#ff9431', '#ffed4a', '#94ee67', '#45faff', '#3679f6', '#bb67ff', '#ff48ba'];

// The same layered, outlined print is used on the header and the two idle displays.
function emblem(c: Paint, x: number, y: number, scale: number) {
  c.save();
  c.translate(x, y);
  c.scale(scale, scale);
  c.transform(1, -0.045, -0.12, 1, 0, 0);
  const ink = '#171449';
  const word = '舞萌DX';
  label(c, word, 0, -45, 96, ink, '#fff', 30);
  label(c, word, 0, -45, 96, ink, ink, 20);
  const colors = c.createLinearGradient(-164, 0, 164, 0);
  rainbow.forEach((s, i) => colors.addColorStop(i / 7, s));
  label(c, word, 0, -45, 96, colors, '#fff', 5);
  const foil = c.createLinearGradient(-220, 0, 220, 0);
  ['#4561df', '#86ebff', '#fd88c8', '#ffbf65', '#8661ee'].forEach((s, i) => foil.addColorStop(i / 4, s));
  c.scale(1.22, 1);
  label(c, '2027', 0, 65, 157, ink, '#fff', 34);
  label(c, '2027', 0, 65, 157, ink, ink, 24);
  label(c, '2027', 0, 65, 157, foil, '#fff8bc', 6);
  star(c, -169, -64, 25, '#ffdb43');
  star(c, 163, -33, 17, '#71fffd');
  c.restore();
}

function attract(upper: boolean) {
  return texture(1024, upper ? 576 : 1024, c => {
    const h = c.canvas.height;
    c.fillStyle = gradient(c, 580, h, ['#265fff', '#5ce9f6', '#fff7c9', '#ffa8d8', '#8954ff']);
    c.fillRect(0, 0, 1024, h);
    c.save();
    c.translate(512, h * 0.45);
    for (let i = 0; i < 40; i++) {
      c.rotate(TAU / 40);
      c.fillStyle = i % 2 ? '#ffffff42' : '#fff2';
      c.beginPath();
      c.moveTo(0, 0);
      c.lineTo(-85, -800);
      c.lineTo(15, -800);
      c.fill();
    }
    for (let j = 0; j < 8; j++) {
      c.strokeStyle = rainbow[j];
      c.lineWidth = 11;
      c.beginPath();
      c.arc(0, 45, 308 + j * 10, Math.PI, TAU);
      c.stroke();
    }
    c.restore();
    for (let i = 0; i < 68; i++) {
      const x = i * 173 % 1024, y = i * 269 % h;
      star(c, x, y, 9 + i % 24, '#fff');
      star(c, x, y, 5 + i % 24, rainbow[i % 8]);
    }
    // Overlapping scalloped cloud banks below the prismatic arch.
    for (let i = 0; i < 18; i++) {
      c.fillStyle = i < 9 ? '#c3f7ff' : '#fff3fb';
      c.strokeStyle = '#f280ae';
      c.lineWidth = 3;
      c.beginPath();
      c.arc(i % 9 * 140 - 40, h + (i < 9 ? -42 : 47) + Math.sin(i * 8) * 48, 150, 0, TAU);
      c.fill();
      c.stroke();
    }
    emblem(c, 512, upper ? 231 : 419, upper ? 1.19 : 1.43);
    const y = upper ? 462 : 693;
    tile(c, 136, y - 45, 752, 90, 42, gradient(c, 1024, 0, rainbow));
    tile(c, 149, y - 36, 726, 72, 36, '#243275');
    tile(c, 154, y - 31, 716, 62, 32, '#fff');
    label(c, upper ? 'Please Touch Card' : '请投币    INSERT COIN', 512, y, 34, '#202963');
    if (!upper) {
      label(c, 'CREDITS   0', 512, 782, 25, '#292156', '#fff', 6);
      tile(c, 286, 824, 452, 54, 25, '#176bcc');
      label(c, 'Please Touch Card', 512, 852, 28, '#fff');
      label(c, '© SEGA     WAHLAP', 512, 931, 20, '#433579');
    }
  });
}

function rounded(w: number, h: number, r: number) {
  const s = new THREE.Shape();
  const x = w / 2, y = h / 2;
  s.moveTo(-x + r, -y);
  s.lineTo(x - r, -y);
  s.quadraticCurveTo(x, -y, x, -y + r);
  s.lineTo(x, y - r);
  s.quadraticCurveTo(x, y, x - r, y);
  s.lineTo(-x + r, y);
  s.quadraticCurveTo(-x, y, -x, y - r);
  s.lineTo(-x, -y + r);
  s.quadraticCurveTo(-x, -y, -x + r, -y);
  return s;
}

function printed(shape: THREE.Shape, w: number, h: number) {
  const geo = new THREE.ShapeGeometry(shape, 6);
  const { position, uv } = geo.attributes;
  for (let i = 0; i < position.count; i++) {
    uv.setXY(i, position.getX(i) / w + 0.5, position.getY(i) / h + 0.5);
  }
  return geo;
}

// Depth includes both bevels. Local zero is always the crown of the front face.
function mould(s: THREE.Shape, depth: number, bevel: number, segments = 3) {
  return new THREE.ExtrudeGeometry(s, {
    depth: depth - 2 * bevel, bevelThickness: bevel, bevelSize: bevel,
    bevelSegments: 2, curveSegments: segments,
  }).translate(0, 0, bevel - depth);
}

// Batch fixed parts before cloning the station. Surfaces with live textures or travel
// remain independent. All transforms in a batch are in the same panel-local space.
class Parts {
  private batches = new Map<THREE.Material, THREE.BufferGeometry[]>();

  add(material: THREE.Material, geo: THREE.BufferGeometry, x = 0, y = 0, z = 0) {
    if (!this.batches.has(material)) this.batches.set(material, []);
    this.batches.get(material)!.push(geo.translate(x, y, z));
  }

  block(material: THREE.Material, w: number, h: number, depth: number, r: number,
    x: number, y: number, front: number) {
    this.add(material, new RoundedBoxGeometry(w, h, depth, 1, r), x, y, front - depth / 2);
  }

  plate(material: THREE.Material, w: number, h: number, r: number, x: number, y: number, z: number) {
    this.add(material, printed(rounded(w, h, r), w, h), x, y, z);
  }

  build() {
    const group = new THREE.Group();
    for (const [material, list] of this.batches) {
      const geo = list.length === 1 ? list[0] :
        mergeGeometries(list.map(g => g.index ? g.toNonIndexed() : g));
      const mesh = new THREE.Mesh(geo, material);
      mesh.receiveShadow = true;
      group.add(mesh);
    }
    return group;
  }
}

function finish() {
  // A tiny, shared studio reflection for the lacquer and acrylic. The surrounding
  // scene is otherwise almost black, leaving no ceiling strips for the bevels to catch.
  const envMap = texture(256, 128, c => {
    tile(c, 0, 0, 256, 128, 0, '#121423');
    for (let x = 0; x < 256; x += 64) {
      tile(c, x + 4, 27, 54, 6, 1, '#e9efff');
      tile(c, x + 4, 36, 54, 2, 1, '#fff');
      tile(c, x + 12, 55, 4, 30, 1, '#a2ebff');
      tile(c, x + 19, 55, 2, 30, 1, '#ffd1ec');
    }
  });
  envMap.mapping = THREE.EquirectangularReflectionMapping;
  return {
    pearl: new THREE.MeshPhysicalMaterial({
      color: 0xf6f7fa, roughness: 0.29, clearcoat: 0.85, clearcoatRoughness: 0.16,
      emissive: 0x343648, envMap, envMapIntensity: 0.85,
    }),
    steel: new THREE.MeshStandardMaterial({ color: 0xc9cbd0, metalness: 0.6, roughness: 0.23, envMap }),
    acrylic: new THREE.MeshPhysicalMaterial({
      color: 0xaba097, roughness: 0.19, clearcoat: 0.96, clearcoatRoughness: 0.095,
      envMap, envMapIntensity: 1.35, vertexColors: true,
    }),
    rubber: new THREE.MeshStandardMaterial({ color: 0x191923, roughness: 0.72 }),
    black: new THREE.MeshPhysicalMaterial({ color: 0x090916, roughness: 0.2, clearcoat: 0.7 }),
    cyan: new THREE.MeshBasicMaterial({ color: 0x6cfaff, toneMapped: false }),
  };
}
type Finish = ReturnType<typeof finish>;

// Bend a rounded key blank into a circular arc. Each row follows a constant radius,
// including the outer edges, so the bevel never grows into the glass or adjacent key.
function keyBlank(halfAngle: number, bevel: number) {
  const vertices: number[] = [], uvs: number[] = [], indices: number[] = [];
  const colors: number[] = [];
  const profile = [
    [-HALF, -0.013], [-HALF, -bevel], [-HALF + bevel * 0.3, -bevel * 0.25],
    [-HALF + bevel, 0], [0, 0], [HALF - bevel, 0],
    [HALF - bevel * 0.3, -bevel * 0.25], [HALF, -bevel], [HALF, -0.013],
  ];
  const n = halfAngle > 0.1 ? 16 : 4;
  const width = R * halfAngle;
  const ends = [[-width, -0.013], [-width, -bevel], [-width + 0.3 * bevel, -0.25 * bevel]];
  const rows = ends.concat(Array.from({ length: n + 1 }, (_, i) =>
    [(2 * i / n - 1) * (width - bevel), 0]), ends.map(([x, z]) => [-x, z]).reverse());
  for (let j = 0; j < profile.length; j++) {
    const [dy, dz] = profile[j];
    for (let i = 0; i < rows.length; i++) {
      const [x, z] = rows[i];
      const a = x / R;
      const crown = -0.00085 * ((dy / HALF) ** 2 + 0.5 * (x / width) ** 4);
      vertices.push((R + dy) * Math.sin(a), (R + dy) * Math.cos(a), Math.min(dz, z, crown));
      const shade = dz < 0 || z < 0 ? 0.15 : j === 4 ? 0.56 : 0.4;
      colors.push(shade, shade * 0.78, shade * 0.68);
      uvs.push(0.5 + x / (2 * width), 0.5 + dy / (2 * HALF));
      if (i && j) {
        const k = j * rows.length + i, p = k - rows.length;
        indices.push(p - 1, p, k, p - 1, k, k - 1);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}

// A meridian revolved from the outside towards the centre, with baked LED spill
// and contact shading. No bloom pass or additional point lights on mobile.
function profileRing(profile: [number, number, number][]) {
  const geo = new THREE.LatheGeometry(profile.map(([r, z]) => new THREE.Vector2(r, z)), 128);
  const colors: number[] = [];
  for (let i = 0; i <= 128; i++) {
    const spot = Math.pow(Math.sin(i * TAU / 128 * 4), 12);
    for (const [r, , hex] of profile) {
      const color = new THREE.Color(hex);
      if (r > 0.344 && r < 0.37) color.lerp(new THREE.Color(0xadffff), spot * 0.83);
      colors.push(color.r, color.g, color.b);
    }
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geo.rotateX(Math.PI / 2);
}

function drum(parts: Parts, m: Finish) {
  const outer = R + HALF, inner = R - HALF;
  const halo = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
  const lip = new THREE.MeshPhysicalMaterial({
    vertexColors: true, clearcoat: 0.85, roughness: 0.21, metalness: 0.12,
  });
  parts.add(halo, profileRing([
    [0.406, FACE_Z + 0.0003, 0xdce2f6], [0.395, -0.0265, 0xe1eaff],
    [CABINET.BEZEL_RADIUS, -0.029, 0xf4fdff], [0.381, -0.032, 0xffffff],
    [0.375, -0.036, 0xb6ecff], [0.369, -0.041, 0x88b6ea],
    [0.354, -0.046, 0x7386aa], [0.346, -0.046, 0x4c5066],
    [0.346, -0.014, 0x93a9ca], [outer, -0.009, 0x726b72],
  ]));
  parts.add(lip, profileRing([
    [outer + 0.005, -0.02, 0x655c55], [outer + 0.005, -0.006, 0xaba097],
    [outer + 0.003, -0.002, 0xeae4dc], [outer, -0.002, 0x958477],
    [outer, -0.015, 0x342c29], [inner, -0.015, 0x57463f],
    [inner, -0.0012, 0x302e35], [inner - 0.0007, -0.0002, 0xe4e6ec],
    [CABINET.SCREEN_RADIUS, -0.0002, 0x19161d], [CABINET.SCREEN_RADIUS - 0.002, -0.001, 0x0b0c12],
  ]));
  const divider = keyBlank(Math.PI / 8 - CAP_ANGLE - 0.003, 0.0016);
  const screw = new THREE.CircleGeometry(0.0048, 12);
  const socket = new THREE.CircleGeometry(0.0022, 6);
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4;
    parts.add(m.acrylic, divider.clone().rotateZ(-a), 0, 0, -0.002);
    for (const side of [-1, 1]) {
      const x = R * Math.sin(a + side * 0.039), y = R * Math.cos(a + side * 0.039);
      parts.add(m.rubber, screw.clone(), x, y, -0.0018);
      parts.add(m.steel, screw.clone().scale(0.81, 0.81, 1), x, y, -0.0015);
      parts.add(m.black, socket.clone(), x, y, -0.0012);
    }
    if (i % 2) {
      parts.add(m.pearl, new RoundedBoxGeometry(0.019, 0.058, 0.014, 1, 0.006)
        .translate(0, 0.415, -0.028).rotateZ(-a));
    }
  }
  return halo;
}

function keyMaterial(m: Finish) {
  const diffusion = texture(256, 96, c => {
    const g = c.createRadialGradient(128, 4, 2, 128, 4, 132);
    g.addColorStop(0, '#ffffff');
    g.addColorStop(0.24, '#ebfbff');
    g.addColorStop(0.63, '#b9c8e4');
    g.addColorStop(1, '#535d7d');
    tile(c, 0, 0, 256, 96, 0, g);
    c.strokeStyle = '#fff9';
    c.lineWidth = 3;
    c.beginPath();
    c.roundRect(7, 6, 242, 84, 12);
    c.stroke();
    c.strokeStyle = '#fff8';
    c.beginPath();
    c.moveTo(38, 17);
    c.quadraticCurveTo(70, 10, 109, 17);
    c.stroke();
  });
  // Alpha over a recessed opaque reflector avoids the transmission render pass.
  const material = m.acrylic.clone();
  material.setValues({
    transparent: true, opacity: 0.89, emissiveMap: diffusion,
    emissive: 0xffe5cb, emissiveIntensity: 0.052, toneMapped: false,
  });
  return material;
}

function relief(parts: Parts, m: Finish) {
  const d = new THREE.Shape();
  d.moveTo(-0.21, -0.067);
  d.lineTo(-0.21, 0.067);
  d.lineTo(-0.092, 0.067);
  d.bezierCurveTo(0.019, 0.067, 0.019, -0.067, -0.092, -0.067);
  d.closePath();
  const starHole = new THREE.Path();
  for (let i = 0; i < 10; i++) {
    const a = i * Math.PI / 5, radius = i % 2 ? 0.025 : 0.049;
    const x = -0.122 + radius * Math.sin(a), y = radius * Math.cos(a);
    if (i === 0) starHole.moveTo(x, y);
    else starHole.lineTo(x, y);
  }
  starHole.closePath();
  d.holes.push(starHole);
  const x = new THREE.Shape();
  x.moveTo(0.011, 0.067);
  for (const [px, py] of [[0.086, 0.067], [0.11, 0.034], [0.134, 0.067], [0.208, 0.067],
    [0.16, 0], [0.212, -0.067], [0.133, -0.067], [0.11, -0.034], [0.087, -0.067],
    [0.008, -0.067], [0.06, 0]]) x.lineTo(px, py);
  x.closePath();
  const inset = m.pearl.clone();
  inset.color.setHex(0xdadce4);
  for (const s of [d, x]) {
    parts.add(inset, mould(s, 0.013, 0.005, 10).rotateZ(0.21), 0.095, -0.608, FACE_Z + 0.009);
  }
  const icon = texture(128, 128, c => {
    tile(c, 0, 0, 128, 128, 0, '#181a23');
    c.strokeStyle = '#fff';
    c.lineWidth = 7;
    c.beginPath();
    c.arc(64, 70, 43, Math.PI, TAU);
    c.stroke();
    for (const x of [16, 94]) tile(c, x, 62, 18, 36, 7, '#fff');
  });
  parts.block(m.rubber, 0.064, 0.077, 0.05, 0.015, 0, -0.38, -0.003);
  parts.plate(lit(icon), 0.031, 0.031, 0.006, 0, -0.371, -0.0026);
  parts.add(m.steel, new THREE.RingGeometry(0.00175, 0.0045, 20), 0, -0.396, -0.002);
  parts.add(m.black, new THREE.CircleGeometry(0.00175, 20), 0, -0.396, -0.002);
}

function fascia() {
  return texture(1536, 672, c => {
    c.fillStyle = gradient(c, 1450, 485, ['#ec3064', '#ff77ab', '#4d83f9', '#40e2fb', '#fff4dc', '#f771ae']);
    c.fillRect(0, 0, 1536, 672);
    c.save();
    c.translate(0, 560);
    c.rotate(-0.58);
    rainbow.forEach((s, i) => tile(c, -480, i * 42, 2000, 44, 0, s));
    c.restore();
    for (let i = 0; i < 30; i++) {
      const x = i * 739 % 1536, y = i * 257 % 672;
      star(c, x, y, 17 + i % 23, '#fff');
      star(c, x, y, 12 + i % 23, rainbow[i % 8]);
    }
    tile(c, 206, 20, 1124, 632, 64, '#faf6ff');
    tile(c, 215, 25, 1106, 622, 58, '#392d55');
    tile(c, 223, 30, 1090, 612, 53, '#d4a0bd');
    tile(c, 232, 37, 1072, 598, 48, '#131021');
    label(c, 'sub-monitor', 346, 660, 15, '#fff', '#383159', 3);
    label(c, '2 SEAT CABINET', 1414, 535, 17, '#fff', '#35314e', 4);
    for (const x of [32, 1504, 554, 982]) {
      const y = x < 50 || x > 1490 ? 84 : 655;
      tile(c, x - 9, y - 9, 18, 18, 9, '#544b51');
      tile(c, x - 6, y - 6, 12, 12, 6, '#e8ebf4');
      tile(c, x - 3, y - 3, 6, 6, 3, '#443949');
    }
  });
}

function speaker() {
  return texture(1536, 192, c => {
    tile(c, 0, 0, 1536, 192, 0, gradient(c, 0, 192, ['#050511', '#262435', '#0d0a12']));
    for (const x of [218, 1318]) {
      const cone = c.createRadialGradient(x, 96, 5, x, 96, 94);
      ['#16151d', '#383241', '#0b0b13', '#282637', '#080811'].forEach((s, i) => cone.addColorStop(i / 4, s));
      tile(c, x - 96, 0, 192, 192, 96, cone);
    }
    for (let row = 0; row < 32; row++) {
      for (let x = 4 + row % 2 * 4; x < 1536; x += 8) {
        c.beginPath();
        c.arc(x, row * 6 + 3, 2.65, 0, TAU);
        c.fillStyle = '#030309';
        c.fill();
      }
    }
    label(c, 'DOUBLE  2.1CH', 768, 88, 23, '#c6c5d3');
    label(c, 'S O U N D   S Y S T E M', 768, 111, 12, '#9b96a5');
  });
}

function station(m: Finish) {
  const parts = new Parts();
  // The front moulding has a real aperture. The return of the white rim meets
  // the outer edge of the swept LED reflector just below the face.
  const face = rounded(0.844, 1.504, 0.041);
  const aperture = new THREE.Path();
  for (let i = 0; i < 128; i++) {
    const a = i * TAU / 128;
    const x = Math.sin(a) * 0.418, y = 0.418 * Math.cos(a) + 0.33;
    if (!i) aperture.moveTo(x, y);
    else aperture.lineTo(x, y);
  }
  aperture.closePath();
  face.holes.push(aperture);
  parts.add(m.pearl, mould(face, 0.069, 0.014, 6), 0, -0.33, FACE_Z);
  const halo = drum(parts, m);
  relief(parts, m);

  // Screen behind two concentric radiused reveals. Neither plate spans the opening.
  const bezel = rounded(0.858, 0.377, 0.032);
  bezel.holes.push(rounded(0.585, 0.33, 0.022));
  parts.add(m.pearl, mould(bezel, 0.097, 0.006, 5), 0, MONITOR_Y, -0.012);
  parts.add(lit(fascia()), printed(bezel, 0.858, 0.377), 0, MONITOR_Y, -0.0115);
  parts.block(m.black, 0.636, 0.365, 0.06, 0.018, 0, MONITOR_Y, -0.039);
  parts.block(m.rubber, 0.868, 0.136, 0.121, 0.02, 0, 0.85, -0.042);
  parts.plate(lit(speaker()), 0.835, 0.105, 0.022, 0, 0.85, -0.0414);

  const group = parts.build();
  // Separate casting for shadow depth. Only the large housings cast shadows.
  const housing = new THREE.Mesh(new RoundedBoxGeometry(0.867, 1.992, 0.605, 3, 0.048), m.pearl);
  housing.position.set(0, -0.092, -0.375);
  housing.castShadow = housing.receiveShadow = true;
  group.add(housing);
  return { group, halo };
}

function columnPrint() {
  return texture(192, 2048, c => {
    tile(c, 0, 0, 192, 2048, 0, gradient(c, 192, 0,
      ['#81818c', '#d2d1d8', '#f0f0f0', '#c3c0c0', '#acacb3', '#e2dfe0', '#848489']));
    for (let i = 0; i < 2048; i++) {
      c.fillStyle = i * 47 % 13 < 6 ? '#fff1' : '#2529380b';
      c.fillRect(0, i, 192, 1);
    }
    for (const y of [194, 754, 1358, 1865]) {
      tile(c, 0, y, 192, 3, 0, '#53505b');
      tile(c, 0, y + 3, 192, 2, 0, '#fffc');
    }
    for (const y of [216, 712, 782, 1077, 1324, 1400, 1829]) {
      for (const x of [22, 170]) {
        tile(c, x - 6, y - 5, 13, 13, 7, '#fff9');
        tile(c, x - 6, y - 6, 12, 12, 6, '#474246');
        tile(c, x - 4, y - 4, 8, 8, 4, '#aaa6a4');
        tile(c, x - 2, y - 2, 4, 4, 2, '#232028');
      }
    }
    tile(c, 42, 211, 108, 21, 10, '#132858');
    label(c, '玩家摄像头', 96, 222, 14, '#fff');
    label(c, 'PLAYER CAMERA', 96, 248, 10, '#484654');
    label(c, 'WAHLAP 华立科技', 96, 654, 17, '#1e1c27');
    label(c, 'SEGA', 96, 710, 36, '#1453ab', '#fff', 4);
    for (const [x, color, name] of [[56, '#2059c4', '1P'], [136, '#db263c', '2P']] as const) {
      label(c, name, x, 888, 24, color, '#fff', 4);
    }
    for (const y of [927, 995]) {
      tile(c, 25, y, 142, 53, 2, '#33303c');
      tile(c, 27, y + 2, 138, 49, 0, '#fff');
      tile(c, 27, y + 2, 138, 15, 0, '#ffd744');
      label(c, '⚠  注 意', 96, y + 10, 12, '#191624');
      label(c, '游戏时请注意周围安全', 96, y + 28, 11, '#262631');
      label(c, '请勿用力敲击屏幕', 96, y + 42, 10, '#262631');
    }
    tile(c, 48, 1084, 96, 234, 44, '#64616b');
    label(c, '扫码登录', 96, 1114, 15, '#fff');
    tile(c, 59, 1135, 74, 70, 4, '#27212d');
    tile(c, 64, 1140, 64, 60, 3, '#080715');
    label(c, 'Aime', 96, 1223, 18, '#fff');
    tile(c, 21, 1416, 150, 380, 3, '#44434b');
    tile(c, 24, 1419, 144, 374, 2, '#b9b9bc');
    label(c, 'COIN', 96, 1533, 15, '#383743');
  });
}

function pillar(m: Finish) {
  const p = new Parts();
  p.block(m.steel, 0.148, 1.988, 0.646, 0.013, 0, -0.091, -0.016);
  p.plate(lit(columnPrint()), 0.132, 1.84, 0.008, 0, -0.15, -0.0155);
  const yAt = (pixel: number) => 0.77 - pixel * 1.84 / 2048;
  const cameraY = yAt(104);
  p.block(m.pearl, 0.126, 0.122, 0.055, 0.02, 0, cameraY, -0.004);
  p.add(m.steel, new THREE.CircleGeometry(0.043, 40), 0, cameraY, -0.0035);
  p.add(m.black, new THREE.CircleGeometry(0.034, 40), 0, cameraY, -0.003);
  p.add(m.rubber, new THREE.RingGeometry(0.017, 0.022, 32), 0, cameraY, -0.0025);
  p.add(m.cyan, new THREE.CircleGeometry(0.003, 12), -0.008, cameraY + 0.01, -0.002);
  const selector = new THREE.Shape();
  selector.moveTo(-0.016, 0);
  selector.lineTo(0.011, 0.017);
  selector.lineTo(0.011, -0.017);
  selector.closePath();
  for (const side of [-1, 1]) {
    const rot = side < 0 ? 0 : Math.PI;
    const led = new THREE.MeshBasicMaterial({ color: side < 0 ? 0x227aff : 0xff3047, toneMapped: false });
    p.add(m.black, mould(selector, 0.014, 0.005).rotateZ(rot), 0.028 * side, yAt(829), -0.006);
    p.add(led, mould(selector, 0.006, 0.001).rotateZ(rot), 0.028 * side, yAt(829), -0.003);
  }
  const padY = yAt(1283);
  p.block(m.cyan, 0.093, 0.076, 0.024, 0.011, 0, padY, -0.006);
  p.block(m.black, 0.085, 0.069, 0.026, 0.011, 0, padY, -0.003);
  const qr = texture(128, 128, c => {
    tile(c, 0, 0, 128, 128, 0, '#c8faff');
    for (let i = 0; i < 361; i++) {
      if (Math.sin(i * 57.9 + i * i) > 0) c.fillStyle = '#141542';
      else continue;
      c.fillRect(7 + i % 19 * 6, 7 + Math.floor(i / 19) * 6, 6, 6);
    }
    for (const [x, y] of [[7, 7], [85, 7], [7, 85]]) {
      tile(c, x, y, 36, 36, 0, '#141542');
      tile(c, x + 6, y + 6, 24, 24, 0, '#fff');
      tile(c, x + 12, y + 12, 12, 12, 0, '#141542');
    }
  });
  p.plate(lit(qr), 0.047, 0.047, 0.002, 0, padY, -0.002);
  p.add(m.black, new THREE.CircleGeometry(0.012, 24), 0, yAt(1469), -0.014);
  p.add(m.steel, new THREE.CircleGeometry(0.008, 24), 0, yAt(1469), -0.013);
  p.block(m.steel, 0.066, 0.129, 0.022, 0.006, 0, yAt(1630), -0.007);
  p.add(m.rubber, new THREE.CircleGeometry(0.021, 24), 0, yAt(1594), -0.006);
  p.add(m.steel, new THREE.CircleGeometry(0.018, 24), 0, yAt(1594), -0.005);
  p.block(m.black, 0.004, 0.029, 0.006, 0.001, 0, yAt(1594), -0.004);
  p.block(m.rubber, 0.028, 0.034, 0.01, 0.003, 0, yAt(1660), -0.005);
  p.block(m.steel, 0.015, 0.037, 0.016, 0.003, 0, yAt(1666), -0.001);
  const group = p.build();
  group.position.x = PITCH / 2;
  group.name = 'Player console';
  return group;
}

function canopy(m: Finish) {
  const parts = new Parts();
  // A continuous rolled diffuser across the twin speaker bar. Wrap the gradient
  // around the lip too so the side view shows the same wash as the front.
  const diffuser = new RoundedBoxGeometry(1.986, 0.148, 0.41, 4, 0.069);
  const pos = diffuser.attributes.position;
  const colors: number[] = [];
  const pink = new THREE.Color(0xff328e), cyan = new THREE.Color(0x37edff);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const color = pink.clone().lerp(cyan, (x + 1) / 2);
    color.lerp(new THREE.Color(0xfff6ff), Math.exp(-((y - 0.036) ** 2) / 0.00065) * 0.79);
    color.multiplyScalar(0.86 + y * 3.5);
    colors.push(color.r, color.g, color.b);
    pos.setXYZ(i, x, y - x * x * 0.024, z - x * x * 0.035);
  }
  diffuser.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  const glow = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false, transparent: true, opacity: 0.95 });
  parts.add(glow, diffuser, PITCH / 2, 0.974, -0.214);
  parts.block(m.rubber, 1.916, 0.093, 0.305, 0.025, PITCH / 2, 0.874, -0.062);
  const sign = lit(texture(768, 384, c => emblem(c, 384, 165, 1.39)));
  sign.alphaTest = 0.45;
  parts.plate(sign, 0.366, 0.183, 0.015, PITCH / 2, 0.854, -0.002);
  return parts.build();
}

function foundation(m: Finish) {
  const parts = new Parts();
  parts.block(m.rubber, 1.844, 0.119, 0.69, 0.023, PITCH / 2, 0.0595, 0.031);
  parts.block(m.steel, 1.868, 0.036, 0.699, 0.012, PITCH / 2, 0.11, 0.046);
  const tread = texture(512, 384, c => {
    tile(c, 0, 0, 512, 384, 0, '#171921');
    tile(c, 6, 6, 500, 372, 18, '#303441');
    tile(c, 9, 9, 494, 366, 16, '#13151d');
    for (let row = 0; row < 29; row++) {
      for (let x = 21 + row % 2 * 6; x < 495; x += 12) {
        tile(c, x, 22 + row * 12, 7, 7, 4, '#282b33');
        tile(c, x, 23 + row * 12, 7, 7, 4, '#1e2028');
      }
    }
  });
  const mat = new THREE.MeshStandardMaterial({ map: tread, roughness: 0.94 });
  for (const x of [0, PITCH]) {
    parts.block(m.rubber, 0.872, 0.009, 0.654, 0.004, x, 0.0045, 0.713);
    parts.add(mat, printed(rounded(0.864, 0.646, 0.031), 0.864, 0.646).rotateX(-Math.PI / 2),
      x, 0.0095, 0.386);
  }
  return parts.build();
}

export function buildMaimaiCabinet(
  mainCanvas: HTMLCanvasElement,
  topCanvas: HTMLCanvasElement
): CabinetRig {
  const root = new THREE.Group();
  const m = finish();
  const screenTexture = display(mainCanvas);
  const topTexture = display(topCanvas);
  const drumGroup = new THREE.Group();
  drumGroup.name = '1P';
  drumGroup.position.set(CABINET.SCREEN_CENTER.x, CABINET.SCREEN_CENTER.y, CABINET.SCREEN_CENTER.z);
  drumGroup.rotation.x = -CABINET.PANEL_TILT_RAD;
  root.add(drumGroup, foundation(m));

  const companion = new THREE.Group();
  companion.name = '2P';
  companion.position.x = PITCH;
  const { group, halo } = station(m);
  drumGroup.add(group, companion, pillar(m), canopy(m));
  companion.add(group.clone());

  const glass = new THREE.CircleGeometry(CABINET.SCREEN_RADIUS, 128);
  const monitor = printed(rounded(0.56, 0.315, 0.015), 0.56, 0.315);
  function screens(side: THREE.Group, main: THREE.Texture, top: THREE.Texture) {
    const screen = new THREE.Mesh(glass, lit(main));
    screen.position.z = 0.0005;
    const sub = new THREE.Mesh(monitor, lit(top));
    sub.position.set(0, MONITOR_Y, -0.038);
    side.add(screen, sub);
  }
  screens(drumGroup, screenTexture, topTexture);
  screens(companion, attract(false), attract(true));

  const cap = keyBlank(CAP_ANGLE, 0.0033);
  const idle = keyMaterial(m);
  const buttons: THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial>[] = [];
  const fixedKeys = new Parts();
  for (let b = 0; b < 8; b++) {
    const key = new THREE.Mesh(cap, idle.clone());
    key.name = 'Button ' + b;
    key.rotation.z = -buttonAngleRad(b);
    buttons.push(key);
    drumGroup.add(key);
    fixedKeys.add(idle, cap.clone().rotateZ(key.rotation.z));
  }
  companion.add(fixedKeys.build());

  const leds = [0x1246ff, 0x00dfff, 0xff178c, 0xfffaff];
  function updateVisuals(hw: HardwareState, now: number, bpm: number): void {
    // Only the main screen is redrawn every frame; the top screen texture is flagged by its redraw caller.
    screenTexture.needsUpdate = true;
    const pulse = (1 + Math.cos(TAU * now * bpm / 60)) * 0.5;
    halo.color.setRGB(0.91 + 0.09 * pulse, 0.96 + 0.04 * pulse, 1);
    for (let b = 0; b < 8; b++) {
      const key = buttons[b];
      key.position.z = -hw.buttonDepth[b] * CABINET.BUTTON_MAX_TRAVEL;
      key.material.color.setHex(hw.buttons[b] ? 0x433d3b : 0xaba097);
      key.material.emissive.setHex(hw.buttons[b] ? leds[b % leds.length] : 0xffe5cb);
      key.material.emissiveIntensity = hw.buttons[b] ? 1.85 : 0.032 + 0.024 * pulse;
    }
  }

  return { root, screenTexture, topTexture, updateVisuals };
}
