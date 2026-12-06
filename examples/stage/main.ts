// The stage: an avatar on a see-through background, with no controls of its
// own, made to be an OBS browser source. The control panel (control.html)
// drives it; what it shows is remembered, so it comes back after a restart.
//
//   ?model=<url>      the avatar to start with
//   ?scene=<url>      a scene file (room, lights, cameras)
//   ?framing=full|bust|face
//   ?backdrop=transparent|color|sky
//   ?backend=webgl2|webgpu
//   ?channel=<name>   when running more than one stage
//   ?ws=4455&password=…   also listen through OBS's WebSocket server
//
// Dragging in the picture (OBS: right-click the source > Interact) moves the
// camera, as in the viewer.
import { Engine, OBS, Remote, Scene, VRM, VRMAnimation, type VRMAnimationAction } from '@vrmjs/vrm';
import { DEFAULT_STATE, remoteOptions, type FileMessage, type Framing, type StageState, type StageStatus } from './protocol.ts';

declare global {
  interface Window {
    /** Exposed for tests and for poking at things from devtools. */
    stage?: { engine: Engine; obs: OBS; remote: Remote; state: StageState; vrm: () => VRM | null; status: () => StageStatus };
  }
}

const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
const notice = document.querySelector<HTMLElement>('#notice')!;
const params = new URLSearchParams(location.search);
const channel = params.get('channel') ?? 'vrmjs';
const STORAGE_KEY = `vrmjs-stage:${channel}`;

// --- What is kept between runs ----------------------------------------------

function loadState(): StageState {
  let saved: Partial<StageState> = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
  } catch {
    // Unreadable or blocked storage: start afresh.
  }
  const state: StageState = { ...structuredClone(DEFAULT_STATE), ...saved };
  // The address wins over what was remembered.
  if (params.has('model')) Object.assign(state, { model: params.get('model'), modelName: fileNameOf(params.get('model')!) });
  if (params.has('scene')) Object.assign(state, { scene: params.get('scene'), sceneName: fileNameOf(params.get('scene')!) });
  if (params.has('framing')) state.framing = params.get('framing') as Framing;
  if (params.has('backdrop')) state.backdrop = params.get('backdrop') as StageState['backdrop'];
  return state;
}

function saveState(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage is full or blocked; the stage still works for this run.
  }
}

function fileNameOf(url: string): string {
  return decodeURIComponent(url.split(/[?#]/)[0]!.split('/').pop() ?? url);
}

/** Files the panel handed over, kept so they are still there after a restart. */
const files = {
  db: null as Promise<IDBDatabase> | null,
  open(): Promise<IDBDatabase> {
    return (this.db ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(`vrmjs-stage:${channel}`, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('files');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }));
  },
  async run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const request = action(db.transaction('files', mode).objectStore('files'));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  },
  /** In memory too: storage may be unavailable, and the file is needed now. */
  held: new Map<string, Blob>(),
  async put(slot: string, blob: Blob): Promise<void> {
    this.held.set(slot, blob);
    try {
      await this.run('readwrite', (store) => store.put(blob, slot));
    } catch (error) {
      console.warn('VRM.js stage: the file could not be kept for next time', error);
    }
  },
  async get(slot: string): Promise<Blob> {
    const blob = this.held.get(slot) ?? (await this.run<Blob | undefined>('readonly', (store) => store.get(slot)).catch(() => undefined));
    if (!blob) throw new Error(`The ${slot} file is no longer stored here; send it again from the control panel.`);
    return blob;
  },
};

/** A state reference as something loadable: a URL, or the stored file. */
async function sourceOf(reference: string, slot: FileMessage['slot'], name: string): Promise<string | File> {
  if (reference !== `file:${slot}`) return reference;
  return new File([await files.get(slot)], name || slot);
}

// --- The stage ---------------------------------------------------------------

const state = loadState();
let engine: Engine;
let obs: OBS;
let remote: Remote;
let vrm: VRM | null = null;
let scene: Scene | null = null;
let animation: VRMAnimation | null = null;
let action: VRMAnimationAction | null = null;
let busy = '';
let error = '';
let fps = 0;

function fail(problem: unknown): void {
  error = problem instanceof Error ? problem.message : String(problem);
  console.error(problem);
  // Shown in the picture only outside OBS: on air, the panel is the place for it.
  notice.textContent = obs.available ? '' : error;
  sendStatus();
}

function status(): StageStatus {
  return {
    state,
    busy,
    error,
    model: vrm ? { name: vrm.meta?.name || state.modelName, expressions: [...vrm.expressions.names], warnings: vrm.warnings.length } : null,
    cameras: scene ? Object.keys(scene.cameras) : [],
    backend: engine.backend.kind,
    fps,
    obs: { available: obs.available, scene: obs.scene, visible: obs.visible, streaming: obs.streaming, recording: obs.recording },
  };
}

function sendStatus(): void {
  remote?.send('status', status());
}

// --- Framing -------------------------------------------------------------------

const FOV = 30;

/** A shot of the avatar by where its head is: the whole figure, head and shoulders, or the face. */
function shot(kind: 'full' | 'bust' | 'face'): { position: [number, number, number]; target: [number, number, number]; fov: number } {
  let head = 1.45;
  const node = vrm?.humanoid?.getBoneNode('head');
  if (vrm && node !== undefined) head = vrm.restNodeMatrix(node)[13]!;
  // What the shot spans top to bottom, and the height it centres on.
  const top = head + 0.2;
  const [span, centre] = kind === 'full' ? [top * 1.12, top * 0.5] : kind === 'bust' ? [0.75, head - 0.1] : [0.42, head + 0.04];
  const distance = span / 2 / Math.tan((FOV * Math.PI) / 360);
  return { position: [0, centre, distance], target: [0, centre, 0], fov: FOV };
}

function applyFraming(seconds: number): void {
  const framing = state.framing;
  if (framing === 'custom') {
    if (state.camera) engine.moveCamera(state.camera, seconds);
  } else if (framing.startsWith('preset:')) {
    const preset = scene?.cameras[framing.slice(7)];
    if (preset) engine.moveCamera(preset, seconds);
    else engine.moveCamera(shot('bust'), seconds);
  } else {
    engine.moveCamera(shot(framing as 'full' | 'bust' | 'face'), seconds);
  }
}

/** Dragging moves the camera (in OBS: Interact). It becomes the 'custom' framing. */
function setupOrbit(): void {
  let last: { x: number; y: number } | null = null;
  let saving: ReturnType<typeof setTimeout> | undefined;
  const moved = (): void => {
    const { position, target, fov } = engine.camera;
    state.framing = 'custom';
    state.camera = { position: [...position], target: [...target], fov };
    clearTimeout(saving);
    saving = setTimeout(() => {
      saveState();
      sendStatus();
    }, 300);
  };
  const orbit = (): { yaw: number; pitch: number; distance: number } => {
    const { position: p, target: t } = engine.camera;
    const d = [p[0] - t[0], p[1] - t[1], p[2] - t[2]];
    const distance = Math.hypot(d[0]!, d[1]!, d[2]!) || 1;
    return { yaw: Math.atan2(d[0]!, d[2]!), pitch: Math.asin(d[1]! / distance), distance };
  };
  const place = (o: { yaw: number; pitch: number; distance: number }, target: readonly [number, number, number]): void => {
    const cp = Math.cos(o.pitch);
    engine.moveCamera({
      target: [...target],
      position: [target[0] + Math.sin(o.yaw) * cp * o.distance, target[1] + Math.sin(o.pitch) * o.distance, target[2] + Math.cos(o.yaw) * cp * o.distance],
    });
    moved();
  };
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    last = { x: e.clientX, y: e.clientY };
  });
  const release = (): void => {
    last = null;
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('pointermove', (e) => {
    if (!last) return;
    const dx = e.clientX - last.x;
    const dy = e.clientY - last.y;
    last = { x: e.clientX, y: e.clientY };
    const o = orbit();
    const target = engine.camera.target;
    if (e.buttons & 2 || e.shiftKey) {
      // Move the target in the view plane.
      const scale = (o.distance * 1.1) / canvas.clientHeight;
      place(o, [target[0] - Math.cos(o.yaw) * dx * scale, target[1] + dy * scale, target[2] + Math.sin(o.yaw) * dx * scale]);
    } else {
      place({ ...o, yaw: o.yaw - dx * 0.008, pitch: Math.min(Math.max(o.pitch + dy * 0.008, -1.5), 1.5) }, target);
    }
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const o = orbit();
      place({ ...o, distance: Math.min(Math.max(o.distance * Math.exp(e.deltaY * 0.0012), 0.2), 30) }, engine.camera.target);
    },
    { passive: false },
  );
}

// --- Look ------------------------------------------------------------------------

function applyLook(): void {
  // A scene file brings its own lights; without one, a key light and some fill.
  if (!scene) {
    const yaw = (state.lightAngle * Math.PI) / 180;
    engine.light = { position: [Math.sin(yaw) * 2.3, 2.9, Math.cos(yaw) * 2.3], target: [0, 1, 0], color: [1, 1, 1], intensity: Math.PI * state.brightness };
    engine.ambient = { color: [1, 1, 1], intensity: 0.3 * Math.PI * state.brightness };
  }
  engine.shadow = { ...engine.shadow, enabled: state.shadows };
  const [r, g, b] = state.color;
  engine.background = state.backdrop === 'transparent' ? [0, 0, 0, 0] : [r, g, b, 1];
  if (state.backdrop === 'sky') {
    engine.environment = { skyColor: [0.45, 0.65, 1], horizonColor: [0.95, 0.9, 0.85], groundColor: [0.32, 0.3, 0.28], intensity: 0.5, background: true };
  } else if (!scene) {
    engine.environment = { ...engine.environment, intensity: 0, background: false };
  } else {
    engine.environment = { ...engine.environment, background: false };
  }
}

// --- Loading -----------------------------------------------------------------------

/** One load at a time per slot: a newer request overtakes an older one. */
const tickets = { model: 0, scene: 0, animation: 0 };

async function loadModel(): Promise<void> {
  const ticket = ++tickets.model;
  if (!state.model) {
    stopAnimation();
    vrm?.dispose();
    vrm = null;
    return;
  }
  busy = `loading ${state.modelName || 'model'}…`;
  sendStatus();
  try {
    const next = await VRM.load(await sourceOf(state.model, 'model', state.modelName), { engine });
    if (ticket !== tickets.model) return next.dispose();
    stopAnimation();
    vrm?.dispose();
    vrm = next;
    error = '';
    notice.textContent = '';
    applyFraming(0);
    // The animation belongs to the stage, not the model: it plays on the new one too.
    if (state.animation) void loadAnimation();
  } finally {
    if (ticket === tickets.model) busy = '';
  }
}

async function loadScene(): Promise<void> {
  const ticket = ++tickets.scene;
  if (!state.scene) {
    scene?.dispose();
    scene = null;
    applyLook();
    return;
  }
  busy = `loading ${state.sceneName || 'scene'}…`;
  sendStatus();
  try {
    const next = await Scene.load(await sourceOf(state.scene, 'scene', state.sceneName), { engine });
    if (ticket !== tickets.scene) return next.dispose();
    scene?.dispose();
    scene = next;
    error = '';
    // The scene set a camera and a backdrop of its own; the stage's settings come back on top.
    applyLook();
    applyFraming(0);
  } finally {
    if (ticket === tickets.scene) busy = '';
  }
}

function stopAnimation(): void {
  action?.stop();
  action = null;
  animation?.dispose();
  animation = null;
}

async function loadAnimation(): Promise<void> {
  const ticket = ++tickets.animation;
  if (!state.animation || !vrm) {
    stopAnimation();
    vrm?.humanoid?.resetPose();
    return;
  }
  const target = vrm;
  const next = await VRMAnimation.load(await sourceOf(state.animation, 'animation', state.animationName), { engine });
  if (ticket !== tickets.animation || vrm !== target) return next.dispose();
  stopAnimation();
  animation = next;
  action = target.play(next, { fadeIn: 0.3 });
}

/** Applies a change of state: only what differs is acted on. */
async function apply(patch: Partial<StageState>, replaced: Partial<Record<FileMessage['slot'], boolean>> = {}): Promise<void> {
  const before = structuredClone(state);
  Object.assign(state, structuredClone(patch));
  saveState();
  const changed = (key: keyof StageState): boolean => JSON.stringify(before[key]) !== JSON.stringify(state[key]);
  const tasks: Promise<void>[] = [];
  if (changed('scene') || replaced.scene) tasks.push(loadScene());
  if (changed('model') || replaced.model) tasks.push(loadModel());
  else if (changed('animation') || replaced.animation) tasks.push(loadAnimation());
  if (['shadows', 'lightAngle', 'brightness', 'backdrop', 'color'].some((key) => changed(key as keyof StageState))) applyLook();
  if (changed('framing') || (state.framing === 'custom' && changed('camera'))) applyFraming(state.glide);
  if (changed('idle') && !state.idle && !action) vrm?.humanoid?.resetPose();
  sendStatus();
  const results = await Promise.allSettled(tasks);
  for (const result of results) if (result.status === 'rejected') fail(result.reason);
  sendStatus();
}

// --- Every frame ----------------------------------------------------------------------

let clock = 0;
function pose(dt: number): void {
  clock += dt;
  if (!vrm) return;
  const h = vrm.humanoid;
  if (h && !action && state.idle) {
    // Arms down from the T-pose, breathing and a slow sway.
    const t = clock;
    h.setEuler('leftUpperArm', 0, 0, -1.2 + Math.sin(t * 1.3) * 0.05);
    h.setEuler('rightUpperArm', 0, 0, 1.2 - Math.sin(t * 1.3) * 0.05);
    h.setEuler('leftLowerArm', 0, -0.25, 0);
    h.setEuler('rightLowerArm', 0, 0.25, 0);
    h.setEuler('spine', Math.sin(t * 1.6) * 0.02, Math.sin(t * 0.7) * 0.05, 0);
    h.setEuler('head', Math.sin(t * 0.9) * 0.05, Math.sin(t * 0.5) * 0.15, Math.sin(t * 0.8) * 0.04);
  }
  const phase = clock % 4;
  const blink = state.blink && phase < 0.15 ? Math.sin((phase / 0.15) * Math.PI) : 0;
  for (const name of vrm.expressions.names) {
    const weight = state.expressions[name] ?? 0;
    vrm.expressions.set(name, name === 'blink' ? Math.max(weight, blink) : weight);
  }
  if (vrm.lookAt) vrm.lookAt.target = state.lookAtCamera ? engine.camera.position : null;
}

// --- Start --------------------------------------------------------------------------------

async function main(): Promise<void> {
  const wanted = params.get('backend');
  engine = await Engine.create(canvas, { backend: wanted === 'webgl2' || wanted === 'webgpu' ? wanted : 'auto', antialias: params.get('antialias') !== '0' });
  obs = OBS.attach(engine, { transparent: false });
  remote = await Remote.open(remoteOptions(params));
  window.stage = { engine, obs, remote, state, vrm: () => vrm, status };

  applyLook();
  applyFraming(0);
  setupOrbit();

  let frames = 0;
  let since = performance.now();
  engine.onFrame = (dt) => {
    pose(dt);
    frames++;
    const now = performance.now();
    if (now - since >= 1000) {
      fps = Math.round((frames * 1000) / (now - since));
      frames = 0;
      since = now;
      sendStatus();
    }
  };
  engine.start();

  remote.on('hello', sendStatus);
  remote.on('set', (patch: Partial<StageState>) => void apply(patch));
  remote.on('file', async (message: FileMessage) => {
    await files.put(message.slot, message.blob);
    const reference = { [message.slot]: `file:${message.slot}`, [`${message.slot}Name`]: message.name };
    void apply(reference, { [message.slot]: true });
  });
  remote.onObsConnection = sendStatus;

  // The shot follows the OBS scene, when the panel has paired them.
  obs.onScene = (name) => {
    const framing = state.obsScenes[name];
    if (framing && framing !== state.framing) void apply({ framing });
    else sendStatus();
  };
  obs.onVisible = obs.onStatus = () => sendStatus();
  obs.onActive = () => sendStatus();

  const results = await Promise.allSettled([state.scene ? loadScene() : Promise.resolve(), state.model ? loadModel() : Promise.resolve()]);
  for (const result of results) if (result.status === 'rejected') fail(result.reason);
  if (!state.model && !obs.available) notice.textContent = 'No avatar yet. Open the control panel (control.html) to choose one.';
  sendStatus();
}

main().catch((problem) => {
  notice.textContent = problem instanceof Error ? problem.message : String(problem);
  console.error(problem);
});
