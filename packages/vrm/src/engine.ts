import { Core, MAX_LIGHTS, ToneMapping as CoreToneMapping, protocol, type LightDesc, type ShadowCamera, type SpringLodDesc, type WasmSource, type World } from '@vrmjs/core';
import { WebGL2Backend, WebGPUBackend, type GpuBackend } from '@vrmjs/gpu';
import type { Shader } from './vrm.ts';

export interface EngineOptions {
  /** Override where the core binary is loaded from. */
  wasm?: WasmSource;
  /** Cap on `devicePixelRatio` used for the drawing buffer. Default 2. */
  maxPixelRatio?: number;
  /**
   * Profile GPU passes with timestamp queries (needs the adapter's
   * 'timestamp-query' feature); read `backend.gpuTimings`. Off by default.
   */
  gpuTiming?: boolean;
  /**
   * Which renderer to use. 'auto' (the default) uses WebGPU and falls back to
   * WebGL2 where WebGPU is missing or has no adapter. Read `engine.backend.kind`
   * to see which one was chosen.
   */
  backend?: 'auto' | 'webgpu' | 'webgl2';
  /** WebGL2 only: keep the canvas contents after each frame (for reading it back later). */
  preserveDrawingBuffer?: boolean;
  /** Smooth edges (4x multisampling). On by default; `false` saves some GPU time and memory. */
  antialias?: boolean;
}

export interface Camera {
  position: [number, number, number];
  target: [number, number, number];
  /** Vertical field of view in degrees. */
  fov: number;
  near: number;
  far: number;
}

type Vec3 = [number, number, number];

/**
 * A light (colours are linear).
 *
 * 'directional' (the default) is three.js DirectionalLight: parallel rays,
 * the same everywhere. Give it either the `direction` it travels in, or a
 * `position` (and optionally a `target`, the origin by default) and it
 * shines from the one towards the other; `position` wins when both are set.
 *
 * 'point' is three.js PointLight: it sits at `position`, shines every way
 * and fades with distance, so `intensity` is in candela (a light two metres
 * from the avatar needs about four times a directional light's intensity).
 *
 * 'spot' is three.js SpotLight: a point light that only shines in a cone,
 * from `position` towards `target`.
 */
export interface Light {
  type?: 'directional' | 'point' | 'spot';
  /** Directional lights: the way the light travels (from the light into the scene). */
  direction?: Vec3;
  /** Where the light is, in world space (metres). */
  position?: Vec3;
  /** Directional lights with a `position` shine towards this point; the key light's shadow is aimed at it. Default the origin. */
  target?: Vec3;
  color: Vec3;
  intensity: number;
  /** Point lights: the distance at which the light has faded to nothing. 0 (the default): it only fades by `decay`. */
  distance?: number;
  /** Point lights: how fast the light fades with distance. Default 2 (physical). */
  decay?: number;
  /** Spot lights: the cone's half angle in radians, up to pi/2. Default pi/4. */
  angle?: number;
  /** Spot lights: how much of the cone is a soft edge, 0 (hard) to 1. Default 0. */
  penumbra?: number;
}

/**
 * Fog: everything fades to `color` with distance from the camera. `color`
 * is sRGB like `engine.background`, so giving both the same colour makes the
 * scene fade into the backdrop. Either linear between `near` and `far`
 * (three.js Fog), or exponential with a `density` (three.js FogExp2).
 */
export type Fog = { color: Vec3; near: number; far: number } | { color: Vec3; density: number };

/**
 * How colours brighter than the display can show are brought into range
 * (three.js's operators). 'none' clips them, which is what three-vrm's
 * examples do; 'aces', 'agx' and 'neutral' roll highlights off the way a
 * camera does, which suits rooms lit by lamps and windows.
 */
export type ToneMapping = 'none' | 'reinhard' | 'cineon' | 'aces' | 'agx' | 'neutral';

const TONE_MAPPING: Record<ToneMapping, CoreToneMapping> = {
  none: CoreToneMapping.None,
  reinhard: CoreToneMapping.Reinhard,
  cineon: CoreToneMapping.Cineon,
  aces: CoreToneMapping.Aces,
  agx: CoreToneMapping.Agx,
  neutral: CoreToneMapping.Neutral,
};

/** The former name of `Light`. */
export type DirectionalLight = Light;

/** An ambient light, as three.js AmbientLight (colour is linear). */
export interface AmbientLight {
  color: Vec3;
  intensity: number;
}

/**
 * A hemisphere light, as three.js HemisphereLight: surfaces facing up are
 * lit by the sky colour, surfaces facing down by the ground colour.
 */
export interface HemisphereLight {
  skyColor: Vec3;
  groundColor: Vec3;
  intensity: number;
}

/**
 * Light arriving from all around (image-based lighting). Standard (PBR)
 * materials reflect it, sharply or blurred depending on their roughness,
 * which is what makes metal, lacquer and gloss read as such; every lit
 * material, MToon included, also receives it as soft diffuse light.
 *
 * Without a map (see `engine.setEnvironmentMap`) the environment is a
 * gradient: `skyColor` above, `groundColor` below, `horizonColor` between.
 * Colours are linear.
 */
export interface Environment {
  skyColor: Vec3;
  /** Default: halfway between sky and ground. */
  horizonColor?: Vec3;
  groundColor: Vec3;
  /** 0 (the default) turns the environment off. With a map, scales it. */
  intensity: number;
  /** Turns the environment about the vertical axis, in radians. */
  rotation?: number;
  /**
   * Shows the environment behind everything, as the backdrop (a skybox):
   * `true`, or its brightness. Independent of `intensity`, so a backdrop can
   * be shown without it lighting the scene and the other way round.
   * Default false: the canvas is cleared to `engine.background`.
   */
  background?: boolean | number;
  /** How blurred the backdrop is, 0 (sharp, the default) to 1. */
  backgroundBlur?: number;
}

/** Gusty wind: see `engine.windTurbulence`. */
export interface WindTurbulence {
  /** How much the wind varies: 0 is steady, 1 swings between none and twice `engine.wind`. */
  strength: number;
  /** Gusts per second. */
  frequency: number;
  /** Gust cells per metre: higher makes neighbouring strands move less alike. */
  scale: number;
}

function lightDesc(l: Light): LightDesc {
  const type = l.type ?? 'directional';
  const target = l.target ?? [0, 0, 0];
  let direction: Vec3 = l.direction ?? [-1, -1, -1];
  if (l.position && (type !== 'directional' || l.position.some((v, i) => v !== target[i]))) {
    direction = [target[0] - l.position[0], target[1] - l.position[1], target[2] - l.position[2]];
  }
  if (type !== 'directional' && !l.position) throw new Error(`VRM.js: a ${type} light needs a position`);
  const angle = Math.min(Math.max(l.angle ?? Math.PI / 4, 0.001), Math.PI / 2);
  if (direction.every((v) => v === 0)) direction = [0, -1, 0];
  return {
    type,
    direction,
    position: l.position,
    color: [l.color[0] * l.intensity, l.color[1] * l.intensity, l.color[2] * l.intensity],
    distance: l.distance,
    decay: l.decay,
    innerCone: angle * (1 - Math.min(Math.max(l.penumbra ?? 0, 0), 1)),
    outerCone: angle,
  };
}

/**
 * The key light's shadow, as three.js DirectionalLightShadow with
 * PCFShadowMap. Avatars cast and receive it unless `vrm.castShadow` /
 * `vrm.receiveShadow` say otherwise.
 */
export interface Shadow {
  enabled: boolean;
  /** Texels per side. Default 1024. */
  mapSize?: number;
  /** Added to the receiver's depth (0-1 range); small and negative against acne. Default -0.0005. */
  bias?: number;
  /** Receiver offset along its normal, in metres. Default 0. */
  normalBias?: number;
  /** Softness: the filter radius in texels. Default 1. */
  radius?: number;
  /** 0 = no darkening, 1 = full. Default 1. */
  intensity?: number;
  /**
   * A fixed light camera, as three.js `light.shadow.camera` with the light
   * `distance` back from `target`. By default the light's view is fitted to
   * the casting avatars every frame.
   */
  camera?: ShadowCamera;
}

async function createBackend(canvas: HTMLCanvasElement, options: EngineOptions): Promise<GpuBackend> {
  const wanted = options.backend ?? 'auto';
  const antialias = options.antialias !== false;
  const webgl2 = (): Promise<GpuBackend> => WebGL2Backend.create(canvas, { preserveDrawingBuffer: options.preserveDrawingBuffer, antialias });
  if (wanted === 'webgl2') return webgl2();
  if (wanted === 'webgpu') return WebGPUBackend.create(canvas, { gpuTiming: options.gpuTiming, antialias });
  if (!WebGPUBackend.isSupported()) return webgl2();
  try {
    return await WebGPUBackend.create(canvas, { gpuTiming: options.gpuTiming, antialias });
  } catch (error) {
    // No adapter or device. (A canvas keeps its first context type, but
    // WebGPU fails before taking the context in those cases.)
    try {
      return await webgl2();
    } catch {
      throw error;
    }
  }
}

/** Longest step handed to the simulation, so a background tab does not explode physics. */
const MAX_DT = 0.1;

export class Engine {
  readonly canvas: HTMLCanvasElement;
  readonly core: Core;
  readonly world: World;
  readonly backend: GpuBackend;

  /** Read every frame; mutate it freely. VRM 1.0 avatars face +Z. */
  camera: Camera = { position: [0, 1.3, 2.5], target: [0, 1.0, 0], fov: 30, near: 0.05, far: 100 };
  /** Clear colour, sRGB 0-1 RGBA. */
  background: [number, number, number, number] = [0.07, 0.08, 0.11, 1];
  /**
   * Wind on hair and clothes: the direction it blows in, and its length is
   * its strength. 0.3 is a breeze, 1 a gale that leans the tips of hair about
   * 45 degrees. It acts in proportion to each spring's own stiffness, so
   * every model leans about as far, whatever its spring settings.
   */
  wind: [number, number, number] = [0, 0, 0];
  /**
   * Makes `wind` gusty: its force on each spring joint varies in space and
   * time, so hair and clothes flutter instead of leaning steadily. Off
   * (strength 0) by default. Read every frame; mutate it freely.
   */
  windTurbulence: WindTurbulence = { strength: 0, frequency: 0.5, scale: 1 };
  /**
   * Longest spring simulation step in seconds. Longer frames are split into
   * equal sub-steps, which keeps springs stable at low frame rates. 0 (the
   * default) steps once per frame, exactly like three-vrm.
   */
  springMaxStep = 0;
  /**
   * Spring bone level of detail: avatars that look small simulate every 2nd
   * or 4th frame, tiny ones freeze, off-screen ones slow down. Off by default
   * (every avatar simulates every frame, exactly like three-vrm). Read every
   * frame; mutate it freely. See `vrm.springs.lod`.
   */
  springLod: SpringLodDesc = { enabled: false };
  /**
   * Primitive merging (on by default): each avatar's opaque and masked
   * primitives that share pipelines and textures draw as one draw call,
   * and copies of a model still instance together. Set false for one draw
   * per primitive. Read every frame.
   */
  merging = true;
  /**
   * The key light, the one that casts the shadow. The default matches
   * three-vrm's examples: white, intensity pi, shining from the front
   * right, above. Move it with `light.position` (see `Light`). Read every
   * frame; mutate it freely.
   */
  light: Light = { direction: [-1, -1, -1], color: [1, 1, 1], intensity: Math.PI };
  /**
   * More lights (fill, rim, lamps...). They cast no shadow. Read every
   * frame. With the key light and the lights scenery brings along, at most
   * 16 shine at once; every light costs a little on every pixel.
   */
  lights: Light[] = [];
  /** Ambient light (none by default). */
  ambient: AmbientLight = { color: [1, 1, 1], intensity: 0 };
  /** Sky and ground light (none by default), added to the ambient light. */
  hemisphere: HemisphereLight = { skyColor: [1, 1, 1], groundColor: [0.3, 0.3, 0.3], intensity: 0 };
  /** Light from all around, reflected by PBR materials (off by default). See `Environment`. */
  environment: Environment = { skyColor: [0.7, 0.85, 1], groundColor: [0.25, 0.22, 0.2], intensity: 0 };
  /** Overall brightness: scales every lit colour before it is displayed. Default 1. */
  exposure = 1;
  /** How bright colours are brought into range, after the exposure. Default 'none'. See `ToneMapping`. */
  toneMapping: ToneMapping = 'none';
  /** Fog (none by default). See `Fog`. Read every frame. */
  fog: Fog | null = null;
  /** The key light's shadow (off by default). Read every frame; mutate it freely. */
  shadow: Shadow = { enabled: false };
  /** Called at the start of every frame with the step in seconds: the place to pose avatars. */
  onFrame: ((dt: number) => void) | null = null;

  readonly #maxPixelRatio: number;
  #raf = 0;
  #lastTime = 0;
  #disposed = false;
  #flight: { from: Camera; to: Camera; elapsed: number; seconds: number } | null = null;
  #lightKey = '';
  #viewKey = '';
  readonly #lightSources = new Set<() => readonly Light[]>();
  readonly #frameTasks = new Set<(dt: number) => void>();
  #tooManyLights = false;
  #environmentTexture = 0;
  #environmentLoad = 0;
  #shadowKey = '';
  #springLodKey = '';
  #merging = true;

  private constructor(canvas: HTMLCanvasElement, core: Core, backend: GpuBackend, options: EngineOptions) {
    this.canvas = canvas;
    this.core = core;
    this.world = core.createWorld({ compute: backend.kind === 'webgpu' });
    this.backend = backend;
    this.#maxPixelRatio = options.maxPixelRatio ?? 2;
  }

  static async create(canvas: HTMLCanvasElement, options: EngineOptions = {}): Promise<Engine> {
    const [core, backend] = await Promise.all([Core.create({ wasm: options.wasm }), createBackend(canvas, options)]);
    return new Engine(canvas, core, backend, options);
  }

  /** Steps and renders one frame. `start()` calls this for you. */
  renderFrame(dt: number): void {
    this.onFrame?.(dt);
    for (const task of this.#frameTasks) task(dt);
    const ratio = Math.min(globalThis.devicePixelRatio || 1, this.#maxPixelRatio);
    this.backend.resize(Math.round(this.canvas.clientWidth * ratio), Math.round(this.canvas.clientHeight * ratio));

    if (this.#flight) {
      // A camera move in progress: ease in and out between the two.
      const flight = this.#flight;
      flight.elapsed += dt;
      const t = Math.min(flight.elapsed / flight.seconds, 1);
      const k = t * t * (3 - 2 * t);
      const mix = (a: number, b: number): number => a + (b - a) * k;
      const mix3 = (a: Vec3, b: Vec3): Vec3 => [mix(a[0], b[0]), mix(a[1], b[1]), mix(a[2], b[2])];
      this.camera = {
        position: mix3(flight.from.position, flight.to.position),
        target: mix3(flight.from.target, flight.to.target),
        fov: mix(flight.from.fov, flight.to.fov),
        near: flight.to.near,
        far: flight.to.far,
      };
      if (t >= 1) this.#flight = null;
    }
    const c = this.camera;
    this.world.setCamera({ position: c.position, target: c.target, fovY: (c.fov * Math.PI) / 180, near: c.near, far: c.far });
    const [r, g, b, a] = this.background;
    this.world.setClearColor(r, g, b, a);
    this.world.setSpringWind(this.wind[0], this.wind[1], this.wind[2]);
    this.world.setSpringMaxStep(this.springMaxStep);
    const gusts = this.windTurbulence;
    this.world.setSpringTurbulence(gusts.strength, gusts.frequency, gusts.scale);
    if (this.merging !== this.#merging) {
      this.#merging = this.merging;
      this.world.setMerging(this.merging);
    }
    const springLodKey = JSON.stringify(this.springLod);
    if (springLodKey !== this.#springLodKey) {
      this.#springLodKey = springLodKey;
      this.world.setSpringLod(this.springLod);
    }
    const { ambient: am, hemisphere: hemi } = this;
    // The key light, the engine's own, then what scenery brings, up to the limit.
    let lights = [this.light, ...this.lights];
    for (const source of this.#lightSources) lights.push(...source());
    if (lights.length > MAX_LIGHTS) {
      if (!this.#tooManyLights) console.warn(`VRM.js: ${lights.length} lights; only the first ${MAX_LIGHTS} shine`);
      this.#tooManyLights = true;
      lights = lights.slice(0, MAX_LIGHTS);
    }
    const key = JSON.stringify([lights, am, hemi, this.exposure, this.environment, this.#environmentTexture]);
    if (key !== this.#lightKey) {
      const scaled = (c: Vec3, s: number): Vec3 => [c[0] * s, c[1] * s, c[2] * s];
      this.world.setLights(lights.map(lightDesc));
      this.world.setAmbient(scaled(am.color, am.intensity));
      this.world.setHemisphere(scaled(hemi.skyColor, hemi.intensity), scaled(hemi.groundColor, hemi.intensity));
      this.world.setExposure(this.exposure);
      this.#applyEnvironment();
      this.#lightKey = key;
    }

    const viewKey = JSON.stringify([this.fog, this.toneMapping]);
    if (viewKey !== this.#viewKey) {
      this.#viewKey = viewKey;
      this.world.setFog(this.fog);
      this.world.setToneMapping(TONE_MAPPING[this.toneMapping] ?? CoreToneMapping.None);
    }

    const shadowKey = JSON.stringify(this.shadow);
    if (shadowKey !== this.#shadowKey) {
      this.#shadowKey = shadowKey;
      this.world.setShadow(this.shadow);
    }

    this.world.frame(dt, this.canvas.width, this.canvas.height);
    this.backend.execute(this.core.memory.buffer, this.world.commandPtr, this.world.commandWords);
  }

  /**
   * Moves the camera to a new position, target and field of view (what is
   * left out stays), gliding there over `seconds`; 0 (the default) jumps.
   * Setting `engine.camera` yourself during a move is overwritten until it
   * ends; `moveCamera` again to change course.
   */
  moveCamera(to: Partial<Camera>, seconds = 0): void {
    const from = structuredClone(this.camera);
    const target: Camera = { ...from, ...structuredClone(to) };
    if (seconds > 0) {
      this.#flight = { from, to: target, elapsed: 0, seconds };
    } else {
      this.#flight = null;
      this.camera = target;
    }
  }

  /**
   * @internal Work done every frame, after `onFrame` and before the frame
   * is stepped (motion layers are composed here). Returns the function that
   * removes it again.
   */
  addFrameTask(task: (dt: number) => void): () => void {
    this.#frameTasks.add(task);
    return () => void this.#frameTasks.delete(task);
  }

  /**
   * Adds lights that something else owns (scenery does this for the lights
   * in its file): `source` is asked for them every frame. Returns the
   * function that removes them again.
   */
  addLightSource(source: () => readonly Light[]): () => void {
    this.#lightSources.add(source);
    return () => void this.#lightSources.delete(source);
  }

  #applyEnvironment(): void {
    const e = this.environment;
    this.world.setEnvironment({
      sky: e.skyColor,
      ground: e.groundColor,
      ...(e.horizonColor ? { horizon: e.horizonColor } : {}),
      intensity: e.intensity,
      rotation: e.rotation ?? 0,
      background: e.background === true ? 1 : e.background || 0,
      backgroundBlur: e.backgroundBlur ?? 0,
      texture: this.#environmentTexture,
    });
  }

  /**
   * Uses an equirectangular (360 degree panorama, 2:1) image as the
   * environment instead of the gradient; `null` goes back to the gradient.
   * Turn it on with `engine.environment.intensity`. The image is an
   * ordinary 8-bit one (PNG, JPEG, WebP...), so it reflects scenery and
   * soft light well but cannot hold the brightness of a sun: keep
   * `engine.light` for that.
   */
  async setEnvironmentMap(source: string | URL | Blob | ImageBitmap | null): Promise<void> {
    const load = ++this.#environmentLoad;
    let texture = 0;
    if (source !== null) {
      let image: Blob | ImageBitmap;
      if (source instanceof Blob || source instanceof ImageBitmap) {
        image = source;
      } else {
        const response = await fetch(source);
        if (!response.ok) throw new Error(`VRM.js: could not load the environment map (${response.status} ${response.statusText})`);
        image = await response.blob();
      }
      // The backend takes ownership of (and closes) the bitmap it is given.
      const bitmap = await createImageBitmap(image, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      if (this.#disposed || load !== this.#environmentLoad) {
        bitmap.close();
        return;
      }
      const slot = this.backend.registerImage(bitmap);
      texture = this.world.addImageTexture(slot, bitmap.width, bitmap.height, protocol.TextureFormat.Rgba8UnormSrgb, protocol.TextureFlags.GenerateMips);
    } else if (this.#disposed) {
      return;
    }
    const previous = this.#environmentTexture;
    this.#environmentTexture = texture;
    this.#applyEnvironment();
    if (previous) this.world.removeTexture(previous);
  }

  /**
   * Creates the GPU resources of everything loaded so far and waits until
   * its shaders are compiled, without blocking the page, so the next frame
   * does not stall on them. `VRM.load` does this before it resolves; call it
   * yourself after changes that need new shaders (custom shaders, turning
   * shadows on) if a hitch on their first frame matters.
   */
  async prepare(): Promise<void> {
    if (this.#disposed) return;
    this.world.flush();
    this.backend.execute(this.core.memory.buffer, this.world.commandPtr, this.world.commandWords);
    await this.backend.compiled();
  }

  /**
   * Compiles a custom shader from WGSL hook functions. Each function named
   * like one of the material shader's hooks replaces it:
   *
   *   vertexHook(v: VertexData) -> VertexData
   *   baseColorHook(s: Surface, color: vec4f) -> vec4f
   *   shadingHook(s: Surface, dotNL: f32, shift: f32, toony: f32) -> f32
   *   rimHook(s: Surface, rim: vec3f) -> vec3f
   *   emissiveHook(s: Surface, emissive: vec3f) -> vec3f
   *   outlineHook(s: Surface, lit: vec3f) -> vec3f
   *   finalHook(s: Surface, color: vec4f) -> vec4f
   *
   * Hooks can call `time()`, `userParam(s, i)` (per-material vec4s set with
   * `vrm.materials.setUser`) and read `frame` and `materials[s.material]`.
   * Apply it with `vrm.materials.setShader(shader)`.
   */
  createShader(hooks: string): Shader {
    return { handle: this.world.createShader(hooks) };
  }

  get running(): boolean {
    return this.#raf !== 0;
  }

  start(): void {
    if (this.running || this.#disposed) return;
    this.#lastTime = performance.now();
    const tick = (now: number): void => {
      this.#raf = requestAnimationFrame(tick);
      const dt = Math.min(Math.max((now - this.#lastTime) / 1000, 0), MAX_DT);
      this.#lastTime = now;
      this.renderFrame(dt);
    };
    this.#raf = requestAnimationFrame(tick);
  }

  stop(): void {
    cancelAnimationFrame(this.#raf);
    this.#raf = 0;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.stop();
    this.world.destroy();
    this.backend.destroy();
  }
}
