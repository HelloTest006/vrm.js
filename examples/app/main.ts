// A simple VRM viewer: open or drop a model, orbit around it, try its
// expressions, play .vrma animations. `?model=<url>` loads a model at start,
// `?backend=webgl2` (or webgpu) picks the renderer.
import { Engine, VRM, VRMAnimation, type VRMAnimationAction, type VRMSource } from '@vrmjs/vrm';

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

function resetView(): void {
  orbit.target = [...HOME.target];
  orbit.yaw = HOME.yaw;
  orbit.pitch = HOME.pitch;
  orbit.distance = HOME.distance;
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

function openFile(engine: Engine, file: File): void {
  const name = file.name.toLowerCase();
  const task = name.endsWith('.vrma') ? loadAnimation(engine, file, file.name) : loadModel(engine, file, file.name);
  task.catch(fail);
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
  const engine = await Engine.create(canvas, { backend: wanted === 'webgl2' || wanted === 'webgpu' ? wanted : 'auto' });
  setupOrbit();
  applyScene(engine);

  let frames = 0;
  let since = performance.now();
  engine.onFrame = (dt) => {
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

  for (const control of [shadows, wind, physics, lightAngle, brightness]) control.addEventListener('input', () => applyScene(engine));
  $('resetView').addEventListener('click', resetView);
  stopAnimation.addEventListener('click', clearAnimation);

  const file = $<HTMLInputElement>('file');
  const animationFile = $<HTMLInputElement>('animationFile');
  $('open').addEventListener('click', () => file.click());
  $('openAnimation').addEventListener('click', () => animationFile.click());
  for (const input of [file, animationFile]) {
    input.addEventListener('change', () => {
      if (input.files?.[0]) openFile(engine, input.files[0]);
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
    for (const dropped of e.dataTransfer?.files ?? []) openFile(engine, dropped);
  });

  const initial = params.get('model');
  if (initial) loadModel(engine, initial, initial.split('/').pop() ?? initial).catch(fail);
} catch (error) {
  empty.textContent = 'Could not start the renderer.';
  fail(error);
}
