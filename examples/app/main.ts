// A simple VRM viewer: open or drop a model, orbit around it, try its
// expressions, play animations (.vrma, .bvh, .fbx). `?model=<url>` loads a model at start,
// `?backend=webgl2` (or webgpu) picks the renderer.
import { Engine, Scene, VRM, VRMAnimation, type Scenery, type ToneMapping, type VRMAnimationAction, type VRMSource } from '@vrmjs/vrm';
import { demoRoom } from './room.ts';

declare global {
  interface Window {
    /** Exposed for tests and for poking at things from devtools. */
    app?: {
      engine: Engine;
      scene: Scene;
      vrm: () => VRM | null;
      Scene: typeof Scene;
      VRMAnimation: typeof VRMAnimation;
      demoRoom: typeof demoRoom;
      addScenery: (source: File | string, others?: File[]) => Promise<void>;
    };
  }
}

const $ = <T extends HTMLElement>(id: string): T => document.querySelector<T>(`#${id}`)!;
const canvas = $<HTMLCanvasElement>('canvas');
const empty = $('empty');
const hud = $('hud');
const message = $('message');
const info = $('info');
const warnings = $('warnings');
const warningsTitle = $('warningsTitle');
const expressions = $('expressions');
const animationInfo = $('animationInfo');
const stopAnimation = $<HTMLButtonElement>('stopAnimation');
const idle = $<HTMLInputElement>('idle');
const look = $<HTMLInputElement>('look');
const shadows = $<HTMLInputElement>('shadows');
const wind = $<HTMLInputElement>('wind');
const physics = $<HTMLInputElement>('physics');
const lightAngle = $<HTMLInputElement>('lightAngle');
const brightness = $<HTMLInputElement>('brightness');

const room = $<HTMLInputElement>('room');
const sky = $<HTMLInputElement>('sky');
const fog = $<HTMLInputElement>('fog');
const sceneryLights = $<HTMLInputElement>('sceneryLights');
const toneMapping = $<HTMLSelectElement>('toneMapping');
const cameraPreset = $<HTMLSelectElement>('cameraPreset');
const sceneryInfo = $('sceneryInfo');
const clearScenery = $<HTMLButtonElement>('clearScenery');

const params = new URLSearchParams(location.search);

let vrm: VRM | null = null;
let animation: VRMAnimation | null = null;
let action: VRMAnimationAction | null = null;
/** Expression weights set with the sliders. */
const weights = new Map<string, number>();
/** Counts loads, so a slow one that was overtaken is thrown away. */
let loadId = 0;

function fail(error: unknown): void {
  message.textContent = error instanceof Error ? error.message : String(error);
  console.error(error);
}

// --- Camera: orbit around a target -----------------------------------------

const HOME = { target: [0, 0.9, 0] as [number, number, number], yaw: 0, pitch: 0.08, distance: 3.6 };
const orbit = { target: [...HOME.target] as [number, number, number], yaw: HOME.yaw, pitch: HOME.pitch, distance: HOME.distance };

type Orbit = typeof HOME;
const PRESETS: Record<string, Orbit> = {
  front: HOME,
  closeup: { target: [0, 1.35, 0], yaw: 0.25, pitch: 0.05, distance: 1.1 },
  side: { target: [0, 1.0, 0], yaw: 1.1, pitch: 0.15, distance: 3.2 },
  wide: { target: [0, 1.2, -0.8], yaw: -0.35, pitch: 0.3, distance: 5.2 },
};
/** A glide towards a preset, eased over `seconds`. */
let glide: { from: Orbit; to: Orbit; elapsed: number; seconds: number } | null = null;

function resetView(): void {
  glide = null;
  cameraPreset.value = '';
  orbit.target = [...HOME.target];
  orbit.yaw = HOME.yaw;
  orbit.pitch = HOME.pitch;
  orbit.distance = HOME.distance;
}

function glideTo(name: string, seconds = 0.8): void {
  const to = PRESETS[name];
  if (!to) return;
  // Turn the short way round.
  const yaw = orbit.yaw + Math.atan2(Math.sin(to.yaw - orbit.yaw), Math.cos(to.yaw - orbit.yaw));
  glide = { from: structuredClone(orbit), to: { ...to, yaw }, elapsed: 0, seconds };
}

function stepGlide(dt: number): void {
  if (!glide) return;
  glide.elapsed += dt;
  const t = Math.min(glide.elapsed / glide.seconds, 1);
  const k = t * t * (3 - 2 * t);
  const mix = (a: number, b: number): number => a + (b - a) * k;
  const { from, to } = glide;
  orbit.target = [mix(from.target[0], to.target[0]), mix(from.target[1], to.target[1]), mix(from.target[2], to.target[2])];
  orbit.yaw = mix(from.yaw, to.yaw);
  orbit.pitch = mix(from.pitch, to.pitch);
  orbit.distance = mix(from.distance, to.distance);
  if (t >= 1) glide = null;
}

function applyCamera(engine: Engine): void {
  const cp = Math.cos(orbit.pitch);
  const [tx, ty, tz] = orbit.target;
  engine.camera.target = [tx, ty, tz];
  // Avatars face +Z, so yaw 0 puts the camera in front of them.
  engine.camera.position = [
    tx + Math.sin(orbit.yaw) * cp * orbit.distance,
    ty + Math.sin(orbit.pitch) * orbit.distance,
    tz + Math.cos(orbit.yaw) * cp * orbit.distance,
  ];
}

function setupOrbit(): void {
  const pointers = new Map<number, { x: number; y: number }>();
  let pinch = 0;
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('pointerdown', (e) => {
    // Taking the camera by hand ends a glide and leaves the preset.
    glide = null;
    cameraPreset.value = '';
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    pinch = 0;
  });
  const release = (e: PointerEvent): void => {
    pointers.delete(e.pointerId);
    pinch = 0;
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('pointermove', (e) => {
    const last = pointers.get(e.pointerId);
    if (!last) return;
    const dx = e.clientX - last.x;
    const dy = e.clientY - last.y;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      // Two fingers: pinch to zoom.
      const [a, b] = [...pointers.values()];
      const spread = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      if (pinch > 0 && spread > 0) orbit.distance = Math.min(Math.max((orbit.distance * pinch) / spread, 0.2), 30);
      pinch = spread;
      return;
    }
    if (e.buttons & 2 || e.shiftKey) {
      // Move the target in the view plane.
      const scale = (orbit.distance * 1.1) / canvas.clientHeight;
      const right = [Math.cos(orbit.yaw), 0, -Math.sin(orbit.yaw)];
      orbit.target[0] -= right[0]! * dx * scale;
      orbit.target[2] -= right[2]! * dx * scale;
      orbit.target[1] += dy * scale;
    } else {
      orbit.yaw -= dx * 0.008;
      orbit.pitch = Math.min(Math.max(orbit.pitch + dy * 0.008, -1.5), 1.5);
    }
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      orbit.distance = Math.min(Math.max(orbit.distance * Math.exp(e.deltaY * 0.0012), 0.2), 30);
    },
    { passive: false },
  );
}

// --- Scene settings ---------------------------------------------------------

function applyScene(engine: Engine): void {
  const yaw = (Number(lightAngle.value) * Math.PI) / 180;
  const level = Number(brightness.value) / 100;
  engine.light = { position: [Math.sin(yaw) * 2.3, 2.9, Math.cos(yaw) * 2.3], target: [0, 1, 0], color: [1, 1, 1], intensity: Math.PI * level };
  engine.ambient.intensity = 0.3 * Math.PI * level;
  engine.shadow = { enabled: shadows.checked, mapSize: 2048, radius: 2 };
  engine.wind = wind.checked ? [0.45, 0, 0.15] : [0, 0, 0];
  engine.windTurbulence = { strength: 0.8, frequency: 0.6, scale: 1.5 };
  // The sky: a backdrop behind everything, and soft light from all around.
  engine.environment = {
    skyColor: [0.45, 0.65, 1],
    horizonColor: [0.95, 0.9, 0.85],
    groundColor: [0.32, 0.3, 0.28],
    intensity: sky.checked ? 0.5 : 0,
    background: sky.checked,
  };
  // Fog in the backdrop's colour, so the far end of a room fades into it.
  engine.fog = fog.checked ? { color: sky.checked ? [0.78, 0.83, 0.92] : [engine.background[0], engine.background[1], engine.background[2]], near: 4, far: 30 } : null;
  engine.toneMapping = toneMapping.value as ToneMapping;
  for (const item of scene?.scenery ?? []) item.lightsEnabled = sceneryLights.checked;
  if (vrm) vrm.springs.physics = { frameRateIndependent: physics.checked, boneCollision: physics.checked };
}

// --- Loading ----------------------------------------------------------------

function describe(model: VRM, label: string, engine: Engine): string {
  const lines = [label];
  if (model.meta) {
    lines.push(`Name: ${model.meta.name || '(unnamed)'}`);
    if (model.meta.authors.length) lines.push(`Author: ${model.meta.authors.join(', ')}`);
    if (model.meta.version) lines.push(`Version: ${model.meta.version}`);
    if (model.meta.licenseUrl) lines.push(`License: ${model.meta.licenseUrl}`);
  }
  lines.push(`Format: ${model.metaVersion === '1' ? 'VRM 1.0' : model.metaVersion === '0' ? 'VRM 0.x' : 'glTF (no VRM data)'}`);
  lines.push(`Expressions: ${model.expressions.names.length}, spring joints: ${model.springs.jointCount}, materials: ${model.materials.names.length}`);
  lines.push(`Renderer: ${engine.backend.kind === 'webgpu' ? 'WebGPU' : 'WebGL2'}`);
  return lines.join('\n');
}

function buildExpressions(model: VRM): void {
  weights.clear();
  expressions.textContent = '';
  if (model.expressions.names.length === 0) {
    expressions.textContent = 'none';
    return;
  }
  expressions.classList.remove('hint');
  for (const name of model.expressions.names) {
    const row = document.createElement('label');
    row.className = 'slider';
    const text = document.createElement('span');
    text.textContent = name;
    text.title = name;
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    slider.value = '0';
    slider.addEventListener('input', () => weights.set(name, Number(slider.value) / 100));
    row.append(text, slider);
    expressions.append(row);
  }
}

function clearAnimation(): void {
  action?.stop();
  action = null;
  animation?.dispose();
  animation = null;
  animationInfo.textContent = 'none loaded';
  stopAnimation.hidden = true;
}

async function loadModel(engine: Engine, source: VRMSource, label: string): Promise<void> {
  const id = ++loadId;
  message.textContent = '';
  info.textContent = `loading ${label}…`;
  let next: VRM;
  try {
    next = await VRM.load(source, { engine });
  } catch (error) {
    if (id === loadId) info.textContent = vrm ? info.dataset.last ?? '' : 'none loaded';
    throw error;
  }
  if (id !== loadId) {
    next.dispose();
    return;
  }
  clearAnimation();
  vrm?.dispose();
  vrm = next;
  empty.hidden = true;
  info.textContent = info.dataset.last = describe(next, label, engine);
  warningsTitle.hidden = next.warnings.length === 0;
  warnings.textContent = next.warnings.join('\n');
  buildExpressions(next);
  applyScene(engine);
  resetView();
}

async function loadAnimation(engine: Engine, source: VRMSource, label: string): Promise<void> {
  if (!vrm) throw new Error('Load a model before an animation.');
  message.textContent = '';
  const target = vrm;
  const next = await VRMAnimation.load(source, { engine });
  if (vrm !== target) {
    next.dispose();
    return;
  }
  clearAnimation();
  animation = next;
  action = target.play(next, { fadeIn: 0.3 });
  animationInfo.textContent = `${label} (${next.duration.toFixed(1)} s, looping)`;
  stopAnimation.hidden = false;
}

// --- Scenery ----------------------------------------------------------------

let scene: Scene | undefined;
let demo: Scenery | null = null;
/** Counts room toggles, so a slow load that was switched off again is dropped. */
let roomId = 0;

function describeScenery(): void {
  const items = scene!.scenery;
  sceneryInfo.textContent = items.length ? items.map((s) => s.name).join(', ') : 'none';
  clearScenery.hidden = !items.some((s) => s !== demo);
}

async function setRoom(on: boolean): Promise<void> {
  const id = ++roomId;
  if (!on) {
    if (demo) scene!.remove(demo);
    demo = null;
    describeScenery();
    return;
  }
  // `?detail=64` makes the room heavy (about half a million triangles).
  const added = await scene!.add(demoRoom(Number(params.get('detail')) || 4), { name: 'demo room' });
  if (id !== roomId) {
    scene!.remove(added);
    return;
  }
  demo = added;
  describeScenery();
}

/** Adds a model as scenery. `others` are the files it came with: a .gltf finds its .bin and images among them. */
async function addScenery(source: File | string, others: File[] = []): Promise<void> {
  message.textContent = '';
  const added = await scene!.add(source, { files: others, lights: sceneryLights.checked });
  if (added.model.warnings.length) console.warn(`${added.name}:\n${added.model.warnings.join('\n')}`);
  describeScenery();
}

/** Replaces the scenery, lights and cameras with a saved scene's. */
async function openScene(engine: Engine, file: File | string): Promise<void> {
  message.textContent = '';
  const loaded = await Scene.load(file, { engine });
  scene?.dispose();
  scene = loaded;
  demo = null;
  room.checked = false;
  sky.checked = Boolean(engine.environment.background);
  fog.checked = engine.fog !== null;
  toneMapping.value = engine.toneMapping;
  if (window.app) window.app.scene = scene;
  describeScenery();
}

async function saveScene(): Promise<void> {
  const blob = await scene!.save();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'scene.vrmscene';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

/** Opens what was dropped or picked: each file by its kind. */
function openFiles(engine: Engine, files: File[]): void {
  for (const file of files) {
    const name = file.name.toLowerCase();
    let task: Promise<void> | null = null;
    if (/\.(vrma|bvh|fbx)$/.test(name)) task = loadAnimation(engine, file, file.name);
    else if (name.endsWith('.vrm')) task = loadModel(engine, file, file.name);
    // A plain .glb or .gltf is scenery.
    else if (name.endsWith('.glb') || name.endsWith('.gltf')) task = addScenery(file, files);
    else if (name.endsWith('.vrmscene') || name.endsWith('.zip') || name.endsWith('.json')) task = openScene(engine, file);
    task?.catch(fail);
  }
}

// --- Per-frame --------------------------------------------------------------

let clock = 0;
function pose(dt: number): void {
  clock += dt;
  if (!vrm) return;
  const h = vrm.humanoid;
  if (h && !action) {
    if (idle.checked) {
      // Arms down from the T-pose, breathing and a slow sway.
      const t = clock;
      h.setEuler('leftUpperArm', 0, 0, -1.2 + Math.sin(t * 1.3) * 0.05);
      h.setEuler('rightUpperArm', 0, 0, 1.2 - Math.sin(t * 1.3) * 0.05);
      h.setEuler('leftLowerArm', 0, -0.25, 0);
      h.setEuler('rightLowerArm', 0, 0.25, 0);
      h.setEuler('spine', Math.sin(t * 1.6) * 0.02, Math.sin(t * 0.7) * 0.05, 0);
      h.setEuler('head', Math.sin(t * 0.9) * 0.05, Math.sin(t * 0.5) * 0.15, Math.sin(t * 0.8) * 0.04);
    } else {
      h.resetPose();
    }
  }
  // The sliders' weights; an idle blink when the blink slider is at rest.
  const phase = clock % 4;
  const blink = idle.checked && !action && phase < 0.15 ? Math.sin((phase / 0.15) * Math.PI) : 0;
  for (const name of vrm.expressions.names) {
    const weight = weights.get(name) ?? 0;
    vrm.expressions.set(name, name === 'blink' ? Math.max(weight, blink) : weight);
  }
  if (vrm.lookAt) vrm.lookAt.target = look.checked ? vrm.engine.camera.position : null;
}

// --- Start ------------------------------------------------------------------

try {
  const wanted = params.get('backend');
  // `?gpuTiming` measures GPU pass times (WebGPU): read `app.engine.backend.gpuTimings` in devtools.
  // `?antialias=0` turns edge smoothing off.
  const engine = await Engine.create(canvas, {
    backend: wanted === 'webgl2' || wanted === 'webgpu' ? wanted : 'auto',
    gpuTiming: params.has('gpuTiming'),
    antialias: params.get('antialias') !== '0',
  });
  setupOrbit();
  applyScene(engine);

  let frames = 0;
  let since = performance.now();
  scene = new Scene(engine);
  window.app = { engine, scene, vrm: () => vrm, Scene, VRMAnimation, demoRoom, addScenery };
  engine.onFrame = (dt) => {
    stepGlide(dt);
    applyCamera(engine);
    pose(dt);
    frames++;
    const now = performance.now();
    if (now - since >= 500) {
      hud.textContent = `${Math.round((frames * 1000) / (now - since))} fps · ${engine.backend.kind}`;
      frames = 0;
      since = now;
    }
  };
  engine.start();

  for (const control of [shadows, wind, physics, lightAngle, brightness, sky, fog, sceneryLights, toneMapping]) {
    control.addEventListener('input', () => applyScene(engine));
  }
  room.addEventListener('input', () => setRoom(room.checked).catch(fail));
  cameraPreset.addEventListener('input', () => glideTo(cameraPreset.value));
  clearScenery.addEventListener('click', () => {
    for (const item of scene!.scenery) if (item !== demo) scene!.remove(item);
    describeScenery();
  });
  const sceneryFile = $<HTMLInputElement>('sceneryFile');
  $('openScenery').addEventListener('click', () => sceneryFile.click());
  sceneryFile.addEventListener('change', () => {
    openFiles(engine, [...(sceneryFile.files ?? [])]);
    sceneryFile.value = '';
  });
  const sceneFile = $<HTMLInputElement>('sceneFile');
  $('saveScene').addEventListener('click', () => saveScene().catch(fail));
  $('openScene').addEventListener('click', () => sceneFile.click());
  sceneFile.addEventListener('change', () => {
    if (sceneFile.files?.[0]) openScene(engine, sceneFile.files[0]).catch(fail);
    sceneFile.value = '';
  });
  // `?scenery=<url>` adds a model as scenery (a .glb, or a .gltf with its files beside it).
  for (const url of params.getAll('scenery')) addScenery(url).catch(fail);
  if (params.has('room')) {
    room.checked = true;
    setRoom(true).catch(fail);
  }
  $('resetView').addEventListener('click', resetView);
  stopAnimation.addEventListener('click', clearAnimation);

  const file = $<HTMLInputElement>('file');
  const animationFile = $<HTMLInputElement>('animationFile');
  $('open').addEventListener('click', () => file.click());
  $('openAnimation').addEventListener('click', () => animationFile.click());
  for (const input of [file, animationFile]) {
    input.addEventListener('change', () => {
      openFiles(engine, [...(input.files ?? [])]);
      input.value = '';
    });
  }

  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) document.body.classList.remove('dragging');
  });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    openFiles(engine, [...(e.dataTransfer?.files ?? [])]);
  });

  const initial = params.get('model');
  if (initial) loadModel(engine, initial, initial.split('/').pop() ?? initial).catch(fail);
} catch (error) {
  empty.textContent = 'Could not start the renderer.';
  fail(error);
}
