// The awards: little vinyl figures on trophy bases, modelled in code with three.js.
// Each one stands on y = 0 and faces +z, about 2.2 units tall. The base says how hard it was:
// wood (easy), stone (tricky) or black lacquer (brutal).
import {
  CanvasTexture, CapsuleGeometry, CatmullRomCurve3, Color, CylinderGeometry, DirectionalLight, DoubleSide,
  Group, LatheGeometry, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry,
  PMREMGenerator, RoomEnvironment, RoundedBoxGeometry, Scene, SphereGeometry, SRGBColorSpace, TorusGeometry,
  TubeGeometry, Vector2, Vector3,
} from './vendor/three.js';
import { loop, makeRenderer } from './scene.js';

// ---------- materials ----------

const vinyl = (color, o = {}) => new MeshPhysicalMaterial({ color, roughness: 0.5, clearcoat: 0.25, clearcoatRoughness: 0.45, ...o });
const gloss = (color, o = {}) => new MeshPhysicalMaterial({ color, roughness: 0.15, clearcoat: 1, clearcoatRoughness: 0.08, ...o });
const metal = (color, o = {}) => new MeshStandardMaterial({ color, metalness: 1, roughness: 0.24, ...o });
const INK = 0x1d1a1c;
const GOLD = 0xe2a93b;
const ink = () => gloss(INK);
const sweat = () => gloss(0x58b9ee, { roughness: 0.05, emissive: 0x0b4a78, emissiveIntensity: 0.35 });

// ---------- shapes ----------

function put(parent, geometry, material, [x, y, z] = [0, 0, 0], { rot = [0, 0, 0], scale = [1, 1, 1] } = {}) {
  const m = new Mesh(geometry, material);
  m.position.set(x, y, z);
  m.rotation.set(...rot);
  m.scale.set(...(typeof scale === 'number' ? [scale, scale, scale] : scale));
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
  return m;
}
/** Small balls get fewer faces: some figures have over a hundred of them. */
const ball = (parent, r, material, pos, opts) => {
  const n = r < 0.06 ? 12 : r < 0.2 ? 24 : 40;
  return put(parent, new SphereGeometry(r, n, Math.round(n * 0.7)), material, pos, opts);
};
const box = (parent, [w, h, d], r, material, pos, opts) => put(parent, new RoundedBoxGeometry(w, h, d, 5, r), material, pos, opts);
const drum = (parent, rt, rb, h, material, pos, opts) => put(parent, new CylinderGeometry(rt, rb, h, 56), material, pos, opts);
const ring = (parent, r, tube, material, pos, opts) => put(parent, new TorusGeometry(r, tube, 20, 64), material, pos, opts);

/** A solid of revolution from [radius, height] points, smoothed. */
function lathe(parent, points, material, pos, opts = {}) {
  let pts = points.map(([r, y]) => new Vector2(r, y));
  if (opts.smooth !== false) {
    pts = new CatmullRomCurve3(points.map(([r, y]) => new Vector3(r, y, 0)), false, 'catmullrom', 0.4)
      .getPoints(points.length * 8).map((p) => new Vector2(Math.max(0, p.x), p.y));
  }
  return put(parent, new LatheGeometry(pts, 64), material, pos, opts);
}

/** A round-ended tube through some points: arms, legs, tails, smiles. */
function limb(parent, points, r, material) {
  const curve = new CatmullRomCurve3(points.map((p) => new Vector3(...p)));
  put(parent, new TubeGeometry(curve, 36, r, 14), material);
  ball(parent, r, material, points[0]);
  ball(parent, r, material, points.at(-1));
}

function drop(parent, size, pos, tilt = 0) {
  return lathe(parent, [[0, -0.5], [0.3, -0.42], [0.42, -0.15], [0.32, 0.18], [0.12, 0.52], [0, 0.78]], sweat(), pos,
    { scale: size, rot: [0, 0, tilt] });
}

function group(parent, pos = [0, 0, 0], rot = [0, 0, 0], scale = 1) {
  const g = new Group();
  g.position.set(...pos);
  g.rotation.set(...rot);
  g.scale.setScalar(scale);
  parent.add(g);
  return g;
}

/** Text or a pattern drawn on a small canvas. */
function painted(w, h, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext('2d'), w, h);
  const t = new CanvasTexture(canvas);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

const FONT = '"Avenir Next Condensed", "Arial Narrow", "Roboto Condensed", "Noto Sans", sans-serif';

function lettering(lines, { w = 256, h = 256, fg = '#1d1a1c', bg = '#fff', size = 100, weight = 800 } = {}) {
  return painted(w, h, (c) => {
    c.fillStyle = bg;
    c.fillRect(0, 0, w, h);
    c.fillStyle = fg;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    lines.forEach((line, i) => {
      let s = size;
      do c.font = `${weight} ${s}px ${FONT}`; while (c.measureText(line).width > w * 0.88 && (s -= 2) > 8);
      c.fillText(line, w / 2, h / 2 + (i - (lines.length - 1) / 2) * size * 1.1);
    });
  });
}

/**
 * Eyes and a mouth on the front of something round. `bend` is the radius of the surface there,
 * so the mouth and eyes wrap around it.
 */
function face(parent, { y, z, gap = 0.2, r = 0.065, bend = 0.6, mood = 'smile', cheeks = 0xf08b7d, mouthY = 0.15, mouthW = 0.11, look = [0, 0] }) {
  const at = (x) => z - (bend - Math.sqrt(Math.max(0.01, bend * bend - x * x)));
  const dark = ink();
  const white = gloss(0xffffff);
  const line = (pts, t = 0.018) => limb(parent, pts.map(([x, py]) => [x, py, at(x) + 0.008]), t, dark);
  for (const s of [-1, 1]) {
    const x = s * gap;
    if (mood === 'asleep') {
      line([[x - r, y + 0.01], [x, y - r * 0.7], [x + r, y + 0.01]]);
    } else if (mood === 'strain') {
      line([[x - s * -r, y + r * 0.8], [x - s * r * 0.7, y], [x - s * -r, y - r * 0.8]]);
    } else {
      ball(parent, r, dark, [x, y, at(x)], { scale: [0.88, 1.15, 0.5], rot: [0, x / bend, 0] });
      ball(parent, r * 0.3, white, [x + r * (0.28 + look[0]), y + r * (0.45 + look[1]), at(x) + r * 0.47]);
      if (mood === 'smug' || mood === 'lazy') { // heavy eyelids
        ball(parent, r * 1.12, parent.userData.lid ?? vinyl(0xffffff), [x, y + r * 0.62, at(x) + 0.004],
          { scale: [1.05, 0.72, 0.62], rot: [0, x / bend, s * (mood === 'smug' ? -0.16 : 0.1)] });
      }
      if (mood === 'worry') line([[x - s * 0.06, y + r * 2.2], [x + s * 0.06, y + r * 1.7]], 0.016);
    }
    if (cheeks) ball(parent, r * 0.9, vinyl(cheeks, { roughness: 0.8, clearcoat: 0 }), [x + s * r * 1.5, y - r * 1.75, at(x + s * r * 1.5) - 0.006], { scale: [1.15, 0.7, 0.3], rot: [0, x / bend, 0] });
  }
  const m = y - mouthY;
  const w = mouthW;
  if (mood === 'grin') {
    ball(parent, w, vinyl(0x7a2430), [0, m, at(0) - 0.01], { scale: [1, 0.8, 0.3] });
    ball(parent, w * 0.6, vinyl(0xf27f86), [0, m - w * 0.36, at(0) + 0.012], { scale: [1, 0.5, 0.3] });
  } else if (mood === 'pant') {
    ball(parent, w * 0.62, vinyl(0x5a1c26), [0, m, at(0)], { scale: [1, 1.2, 0.4] });
  } else if (mood === 'strain' || mood === 'worry') {
    line([[-w, m - 0.01], [-w * 0.5, m + 0.025], [0, m - 0.015], [w * 0.5, m + 0.025], [w, m - 0.01]]);
  } else if (mood === 'smug') {
    line([[-w * 0.8, m], [0, m - 0.02], [w, m + 0.05]]);
  } else if (mood === 'lazy') {
    line([[-w * 0.7, m], [w * 0.7, m + 0.006]]);
  } else {
    line([[-w, m + 0.025], [-w * 0.5, m - 0.025], [0, m - 0.042], [w * 0.5, m - 0.025], [w, m + 0.025]]);
  }
}

// ---------- characters ----------

/** The bamboo: a chubby length of stalk with a face on its middle joint. */
function bamboo(parent, { mood = 'pant', shades = false } = {}) {
  const skin = vinyl(0x8dbb4a);
  const seam = vinyl(0xc3d884);
  const leaf = vinyl(0x4d8a39, { side: DoubleSide });
  const joint = (y, h) => lathe(parent, [[0, 0], [0.5, 0], [0.57, 0.03], [0.545, 0.12], [0.535, h / 2], [0.545, h - 0.12], [0.57, h - 0.03], [0.5, h], [0, h]], skin, [0, y, 0]);
  joint(0.28, 0.45);
  joint(0.76, 0.86);
  joint(1.65, 0.3);
  for (const y of [0.745, 1.635]) ring(parent, 0.535, 0.035, seam, [0, y, 0], { rot: [Math.PI / 2, 0, 0] });
  // the cut end: a pale rim and a hollow
  drum(parent, 0.5, 0.5, 0.03, vinyl(0xe9edc0), [0, 1.955, 0]);
  drum(parent, 0.37, 0.37, 0.02, vinyl(0x6f9138), [0, 1.968, 0]);
  // one twig, off to the side, with two leaves
  limb(parent, [[0.3, 1.9, -0.1], [0.4, 2.12, -0.08], [0.56, 2.26, -0.04]], 0.032, vinyl(0x6a9a3c));
  for (const [pos, rot, s] of [[[0.78, 2.3, 0], [0.3, 0.1, -1.25], 1], [[0.5, 2.46, -0.03], [0.1, 0.3, 0.1], 0.85]]) {
    ball(parent, 0.25, leaf, pos, { rot, scale: [0.42 * s, 1.15 * s, 0.13] });
  }
  if (shades) {
    const dark = gloss(0x16151a);
    for (const s of [-1, 1]) ball(parent, 0.17, dark, [s * 0.2, 1.3, 0.48], { scale: [1.05, 0.82, 0.4], rot: [0, s * 0.35, 0] });
    limb(parent, [[-0.08, 1.34, 0.56], [0, 1.36, 0.575], [0.08, 1.34, 0.56]], 0.022, dark);
    for (const s of [-1, 1]) limb(parent, [[s * 0.34, 1.34, 0.44], [s * 0.5, 1.35, 0.27], [s * 0.56, 1.34, 0.06]], 0.022, dark);
    face(parent, { y: 1.28, z: 0.535, gap: 0.2, r: 0.01, bend: 0.54, mood: 'smile', cheeks: null, mouthY: 0.25 });
  } else {
    face(parent, { y: 1.26, z: 0.535, gap: 0.19, r: 0.085, bend: 0.54, mood, mouthY: 0.2, mouthW: 0.13 });
  }
  return { skin, seam };
}

/** A towelling headband with a knot at the side. */
function headband(parent, r, y, color, stripe, squash = 1) {
  const cloth = vinyl(color, { roughness: 0.95, clearcoat: 0 });
  ring(parent, r, 0.075, cloth, [0, y, 0], { rot: [Math.PI / 2, 0, 0], scale: [1, squash, 1.25] });
  if (stripe) ring(parent, r + 0.062, 0.02, vinyl(stripe, { roughness: 0.9, clearcoat: 0 }), [0, y, 0], { rot: [Math.PI / 2, 0, 0], scale: [1, squash, 1.6] });
}

function sneaker(parent, pos, rot, color = 0xe5533d, scale = 1) {
  const g = group(parent, pos, rot, scale);
  box(g, [0.25, 0.08, 0.5], 0.04, vinyl(0xf6f1e6), [0, 0.04, 0.07]);
  ball(g, 0.14, vinyl(color), [0, 0.12, 0.16], { scale: [0.85, 0.75, 1.15] });
  box(g, [0.22, 0.19, 0.26], 0.08, vinyl(color), [0, 0.15, -0.03]);
  for (const z of [0.07, 0.14]) limb(g, [[-0.07, 0.21 - z * 0.12, z + 0.03], [0.07, 0.21 - z * 0.12, z + 0.03]], 0.013, vinyl(0xf6f1e6));
  return g;
}

/** A trophy cup with a face. */
function cup(parent, y, color, mood, tilt = 0, arms = true) {
  const g = group(parent, [0, y, 0], [0, 0, tilt]);
  const mat = metal(color, { roughness: 0.32 });
  lathe(g, [[0, 0], [0.25, 0], [0.27, 0.04], [0.12, 0.09], [0.08, 0.15], [0.16, 0.21], [0.36, 0.34], [0.46, 0.53], [0.5, 0.75], [0.53, 0.79], [0.5, 0.81], [0.45, 0.76], [0, 0.7]], mat);
  if (arms) for (const s of [-1, 1]) limb(g, [[s * 0.44, 0.7, 0], [s * 0.68, 0.72, 0], [s * 0.67, 0.5, 0], [s * 0.38, 0.38, 0]], 0.042, mat);
  face(g, { y: 0.63, z: 0.478, gap: 0.16, r: 0.052, bend: 0.48, mood, cheeks: null, mouthY: 0.13, mouthW: 0.08 });
  return g;
}

// ---------- the awards ----------

const models = {
  'first-sweat'(g) {
    const { skin } = bamboo(g, { mood: 'pant' });
    headband(g, 0.555, 1.53, 0xf4efe3, 0xd9472f);
    limb(g, [[-0.5, 1.0, 0.1], [-0.72, 0.82, 0.16], [-0.62, 0.66, 0.36]], 0.075, skin); // hands on knees, wrecked
    limb(g, [[0.5, 1.0, 0.1], [0.74, 0.84, 0.14], [0.66, 0.64, 0.34]], 0.075, skin);
    for (const s of [-1, 1]) sneaker(g, [s * 0.25, 0, 0.1], [0, s * 0.22, 0], 0xe5533d, 1.25);
    for (const [size, pos, tilt] of [
      [0.2, [-0.36, 1.44, 0.5], 0.05], [0.15, [0.4, 1.36, 0.46], 0], [0.13, [-0.46, 1.0, 0.42], 0], [0.12, [0.17, 0.92, 0.6], 0],
      [0.25, [-0.86, 1.62, 0.1], 0.85], [0.17, [-1.0, 1.22, 0.1], 1.1], [0.23, [0.9, 1.48, 0.1], -0.9], [0.14, [0.82, 1.86, 0.1], -0.6],
    ]) drop(g, size, pos, tilt);
    ball(g, 0.5, sweat(), [0.12, 0, 0.42], { scale: [1.45, 0.05, 0.72] });
    ball(g, 0.16, sweat(), [-0.74, 0, 0.46], { scale: [1.2, 0.1, 0.8] });
  },

  'pool-party'(g) {
    const coral = gloss(0xf0654f, { roughness: 0.3 });
    const cream = gloss(0xfbeed4, { roughness: 0.3 });
    [[0.13, coral], [0.35, cream], [0.57, coral]].forEach(([y, m]) => ring(g, 0.98, 0.14, m, [0, y, 0], { rot: [Math.PI / 2, 0, 0] }));
    drum(g, 0.95, 0.95, 0.5, sweat(), [0, 0.3, 0]);
    for (const [x, z, r] of [[-0.1, 0.1, 0.62], [0.52, 0.42, 0.2]]) ring(g, r, 0.016, gloss(0xc9ecff), [x, 0.552, z], { rot: [Math.PI / 2, 0, 0] });
    const b = group(g, [-0.18, -0.12, -0.12], [-0.3, 0.12, 0.13], 0.92);
    const { skin } = bamboo(b, { shades: true });
    limb(g, [[-0.66, 0.92, 0.06], [-0.92, 0.98, 0.14], [-1.08, 0.74, 0.24]], 0.07, skin); // arm over the edge
    limb(g, [[0.3, 0.92, 0.1], [0.54, 0.98, 0.2], [0.62, 1.16, 0.3]], 0.07, skin);
    // a cold drink
    drum(g, 0.11, 0.08, 0.26, gloss(0xffb02e), [0.64, 1.3, 0.34]);
    limb(g, [[0.66, 1.36, 0.34], [0.71, 1.58, 0.34], [0.8, 1.62, 0.34]], 0.014, vinyl(0xfbeed4));
    // the duck came too
    const d = group(g, [0.5, 0.56, 0.46], [0, -0.35, 0], 0.95);
    const yellow = vinyl(0xffce3a);
    ball(d, 0.17, yellow, [0, 0.07, 0], { scale: [0.95, 0.72, 1.2] });
    ball(d, 0.115, yellow, [0, 0.25, 0.08]);
    ball(d, 0.05, vinyl(0xf0803a), [0, 0.235, 0.2], { scale: [1.1, 0.5, 1] });
    for (const s of [-1, 1]) ball(d, 0.017, ink(), [s * 0.05, 0.285, 0.175]);
  },

  'pace-five'(g) {
    const skin = vinyl(0xc98a5e);
    const kit = vinyl(0xe5432f);
    const shorts = vinyl(0x23304f);
    const b = group(g, [0, 0.12, 0], [0.12, 0.48, 0]);
    // torso, leaning into it
    put(b, new CapsuleGeometry(0.27, 0.3, 12, 32), kit, [0, 0.98, 0], { rot: [0.2, 0, 0] });
    ball(b, 0.285, shorts, [0, 0.74, -0.05], { scale: [1, 0.75, 1] });
    put(b, new PlaneGeometry(0.34, 0.25), vinyl(0xffffff, { map: lettering(['5:00'], { w: 256, h: 190, size: 110 }), roughness: 0.8 }), [0, 1.0, 0.292], { rot: [0.2, 0, 0] });
    // legs: one driving up in front, one pushing off behind
    limb(b, [[0.13, 0.7, 0], [0.15, 0.68, 0.36], [0.15, 0.42, 0.46]], 0.095, skin);
    limb(b, [[-0.13, 0.7, -0.05], [-0.14, 0.4, -0.2], [-0.14, 0.2, -0.46]], 0.095, skin);
    sneaker(b, [0.15, 0.24, 0.48], [-0.25, 0, 0], 0x35b27a, 1.05);
    sneaker(b, [-0.14, 0.02, -0.5], [0.85, 0, 0], 0x35b27a, 1.05);
    // arms
    limb(b, [[-0.28, 1.14, 0.05], [-0.42, 0.96, 0.14], [-0.3, 1.06, 0.4]], 0.072, skin);
    limb(b, [[0.28, 1.14, 0.0], [0.44, 0.95, -0.2], [0.4, 0.78, -0.02]], 0.072, skin);
    // a big head
    const h = group(b, [0, 1.68, 0.14], [0.04, -0.12, 0]);
    ball(h, 0.46, skin, [0, 0, 0], { scale: [1, 0.94, 0.96] });
    for (const s of [-1, 1]) ball(h, 0.1, skin, [s * 0.45, -0.04, 0], { scale: [0.6, 1, 0.8] });
    const hair = vinyl(0x2a1d1a, { roughness: 0.8 });
    ball(h, 0.47, hair, [0, 0.09, -0.06], { scale: [1.01, 0.92, 0.97] });
    for (const [x, y, z, r] of [[-0.25, 0.42, -0.16, 0.17], [0.02, 0.5, -0.18, 0.2], [0.27, 0.4, -0.2, 0.16], [0.1, 0.36, -0.42, 0.2], [-0.16, 0.32, -0.42, 0.19]]) ball(h, r, hair, [x, y, z], { scale: [1, 0.85, 1.3], rot: [-0.5, 0, 0] });
    ball(h, 0.44, skin, [0, -0.06, 0.055], { scale: [0.97, 0.9, 0.96] });
    headband(h, 0.43, 0.2, 0xf4efe3, 0xe5432f, 1);
    face(h, { y: -0.03, z: 0.465, gap: 0.165, r: 0.062, bend: 0.46, mood: 'grin', mouthY: 0.18, mouthW: 0.1, cheeks: 0xd8694f });
    // kicked-up dust
    const dust = vinyl(0xe9dcc3, { roughness: 1, clearcoat: 0 });
    for (const [x, y, z, r] of [[-0.62, 0.1, -0.42, 0.17], [-0.84, 0.12, -0.3, 0.12], [-0.7, 0.27, -0.5, 0.1], [-0.42, 0.07, -0.3, 0.1]]) ball(g, r, dust, [x, y, z]);
  },

  mvp(g) {
    // A gold figure with its arms up, breaking the tape.
    const gold = metal(GOLD);
    for (const s of [-1, 1]) {
      limb(g, [[s * 0.12, 1.0, 0], [s * 0.17, 0.62, 0.03], [s * 0.19, 0.12, -0.02]], 0.085, gold);
      ball(g, 0.12, gold, [s * 0.125, 0.82, 0], { scale: [0.95, 2, 1] });
      ball(g, 0.085, gold, [s * 0.185, 0.42, -0.03], { scale: [1.12, 1.9, 1.15] });
      ball(g, 0.1, gold, [s * 0.2, 0.06, 0.06], { scale: [0.8, 0.6, 1.5] });
      limb(g, [[s * 0.26, 1.58, 0], [s * 0.52, 1.75, 0.02], [s * 0.47, 2.12, 0.04]], 0.068, gold);
      ball(g, 0.09, gold, [s * 0.4, 1.68, 0.01], { scale: [1.4, 1, 1], rot: [0, 0, s * 0.6] });
      ball(g, 0.092, gold, [s * 0.465, 2.17, 0.05]);
      ball(g, 0.15, gold, [s * 0.125, 1.5, 0.08], { scale: [1.05, 0.8, 0.7] });
    }
    lathe(g, [[0, 0.95], [0.2, 0.96], [0.235, 1.04], [0.19, 1.18], [0.24, 1.38], [0.31, 1.54], [0.24, 1.64], [0.1, 1.68], [0, 1.69]], gold, [0, 0, 0], { scale: [1.05, 1, 0.72] });
    drum(g, 0.085, 0.1, 0.16, gold, [0, 1.72, 0]);
    ball(g, 0.2, gold, [0, 1.95, 0.01], { scale: [0.9, 1.12, 0.96] });
    ball(g, 0.196, gold, [0, 2.0, -0.025], { scale: [0.95, 1, 1] });
    // the tape, lettered, trailing off both sides
    const cloth = vinyl(0xd9352b, { side: DoubleSide, roughness: 0.6 });
    const front = vinyl(0xffffff, { side: DoubleSide, roughness: 0.6, map: lettering(['MVP'], { w: 512, h: 150, size: 118, fg: '#fff6e0', bg: '#d9352b' }) });
    put(g, new CylinderGeometry(0.3, 0.3, 0.2, 40, 1, true, -0.95, 1.9), front, [0, 1.34, -0.02]);
    for (const s of [-1, 1]) {
      const strip = put(g, new PlaneGeometry(0.72, 0.2, 24, 1), cloth, [s * 0.58, 1.3, -0.02]);
      const p = strip.geometry.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const t = (p.getX(i) * s + 0.36) / 0.72; // 0 at the chest, 1 at the loose end
        p.setZ(i, 0.17 * (1 - t) + Math.sin(t * 7) * 0.07 * t - t * 0.3);
        p.setY(i, p.getY(i) - t * t * 0.2 + Math.sin(t * 5) * 0.03);
      }
      strip.geometry.computeVertexNormals();
    }
  },

  goat(g) {
    const wool = vinyl(0xf3ebdd, { roughness: 0.85, clearcoat: 0 });
    const horn = vinyl(0x9c7650);
    const hoof = vinyl(0x3b2f2b);
    const b = group(g, [0.05, 0, -0.12], [0, -0.5, 0]);
    ball(b, 0.5, wool, [0, 0.86, -0.22], { scale: [0.95, 0.9, 1.25] });
    for (const [x, z] of [[-0.24, 0.18], [0.24, 0.18], [-0.25, -0.58], [0.25, -0.58]]) {
      put(b, new CapsuleGeometry(0.12, 0.34, 8, 20), wool, [x, 0.36, z]);
      drum(b, 0.115, 0.135, 0.16, hoof, [x, 0.08, z]);
    }
    limb(b, [[0, 1.12, -0.78], [0, 1.3, -0.9], [0, 1.36, -0.82]], 0.09, wool);
    put(b, new CapsuleGeometry(0.26, 0.3, 10, 24), wool, [0, 1.22, 0.2], { rot: [0.35, 0, 0] });
    const h = group(b, [0, 1.66, 0.34], [-0.06, 0.28, 0.05]);
    h.userData.lid = wool;
    ball(h, 0.38, wool, [0, 0, 0], { scale: [0.95, 1, 0.92] });
    ball(h, 0.245, vinyl(0xfaf4ea, { roughness: 0.8, clearcoat: 0 }), [0, -0.15, 0.27], { scale: [1.05, 0.78, 0.9] });
    for (const s of [-1, 1]) {
      ball(h, 0.17, wool, [s * 0.44, 0.0, -0.06], { scale: [1.15, 0.5, 0.42], rot: [0, 0, s * -0.4] });
      ball(h, 0.11, vinyl(0xf0b6a4), [s * 0.45, -0.005, -0.015], { scale: [1.1, 0.42, 0.4], rot: [0, 0, s * -0.4] });
      ball(h, 0.022, ink(), [s * 0.06, -0.06, 0.475]);
      // ridged horns sweeping back, thinner towards the tip
      const curve = new CatmullRomCurve3([[0.13, 0.28, 0], [0.2, 0.58, -0.1], [0.3, 0.68, -0.4], [0.38, 0.46, -0.62]].map(([x, y, z]) => new Vector3(s * x, y, z)));
      for (let i = 0; i <= 22; i++) ball(h, 0.098 * (1 - i / 30) * (i % 2 ? 1 : 0.9), horn, curve.getPoint(i / 22).toArray());
    }
    face(h, { y: 0.07, z: 0.345, gap: 0.17, r: 0.07, bend: 0.36, mood: 'smug', cheeks: null, mouthY: 5 });
    limb(h, [[-0.09, -0.21, 0.475], [0.0, -0.235, 0.485], [0.12, -0.18, 0.465]], 0.015, ink());
    lathe(h, [[0, -0.34], [0.05, -0.26], [0.11, -0.08], [0.12, 0.04], [0, 0.1]], wool, [0, -0.36, 0.26], { rot: [-0.12, 0, 0] });
    // the medal
    const ribbon = vinyl(0x2b5fc4, { roughness: 0.7 });
    limb(b, [[-0.27, 1.4, 0.3], [-0.2, 1.12, 0.48], [0, 0.94, 0.53]], 0.034, ribbon);
    limb(b, [[0.27, 1.4, 0.3], [0.2, 1.12, 0.48], [0, 0.94, 0.53]], 0.034, ribbon);
    const gold = metal(GOLD);
    drum(b, 0.2, 0.2, 0.05, gold, [0, 0.78, 0.5], { rot: [Math.PI / 2 - 0.12, 0, 0] });
    ring(b, 0.19, 0.022, gold, [0, 0.783, 0.526], { rot: [-0.12, 0, 0] });
    put(b, new PlaneGeometry(0.28, 0.13), new MeshStandardMaterial({ map: lettering(['42.2'], { w: 256, h: 118, size: 104, fg: '#5b3a08', bg: '#e8b54a' }), roughness: 0.5, metalness: 0.3 }), [0, 0.785, 0.534], { rot: [-0.12, 0, 0] });
  },

  half(g) {
    // A sheep that would like to be a goat: strapped-on horns, half the medal.
    const fleece = vinyl(0xf6f0e4, { roughness: 1, clearcoat: 0 });
    const skin = vinyl(0xd9a88a, { roughness: 0.7 });
    const hoof = vinyl(0x3b2f2b);
    const b = group(g, [0.05, 0, -0.14], [0, -0.45, 0]);
    for (const [x, z] of [[-0.25, 0.2], [0.25, 0.2], [-0.26, -0.5], [0.26, -0.5]]) {
      put(b, new CapsuleGeometry(0.1, 0.3, 8, 20), skin, [x, 0.32, z]);
      drum(b, 0.1, 0.12, 0.14, hoof, [x, 0.07, z]);
    }
    // wool: balls spread evenly over an egg
    ball(b, 0.52, fleece, [0, 0.9, -0.16], { scale: [1, 0.92, 1.18] });
    for (let i = 0; i < 46; i++) {
      const y = 1 - (2 * (i + 0.5)) / 46;
      const r = Math.sqrt(1 - y * y);
      const a = i * 2.39996;
      ball(b, 0.17 + 0.02 * Math.sin(i * 5), fleece, [Math.cos(a) * r * 0.5, 0.9 + y * 0.45, -0.16 + Math.sin(a) * r * 0.6]);
    }
    const h = group(b, [0, 1.52, 0.42], [0.02, 0.25, 0.06]);
    ball(h, 0.36, skin, [0, 0, 0], { scale: [0.92, 1.02, 0.92] });
    ball(h, 0.2, vinyl(0xe8bfa4, { roughness: 0.7 }), [0, -0.15, 0.22], { scale: [1.1, 0.76, 0.85] });
    for (const s of [-1, 1]) {
      ball(h, 0.16, skin, [s * 0.43, 0.02, -0.04], { scale: [1.2, 0.5, 0.42], rot: [0, 0, s * -0.5] });
      ball(h, 0.02, hoof, [s * 0.05, -0.08, 0.385]);
    }
    for (const [x, y, z, r] of [[0, 0.33, 0.1, 0.18], [-0.2, 0.28, 0.06, 0.15], [0.2, 0.28, 0.06, 0.15], [-0.14, 0.34, -0.14, 0.19], [0.14, 0.34, -0.14, 0.19], [0, 0.2, -0.28, 0.24]]) ball(h, r, fleece, [x, y, z]);
    face(h, { y: 0.07, z: 0.325, gap: 0.155, r: 0.07, bend: 0.36, mood: 'smile', cheeks: 0xe9836f, mouthY: 5 });
    limb(h, [[-0.09, -0.2, 0.375], [0, -0.235, 0.385], [0.09, -0.2, 0.375]], 0.015, ink());
    // the costume: a red band under the chin, and horns that don't quite line up
    const band = vinyl(0xd9352b, { roughness: 0.8, clearcoat: 0 });
    ring(h, 0.42, 0.028, band, [0, 0.07, 0.0], { scale: [0.92, 1.06, 2] });
    const horn = vinyl(0x9c7650);
    for (const [s, lean] of [[-1, 0.1], [1, 0.5]]) {
      const k = group(h, [s * 0.17, 0.47, 0], [0, 0, -lean]);
      drum(k, 0.12, 0.13, 0.05, band, [0, 0, 0]);
      const curve = new CatmullRomCurve3([[0, 0.02, 0], [s * 0.05, 0.24, -0.05], [s * 0.12, 0.38, -0.22], [s * 0.18, 0.34, -0.4]].map((p) => new Vector3(...p)));
      for (let i = 0; i <= 16; i++) ball(k, 0.088 * (1 - i / 23) * (i % 2 ? 1 : 0.88), horn, curve.getPoint(i / 16).toArray());
    }
    drop(h, 0.13, [0.4, 0.3, 0.2], -0.3); // hoping nobody looks closely
    const ribbon = vinyl(0x2f8f5b, { roughness: 0.7 });
    for (const s of [-1, 1]) limb(b, [[s * 0.27, 1.3, 0.42], [s * 0.19, 1.06, 0.6], [0, 0.9, 0.66]], 0.034, ribbon);
    const silver = metal(0xcfd3da);
    drum(b, 0.19, 0.19, 0.05, silver, [0, 0.74, 0.66], { rot: [Math.PI / 2 - 0.1, 0, 0] });
    ring(b, 0.18, 0.022, silver, [0, 0.743, 0.686], { rot: [-0.1, 0, 0] });
    put(b, new PlaneGeometry(0.27, 0.125), new MeshStandardMaterial({ map: lettering(['21.1'], { w: 256, h: 118, size: 104, fg: '#33373f', bg: '#d4d8df' }), roughness: 0.5, metalness: 0.3 }), [0, 0.745, 0.694], { rot: [-0.1, 0, 0] });
  },

  rooster(g) {
    const b = group(g, [0.04, 0, 0.06], [0, -0.3, 0.04]);
    const cream = vinyl(0xf7e6c8, { roughness: 0.7 });
    const red = vinyl(0xd63c30);
    const orange = vinyl(0xf09a2f);
    lathe(b, [[0, 0.16], [0.4, 0.2], [0.62, 0.44], [0.62, 0.76], [0.48, 1.12], [0.4, 1.4], [0.34, 1.66], [0.18, 1.83], [0, 1.86]], cream, [0, 0, 0], { scale: [1, 1, 1.05] });
    for (const s of [-1, 1]) {
      ball(b, 0.34, vinyl(0xc8673a), [s * 0.58, 0.74, -0.06], { scale: [0.32, 0.95, 1.15], rot: [0.5, 0, s * 0.1] });
      for (const t of [-0.35, 0, 0.35]) limb(b, [[s * 0.22, 0.06, 0.26], [s * (0.22 + t * 0.22), 0.045, 0.6]], 0.045, orange);
    }
    [[0x1f5c56, 0.5, 1.5], [0xd63c30, 0.72, 1.28], [0x2c7d70, 0.86, 1.0], [0xc8673a, 0.9, 0.7]].forEach(([c, x, y], k) => {
      for (let n = 0; n <= 14; n++) { // each tail feather: thin at the root, fat at the tip
        const t = n / 14;
        ball(b, 0.06 + 0.1 * Math.sin(t * 2.4), vinyl(c), [0.25 + (x - 0.1) * t, 0.5 + (y - 0.45) * Math.sin(t * 1.6), -0.42 - 0.16 * t - k * 0.04]);
      }
    });
    face(b, { y: 1.44, z: 0.4, gap: 0.19, r: 0.085, bend: 0.4, mood: 'asleep', cheeks: 0xf2a08c, mouthY: 5 });
    put(b, new CylinderGeometry(0, 0.095, 0.26, 24), orange, [0, 1.32, 0.52], { rot: [Math.PI / 2 + 0.25, 0, 0] });
    for (const s of [-1, 1]) ball(b, 0.085, red, [s * 0.055, 1.13, 0.46], { scale: [0.75, 1.35, 0.7] });
    // nightcap, flopped over
    const wool = vinyl(0x4a6fb5, { roughness: 0.95, clearcoat: 0 });
    for (let i = 0; i <= 26; i++) {
      const t = i / 26;
      const p = new CatmullRomCurve3([[0, 1.68, -0.14], [-0.04, 1.96, -0.2], [-0.3, 2.14, -0.14], [-0.58, 1.94, -0.04], [-0.64, 1.66, 0.02]].map((v) => new Vector3(...v))).getPoint(t);
      ball(b, 0.29 * (1 - t) + 0.05, Math.floor(i / 4) % 2 ? vinyl(0xf4efe3, { roughness: 0.95, clearcoat: 0 }) : wool, p.toArray());
    }
    ring(b, 0.29, 0.08, vinyl(0xf4efe3, { roughness: 1, clearcoat: 0 }), [0, 1.69, -0.12], { rot: [Math.PI / 2 - 0.38, 0, 0] });
    ball(b, 0.12, vinyl(0xf4efe3, { roughness: 1, clearcoat: 0 }), [-0.65, 1.55, 0.03]);
    for (const [x, y, z, r] of [[0, 1.74, 0.33, 0.09], [0, 1.88, 0.27, 0.115], [0, 1.97, 0.13, 0.12]]) ball(b, r, red, [x, y, z], { scale: [0.6, 1.15, 1] });
  },

  snail(g) {
    const b = group(g, [0, 0, 0], [0, 0.35, 0]);
    const skin = vinyl(0xe8c08a);
    const shell = vinyl(0xb5563c);
    const line = vinyl(0xf3d9a6);
    // foot and neck
    limb(b, [[-0.95, 0.27, 0], [-0.5, 0.3, 0], [0.25, 0.3, 0], [0.62, 0.42, 0], [0.76, 0.8, 0], [0.74, 1.06, 0]], 0.17, skin);
    ball(b, 0.3, skin, [0.78, 1.16, 0], { scale: [1, 0.9, 1] });
    // shell: one fat tube wound into a spiral, and a pale line along it
    const turn = (t) => { const a = -0.5 + t * Math.PI * 2 * 2.3; const r = 0.6 * (1 - t) ** 0.85 + 0.02; return [-0.22 + Math.cos(a) * -r, 0.98 + Math.sin(a) * -r, 0]; };
    for (let i = 0; i <= 130; i++) {
      const t = i / 130;
      const [x, y] = turn(t);
      const r = 0.27 * (1 - t * 0.62);
      ball(b, r, shell, [x, y, 0], { scale: [1, 1, 1.25 + t * 1.2] });
      if (i % 2 === 0 && t < 0.97) for (const s of [-1, 1]) ball(b, 0.028, line, [x, y, s * r * (1.25 + t * 1.2)]);
    }
    // eyes on stalks, looking at you
    const f = group(b, [0.78, 1.16, 0], [0, 0.5, 0]);
    for (const s of [-1, 1]) {
      limb(f, [[s * 0.11, 0.2, 0.05], [s * 0.17, 0.42, 0.08], [s * 0.19, 0.56, 0.1]], 0.042, skin);
      ball(f, 0.125, vinyl(0xffffff), [s * 0.2, 0.64, 0.12]);
      ball(f, 0.07, ink(), [s * 0.2 + 0.01, 0.635, 0.215], { scale: [1, 1.1, 0.55] });
      ball(f, 0.02, gloss(0xffffff), [s * 0.2 + 0.035, 0.665, 0.25]);
      ball(f, 0.055, vinyl(0xe98c78, { clearcoat: 0 }), [s * 0.17, -0.02, 0.245], { scale: [1.1, 0.7, 0.4] });
    }
    limb(f, [[-0.09, -0.06, 0.28], [0, -0.1, 0.29], [0.09, -0.06, 0.28]], 0.017, ink());
    // walking shoes
    for (const x of [-0.78, -0.3, 0.2, 0.62]) for (const s of [-1, 1]) sneaker(b, [x, 0, s * 0.17], [0, Math.PI / 2, 0], 0x3aa6a0, 0.82);
  },

  whisker(g) {
    const fur = vinyl(0x6d7079, { roughness: 0.75 });
    const pale = vinyl(0xf2ece2, { roughness: 0.75 });
    const dark = vinyl(0x4a4c55, { roughness: 0.75 });
    const b = group(g, [-0.12, 0, 0], [0, 0.12, 0]);
    lathe(b, [[0, 0], [0.5, 0.01], [0.6, 0.16], [0.56, 0.46], [0.4, 0.86], [0.3, 1.12], [0, 1.2]], fur);
    ball(b, 0.36, pale, [0, 0.58, 0.28], { scale: [0.78, 1.25, 0.72], rot: [-0.22, 0, 0] });
    for (const s of [-1, 1]) {
      put(b, new CapsuleGeometry(0.1, 0.42, 8, 20), fur, [s * 0.17, 0.36, 0.47]);
      ball(b, 0.135, pale, [s * 0.17, 0.09, 0.54], { scale: [1, 0.72, 1.2] });
    }
    limb(b, [[-0.4, 0.14, -0.25], [-0.8, 0.14, 0.02], [-0.86, 0.16, 0.42], [-0.6, 0.15, 0.62]], 0.1, fur);
    ball(b, 0.108, dark, [-0.6, 0.15, 0.62], { scale: [1.2, 1, 1] });
    const h = group(b, [0, 1.42, 0.12], [0, 0, 0.06]);
    h.userData.lid = fur;
    ball(h, 0.48, fur, [0, 0, 0], { scale: [1.08, 0.86, 0.92] });
    for (const s of [-1, 1]) {
      put(h, new CylinderGeometry(0.02, 0.19, 0.36, 28), fur, [s * 0.32, 0.42, -0.02], { rot: [0, 0, s * -0.32], scale: [1, 1, 0.62] });
      put(h, new CylinderGeometry(0.01, 0.11, 0.24, 28), vinyl(0xe9a99b), [s * 0.31, 0.4, 0.065], { rot: [0.04, 0, s * -0.32], scale: [1, 1, 0.5] });
      ball(h, 0.125, pale, [s * 0.085, -0.15, 0.4], { scale: [1, 0.8, 0.7] });
      // the whiskers: long ones, and on one side just long enough
      [0.1, 0, -0.1].forEach((t, i) => limb(h, [[s * 0.17, -0.13 + t * 0.25, 0.45], [s * 0.52, -0.1 + t * 0.9, 0.5], [s * (i === 1 && s > 0 ? 1.02 : 0.84), -0.16 + t * 1.7, 0.42]], 0.0125, metal(0xf3d27a, { roughness: 0.35 })));
    }
    for (const x of [-0.13, 0, 0.13]) limb(h, [[x, 0.36, 0.24], [x * 0.85, 0.25, 0.37]], 0.026, dark);
    ball(h, 0.05, vinyl(0xe07f78), [0, -0.075, 0.49], { scale: [1.2, 0.8, 0.7] });
    face(h, { y: 0.06, z: 0.415, gap: 0.205, r: 0.085, bend: 0.5, mood: 'smug', cheeks: null, mouthY: 5, look: [0.25, 0] });
    // the finish post, one whisker past it
    const post = vinyl(0xf4efe3);
    drum(g, 0.035, 0.035, 2.0, post, [0.86, 1.0, 0.36]);
    const check = painted(160, 120, (c) => { for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) { c.fillStyle = (i + j) % 2 ? '#f7f3ea' : '#1d1a1c'; c.fillRect(i * 40, j * 40, 40, 40); } });
    const flag = put(g, new PlaneGeometry(0.5, 0.38, 20, 1), vinyl(0xffffff, { map: check, side: DoubleSide, roughness: 0.7 }), [0.62, 1.96, 0.36]);
    const p = flag.geometry.attributes.position;
    for (let i = 0; i < p.count; i++) p.setZ(i, Math.sin((0.25 - p.getX(i)) * 11) * 0.05);
    flag.geometry.computeVertexNormals();
    flag.position.set(0.6, 1.8, 0.36);
    ball(g, 0.06, metal(GOLD), [0.86, 2.03, 0.36]);
  },

  potato(g) {
    const sofa = vinyl(0x3f7f78, { roughness: 0.85, clearcoat: 0 });
    const seat = vinyl(0x58a097, { roughness: 0.85, clearcoat: 0 });
    const s3 = group(g, [0, 0, -0.06], [0, 0.22, 0]);
    box(s3, [1.86, 0.36, 0.95], 0.1, sofa, [0, 0.3, 0]);
    box(s3, [1.86, 1.02, 0.34], 0.15, sofa, [0, 0.74, -0.42]);
    for (const s of [-1, 1]) {
      box(s3, [0.32, 0.66, 1.0], 0.14, sofa, [s * 0.86, 0.46, 0.02]);
      box(s3, [0.7, 0.2, 0.78], 0.085, seat, [s * 0.35, 0.53, 0.1]);
      for (const z of [-0.35, 0.36]) drum(s3, 0.05, 0.035, 0.14, vinyl(0x7a5233), [s * 0.78, 0.07, z]);
    }
    // the potato, slumped
    const p = group(s3, [-0.02, 1.1, 0.08], [-0.18, 0, 0.2]);
    const skin = vinyl(0xcf9d5f, { roughness: 0.8, clearcoat: 0.05 });
    p.userData.lid = skin;
    const body = ball(p, 0.55, skin, [0, 0, 0], { scale: [0.94, 1.14, 0.86] });
    const v = body.geometry.attributes.position;
    for (let i = 0; i < v.count; i++) {
      const [x, y, z] = [v.getX(i), v.getY(i), v.getZ(i)];
      const k = 1 + 0.045 * Math.sin(x * 5 + 1) * Math.cos(y * 4.2) + 0.03 * Math.sin(z * 7 + y * 3) + (y < 0 ? 0.06 : -0.02);
      v.setXYZ(i, x * k, y * k, z * k);
    }
    body.geometry.computeVertexNormals();
    const spot = vinyl(0x9b6d3a, { roughness: 1, clearcoat: 0 });
    for (const [x, y, z] of [[-0.3, 0.36, 0.3], [0.34, -0.24, 0.35], [0.12, 0.5, 0.22], [-0.38, -0.22, 0.3], [0.42, 0.18, 0.2]]) ball(p, 0.035, spot, [x, y, z], { scale: [1.3, 0.8, 0.6] });
    face(p, { y: 0.16, z: 0.475, gap: 0.16, r: 0.08, bend: 0.52, mood: 'lazy', cheeks: null, mouthY: 0.2, mouthW: 0.1 });
    headband(p, 0.47, 0.36, 0xe5533d, 0xf4efe3, 0.9);
    limb(p, [[-0.5, -0.06, 0.12], [-0.64, -0.26, 0.3], [-0.44, -0.34, 0.46]], 0.052, skin);
    limb(p, [[0.5, -0.02, 0.12], [0.7, -0.16, 0.3], [0.66, -0.06, 0.52]], 0.052, skin);
    box(p, [0.1, 0.05, 0.28], 0.02, vinyl(0x26242a), [0.66, 0.01, 0.6], { rot: [-0.5, 0.2, 0] });
    ball(p, 0.018, vinyl(0xe5432f), [0.66, 0.055, 0.66]);
    for (const s of [-1, 1]) {
      limb(p, [[s * 0.2, -0.5, 0.22], [s * 0.24, -0.46, 0.56], [s * 0.25, -0.7, 0.66]], 0.055, skin);
      sneaker(p, [s * 0.25, -0.9, 0.66], [0.1, s * 0.3, 0], 0xf0ece2, 0.85);
    }
  },

  ghost(g) {
    const sheet = vinyl(0xf5f4f8, { roughness: 0.65, side: DoubleSide, emissive: 0x8f9bd8, emissiveIntensity: 0.08 });
    const stone = vinyl(0x8d9096, { roughness: 0.95, clearcoat: 0 });
    const t = group(g, [0.42, 0, -0.42], [0, -0.16, -0.06]);
    box(t, [0.86, 0.96, 0.24], 0.1, stone, [0, 0.46, 0]);
    drum(t, 0.43, 0.43, 0.235, stone, [0, 0.9, 0], { rot: [Math.PI / 2, 0, 0] });
    put(t, new PlaneGeometry(0.6, 0.56), vinyl(0xffffff, { roughness: 1, clearcoat: 0, map: lettering(['GONE', '2 WEEKS'], { w: 256, h: 240, size: 64, fg: '#4b4d53', bg: '#8d9096' }) }), [0.04, 0.86, 0.1225]);
    const soil = vinyl(0x5b4335, { roughness: 1, clearcoat: 0 });
    ball(g, 0.7, soil, [0.1, 0, 0.05], { scale: [1.3, 0.2, 0.85] });
    for (const [x, z, r] of [[-0.7, 0.4, 0.1], [0.66, 0.5, 0.12], [0.36, 0.64, 0.08]]) ball(g, r, soil, [x, 0.05, z]);
    // the ghost, climbing out
    const b = group(g, [-0.24, 0.3, 0.2], [0, 0.12, 0.1]);
    const body = lathe(b, [[0.62, 0], [0.54, 0.22], [0.48, 0.6], [0.48, 1.0], [0.45, 1.3], [0.36, 1.49], [0.2, 1.6], [0.08, 1.635], [0, 1.64]], sheet);
    const v = body.geometry.attributes.position;
    for (let i = 0; i < v.count; i++) { // a wavy hem that calms down towards the head
      const [x, y, z] = [v.getX(i), v.getY(i), v.getZ(i)];
      const a = Math.atan2(x, z);
      const k = 1 + Math.sin(a * 7) * 0.13 * Math.max(0, 1 - y / 0.9) ** 1.4;
      v.setXYZ(i, x * k, y + (y < 0.3 ? Math.cos(a * 7) * 0.06 * (1 - y / 0.3) : 0), z * k);
    }
    body.geometry.computeVertexNormals();
    limb(b, [[-0.42, 0.92, 0.1], [-0.68, 1.08, 0.2], [-0.74, 1.34, 0.28]], 0.105, sheet);
    limb(b, [[0.42, 0.92, 0.1], [0.64, 0.86, 0.3], [0.64, 1.04, 0.46]], 0.105, sheet);
    headband(b, 0.415, 1.38, 0xd9ee4a, 0x2b2b30);
    face(b, { y: 1.12, z: 0.47, gap: 0.17, r: 0.09, bend: 0.48, mood: 'grin', cheeks: 0xe9a6b8, mouthY: 0.23, mouthW: 0.11 });
  },

  'well-done'(g) {
    // A steak, standing proud in its own fire.
    const b = group(g, [0, 0.16, 0], [0, -0.16, 0.05]);
    const outline = (a) => 1 + 0.07 * Math.sin(a + 0.9) + 0.06 * Math.sin(2 * a + 0.4) + 0.035 * Math.sin(3 * a);
    const slab = (r, depth, material) => {
      const m = ball(b, 1, material, [0, 0.92, 0]);
      const v = m.geometry.attributes.position;
      for (let i = 0; i < v.count; i++) {
        const [x, y, z] = [v.getX(i), v.getY(i), v.getZ(i)];
        const k = outline(Math.atan2(x, y)) * r;
        const flat = Math.sign(z) * Math.min(1, Math.abs(z) * 2.1) ** 0.75; // flat faces, round edge
        const wide = Math.min(1, Math.hypot(x, y) * 1.12) / Math.max(1e-6, Math.hypot(x, y));
        v.setXYZ(i, x * wide * k * 0.88, y * wide * k, flat * depth);
      }
      m.geometry.computeVertexNormals();
    };
    slab(0.92, 0.2, vinyl(0xf0d9b0));
    slab(0.8, 0.255, vinyl(0x6e3426, { roughness: 0.45 }));
    const z = 0.262;
    // the T-bone
    const bone = vinyl(0xf7ecd6);
    limb(b, [[-0.3, 1.5, z - 0.04], [0, 1.43, z - 0.02], [0.32, 1.49, z - 0.04]], 0.07, bone);
    limb(b, [[0, 1.43, z - 0.02], [0.01, 1.22, z - 0.03]], 0.06, bone);
    // grill marks
    const char = vinyl(0x2c1511, { roughness: 0.9, clearcoat: 0 });
    for (const [x1, y1, x2, y2] of [[-0.6, 1.02, -0.36, 1.3], [0.36, 1.1, 0.56, 1.32], [-0.56, 0.4, -0.3, 0.68], [-0.24, 0.26, 0.02, 0.52], [0.16, 0.3, 0.56, 0.72]]) {
      limb(b, [[x1, y1, z - 0.012], [(x1 + x2) / 2, (y1 + y2) / 2, z - 0.008], [x2, y2, z - 0.012]], 0.036, char);
    }
    face(b, { y: 0.98, z, gap: 0.2, r: 0.085, bend: 4, mood: 'grin', cheeks: 0xd9705c, mouthY: 0.2, mouthW: 0.12 });
    const skin = vinyl(0x6e3426);
    limb(b, [[-0.68, 0.86, 0.04], [-0.95, 0.98, 0.12], [-0.92, 1.3, 0.18]], 0.075, skin);
    ball(b, 0.11, skin, [-0.92, 1.34, 0.19]);
    limb(b, [[-0.9, 1.36, 0.19], [-0.88, 1.54, 0.19]], 0.045, skin); // thumbs up
    limb(b, [[0.68, 0.86, 0.04], [0.93, 0.72, 0.1], [0.7, 0.54, 0.24]], 0.075, skin);
    // the fire
    const flame = (size, pos, tilt, hot) => {
      const f = [[0, -0.5], [0.3, -0.42], [0.42, -0.15], [0.32, 0.18], [0.12, 0.52], [0, 0.78]];
      lathe(g, f, vinyl(hot ? 0xffc93a : 0xf0702a, { emissive: hot ? 0xff9a1a : 0xd63c12, emissiveIntensity: 0.45 }), pos, { scale: size, rot: [0, 0, tilt] });
    };
    for (const [x, zz, s, t] of [[-0.78, 0.1, 0.5, 0.16], [-0.46, 0.42, 0.42, 0.06], [-0.05, 0.5, 0.36, -0.04], [0.4, 0.44, 0.46, -0.08], [0.76, 0.08, 0.56, -0.16], [-0.35, -0.4, 0.6, 0.05], [0.35, -0.42, 0.62, -0.05]]) {
      flame(s, [x, s * 0.48, zz], t, false);
      flame(s * 0.56, [x, s * 0.28, zz + s * 0.26], t, true);
    }
  },

  'three-peat'(g) {
    cup(g, 0, 0xc98a2d, 'strain', 0.02);
    cup(g, 0.73, 0xe0a537, 'worry', -0.07);
    const top = cup(g, 1.46, 0xf1c453, 'grin', 0.1, true);
    ball(top, 0.4, gloss(0xf1c453, { metalness: 0.6 }), [0, 0.68, 0], { scale: [1, 0.12, 1] });
    drop(g, 0.14, [0.52, 0.72, 0.28], -0.6);
    drop(g, 0.11, [-0.56, 0.82, 0.26], 0.6);
  },

  twins(g) {
    // Two running shoes full of sweat, tied together so nobody gets dropped.
    const mesh = vinyl(0xff7f3f, { roughness: 0.75, clearcoat: 0.05 });
    const foam = vinyl(0xfbf6ea, { roughness: 0.7 });
    const teal = vinyl(0x178f87, { roughness: 0.6 });
    const rubber = vinyl(0x2b2a31, { roughness: 0.8 });
    const step = (a, b, t) => { const k = Math.min(1, Math.max(0, (t - a) / (b - a))); return k * k * (3 - 2 * k); };
    const bulge = (n, k) => Math.sign(n) * Math.abs(n) ** k;
    // Outline from above (toe at z = 1) and how far the sole curls up at the ends.
    const wide = (z) => 0.3 + 0.08 * step(-0.2, 0.5, z);
    const curl = (z) => 0.16 * step(0.45, 1.15, z) + 0.05 * step(0.6, 1.1, -z);
    const top = (z) => 0.8 - 0.3 * step(-0.25, 0.45, z); // ankle to toe box
    const pull = (parent, material, to) => { // reshape a ball
      const m = ball(parent, 1, material);
      const v = m.geometry.attributes.position;
      for (let n = 0; n < v.count; n++) v.setXYZ(n, ...to(v.getX(n), v.getY(n), v.getZ(n)));
      m.geometry.computeVertexNormals();
    };
    const upper = (x, y, z) => [bulge(x, 0.88) * wide(z), 0.28 + curl(z) + Math.max(-0.1, bulge(y, 0.7) * top(z)), bulge(z, 0.95) * 0.77];
    const shoe = (side, mood, pos, rot) => {
      const b = group(g, pos, rot, 1.06);
      const slab = (y0, y1, w, l, m) => pull(b, m, (x, y, z) => {
        const heel = 1 + 0.12 * step(0.1, 0.9, -z); // the foam is thicker and flares at the heel
        return [bulge(x, 0.88) * (wide(z) + w) * heel, (y0 + y1 * heel) / 2 + curl(z) + bulge(y, 0.4) * (y1 * heel - y0) / 2, bulge(z, 0.95) * l - (heel - 1) * 0.3];
      });
      slab(0, 0.1, 0.03, 0.8, rubber);
      slab(0.05, 0.32, 0.06, 0.83, foam);
      slab(0.17, 0.215, 0.072, 0.845, teal);
      pull(b, mesh, upper);
      // heel cup, pull tab, padded collar, and the sweat inside
      ball(b, 0.3, teal, [0, 0.55, -0.5], { scale: [1.03, 0.95, 0.98] });
      limb(b, [[0, 0.95, -0.72], [0, 1.16, -0.82], [0, 1.18, -0.68], [0, 1.02, -0.6]], 0.03, teal);
      ring(b, 0.235, 0.075, teal, [0, 1.02, -0.36], { rot: [Math.PI / 2 - 0.12, 0, 0], scale: [1, 1.32, 1] });
      ball(b, 0.24, sweat(), [0, 1.03, -0.36], { scale: [1, 0.3, 1.34], rot: [-0.12, 0, 0] });
      box(b, [0.27, 0.34, 0.08], 0.035, foam, [0, 1.08, 0.02], { rot: [-0.35, 0, 0] }); // tongue
      for (const [y, z, w] of [[0.98, 0.08, 0.15], [0.91, 0.18, 0.17], [0.85, 0.28, 0.19]]) {
        for (const k of [-1, 1]) limb(b, [[k * -w, y - 0.07, z - 0.02], [0, y + 0.02, z + 0.02], [k * w, y - 0.03, z - 0.06]], 0.024, foam);
      }
      // a zigzag down each side
      for (const k of [-1, 1]) {
        limb(b, [[-0.42, 0.62], [-0.2, 0.2], [0.02, 0.55], [0.22, 0.16]].map(([z, y]) => {
          const [x, py, pz] = upper(k * Math.sqrt(1 - y * y - z * z), y, z);
          return [x + k * 0.012, py, pz];
        }), 0.028, foam);
      }
      const f = group(b, [0, 0, 0.3], [0, side * -0.18, 0]);
      face(f, { y: 0.62, z: 0.452, gap: 0.135, r: 0.066, bend: 0.4, mood, mouthY: 0.12, mouthW: 0.085, cheeks: 0xf7a58f });
      drop(b, 0.13, [side * 0.3, 0.74, 0.44]);
      drop(b, 0.13, [side * 0.36, 0.92, -0.3]);
    };
    shoe(-1, 'grin', [-0.61, 0, -0.06], [0, -0.36, 0]);
    shoe(1, 'pant', [0.61, 0, -0.06], [0, 0.36, 0]);
    // one long lace between them, tied in a bow
    limb(g, [[-0.56, 1.0, 0.1], [-0.3, 0.98, 0.2], [0, 0.82, 0.3], [0.3, 0.98, 0.2], [0.56, 1.0, 0.1]], 0.032, foam);
    for (const k of [-1, 1]) {
      limb(g, [[0, 0.82, 0.31], [k * 0.16, 0.98, 0.35], [k * 0.26, 0.86, 0.35], [k * 0.13, 0.76, 0.34], [0, 0.82, 0.31]], 0.03, foam);
      limb(g, [[0, 0.82, 0.31], [k * 0.06, 0.66, 0.35], [k * 0.1, 0.5, 0.36]], 0.028, foam);
    }
    ball(g, 0.062, foam, [0, 0.82, 0.33]);
    for (const k of [-1, 1]) { // splashing out of both
      for (const [size, x, y, t] of [[0.25, 0.62, 1.62, 0.1], [0.17, 0.3, 1.5, -0.35], [0.17, 0.94, 1.46, 0.5], [0.13, 0.5, 1.94, 0], [0.16, 1.2, 1.02, 0.95]]) drop(g, size, [k * x, y + (k > 0 ? 0.08 : 0), -0.3], -k * t);
    }
    ball(g, 0.5, sweat(), [0, 0, 0.45], { scale: [1.7, 0.05, 0.9] });
  },

  traveller(g) {
    // A backpack that has been through a lot of airports.
    const canvas = vinyl(0x2f8f83, { roughness: 0.75, clearcoat: 0.05 });
    const dark = vinyl(0x1f665f, { roughness: 0.75, clearcoat: 0.05 });
    const leather = vinyl(0xb8703a, { roughness: 0.6 });
    const brass = metal(GOLD);
    const b = group(g, [0, 0.2, 0], [0, -0.22, 0.03]);
    b.userData.lid = canvas;
    box(b, [1.28, 1.36, 0.8], 0.3, canvas, [0, 0.74, 0]);
    box(b, [1.36, 0.46, 0.92], 0.2, dark, [0, 1.4, 0.01]); // the lid
    box(b, [0.94, 0.44, 0.24], 0.1, dark, [0, 0.36, 0.42]); // front pocket
    limb(b, [[-0.38, 0.5, 0.545], [0, 0.49, 0.555], [0.38, 0.5, 0.545]], 0.016, brass);
    box(b, [0.07, 0.14, 0.04], 0.015, brass, [0.3, 0.44, 0.56]);
    for (const s of [-1, 1]) {
      box(b, [0.13, 0.42, 0.05], 0.02, leather, [s * 0.4, 1.28, 0.46]);
      box(b, [0.19, 0.12, 0.06], 0.02, brass, [s * 0.4, 1.12, 0.46]);
      limb(b, [[s * 0.42, 1.44, -0.4], [s * 0.6, 1.1, -0.62], [s * 0.56, 0.5, -0.6], [s * 0.46, 0.2, -0.38]], 0.075, leather); // shoulder straps
    }
    face(b, { y: 0.94, z: 0.405, gap: 0.2, r: 0.085, bend: 3, mood: 'pant', mouthY: 0.18, mouthW: 0.12 });
    // a sleeping mat, rolled up on top
    const mat = vinyl(0xf0a23a, { roughness: 0.9, clearcoat: 0 });
    put(b, new CapsuleGeometry(0.2, 1.1, 10, 32), mat, [0, 1.8, 0], { rot: [0, 0, Math.PI / 2] });
    for (const s of [-1, 1]) {
      drum(b, 0.2, 0.2, 0.04, mat, [s * 0.72, 1.8, 0], { rot: [0, 0, Math.PI / 2] });
      for (const r of [0.06, 0.12, 0.175]) ring(b, r, 0.012, vinyl(0xb86f1c), [s * 0.742, 1.8, 0], { rot: [0, Math.PI / 2, 0] });
      ring(b, 0.205, 0.035, leather, [s * 0.4, 1.8, 0], { rot: [0, Math.PI / 2, 0] });
    }
    // water bottle on one side, tin mug on the other
    drum(b, 0.13, 0.13, 0.5, gloss(0xe5533d), [0.78, 0.62, 0.06]);
    drum(b, 0.08, 0.1, 0.12, vinyl(0xf4efe3), [0.78, 0.92, 0.06]);
    box(b, [0.34, 0.28, 0.38], 0.1, dark, [0.74, 0.36, 0.06]);
    limb(b, [[-0.62, 1.04, 0.12], [-0.76, 0.98, 0.16], [-0.8, 0.86, 0.17]], 0.018, leather);
    lathe(b, [[0, 0], [0.13, 0], [0.14, 0.03], [0.14, 0.24], [0.15, 0.26], [0.12, 0.25], [0.12, 0.05], [0, 0.04]], vinyl(0xf4efe3), [-0.82, 0.56, 0.18], { rot: [0, 0, -0.12], smooth: false });
    ring(b, 0.07, 0.02, vinyl(0xf4efe3), [-0.97, 0.7, 0.18], { rot: [0, 0, 0] });
    // three patches, one for each country: sun, hills, waves
    const patch = (x, y, tilt, bg, draw) => {
      const map = painted(128, 128, (c) => { c.fillStyle = bg; c.fillRect(0, 0, 128, 128); draw(c); });
      const p = group(b, [x, y, 0.548], [0, 0, tilt]);
      drum(p, 0.13, 0.13, 0.02, vinyl(0xfaf3e3, { roughness: 0.9 }), [0, 0, 0], { rot: [Math.PI / 2, 0, 0] });
      put(p, new CylinderGeometry(0.11, 0.11, 0.02, 40), vinyl(0xffffff, { map, roughness: 0.9, clearcoat: 0 }), [0, 0, 0.006], { rot: [Math.PI / 2, Math.PI / 2, 0] });
    };
    const disc = (c, x, y, r, color) => { c.fillStyle = color; c.beginPath(); c.arc(x, y, r, 0, 7); c.fill(); };
    patch(-0.3, 0.3, 0.1, '#e8604a', (c) => disc(c, 64, 64, 30, '#ffd25a'));
    patch(0, 0.29, -0.08, '#9cd3e6', (c) => { disc(c, 34, 124, 46, '#3f7a4c'); disc(c, 96, 128, 44, '#5f9b4f'); });
    patch(0.3, 0.3, 0.06, '#2d5fa8', (c) => {
      c.strokeStyle = '#f4efe3';
      c.lineWidth = 9;
      for (const y of [44, 68, 92]) { c.beginPath(); for (let x = 0; x <= 128; x += 4) c.lineTo(x, y + Math.sin(x / 10) * 7); c.stroke(); }
    });
    // legs in walking boots
    for (const s of [-1, 1]) {
      limb(g, [[s * 0.3, 0.42, 0.06], [s * 0.32, 0.2, 0.1]], 0.1, dark);
      sneaker(g, [s * 0.32, 0, 0.14], [0, s * 0.25, 0], 0x8a5430, 1.35);
    }
    for (const [size, pos, t] of [
      [0.17, [-0.46, 1.06, 0.42], 0.05], [0.13, [0.48, 0.86, 0.42], 0], [0.22, [-1.06, 1.72, 0.1], 0.9], [0.16, [-1.1, 1.34, 0.1], 1.1], [0.2, [1.08, 1.8, 0.1], -0.9], [0.14, [1.14, 1.42, 0.1], -1.1],
    ]) drop(g, size, pos, t);
    ball(g, 0.5, sweat(), [0.05, 0, 0.42], { scale: [1.5, 0.05, 0.85] });
  },

  mountain(g) {
    const rock = vinyl(0x6f7fa3, { roughness: 0.85, clearcoat: 0 });
    const snow = vinyl(0xfbfbff, { roughness: 0.6 });
    const lumpy = (mesh, amount) => {
      const v = mesh.geometry.attributes.position;
      for (let i = 0; i < v.count; i++) {
        const [x, y, z] = [v.getX(i), v.getY(i), v.getZ(i)];
        const a = Math.atan2(x, z);
        const k = 1 + amount * (Math.sin(a * 5 + y * 2) * 0.6 + Math.sin(a * 3 - 1) * 0.6);
        v.setXYZ(i, x * k, y, z * k);
      }
      mesh.geometry.computeVertexNormals();
    };
    lumpy(lathe(g, [[0, 0], [0.95, 0], [0.98, 0.08], [0.82, 0.42], [0.62, 0.86], [0.44, 1.28], [0.26, 1.68], [0.12, 1.86], [0, 1.9]], rock), 0.05);
    const cap = lathe(g, [[0.5, 1.22], [0.5, 1.27], [0.4, 1.46], [0.3, 1.7], [0.14, 1.91], [0, 1.96]], snow, [0, 0, 0]);
    lumpy(cap, 0.05);
    const v = cap.geometry.attributes.position;
    for (let i = 0; i < v.count; i++) { // snow running down in drips
      const a = Math.atan2(v.getX(i), v.getZ(i));
      const w = Math.max(0, 1 - (v.getY(i) - 1.22) / 0.4);
      const d = (0.5 + 0.5 * Math.sin(a * 8 + 0.6)) * 0.2 * w;
      const k = 1 + d * 0.5;
      v.setXYZ(i, v.getX(i) * k, v.getY(i) - d, v.getZ(i) * k);
    }
    cap.geometry.computeVertexNormals();
    face(g, { y: 0.84, z: 0.665, gap: 0.2, r: 0.08, bend: 0.64, mood: 'smile', mouthY: 5, cheeks: null });
    limb(g, [[-0.13, 0.67, 0.71], [-0.06, 0.62, 0.745], [0.02, 0.61, 0.755], [0.1, 0.63, 0.74], [0.16, 0.68, 0.705]], 0.02, ink());
    for (const s of [-1, 1]) limb(g, [[s * 0.12, 0.965, 0.62], [s * 0.28, 1.01, 0.56]], 0.022, ink());
    // flag on top
    drum(g, 0.022, 0.022, 0.56, vinyl(0x7a5233), [0.02, 2.16, 0]);
    const flag = put(g, new PlaneGeometry(0.4, 0.24, 16, 1), vinyl(0xe5432f, { side: DoubleSide }), [0.23, 2.31, 0]);
    const f = flag.geometry.attributes.position;
    for (let i = 0; i < f.count; i++) f.setZ(i, Math.sin((f.getX(i) + 0.2) * 12) * 0.045);
    flag.geometry.computeVertexNormals();
    // low cloud and a few pines
    const cloud = vinyl(0xf7f5f0, { roughness: 1, clearcoat: 0 });
    for (const [x, y, z, r] of [[-0.78, 0.5, 0.45, 0.17], [-0.58, 0.55, 0.56, 0.2], [-0.95, 0.48, 0.34, 0.12], [0.74, 1.14, 0.22, 0.16], [0.93, 1.1, 0.16, 0.11], [0.56, 1.12, 0.3, 0.12]]) ball(g, r, cloud, [x, y, z], { scale: [1.2, 0.8, 0.9] });
    for (const [x, z, k] of [[0.62, 0.66, 1], [0.84, 0.45, 0.75], [-0.3, 0.9, 0.7]]) {
      drum(g, 0.03 * k, 0.03 * k, 0.12, vinyl(0x7a5233), [x, 0.05, z]);
      for (const [y, r] of [[0.18, 0.15], [0.31, 0.11]]) put(g, new CylinderGeometry(0, r * k, 0.22 * k, 24), vinyl(0x3f7a4c), [x, y * k + 0.02, z]);
    }
  },
};

const BASES = {
  easy: () => vinyl(0xb98352, { roughness: 0.6 }),
  tricky: () => vinyl(0xd9d4c9, { roughness: 0.4, clearcoat: 0.5 }),
  brutal: () => gloss(0x17161a),
};

/** A chubby padlock that guards the award, in place of the figure. Grumpier on harder ones. */
const GUARDS = {
  easy: { body: 0x8a8e9a, side: 0x676b77, mood: 'asleep' },
  tricky: { body: 0x676b78, side: 0x4b4e59, mood: 'smug' },
  brutal: { body: 0x454954, side: 0x30333b, mood: 'grumpy' },
};
function guard(g, tier) {
  const { body, side, mood } = GUARDS[tier];
  const skin = vinyl(body, { roughness: 0.42, clearcoat: 0.5 });
  const b = group(g, [0, 0.06, 0], [0, 0, mood === 'asleep' ? -0.07 : 0]);
  b.userData.lid = skin;
  // shackle
  limb(b, [[-0.4, 0.95, 0], [-0.4, 1.4, 0], [-0.3, 1.74, 0], [0, 1.9, 0], [0.3, 1.74, 0], [0.4, 1.4, 0], [0.4, 0.95, 0]], 0.125, metal(0xd5d7de, { roughness: 0.3 }));
  for (const s of [-1, 1]) ring(b, 0.15, 0.05, vinyl(side), [s * 0.4, 1.17, 0], { rot: [Math.PI / 2, 0, 0] });
  box(b, [1.42, 1.12, 0.78], 0.3, skin, [0, 0.62, 0]);
  // keyhole for a mouth
  ball(b, 0.1, ink(), [0, 0.5, 0.385], { scale: [1, 1, 0.25] });
  put(b, new CylinderGeometry(0.045, 0.085, 0.2, 24), ink(), [0, 0.38, 0.378], { scale: [1, 1, 0.3] });
  face(b, { y: 0.8, z: 0.385, gap: 0.3, r: 0.095, bend: 4, mood: mood === 'grumpy' ? 'plain' : mood, cheeks: mood === 'asleep' ? 0xd99a96 : null, mouthY: 50 });
  if (mood === 'grumpy') for (const s of [-1, 1]) limb(b, [[s * 0.17, 0.89, 0.4], [s * 0.42, 1.0, 0.4]], 0.032, ink());
  for (const s of [-1, 1]) ball(b, 0.17, vinyl(side), [s * 0.34, 0.06, 0.12], { scale: [1.05, 0.55, 1.35] });
  if (mood === 'asleep') for (const s of [-1, 1]) limb(b, [[s * 0.68, 0.62, 0.1], [s * 0.83, 0.42, 0.2], [s * 0.76, 0.24, 0.3]], 0.085, skin);
  else for (const s of [-1, 1]) limb(b, [[s * 0.68, 0.66, 0.05], [s * 0.92, 0.5, 0.05], [s * 0.72, 0.32, 0.22]], 0.085, skin); // hands on hips
}

/** One award as a Group: the figure on its base, or a padlock guarding the base if not earned. */
export function buildAward(award, { earned = true } = {}) {
  const root = new Group();
  const figure = group(root);
  if (earned) models[award.id](figure);
  else guard(figure, award.tier);
  const base = earned ? BASES[award.tier]() : vinyl(0x3a3a40, { roughness: 0.6 });
  lathe(root, [[0, -0.65], [1.18, -0.65], [1.22, -0.62], [1.22, -0.54], [1.2, -0.5], [1.1, -0.46], [1.1, -0.13], [1.14, -0.1], [1.14, -0.03], [1.08, 0], [0, 0]], base, [0, 0, 0], { smooth: false });
  const name = earned || !award.hint ? award.plate ?? award.name.toUpperCase() : '? ? ?';
  const plate = lettering([name], { w: 768, h: 150, size: 92, fg: earned ? '#3d2a0b' : '#26262a', bg: earned ? '#d9ab52' : '#8a8a92', weight: 700 });
  put(root, new CylinderGeometry(1.112, 1.112, 0.235, 48, 1, true, -0.58, 1.16),
    new MeshStandardMaterial({ map: plate, metalness: 0.55, roughness: 0.38 }), [0, -0.295, 0]);
  return root;
}

/** A scene lit like a product photo. Set `stage.show(award, opts)`, then render scene and camera. */
export function createAwardStage(renderer) {
  const scene = new Scene();
  const pmrem = new PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.03).texture;
  scene.environmentIntensity = 0.55;
  pmrem.dispose();
  renderer.shadowMap.enabled = true;
  const key = new DirectionalLight(0xfff1de, 2.6);
  key.position.set(-3.2, 5.5, 5);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  Object.assign(key.shadow.camera, { left: -2.2, right: 2.2, top: 2.8, bottom: -1.6, near: 2, far: 14 });
  key.shadow.radius = 5;
  key.shadow.normalBias = 0.02;
  const rim = new DirectionalLight(new Color(0xcfe0ff), 1.8);
  rim.position.set(3.5, 3, -4);
  scene.add(key, rim);
  const camera = new PerspectiveCamera(24, 1, 0.1, 40);
  camera.position.set(0, 2.15, 9.4);
  camera.lookAt(0, 0.86, 0);

  let current = null;
  return {
    scene,
    camera,
    show(award, opts) {
      if (current) {
        scene.remove(current);
        current.traverse((o) => { if (o.isMesh) { o.geometry.dispose(); o.material.map?.dispose(); o.material.dispose(); } });
      }
      current = buildAward(award, opts);
      scene.add(current);
      return current;
    },
  };
}

/**
 * The live view of one award. mount(host, award, { earned }) shows it in `host`, swaying, and it
 * spins when dragged; it returns a function that stops it. One renderer is reused, because
 * phones only allow a few. Throws without WebGL. (The shelf and the share card use image files
 * made from the same models: npm run awards.)
 */
export function createAwardStudio() {
  const canvas = document.createElement('canvas');
  canvas.className = 'award-canvas';
  const renderer = makeRenderer(canvas, { alpha: true });
  const stage = createAwardStage(renderer);
  const ratio = renderer.getPixelRatio();
  const draw = () => renderer.render(stage.scene, stage.camera);

  return {
    mount(host, award, { earned = true } = {}) {
      const model = stage.show(award, { earned });
      host.replaceChildren(canvas);
      const size = host.clientWidth || 340;
      renderer.setPixelRatio(ratio);
      renderer.setSize(size, size, false);
      let yaw = -0.3; // where dragging has left it
      let spin = 0; // what's left of a flick
      let dragX = null;
      let last = 0;
      const view = loop((t) => {
        const dt = Math.min(0.05, Math.max(0, t - last));
        last = t;
        if (dragX === null) {
          yaw += spin * dt;
          spin *= Math.exp(-2.2 * dt);
        }
        model.rotation.y = yaw + Math.sin(t * 0.7) * 0.22; // sways gently, always facing you
        draw();
      });
      const down = (e) => { dragX = e.clientX; spin = 0; canvas.setPointerCapture?.(e.pointerId); };
      const move = (e) => {
        if (dragX === null) return;
        const turn = (e.clientX - dragX) * 0.012;
        dragX = e.clientX;
        yaw += turn;
        spin = spin * 0.6 + turn * 24;
        view.redraw();
      };
      const up = () => { dragX = null; };
      const events = [['pointerdown', down], ['pointermove', move], ['pointerup', up], ['pointercancel', up]];
      events.forEach(([name, fn]) => canvas.addEventListener(name, fn));
      return () => {
        view.stop();
        events.forEach(([name, fn]) => canvas.removeEventListener(name, fn));
        canvas.remove();
      };
    },
  };
}
