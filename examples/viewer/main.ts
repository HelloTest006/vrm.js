import { Engine, VRM, VRMAnimation, type VRMAnimationAction, type VRMSource } from '@vrmjs/vrm';

declare global {
  interface Window {
    /** Exposed for tests and for poking at the engine from devtools. */
    engine?: Engine;
    vrm?: VRM;
    viewerError?: string;
    /** Loads a model; resolves once it is in the world. */
    loadModel?: (source: VRMSource) => Promise<VRM>;
  }
}

const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
const status = document.querySelector<HTMLDivElement>('#status')!;
const picker = document.querySelector<HTMLSelectElement>('#model')!;
const animate = document.querySelector<HTMLInputElement>('#animate')!;
const wind = document.querySelector<HTMLInputElement>('#wind')!;
const expressionPicker = document.querySelector<HTMLSelectElement>('#expression')!;
const lightAngle = document.querySelector<HTMLInputElement>('#light')!;
const ambientLevel = document.querySelector<HTMLInputElement>('#ambient')!;
const shadows = document.querySelector<HTMLInputElement>('#shadows')!;
const lookAtCamera = document.querySelector<HTMLInputElement>('#look')!;
const playAnimation = document.querySelector<HTMLInputElement>('#play')!;
const viewPicker = document.querySelector<HTMLSelectElement>('#view')!;

/** Key light circling the avatar at 40 degrees elevation; ambient up to pi (as three.js AmbientLight intensity). */
function applyLights(engine: Engine): void {
  const yaw = (Number(lightAngle.value) * Math.PI) / 180;
  const elevation = (40 * Math.PI) / 180;
  const c = Math.cos(elevation);
  engine.light.direction = [-Math.sin(yaw) * c, -Math.sin(elevation), -Math.cos(yaw) * c];
  engine.ambient.intensity = (Number(ambientLevel.value) / 100) * Math.PI;
  // Fitted to the avatar every frame; a soft two-texel filter.
  engine.shadow = { enabled: shadows.checked, mapSize: 2048, radius: 2 };
}
const params = new URLSearchParams(location.search);

// ---- Orbit camera ----
const orbit = { yaw: 0, pitch: 0.05, distance: 3.2, target: [0, 0.85, 0] as [number, number, number] };

function applyOrbit(engine: Engine): void {
  const cp = Math.cos(orbit.pitch);
  engine.camera.position = [
    orbit.target[0] + Math.sin(orbit.yaw) * cp * orbit.distance,
    orbit.target[1] + Math.sin(orbit.pitch) * orbit.distance,
    orbit.target[2] + Math.cos(orbit.yaw) * cp * orbit.distance,
  ];
  engine.camera.target = [...orbit.target];
}

function installOrbitControls(engine: Engine): void {
  let dragging: { x: number; y: number; pan: boolean } | null = null;
  canvas.addEventListener('pointerdown', (e) => {
    dragging = { x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragging.x;
    const dy = e.clientY - dragging.y;
    dragging.x = e.clientX;
    dragging.y = e.clientY;
    if (dragging.pan) {
      orbit.target[1] += dy * 0.002 * orbit.distance;
    } else {
      orbit.yaw -= dx * 0.008;
      orbit.pitch = Math.max(-1.4, Math.min(1.4, orbit.pitch + dy * 0.006));
    }
    applyOrbit(engine);
  });
  canvas.addEventListener('pointerup', () => (dragging = null));
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      orbit.distance = Math.max(0.3, Math.min(20, orbit.distance * Math.exp(e.deltaY * 0.001)));
      applyOrbit(engine);
    },
    { passive: false },
  );
}

// ---- Idle motion: arms relaxed, a little sway, blinking ----
let clock = 0;

function idle(dt: number): void {
  // Gusty wind from the avatar's left, in gravity units.
  const gust = wind.checked ? 0.6 + 0.4 * Math.sin(clock * 1.7) * Math.sin(clock * 0.6) : 0;
  window.engine!.wind = [gust, 0, gust * 0.3];
  const vrm = loaded;
  if (!vrm?.humanoid) return;
  const h = vrm.humanoid;
  // `?paused` (used by the smoke test) keeps the rest pose.
  const moving = animate.checked && !params.has('paused');
  if (!moving) {
    h.resetPose();
  }
  clock += dt;
  if (moving) {
    const t = clock;
    h.setEuler('leftUpperArm', 0, 0, -1.2 + Math.sin(t * 1.3) * 0.05);
    h.setEuler('rightUpperArm', 0, 0, 1.2 - Math.sin(t * 1.3) * 0.05);
    h.setEuler('leftLowerArm', 0, -0.25, 0);
    h.setEuler('rightLowerArm', 0, 0.25, 0);
    h.setEuler('spine', Math.sin(t * 1.6) * 0.02, Math.sin(t * 0.7) * 0.05, 0);
    h.setEuler('head', Math.sin(t * 0.9) * 0.05, Math.sin(t * 0.5) * 0.15, Math.sin(t * 0.8) * 0.04);
    const rest = h.restHipsPosition;
    h.setHipsPosition(rest[0] + Math.sin(t * 0.8) * 0.01, rest[1] + Math.sin(t * 1.6) * 0.004, rest[2]);
  }
  // A blink every 4 s, 0.15 s long, unless an expression is chosen.
  const chosen = expressionPicker.value;
  const phase = clock % 4;
  const blink = moving && !chosen && phase < 0.15 ? Math.sin((phase / 0.15) * Math.PI) : 0;
  for (const name of vrm.expressions.names) vrm.expressions.set(name, name === chosen ? 1 : name === 'blink' ? blink : 0);
  if (vrm.lookAt) {
    vrm.lookAt.target = lookAtCamera.checked ? window.engine!.camera.position : null;
    vrm.lookAt.yaw = vrm.lookAt.pitch = 0;
  }
}

// ---- Animation (.vrma): plays over the idle motion, fading in and out ----
let animation: VRMAnimation | null = null;
let action: VRMAnimationAction | null = null;

async function setAnimation(engine: Engine, source: VRMSource | null): Promise<void> {
  if (source !== null) {
    const next = await VRMAnimation.load(source, { engine });
    for (const warning of next.warnings) console.warn(warning);
    action = null; // disposing the old clip stops its actions
    animation?.dispose();
    animation = next;
  }
  updateAction(engine);
}

function updateAction(engine: Engine): void {
  if (!loaded) return;
  if (playAnimation.checked && animation === null) {
    setAnimation(engine, '/models/test.vrma').catch(showError);
    return;
  }
  if (playAnimation.checked && animation && action?.animation !== animation) {
    const next = loaded.play(animation, { fadeIn: action ? 0 : 0.3 });
    if (action?.active) action.crossFadeTo(next, 0.3);
    action = next;
  } else if (!playAnimation.checked && action) {
    action.stop(0.3);
    action = null;
  }
}

// ---- Loading ----
let loaded: VRM | null = null;

async function load(engine: Engine, source: VRMSource): Promise<VRM> {
  status.textContent = 'loading…';
  const started = performance.now();
  const vrm = await VRM.load(source, { engine });
  loaded?.dispose();
  loaded = vrm;
  action = null;
  vrm.view = viewPicker.value as VRM['view'];
  updateAction(engine);
  expressionPicker.replaceChildren(new Option('no expression', ''), ...vrm.expressions.names.map((n) => new Option(n, n)));
  window.vrm = vrm;
  const name = vrm.meta?.name || 'glTF model';
  const authors = vrm.meta?.authors.join(', ');
  status.textContent =
    `${name}${authors ? ` by ${authors}` : ''} · VRM ${vrm.specVersion ?? '-'} · ` +
    `${Math.round(performance.now() - started)} ms · ${engine.backend.kind}` +
    (vrm.warnings.length ? `\n${vrm.warnings.length} warning(s), see console` : '');
  for (const warning of vrm.warnings) console.warn(warning);
  return vrm;
}

try {
  // ?backend=webgl2 (or webgpu) forces a renderer; the default picks WebGPU when it is available.
  const wanted = new URLSearchParams(location.search).get('backend');
  const engine = await Engine.create(canvas, { backend: wanted === 'webgl2' || wanted === 'webgpu' ? wanted : 'auto' });
  window.engine = engine;
  applyLights(engine);
  lightAngle.addEventListener('input', () => applyLights(engine));
  ambientLevel.addEventListener('input', () => applyLights(engine));
  shadows.addEventListener('change', () => applyLights(engine));
  engine.onFrame = idle;
  applyOrbit(engine);
  installOrbitControls(engine);
  window.loadModel = (source) => load(engine, source);
  playAnimation.addEventListener('change', () => updateAction(engine));
  viewPicker.addEventListener('change', () => {
    if (loaded) loaded.view = viewPicker.value as VRM['view'];
  });

  const initial = params.get('model') ?? picker.value;
  picker.value = initial;
  picker.addEventListener('change', () => {
    load(engine, picker.value).catch(showError);
  });

  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', () => document.body.classList.remove('dragging'));
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    const file = e.dataTransfer?.files[0];
    if (file?.name.toLowerCase().endsWith('.vrma')) {
      playAnimation.checked = true;
      setAnimation(engine, file).catch(showError);
    } else if (file) {
      load(engine, file).catch(showError);
    }
  });

  // `?paused` leaves the loop off so a test can drive frames itself.
  if (!params.has('paused')) engine.start();
  if (!params.has('empty')) await load(engine, initial);
} catch (error) {
  showError(error);
}

function showError(error: unknown): void {
  window.viewerError = String(error);
  status.textContent = String(error);
  console.error(error);
}
