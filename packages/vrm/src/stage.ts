import { Engine, type EngineOptions } from './engine.ts';
import { OBS } from './obs.ts';
import { Remote, type RemoteOptions, type RemoteTransport } from './remote.ts';
import { Scene } from './scene.ts';
import { VMC, type VMCDriver } from './vmc.ts';
import { VRM } from './vrm.ts';
import { VRMAnimation, type VRMAnimationAction } from './animation.ts';

type Vec3 = [number, number, number];

/** How the avatar is framed: a computed shot, a camera saved in the scene file (`preset:<name>`), or wherever it was dragged to. */
export type StageFraming = 'full' | 'bust' | 'face' | 'custom' | `preset:${string}`;

/**
 * Everything a stage shows, as plain data. The stage keeps it in local
 * storage and comes back the same after OBS restarts; a control panel
 * changes it with `StageControl.set`.
 */
export interface StageState {
  /** The avatar: a URL, or `file:model` for a file a panel handed over. */
  model: string | null;
  modelName: string;
  /** A scene file (see `Scene.load`): a URL, or `file:scene`. */
  scene: string | null;
  sceneName: string;
  /** A .vrma animation: a URL, or `file:animation`. */
  animation: string | null;
  animationName: string;
  framing: StageFraming;
  /** The camera, when `framing` is 'custom'. */
  camera: { position: Vec3; target: Vec3; fov: number } | null;
  /** Seconds a change of framing takes. */
  glide: number;
  /** Expression weights by name. */
  expressions: Record<string, number>;
  /** Arms down, breathing and a slow sway, when no animation plays. */
  idle: boolean;
  blink: boolean;
  lookAtCamera: boolean;
  shadows: boolean;
  /** Degrees around the avatar, and a brightness multiplier. Left alone when a scene file sets the lights. */
  lightAngle: number;
  brightness: number;
  /** 'transparent': OBS shows what is under the source. */
  backdrop: 'transparent' | 'color' | 'sky';
  /** sRGB, 0-1, for the 'color' backdrop. */
  color: Vec3;
  /** OBS scene name to framing: the shot changes with the OBS scene. */
  obsScenes: Record<string, StageFraming>;
  /**
   * Motion from a tracker over the VMC protocol (see `VMC`): 'vmc' for the
   * bridge at its usual address, or the bridge's address ('ws://…'); null
   * for none. The tracker takes the upper body, face and eyes while its
   * data arrives; idle motion or the animation carries on underneath and
   * shows again when it stops.
   */
  tracking: string | null;
  /** Yours: anything JSON, kept and sent to panels with the rest. See `Stage.onChange`. */
  custom: Record<string, unknown>;
}

/** What a stage reports to its panels, about once a second and after every change. */
export interface StageStatus {
  state: StageState;
  /** What is loading, and what went wrong, for a panel to show. */
  busy: string;
  error: string;
  model: { name: string; expressions: string[]; warnings: number } | null;
  /** Camera presets in the scene file. */
  cameras: string[];
  backend: string;
  fps: number;
  obs: { available: boolean; scene: string | null; visible: boolean; streaming: boolean; recording: boolean };
  /** Tracking, when on: whether the bridge is connected, and whether the tracker is sending. */
  tracking: { connected: boolean; receiving: boolean } | null;
}

export type StageFileSlot = 'model' | 'scene' | 'animation';

interface FileMessage {
  slot: StageFileSlot;
  name: string;
  blob: Blob;
}

interface StageLine {
  /** Stages and panels with the same channel name find each other. Default 'vrmjs'. */
  channel?: string;
  /**
   * Also talk through OBS's WebSocket server, to reach a panel in another
   * browser (see `RemoteOptions.obsWebSocket`). Default: not used.
   */
  obsWebSocket?: RemoteOptions['obsWebSocket'];
  /**
   * Read settings from the page's address, which is how an OBS source is
   * configured: `?channel=`, `?ws=4455&password=…`, and for a stage
   * `?model=`, `?scene=`, `?framing=`, `?backdrop=`, `?backend=`,
   * `?antialias=0`, `?tracking=vmc`. They win over options and over what was remembered.
   * Default true.
   */
  url?: boolean;
}

export interface StageOptions extends StageLine, Partial<Pick<StageState, 'model' | 'scene' | 'animation' | 'framing' | 'backdrop'>> {
  /** What a new stage starts from, over the built-in defaults; what was remembered wins over it. */
  defaults?: Partial<StageState>;
  /** Remember the state (and files from panels) for next time. Default true. */
  persist?: boolean;
  /** Dragging in the picture moves the camera (in OBS: right-click the source > Interact). Default true. */
  orbit?: boolean;
  /** Passed to `Engine.create`. */
  engine?: EngineOptions;
}

const DEFAULT_STATE: StageState = {
  model: null,
  modelName: '',
  scene: null,
  sceneName: '',
  animation: null,
  animationName: '',
  framing: 'bust',
  camera: null,
  glide: 0.8,
  expressions: {},
  idle: true,
  blink: true,
  lookAtCamera: true,
  shadows: false,
  lightAngle: 30,
  brightness: 1,
  backdrop: 'transparent',
  color: [0, 0.69, 0.25],
  obsScenes: {},
  tracking: null,
  custom: {},
};

const FOV = 30;

function fileNameOf(url: string): string {
  return decodeURIComponent(url.split(/[?#]/)[0]!.split('/').pop() ?? url);
}

function addressParams(use: boolean | undefined): URLSearchParams {
  return new URLSearchParams(use !== false ? (globalThis.location?.search ?? '') : '');
}

function lineOf(options: StageLine, params: URLSearchParams): Required<Pick<RemoteOptions, 'channel'>> & RemoteOptions {
  const ws = params.get('ws');
  return {
    channel: params.get('channel') ?? options.channel ?? 'vrmjs',
    obsWebSocket: ws === null ? (options.obsWebSocket ?? false) : { url: /^wss?:/.test(ws) ? ws : `ws://127.0.0.1:${ws || 4455}`, password: params.get('password') ?? '' },
  };
}

/** Files panels handed over, kept so they are still there after a restart. */
class FileStore {
  /** In memory too: storage may be unavailable, and the file is needed now. */
  readonly #held = new Map<string, Blob>();
  readonly #name: string | null;
  #db: Promise<IDBDatabase> | null = null;

  constructor(name: string | null) {
    this.#name = typeof indexedDB === 'undefined' ? null : name;
  }

  #run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    this.#db ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(this.#name!, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('files');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return this.#db.then(
      (db) =>
        new Promise((resolve, reject) => {
          const request = action(db.transaction('files', mode).objectStore('files'));
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        }),
    );
  }

  async put(slot: string, blob: Blob): Promise<void> {
    this.#held.set(slot, blob);
    if (!this.#name) return;
    try {
      await this.#run('readwrite', (store) => store.put(blob, slot));
    } catch (error) {
      console.warn('VRM.js stage: the file could not be kept for next time', error);
    }
  }

  async get(slot: string): Promise<Blob> {
    let blob = this.#held.get(slot);
    if (!blob && this.#name) blob = await this.#run<Blob | undefined>('readonly', (store) => store.get(slot)).catch(() => undefined);
    if (!blob) throw new Error(`The ${slot} file is no longer stored here; send it again from the control panel.`);
    return blob;
  }
}

/**
 * An avatar ready for OBS in one call: a see-through picture of a VRM model
 * that idles, blinks and looks at the camera, remembers how it was set up,
 * pauses while OBS hides it, and takes orders from a control panel
 * (`StageControl`) in an OBS dock or another window.
 *
 *   import { Stage } from '@vrmjs/vrm';
 *   const stage = await Stage.create(document.querySelector('canvas'), { model: '/avatar.vrm' });
 *
 * Add the page to OBS as a Browser source and that is all. Everything a
 * stage shows is its `state`; change it with `set`, from a panel, or from
 * the page's address (`?model=…&framing=face`). Underneath it is an
 * ordinary `engine`, `vrm` and `scene`, there to build on:
 *
 *   stage.onFrame = (dt) => stage.vrm?.humanoid?.setEuler('head', 0, Math.sin(performance.now() / 500), 0);
 *   stage.on('wave', () => stage.vrm?.play(waving));        // your own orders, sent with control.send('wave')
 *   stage.obs.onStatus = ({ streaming }) => stage.set({ expressions: { happy: streaming ? 1 : 0 } });
 */
export class Stage {
  readonly engine: Engine;
  readonly obs: OBS;
  readonly remote: Remote;
  /** Called every frame, after the stage has posed the avatar: what you set here wins. */
  onFrame: ((dt: number) => void) | null = null;
  /** Called when the state has changed, with the names of what changed. The place to act on `state.custom`. */
  onChange: ((state: StageState, changed: Array<keyof StageState>) => void) | null = null;
  /** Called when the avatar has been replaced (or removed). */
  onModel: ((vrm: VRM | null) => void) | null = null;
  /** Called when something fails to load. The message is also in `status().error`, which panels show. */
  onError: ((message: string) => void) | null = null;
  readonly #state: StageState;
  readonly #files: FileStore;
  readonly #storageKey: string | null;
  readonly #abort = new AbortController();
  /** One load at a time per slot: a newer request overtakes an older one. */
  readonly #tickets = { model: 0, scene: 0, animation: 0, tracking: 0 };
  #vmc: VMC | null = null;
  #driver: VMCDriver | null = null;
  /** The `state.tracking` the line to the tracker was opened for. */
  #trackingFor: string | null = null;
  #vrm: VRM | null = null;
  #scene: Scene | null = null;
  #animation: VRMAnimation | null = null;
  #action: VRMAnimationAction | null = null;
  #busy = '';
  #error = '';
  #fps = 0;
  #clock = 0;
  #disposed = false;

  private constructor(engine: Engine, remote: Remote, state: StageState, storageKey: string | null, files: FileStore) {
    this.engine = engine;
    this.remote = remote;
    this.#state = state;
    this.#storageKey = storageKey;
    this.#files = files;
    // The backdrop is the stage's to decide (`state.backdrop`), in OBS or not.
    this.obs = OBS.attach(engine, { transparent: false });
  }

  /**
   * Makes a stage on a canvas and starts it. Resolves once the avatar and
   * scene it starts with have loaded (or failed: see `onError` and
   * `status().error`; the stage runs either way).
   */
  static async create(canvas: HTMLCanvasElement, options: StageOptions = {}): Promise<Stage> {
    const params = addressParams(options.url);
    const line = lineOf(options, params);
    const persist = options.persist !== false;
    const storageKey = persist ? `vrmjs-stage:${line.channel}` : null;

    // The state: built-in defaults, yours, what was remembered, the options, the address.
    let saved: Partial<StageState> = {};
    if (storageKey) {
      try {
        saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
      } catch {
        // Unreadable or blocked storage: start afresh.
      }
    }
    const state: StageState = { ...structuredClone(DEFAULT_STATE), ...structuredClone(options.defaults), ...saved };
    const named = (slot: StageFileSlot, value: string | null | undefined): void => {
      if (value === undefined) return;
      state[slot] = value;
      state[`${slot}Name`] = value ? fileNameOf(value) : '';
    };
    for (const slot of ['model', 'scene', 'animation'] as const) named(slot, params.get(slot) ?? options[slot]);
    state.framing = (params.get('framing') as StageFraming | null) ?? options.framing ?? state.framing;
    state.backdrop = (params.get('backdrop') as StageState['backdrop'] | null) ?? options.backdrop ?? state.backdrop;
    const tracking = params.get('tracking');
    if (tracking !== null) state.tracking = tracking === '0' || tracking === 'off' ? null : tracking || 'vmc';

    const wanted = params.get('backend');
    const engine = await Engine.create(canvas, {
      ...options.engine,
      ...(wanted === 'webgl2' || wanted === 'webgpu' ? { backend: wanted } : {}),
      ...(params.get('antialias') === '0' ? { antialias: false } : {}),
    });
    const remote = await Remote.open(line);
    const stage = new Stage(engine, remote, state, storageKey, new FileStore(persist ? `vrmjs-stage:${line.channel}` : null));
    stage.#start(canvas, options.orbit !== false);
    stage.#applyTracking();
    const results = await Promise.allSettled([state.scene ? stage.#loadScene() : null, state.model ? stage.#loadModel() : null]);
    for (const result of results) if (result.status === 'rejected') stage.#fail(result.reason);
    stage.#sendStatus();
    return stage;
  }

  /** What the stage shows. Read it freely; change it with `set`. */
  get state(): Readonly<StageState> {
    return this.#state;
  }
  /** The avatar, once loaded. */
  get vrm(): VRM | null {
    return this.#vrm;
  }
  /** The scene file's scene, when one is loaded. */
  get scene(): Scene | null {
    return this.#scene;
  }
  /** The animation playing on the avatar, if any. */
  get action(): VRMAnimationAction | null {
    return this.#action;
  }

  /**
   * Changes what the stage shows: only what differs is acted on (a new
   * `model` loads, a new `framing` glides the camera there). Resolves when
   * anything that had to load has; panels are told either way.
   */
  async set(patch: Partial<StageState>): Promise<void> {
    await this.#apply(patch);
  }

  /** Gives the stage a file for its avatar, scene or animation, as a panel would. */
  async setFile(slot: StageFileSlot, file: Blob, name = file instanceof File ? file.name : slot): Promise<void> {
    await this.#files.put(slot, file);
    await this.#apply({ [slot]: `file:${slot}`, [`${slot}Name`]: name }, slot);
  }

  /** The tracker's data, when `state.tracking` is on and the bridge has been tried: see `VMC`. */
  get tracking(): VMC | null {
    return this.#vmc;
  }

  /** What panels are told: the state, what is loaded, and how OBS sees the stage. */
  status(): StageStatus {
    const { obs } = this;
    const vrm = this.#vrm;
    return {
      state: this.#state,
      busy: this.#busy,
      error: this.#error,
      model: vrm ? { name: vrm.meta?.name || this.#state.modelName, expressions: [...vrm.expressions.names], warnings: vrm.warnings.length } : null,
      cameras: this.#scene ? Object.keys(this.#scene.cameras) : [],
      backend: this.engine.backend.kind,
      fps: this.#fps,
      obs: { available: obs.available, scene: obs.scene, visible: obs.visible, streaming: obs.streaming, recording: obs.recording },
      tracking: this.#vmc ? { connected: this.#vmc.connected, receiving: this.#vmc.receiving } : null,
    };
  }

  /** Listens for an order of your own from a panel (`control.send(type, data)`). Returns a function that stops listening. */
  on(type: string, handler: (data: any) => void): () => void {
    return this.remote.on(type, handler);
  }

  /** Sends a message of your own to the panels (`control.on(type, …)`). */
  send(type: string, data?: unknown): void {
    this.remote.send(type, data);
  }

  /**
   * A shot of the avatar by where its head is: the whole figure, head and
   * shoulders, or the face. What `framing` 'full', 'bust' and 'face' use.
   */
  shot(kind: 'full' | 'bust' | 'face'): { position: Vec3; target: Vec3; fov: number } {
    let head = 1.45;
    const vrm = this.#vrm;
    const node = vrm?.humanoid?.getBoneNode('head');
    if (vrm && node !== undefined) head = vrm.restNodeMatrix(node)[13]!;
    // What the shot spans top to bottom, and the height it centres on.
    const top = head + 0.2;
    const [span, centre] = kind === 'full' ? [top * 1.12, top * 0.5] : kind === 'bust' ? [0.75, head - 0.1] : [0.42, head + 0.04];
    const distance = span / 2 / Math.tan((FOV * Math.PI) / 360);
    return { position: [0, centre, distance], target: [0, centre, 0], fov: FOV };
  }

  /** Stops the stage and frees everything, the engine included. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#abort.abort();
    this.#vmc?.close();
    this.remote.close();
    this.obs.dispose();
    this.engine.dispose();
  }

  // --- Start ------------------------------------------------------------------

  #start(canvas: HTMLCanvasElement, orbit: boolean): void {
    const { engine, obs, remote } = this;
    this.#applyLook();
    this.#applyFraming(0);
    if (orbit) this.#setupOrbit(canvas);

    let frames = 0;
    let since = performance.now();
    engine.onFrame = (dt) => {
      this.#pose(dt);
      this.onFrame?.(dt);
      frames++;
      const now = performance.now();
      if (now - since >= 1000) {
        this.#fps = Math.round((frames * 1000) / (now - since));
        frames = 0;
        since = now;
        this.#sendStatus();
      }
    };
    engine.start();

    remote.on('hello', () => this.#sendStatus());
    remote.on('set', (patch: Partial<StageState>) => void this.#apply(patch));
    remote.on('file', (message: FileMessage) => void this.setFile(message.slot, message.blob, message.name));

    // The shot follows the OBS scene, when the two have been paired. The
    // stage listens beside your own `obs.onScene` and the rest, not instead.
    const listen = (name: string, handler: (detail: Record<string, unknown>) => void): void => {
      globalThis.addEventListener(name, (event) => queueMicrotask(() => handler(((event as CustomEvent).detail ?? {}) as Record<string, unknown>)), { signal: this.#abort.signal });
    };
    listen('obsSceneChanged', (detail) => {
      const framing = this.#state.obsScenes[String(detail.name)];
      if (framing && framing !== this.#state.framing) void this.#apply({ framing });
      else this.#sendStatus();
    });
    for (const name of ['obsSourceVisibleChanged', 'obsSourceActiveChanged', 'obsStreamingStarted', 'obsStreamingStopped', 'obsRecordingStarted', 'obsRecordingStopped']) {
      listen(name, () => this.#sendStatus());
    }
    // The scene OBS was already showing counts too, once it is known.
    const first = setInterval(() => {
      if (obs.scene === null) return;
      clearInterval(first);
      const framing = this.#state.obsScenes[obs.scene];
      if (framing && framing !== this.#state.framing) void this.#apply({ framing });
    }, 250);
    this.#abort.signal.addEventListener('abort', () => clearInterval(first));
    if (!obs.available) clearInterval(first);
  }

  #save(): void {
    if (!this.#storageKey) return;
    try {
      localStorage.setItem(this.#storageKey, JSON.stringify(this.#state));
    } catch {
      // Storage is full or blocked; the stage still works for this run.
    }
  }

  #sendStatus(): void {
    if (!this.#disposed) this.remote.send('status', this.status());
  }

  #fail(problem: unknown): void {
    this.#error = problem instanceof Error ? problem.message : String(problem);
    console.error(problem);
    this.onError?.(this.#error);
    this.#sendStatus();
  }

  // --- State ------------------------------------------------------------------

  /** Applies a change of state. `replaced`: a slot whose file changed under the same reference. */
  async #apply(patch: Partial<StageState>, replaced?: StageFileSlot): Promise<void> {
    if (this.#disposed) return;
    const state = this.#state;
    const before = structuredClone(state);
    Object.assign(state, structuredClone(patch));
    this.#save();
    const changed = (Object.keys(state) as Array<keyof StageState>).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(state[key]));
    const has = (...keys: Array<keyof StageState>): boolean => keys.some((key) => changed.includes(key));
    const tasks: Promise<void>[] = [];
    if (has('scene') || replaced === 'scene') tasks.push(this.#loadScene());
    if (has('model') || replaced === 'model') tasks.push(this.#loadModel());
    else if (has('animation') || replaced === 'animation') tasks.push(this.#loadAnimation());
    if (has('shadows', 'lightAngle', 'brightness', 'backdrop', 'color')) this.#applyLook();
    if (has('framing') || (state.framing === 'custom' && has('camera'))) this.#applyFraming(state.glide);
    if (has('idle') && !state.idle && !this.#action) this.#vrm?.humanoid?.resetPose();
    if (has('tracking')) this.#applyTracking();
    if (changed.length) this.onChange?.(state, changed);
    this.#sendStatus();
    if (tasks.length === 0) return;
    for (const result of await Promise.allSettled(tasks)) if (result.status === 'rejected') this.#fail(result.reason);
    this.#sendStatus();
  }

  /** A state reference as something loadable: a URL, or the stored file. */
  async #source(slot: StageFileSlot): Promise<string | File> {
    const reference = this.#state[slot]!;
    if (reference !== `file:${slot}`) return reference;
    return new File([await this.#files.get(slot)], this.#state[`${slot}Name`] || slot);
  }

  /** Opens or closes the line to the tracker, as `state.tracking` says. */
  #applyTracking(): void {
    const wanted = this.#state.tracking;
    if (wanted === this.#trackingFor) return;
    this.#trackingFor = wanted;
    const ticket = ++this.#tickets.tracking;
    this.#driver?.stop();
    this.#driver = null;
    this.#vmc?.close();
    this.#vmc = null;
    if (wanted === null || this.#disposed) return;
    void VMC.connect(/^wss?:/.test(wanted) ? { url: wanted } : {}).then((vmc) => {
      if (ticket !== this.#tickets.tracking || this.#disposed) return vmc.close();
      this.#vmc = vmc;
      vmc.onConnection = () => this.#sendStatus();
      this.#driveTracking();
      this.#sendStatus();
    });
  }

  /** Puts the tracker on the avatar there is now. */
  #driveTracking(): void {
    this.#driver?.stop();
    this.#driver = this.#vmc && this.#vrm ? this.#vmc.drive(this.#vrm) : null;
  }

  async #loadModel(): Promise<void> {
    const ticket = ++this.#tickets.model;
    const state = this.#state;
    if (!state.model) {
      this.#stopAnimation();
      this.#vrm?.dispose();
      this.#vrm = null;
      this.#driveTracking();
      this.onModel?.(null);
      return;
    }
    this.#busy = `loading ${state.modelName || 'model'}…`;
    this.#sendStatus();
    try {
      const next = await VRM.load(await this.#source('model'), { engine: this.engine });
      if (ticket !== this.#tickets.model || this.#disposed) return next.dispose();
      this.#stopAnimation();
      this.#vrm?.dispose();
      this.#vrm = next;
      this.#error = '';
      this.#applyFraming(0);
      this.#driveTracking();
      this.onModel?.(next);
      // The animation belongs to the stage, not the model: it plays on the new one too.
      if (state.animation) await this.#loadAnimation();
    } finally {
      if (ticket === this.#tickets.model) this.#busy = '';
    }
  }

  async #loadScene(): Promise<void> {
    const ticket = ++this.#tickets.scene;
    const state = this.#state;
    if (!state.scene) {
      this.#scene?.dispose();
      this.#scene = null;
      this.#applyLook();
      return;
    }
    this.#busy = `loading ${state.sceneName || 'scene'}…`;
    this.#sendStatus();
    try {
      const next = await Scene.load(await this.#source('scene'), { engine: this.engine });
      if (ticket !== this.#tickets.scene || this.#disposed) return next.dispose();
      this.#scene?.dispose();
      this.#scene = next;
      this.#error = '';
      // The scene set a camera and a backdrop of its own; the stage's settings come back on top.
      this.#applyLook();
      this.#applyFraming(0);
    } finally {
      if (ticket === this.#tickets.scene) this.#busy = '';
    }
  }

  #stopAnimation(): void {
    this.#action?.stop();
    this.#action = null;
    this.#animation?.dispose();
    this.#animation = null;
  }

  async #loadAnimation(): Promise<void> {
    const ticket = ++this.#tickets.animation;
    const target = this.#vrm;
    if (!this.#state.animation || !target) {
      this.#stopAnimation();
      target?.humanoid?.resetPose();
      return;
    }
    const next = await VRMAnimation.load(await this.#source('animation'), { engine: this.engine });
    if (ticket !== this.#tickets.animation || this.#vrm !== target || this.#disposed) return next.dispose();
    this.#stopAnimation();
    this.#animation = next;
    this.#action = target.play(next, { fadeIn: 0.3 });
  }

  // --- Look and framing ---------------------------------------------------------

  #applyLook(): void {
    const { engine } = this;
    const state = this.#state;
    // A scene file brings its own lights; without one, a key light and some fill.
    if (!this.#scene) {
      const yaw = (state.lightAngle * Math.PI) / 180;
      engine.light = { position: [Math.sin(yaw) * 2.3, 2.9, Math.cos(yaw) * 2.3], target: [0, 1, 0], color: [1, 1, 1], intensity: Math.PI * state.brightness };
      engine.ambient = { color: [1, 1, 1], intensity: 0.3 * Math.PI * state.brightness };
    }
    engine.shadow = { ...engine.shadow, enabled: state.shadows };
    const [r, g, b] = state.color;
    engine.background = state.backdrop === 'transparent' ? [0, 0, 0, 0] : [r, g, b, 1];
    if (state.backdrop === 'sky') {
      engine.environment = { skyColor: [0.45, 0.65, 1], horizonColor: [0.95, 0.9, 0.85], groundColor: [0.32, 0.3, 0.28], intensity: 0.5, background: true };
    } else if (!this.#scene) {
      engine.environment = { ...engine.environment, intensity: 0, background: false };
    } else {
      engine.environment = { ...engine.environment, background: false };
    }
  }

  #applyFraming(seconds: number): void {
    const { framing, camera } = this.#state;
    if (framing === 'custom') {
      if (camera) this.engine.moveCamera(camera, seconds);
    } else if (framing.startsWith('preset:')) {
      this.engine.moveCamera(this.#scene?.cameras[framing.slice(7)] ?? this.shot('bust'), seconds);
    } else {
      this.engine.moveCamera(this.shot(framing as 'full' | 'bust' | 'face'), seconds);
    }
  }

  /** Dragging moves the camera, which becomes the 'custom' framing. */
  #setupOrbit(canvas: HTMLCanvasElement): void {
    const { engine } = this;
    const signal = this.#abort.signal;
    let last: { x: number; y: number } | null = null;
    let saving: ReturnType<typeof setTimeout> | undefined;
    const orbit = (): { yaw: number; pitch: number; distance: number } => {
      const { position: p, target: t } = engine.camera;
      const d = [p[0] - t[0], p[1] - t[1], p[2] - t[2]];
      const distance = Math.hypot(d[0]!, d[1]!, d[2]!) || 1;
      return { yaw: Math.atan2(d[0]!, d[2]!), pitch: Math.asin(d[1]! / distance), distance };
    };
    const place = (o: { yaw: number; pitch: number; distance: number }, target: readonly [number, number, number]): void => {
      const cp = Math.cos(o.pitch);
      const position: Vec3 = [target[0] + Math.sin(o.yaw) * cp * o.distance, target[1] + Math.sin(o.pitch) * o.distance, target[2] + Math.cos(o.yaw) * cp * o.distance];
      engine.moveCamera({ target: [...target], position });
      this.#state.framing = 'custom';
      this.#state.camera = { position, target: [...target], fov: engine.camera.fov };
      // Told to panels and kept once the hand has come to rest.
      clearTimeout(saving);
      saving = setTimeout(() => {
        this.#save();
        this.onChange?.(this.#state, ['framing', 'camera']);
        this.#sendStatus();
      }, 300);
    };
    canvas.addEventListener('contextmenu', (e) => e.preventDefault(), { signal });
    canvas.addEventListener(
      'pointerdown',
      (e) => {
        canvas.setPointerCapture(e.pointerId);
        last = { x: e.clientX, y: e.clientY };
      },
      { signal },
    );
    const release = (): void => {
      last = null;
    };
    canvas.addEventListener('pointerup', release, { signal });
    canvas.addEventListener('pointercancel', release, { signal });
    canvas.addEventListener(
      'pointermove',
      (e) => {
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
      },
      { signal },
    );
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const o = orbit();
        place({ ...o, distance: Math.min(Math.max(o.distance * Math.exp(e.deltaY * 0.0012), 0.2), 30) }, engine.camera.target);
      },
      { passive: false, signal },
    );
  }

  // --- Every frame ----------------------------------------------------------------

  #pose(dt: number): void {
    this.#clock += dt;
    const vrm = this.#vrm;
    if (!vrm) return;
    const state = this.#state;
    const h = vrm.humanoid;
    if (h && !this.#action && state.idle) {
      // Arms down from the T-pose, breathing and a slow sway.
      const t = this.#clock;
      h.setEuler('leftUpperArm', 0, 0, -1.2 + Math.sin(t * 1.3) * 0.05);
      h.setEuler('rightUpperArm', 0, 0, 1.2 - Math.sin(t * 1.3) * 0.05);
      h.setEuler('leftLowerArm', 0, -0.25, 0);
      h.setEuler('rightLowerArm', 0, 0.25, 0);
      h.setEuler('spine', Math.sin(t * 1.6) * 0.02, Math.sin(t * 0.7) * 0.05, 0);
      h.setEuler('head', Math.sin(t * 0.9) * 0.05, Math.sin(t * 0.5) * 0.15, Math.sin(t * 0.8) * 0.04);
    }
    const phase = this.#clock % 4;
    const blink = state.blink && phase < 0.15 ? Math.sin((phase / 0.15) * Math.PI) : 0;
    for (const name of vrm.expressions.names) {
      const weight = state.expressions[name] ?? 0;
      vrm.expressions.set(name, name === 'blink' ? Math.max(weight, blink) : weight);
    }
    if (vrm.lookAt) vrm.lookAt.target = state.lookAtCamera ? this.engine.camera.position : null;
  }
}

export interface StageControlOptions extends StageLine {}

/**
 * The other end of a stage: what a control panel is built on. It finds the
 * stage, mirrors what it reports, and sends it changes.
 *
 *   const control = await StageControl.connect();
 *   control.onUpdate = () => label.textContent = control.connected ? `${control.status.fps} fps` : 'no stage';
 *   faceButton.onclick = () => control.set({ framing: 'face' });
 *   fileInput.onchange = () => control.setFile('model', fileInput.files[0]);
 *
 * The page can be an OBS dock (Docks > Custom Browser Docks) or any window.
 */
export class StageControl {
  readonly remote: Remote;
  /** Called whenever the stage reports, and when it is found or goes quiet. */
  onUpdate: (() => void) | null = null;
  #status: StageStatus | null = null;
  #state: StageState = structuredClone(DEFAULT_STATE);
  #lastHeard = -Infinity;
  #connected = false;
  /** The ways the stage has been heard: files only travel by 'broadcast'. */
  readonly #heardVia = new Set<RemoteTransport>();
  readonly #timer: ReturnType<typeof setInterval>;

  private constructor(remote: Remote) {
    this.remote = remote;
    remote.on('status', (report: StageStatus, _from, via) => {
      this.#heardVia.add(via);
      this.#lastHeard = performance.now();
      this.#status = report;
      this.#state = report.state;
      this.#connected = true;
      this.onUpdate?.();
    });
    remote.send('hello');
    // Keep asking until a stage answers (it may start after the panel), and notice when it goes quiet.
    this.#timer = setInterval(() => {
      const quiet = performance.now() - this.#lastHeard;
      if (quiet > 2000) remote.send('hello');
      if (this.#connected && quiet > 4000) {
        this.#connected = false;
        this.onUpdate?.();
      }
    }, 1000);
  }

  static async connect(options: StageControlOptions = {}): Promise<StageControl> {
    return new StageControl(await Remote.open(lineOf(options, addressParams(options.url))));
  }

  /** Whether a stage has answered lately. A stage that OBS is hiding draws nothing and goes quiet. */
  get connected(): boolean {
    return this.#connected;
  }
  /** The stage's last report; null until one has been found. */
  get status(): StageStatus | null {
    return this.#status;
  }
  /** What the stage shows, as last reported (and as changed here since). */
  get state(): Readonly<StageState> {
    return this.#state;
  }
  /** Whether files can reach the stage: only when it is a page of the same browser. */
  get canSendFiles(): boolean {
    return this.#status === null || this.#heardVia.has('broadcast');
  }

  /** Changes what the stage shows. */
  set(patch: Partial<StageState>): void {
    Object.assign(this.#state, structuredClone(patch));
    this.remote.send('set', patch);
    this.onUpdate?.();
  }

  /** Hands the stage a file for its avatar, scene or animation. Throws when files cannot reach it (`canSendFiles`). */
  setFile(slot: StageFileSlot, file: File): void {
    if (!this.canSendFiles) {
      throw new Error('This panel reaches the stage only through OBS, which cannot carry files. Give an address (URL) instead, or open this panel as a dock inside OBS.');
    }
    this.remote.send('file', { slot, name: file.name, blob: file } satisfies FileMessage);
  }

  /** Sends an order of your own (`stage.on(type, …)`). */
  send(type: string, data?: unknown): void {
    this.remote.send(type, data);
  }

  /** Listens for a message of your own from the stage (`stage.send(type, …)`). */
  on(type: string, handler: (data: any) => void): () => void {
    return this.remote.on(type, handler);
  }

  close(): void {
    clearInterval(this.#timer);
    this.remote.close();
  }
}
