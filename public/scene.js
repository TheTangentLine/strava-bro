// 3D, loaded lazily by app.js. If WebGL isn't available the app works without it.
//
// - Background: a grey low-poly valley with pine trees, mountains and a waterfall. A lime
//   trail winds through it, and a glowing runner sits on the trail at your progress toward
//   the group's weekly target (the finish flag is the target).
// - Podium: glass columns for the top three, with a lime plane at the target's height.
import {
  ACESFilmicToneMapping, AdditiveBlending, BufferGeometry, CanvasTexture, CatmullRomCurve3,
  CircleGeometry, Color, ConeGeometry, CylinderGeometry, DirectionalLight, DodecahedronGeometry,
  DoubleSide, Float32BufferAttribute, Fog, Group, HemisphereLight, InstancedMesh, MathUtils, Mesh,
  MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, Object3D, PerspectiveCamera,
  PlaneGeometry, PMREMGenerator, PointLight, Points, PointsMaterial, RepeatWrapping, Scene,
  SphereGeometry, SRGBColorSpace, Vector3, WebGLRenderer, RoomEnvironment, RoundedBoxGeometry,
} from './vendor/three.js';

const LIME = 0xd4f04c;
const BG = 0x1c1c1e;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// The app's "Background motion" setting: 'system' follows Reduce Motion, 'on' and 'off' override it.
let motionPreference = 'system';
const motionListeners = new Set();
const reduced = () => motionPreference === 'off' || (motionPreference === 'system' && reducedMotion.matches);

export function setMotionPreference(pref) {
  const next = ['on', 'off'].includes(pref) ? pref : 'system';
  if (next === motionPreference) return;
  motionPreference = next;
  motionListeners.forEach((fn) => fn());
}

export function makeRenderer(canvas, { alpha = false } = {}) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  return renderer;
}

/**
 * Runs `frame(seconds)` every animation frame, paused while the app is hidden.
 * With Reduce Motion on it doesn't animate: it draws one still frame, and again on redraw().
 * Returns { stop, redraw }. Call redraw() whenever something on screen changes.
 */
export function loop(frame) {
  let raf = 0;
  let elapsed = 0;
  let last = 0;
  const tick = (now) => {
    raf = requestAnimationFrame(tick);
    elapsed += MathUtils.clamp((now - last) / 1000, 0, 0.1); // rAF time can be a hair behind `last`
    last = now;
    frame(elapsed);
  };
  const start = () => {
    if (raf) return;
    last = performance.now();
    raf = requestAnimationFrame(tick);
  };
  const pause = () => { cancelAnimationFrame(raf); raf = 0; };
  let queued = 0;
  const redraw = () => {
    if (raf || queued) return; // the running loop draws the change anyway
    queued = requestAnimationFrame(() => {
      queued = 0;
      frame(elapsed);
    });
  };
  const update = () => {
    if (document.visibilityState === 'visible' && !reduced()) start();
    else {
      pause();
      redraw();
    }
  };
  document.addEventListener('visibilitychange', update);
  reducedMotion.addEventListener?.('change', update);
  motionListeners.add(update);
  update();
  return {
    redraw,
    stop() {
      pause();
      cancelAnimationFrame(queued);
      document.removeEventListener('visibilitychange', update);
      reducedMotion.removeEventListener?.('change', update);
      motionListeners.delete(update);
    },
  };
}

/** A small seeded random generator, so the forest looks the same every visit. */
function random(seed) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
}

// ---------- Background: the valley ----------

const TRAIL_START = 4;
const TRAIL_END = -34;
const trailX = (z) => 2.2 * Math.sin(z * 0.16) + 0.6 * Math.sin(z * 0.41);

/** Ground height: a valley that rises on both sides, with rolling bumps. */
function groundY(x, z) {
  const valley = Math.min(7, 0.025 * (x - trailX(z)) ** 2);
  const bumps = 0.5 * Math.sin(x * 0.31 + z * 0.17) * Math.cos(z * 0.23) + 0.25 * Math.sin(x * 0.9 - z * 0.5);
  return valley + bumps;
}

export function startBackground(canvas) {
  const renderer = makeRenderer(canvas);
  const scene = new Scene();
  scene.background = new Color(BG);
  scene.fog = new Fog(BG, 22, 95);

  const camera = new PerspectiveCamera(50, 1, 0.1, 120);
  const look = new Vector3(0, 0.5, -15);

  scene.add(new HemisphereLight(0xf2f2f5, 0x202022, 1.3));
  const sun = new DirectionalLight(0xffffff, 1.8);
  sun.position.set(6, 12, 8);
  scene.add(sun);
  const rim = new DirectionalLight(LIME, 1.4); // a lime gel from behind, like a studio light
  rim.position.set(-10, 6, -16);
  scene.add(rim);

  // Ground
  const ground = new PlaneGeometry(90, 90, 70, 70);
  ground.rotateX(-Math.PI / 2);
  const gp = ground.attributes.position;
  for (let i = 0; i < gp.count; i++) gp.setY(i, groundY(gp.getX(i), gp.getZ(i)));
  ground.computeVertexNormals();
  scene.add(new Mesh(ground, new MeshStandardMaterial({ color: 0x343437, roughness: 1, flatShading: true })));

  // Mountains with snowy tops
  const rock = new MeshStandardMaterial({ color: 0x47474b, roughness: 1, flatShading: true });
  const snow = new MeshStandardMaterial({ color: 0xc9c9ce, roughness: 0.9, flatShading: true });
  for (const [x, z, r, hgt] of [[-14, -52, 13, 20], [2, -60, 16, 26], [17, -50, 12, 17], [-30, -46, 10, 14], [30, -56, 14, 21]]) {
    const m = new Mesh(new ConeGeometry(r, hgt, 7, 1), rock);
    m.position.set(x, hgt / 2 - 1, z);
    m.rotation.y = x;
    scene.add(m);
    const cap = new Mesh(new ConeGeometry(r * 0.3, hgt * 0.3, 7, 1), snow);
    cap.position.set(x, hgt - 1 - hgt * 0.15 + 0.05, z);
    cap.rotation.y = x;
    scene.add(cap);
  }

  // Waterfall: a cliff, falling water, a pool and mist
  const fall = { x: 6, z: -27 };
  const poolY = groundY(fall.x, fall.z + 2.2) + 0.05;
  const cliff = new Mesh(new DodecahedronGeometry(2.6, 0), new MeshStandardMaterial({ color: 0x5b5b60, roughness: 1, flatShading: true }));
  cliff.scale.set(1.5, 1.9, 0.7);
  cliff.position.set(fall.x, poolY + 3.4, fall.z - 1.2);
  scene.add(cliff);

  const streaks = document.createElement('canvas');
  streaks.width = 64;
  streaks.height = 256;
  const sctx = streaks.getContext('2d');
  sctx.fillStyle = '#c4c9d0';
  sctx.fillRect(0, 0, 64, 256);
  const srand = random(7);
  for (let i = 0; i < 70; i++) {
    sctx.fillStyle = `rgba(255,255,255,${0.25 + srand() * 0.6})`;
    sctx.fillRect(srand() * 64, srand() * 256, 1 + srand() * 3, 20 + srand() * 70);
  }
  const waterTex = new CanvasTexture(streaks);
  waterTex.wrapS = waterTex.wrapT = RepeatWrapping;
  waterTex.colorSpace = SRGBColorSpace;
  const water = new Mesh(
    new PlaneGeometry(1.6, 6.2, 1, 1),
    new MeshBasicMaterial({ map: waterTex, transparent: true, opacity: 0.95, side: DoubleSide, fog: true }),
  );
  water.position.set(fall.x, poolY + 3.1, fall.z + 0.7);
  water.rotation.y = 0.15;
  scene.add(water);

  const pool = new Mesh(
    new CircleGeometry(2.4, 24),
    new MeshStandardMaterial({ color: 0x8b9199, roughness: 0.15, metalness: 0.6 }),
  );
  pool.rotation.x = -Math.PI / 2;
  pool.position.set(fall.x, poolY, fall.z + 2);
  scene.add(pool);

  const MIST = 90;
  const mistGeo = new BufferGeometry();
  const mistPos = new Float32Array(MIST * 3);
  const mrand = random(11);
  const resetMist = (i, y = poolY + mrand() * 2) => {
    mistPos[i * 3] = fall.x + (mrand() - 0.5) * 3;
    mistPos[i * 3 + 1] = y;
    mistPos[i * 3 + 2] = fall.z + 1.6 + (mrand() - 0.5) * 2;
  };
  for (let i = 0; i < MIST; i++) resetMist(i);
  mistGeo.setAttribute('position', new Float32BufferAttribute(mistPos, 3));
  const mist = new Points(mistGeo, new PointsMaterial({
    color: 0xffffff, size: 0.28, transparent: true, opacity: 0.35, depthWrite: false, blending: AdditiveBlending,
  }));
  scene.add(mist);

  // Pine forest, kept off the trail and the pool
  const TREES = 260;
  const treeMat = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, flatShading: true });
  const trunkMat = new MeshStandardMaterial({ color: 0x2b2b2d, roughness: 1 });
  const lower = new InstancedMesh(new ConeGeometry(0.85, 1.8, 6), treeMat, TREES);
  const upper = new InstancedMesh(new ConeGeometry(0.6, 1.4, 6), treeMat, TREES);
  const trunks = new InstancedMesh(new CylinderGeometry(0.1, 0.14, 0.7, 5), trunkMat, TREES);
  const dummy = new Object3D();
  const shade = new Color();
  const trand = random(42);
  let placed = 0;
  for (let tries = 0; placed < TREES && tries < TREES * 10; tries++) {
    const z = 5 - trand() * 46;
    const x = (trand() - 0.5) * 46;
    if (Math.abs(x - trailX(z)) < 1.8) continue;
    if (Math.hypot(x - fall.x, z - fall.z) < 4.8) continue;
    const s = 0.7 + trand() * 0.9;
    const y = groundY(x, z);
    const spin = trand() * Math.PI;
    const place = (mesh, dy, sy = s) => {
      dummy.position.set(x, y + dy * s, z);
      dummy.rotation.set(0, spin, 0);
      dummy.scale.set(s, sy, s);
      dummy.updateMatrix();
      mesh.setMatrixAt(placed, dummy.matrix);
    };
    place(trunks, 0.35);
    place(lower, 1.4);
    place(upper, 2.3);
    shade.setScalar(0.24 + trand() * 0.22);
    lower.setColorAt(placed, shade);
    upper.setColorAt(placed, shade.clone().multiplyScalar(1.12));
    placed++;
  }
  for (const m of [lower, upper, trunks]) {
    m.count = placed;
    scene.add(m);
  }

  // The trail: a ribbon on the ground, lime up to your progress and dim after it
  const curve = new CatmullRomCurve3(
    Array.from({ length: 24 }, (_, i) => {
      const z = TRAIL_START + ((TRAIL_END - TRAIL_START) * i) / 23;
      const x = trailX(z);
      return new Vector3(x, groundY(x, z) + 0.04, z);
    }),
  );
  const SEGMENTS = 260;
  const ribbon = new BufferGeometry();
  const rPos = new Float32Array((SEGMENTS + 1) * 2 * 3);
  const index = [];
  const up = new Vector3(0, 1, 0);
  const side = new Vector3();
  for (let i = 0; i <= SEGMENTS; i++) {
    const t = i / SEGMENTS;
    const p = curve.getPointAt(t);
    side.crossVectors(curve.getTangentAt(t), up).normalize().multiplyScalar(0.16 + 0.1 * (1 - t));
    for (const [k, sign] of [[0, -1], [1, 1]]) {
      const x = p.x + side.x * sign;
      const z = p.z + side.z * sign;
      rPos.set([x, groundY(x, z) + 0.05, z], (i * 2 + k) * 3);
    }
    if (i < SEGMENTS) index.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
  }
  ribbon.setAttribute('position', new Float32BufferAttribute(rPos, 3));
  ribbon.setIndex(index);
  // The whole trail in pale grey, and the same ribbon drawn again in lime up to your progress.
  scene.add(new Mesh(ribbon, new MeshBasicMaterial({ color: 0x8d8f80, side: DoubleSide, toneMapped: false })));
  const done = new Mesh(ribbon.clone(), new MeshBasicMaterial({
    color: LIME, side: DoubleSide, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  }));
  scene.add(done);
  function paintTrail(progress) {
    done.visible = progress !== null && progress > 0;
    done.geometry.setDrawRange(0, 0);
    if (done.visible) done.geometry.setDrawRange(0, Math.round(SEGMENTS * progress) * 6);
  }

  // The finish: a post and a lime flag at the end of the trail
  const end = curve.getPointAt(1);
  const post = new Mesh(new CylinderGeometry(0.05, 0.05, 2, 6), new MeshStandardMaterial({ color: 0xdedee2 }));
  post.position.set(end.x, end.y + 1, end.z);
  scene.add(post);
  const flag = new Mesh(new PlaneGeometry(0.9, 0.55, 6, 1), new MeshBasicMaterial({ color: LIME, side: DoubleSide, toneMapped: false }));
  flag.position.set(end.x + 0.45, end.y + 1.7, end.z);
  scene.add(flag);
  const flagBase = flag.geometry.attributes.position.array.slice();

  // The runner: a glowing dot that lights up the trees around it
  const runner = new Mesh(new SphereGeometry(0.2, 24, 12), new MeshBasicMaterial({ color: LIME, toneMapped: false }));
  const glow = new PointLight(LIME, 14, 7, 1.6);
  scene.add(runner, glow);

  let progress = null; // 0..1 toward the target, or null (no target: the runner just jogs)
  let shown = 0;
  paintTrail(null);
  let redraw = () => {}; // set once the loop starts
  let baseFov = 50;
  let walked = 0; // eased scroll position, 0..1

  /** How far down the page you are, 0..1, so the walk spans the whole page on any screen. */
  function scrollFraction() {
    const max = document.documentElement.scrollHeight - window.innerHeight;
    return max > 0 ? MathUtils.clamp(window.scrollY / max, 0, 1) : 0;
  }

  function resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    baseFov = w / h < 0.7 ? 58 : 45;
    camera.fov = baseFov;
    camera.updateProjectionMatrix();
    redraw();
  }
  resize();
  window.addEventListener('resize', resize);

  const p = new Vector3();
  const { stop, redraw: redrawFrame } = loop((t) => {
    // The runner eases toward your progress; with no target it jogs the trail on a loop.
    const goal = progress === null ? (t * 0.012) % 1 : Math.max(0.01, progress);
    shown = reduced() || progress === null ? goal : MathUtils.lerp(shown, goal, 0.03);
    curve.getPointAt(MathUtils.clamp(shown, 0, 1), p);
    runner.position.set(p.x, p.y + 0.25 + Math.abs(Math.sin(t * 6)) * 0.08, p.z);
    glow.position.set(p.x, p.y + 0.8, p.z);

    waterTex.offset.y = (t * 0.9) % 1;
    const mp = mistGeo.attributes.position;
    for (let i = 0; i < MIST; i++) {
      mistPos[i * 3 + 1] += 0.01 + (i % 5) * 0.002;
      if (mistPos[i * 3 + 1] > poolY + 2.5) resetMist(i, poolY);
    }
    mp.needsUpdate = true;

    const fp = flag.geometry.attributes.position;
    for (let i = 0; i < fp.count; i++) {
      const x = flagBase[i * 3];
      fp.setZ(i, Math.sin(x * 5 + t * 4) * 0.06 * (x + 0.45));
    }
    fp.needsUpdate = true;

    // Scrolling the page walks the camera down the trail and zooms in, gliding after your finger.
    // Phones (tall and narrow) walk further and zoom more, so it reads as clearly as on an iPad.
    const goalWalk = reduced() ? 0 : scrollFraction();
    walked = reduced() ? goalWalk : MathUtils.lerp(walked, goalWalk, 0.08);
    const portrait = camera.aspect < 0.7;
    const walk = walked * (portrait ? 11 : 7);
    camera.position.set(Math.sin(t * 0.08) * 0.6, 9.5 - walk * 0.35, 17 - walk);
    const fov = baseFov - walked * (portrait ? 14 : 8);
    if (Math.abs(camera.fov - fov) > 0.01) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }
    camera.lookAt(look);
    renderer.render(scene, camera);
  });
  redraw = redrawFrame;

  return {
    /** 0..1 toward the weekly target, or null when there's no target. */
    setProgress(value) {
      const next = value === null || value === undefined ? null : MathUtils.clamp(value, 0, 1);
      if (next === progress) return;
      if (progress === null && next !== null) shown = 0;
      progress = next;
      paintTrail(progress);
      redraw();
    },
    dispose() {
      stop();
      window.removeEventListener('resize', resize);
      renderer.dispose();
    },
  };
}

// ---------- Podium ----------

function studioEnvironment(renderer) {
  const pmrem = new PMREMGenerator(renderer);
  const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  return env;
}

const glass = (overrides = {}) => new MeshPhysicalMaterial({
  color: 0xe6e8ee,
  metalness: 0,
  roughness: 0.08,
  transmission: 1,
  thickness: 1.4,
  ior: 1.5,
  clearcoat: 1,
  clearcoatRoughness: 0.05,
  iridescence: 0.25,
  iridescenceIOR: 1.3,
  envMapIntensity: 1.2,
  ...overrides,
});

const chrome = (overrides = {}) => new MeshPhysicalMaterial({
  color: 0x9a9ca3,
  metalness: 1,
  roughness: 0.18,
  clearcoat: 1,
  clearcoatRoughness: 0.1,
  ...overrides,
});

/**
 * A glass podium for the top three, in a card. update([first, second, third], youPlace, target)
 * animates the column heights; `youPlace` (0, 1, 2 or -1) tints your column lime, and
 * `target` (same unit as the values, or null) shows a lime plane at that height.
 */
export function createPodium(host) {
  const canvas = document.createElement('canvas');
  canvas.className = 'podium-canvas';
  host.append(canvas);

  const renderer = makeRenderer(canvas, { alpha: true });
  renderer.setClearColor(0x000000, 0);
  const scene = new Scene();
  scene.environment = studioEnvironment(renderer);

  const camera = new PerspectiveCamera(30, 2, 0.1, 50);
  camera.position.set(0, 2.4, 9.5);
  camera.lookAt(0, 1.1, 0);

  const light = new DirectionalLight(0xffffff, 1.6);
  light.position.set(2, 6, 5);
  scene.add(light);
  const rim = new DirectionalLight(LIME, 2.6);
  rim.position.set(-5, 3, -3);
  scene.add(rim);

  const group = new Group();
  scene.add(group);

  // Visual order left to right: 2nd, 1st, 3rd.
  const slots = [{ place: 1, x: -1.55 }, { place: 0, x: 0 }, { place: 2, x: 1.55 }];
  const MAX_H = 2.6;
  const MIN_H = 0.12;
  const columns = slots.map(({ place, x }) => {
    const material = place === 0
      ? glass({ color: 0xffffff, iridescence: 0.5, thickness: 2 })
      : glass({ color: 0xc9ccd3, roughness: 0.14 });
    const mesh = new Mesh(new RoundedBoxGeometry(1.25, 1, 1.25, 6, 0.16), material);
    mesh.position.x = x;
    group.add(mesh);
    const cap = new Mesh(new SphereGeometry(0.16, 32, 16), chrome({ color: place === 0 ? LIME : 0x8e8e93 }));
    cap.position.x = x;
    group.add(cap);
    return { place, mesh, cap, material, height: MIN_H, target: MIN_H };
  });

  const base = new Mesh(new RoundedBoxGeometry(5, 0.14, 1.8, 4, 0.06), chrome({ color: 0x3a3a3c, roughness: 0.3 }));
  base.position.y = -0.07;
  group.add(base);

  const goalPlane = new Mesh(
    new RoundedBoxGeometry(5.2, 0.03, 1.9, 2, 0.01),
    new MeshBasicMaterial({ color: LIME, transparent: true, opacity: 0.35, depthWrite: false }),
  );
  goalPlane.visible = false;
  group.add(goalPlane);
  let goalHeight = 0;
  let goalTarget = 0;
  let redraw = () => {}; // set once the loop starts

  function resize() {
    const w = host.clientWidth || 300;
    const h = host.clientHeight || 170;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    redraw();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();

  function place(col) {
    col.mesh.scale.y = col.height;
    col.mesh.position.y = col.height / 2;
    col.cap.position.y = col.height + 0.28;
    col.cap.visible = col.target > MIN_H + 0.01;
  }

  const { stop, redraw: redrawFrame } = loop((t) => {
    const ease = (from, to) => (reduced() ? to : MathUtils.lerp(from, to, 0.08));
    for (const col of columns) {
      col.height = ease(col.height, col.target);
      place(col);
      col.cap.position.y += Math.sin(t * 1.6 + col.place) * 0.05;
    }
    goalHeight = ease(goalHeight, goalTarget);
    goalPlane.position.y = goalHeight;
    goalPlane.material.opacity = 0.28 + Math.sin(t * 2) * 0.07;
    group.rotation.y = Math.sin(t * 0.35) * 0.22;
    renderer.render(scene, camera);
  });
  redraw = redrawFrame;

  return {
    element: canvas,
    update(values, youPlace = -1, target = null) {
      const top = Math.max(...values, target || 0, 0);
      const height = (value) => (top > 0 ? MIN_H + (MAX_H - MIN_H) * (value / top) : MIN_H);
      for (const col of columns) {
        col.target = height(values[col.place] ?? 0);
        const you = col.place === youPlace;
        col.material.attenuationColor = new Color(you ? LIME : 0xffffff);
        col.material.attenuationDistance = you ? 0.9 : Infinity;
        col.material.emissive = new Color(you ? 0x3a4a00 : 0x000000);
      }
      goalPlane.visible = Boolean(target);
      goalTarget = target ? height(target) : 0;
      redraw();
    },
    dispose() {
      stop();
      observer.disconnect();
      renderer.dispose();
    },
  };
}
