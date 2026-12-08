import { Core, MAX_LIGHTS, ToneMapping as CoreToneMapping, protocol, type LightDesc, type ShadowCamera, type SpringLodDesc, type WasmSource, type World } from '@vrmjs/core';
import { WebGL2Backend, WebGPUBackend, type GpuBackend } from '@vrmjs/gpu';
import { isHdr, parseHdr, prefilterEnvironment } from '@vrmjs/loader';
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

/**
 * Effects over the finished picture: see `engine.postProcessing`. Each is
 * off at its default; with all of them off nothing extra is drawn.
 */
export interface PostProcessing {
  /**
   * Bright parts of the picture glow: `true`, or how. `strength` (default
   * 0.6) is how much glow is added, `threshold` (default 0.8) how bright,
   * 0-1 as displayed, a pixel must be to glow, `radius` (0-1, default 0.6)
   * how far it spreads. On a see-through canvas the glow reaches past the
   * avatar's outline.
   */
  bloom?: boolean | { strength?: number; threshold?: number; radius?: number };
  /**
   * Darkens the picture towards its corners: `true`, or how. `amount` (0-1,
   * default 0.4), and `radius` (0-1, default 0.5): how far from the centre
   * it starts.
   */
  vignette?: boolean | { amount?: number; radius?: number };
  /** Multiplies every colour. Default 1. */
  brightness?: number;
  /** Pushes colours away from (above 1) or towards (below 1) middle grey. Default 1. */
  contrast?: number;
  /** 0 is black and white, 1 (the default) unchanged, above 1 more vivid. */
  saturation?: number;
  /** A colour multiplied into the picture: [1, 0.95, 0.9] warms it. Default [1, 1, 1]. */
  tint?: Vec3;
  /** Film grain: how strong, 0 (the default) to about 0.2. */
  grain?: number;
}

/** A box in world space, as `vrm.bounds` gives it. */
export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
}

/** How `engine.frameBounds` places the camera. */
export interface FrameOptions {
  /** Seconds the camera takes to get there. Default 0: at once. */
  seconds?: number;
  /** Room left around the box, as a fraction of its size. Default 0.1. */
  padding?: number;
  /** Where the camera looks from, as a direction from the box towards the camera. Default [0, 0, 1]: from the front. */
  direction?: [number, number, number];
  /** Field of view in degrees. Default: the camera's own. */
  fov?: number;
}

/** A point of the world on the canvas: see `engine.project`. */
export interface ScreenPoint {
  /** CSS pixels from the canvas's left and top edge. */
  x: number;
  y: number;
  /** Distance from the camera along its view direction, in metres (negative: behind it). */
  depth: number;
  /** Whether the point is in front of the camera and within the canvas. */
  visible: boolean;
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
  /**
   * The size of the drawing buffer relative to the canvas's size on screen
   * (times `devicePixelRatio`, up to `maxPixelRatio`). 1 is native; 0.5
   * draws a quarter of the pixels and lets the browser stretch them, which
   * is the quickest way to win back frame rate on a slow GPU; above 1
   * supersamples. Read every frame, so it can follow the frame rate.
   */
  renderScale = 1;
  /**
   * Effects over the finished picture: bloom, a vignette, colour
   * adjustments and film grain. `null` (the default) is none.
   *
   *   engine.postProcessing = { bloom: true, vignette: { amount: 0.3 }, saturation: 1.1 };
   *
   * They work on the picture as it is displayed, after tone mapping, and
   * keep a see-through canvas see-through. Assign a new object to change
   * them (or change the object's fields: it is read every frame). The
   * first effect costs one more pass over the canvas; bloom about a third
   * of another.
   */
  postProcessing: PostProcessing | null = null;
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
  #backdropLoad = 0;
  #backdropTexture = 0;
  readonly #readbacks: Array<{ x: number; y: number; width: number; height: number; resolve: (pixels: Uint8Array) => void; reject: (error: unknown) => void }> = [];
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
    const ratio = this.#pixelRatio();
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

    this.#applyPost();
    this.world.frame(dt, this.canvas.width, this.canvas.height);
    this.backend.execute(this.core.memory.buffer, this.world.commandPtr, this.world.commandWords);
    // Pixels asked for are read now, while the frame is still the canvas's.
    for (const r of this.#readbacks.splice(0)) this.backend.readPixels(r.x, r.y, r.width, r.height).then(r.resolve, r.reject);
  }

  #postKey = '';
  #applyPost(): void {
    const p = this.postProcessing;
    const bloom = p?.bloom === true ? {} : p?.bloom || null;
    const vignette = p?.vignette === true ? {} : p?.vignette || null;
    const desc = {
      enabled: false,
      bloomStrength: bloom ? (bloom.strength ?? 0.6) : 0,
      bloomThreshold: bloom?.threshold ?? 0.8,
      bloomRadius: bloom?.radius ?? 0.6,
      vignette: vignette ? (vignette.amount ?? 0.4) : 0,
      vignetteRadius: vignette?.radius ?? 0.5,
      brightness: p?.brightness ?? 1,
      contrast: p?.contrast ?? 1,
      saturation: p?.saturation ?? 1,
      tint: p?.tint ?? ([1, 1, 1] as Vec3),
      grain: p?.grain ?? 0,
    };
    // With every effect at its neutral value the extra passes are skipped altogether.
    desc.enabled =
      desc.bloomStrength > 0 || desc.vignette > 0 || desc.brightness !== 1 || desc.contrast !== 1 || desc.saturation !== 1 || desc.grain > 0 || desc.tint.some((v) => v !== 1);
    const key = JSON.stringify(desc);
    if (key === this.#postKey) return;
    this.world.setPost(desc);
    this.#postKey = key;
  }

  #pixelRatio(): number {
    const scale = Number.isFinite(this.renderScale) && this.renderScale > 0 ? this.renderScale : 1;
    return Math.min(globalThis.devicePixelRatio || 1, this.#maxPixelRatio) * scale;
  }

  /**
   * Reads pixels of the next frame drawn back from the canvas: `width` x
   * `height` RGBA bytes from (`x`, `y`), top row first, in drawing-buffer
   * pixels (see `canvas.width`). Colours are as the canvas holds them: sRGB,
   * multiplied by alpha. If the engine is not running, a frame is drawn for
   * it at once. For one pixel under the pointer, `alphaAt` is simpler.
   */
  readPixels(x: number, y: number, width = 1, height = 1): Promise<Uint8Array> {
    if (this.#disposed) return Promise.reject(new Error('VRM.js: the engine has been disposed'));
    const promise = new Promise<Uint8Array>((resolve, reject) => {
      this.#readbacks.push({ x: Math.round(x), y: Math.round(y), width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)), resolve, reject });
    });
    if (!this.running) this.renderFrame(0);
    return promise;
  }

  /**
   * How opaque the canvas is at a point, 0 (nothing drawn there) to 1:
   * `x`, `y` in CSS pixels from the canvas's top left corner (a pointer
   * event's `offsetX`, `offsetY`). With a see-through `background`, this
   * tells whether the pointer is over the avatar: a desktop pet or overlay
   * lets clicks through where it is 0.
   */
  async alphaAt(x: number, y: number): Promise<number> {
    const ratio = this.canvas.clientWidth > 0 ? this.canvas.width / this.canvas.clientWidth : 1;
    const pixel = await this.readPixels(Math.floor(x * ratio), Math.floor(y * ratio));
    return pixel[3]! / 255;
  }

  /** The camera's basis: right, up and forward unit vectors, and tan(fov / 2). */
  #cameraBasis(): { right: Vec3; up: Vec3; forward: Vec3; tan: number; aspect: number } {
    const c = this.camera;
    const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const unit = (a: Vec3): Vec3 => {
      const length = Math.hypot(a[0], a[1], a[2]) || 1;
      return [a[0] / length, a[1] / length, a[2] / length];
    };
    const forward = unit(sub(c.target, c.position));
    let right = cross(forward, [0, 1, 0]);
    if (Math.hypot(...right) < 1e-6) right = [1, 0, 0]; // looking straight up or down
    right = unit(right);
    const up = cross(right, forward);
    const aspect = this.canvas.clientHeight > 0 ? this.canvas.clientWidth / this.canvas.clientHeight : 1;
    return { right, up, forward, tan: Math.tan((c.fov * Math.PI) / 360), aspect };
  }

  /**
   * Where a point of the world is on the canvas, with the camera as it is
   * now: for placing HTML over the avatar (a speech bubble at the head, a
   * name tag) and for hit tests. See `vrm.getBoneWorldPosition`.
   */
  project(point: readonly [number, number, number]): ScreenPoint {
    const { right, up, forward, tan, aspect } = this.#cameraBasis();
    const e = this.camera.position;
    const d: Vec3 = [point[0] - e[0], point[1] - e[1], point[2] - e[2]];
    const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const depth = dot(d, forward);
    const safe = Math.abs(depth) < 1e-9 ? 1e-9 : depth;
    const nx = dot(d, right) / (safe * tan * aspect);
    const ny = dot(d, up) / (safe * tan);
    return {
      x: (nx * 0.5 + 0.5) * this.canvas.clientWidth,
      y: (0.5 - ny * 0.5) * this.canvas.clientHeight,
      depth,
      visible: depth > this.camera.near && Math.abs(nx) <= 1 && Math.abs(ny) <= 1,
    };
  }

  /**
   * The ray through a point of the canvas (CSS pixels from its top left
   * corner): where it starts (the camera) and its direction, a unit vector.
   * `rayPoint` gives the point on it at a depth, the inverse of `project`.
   */
  ray(x: number, y: number): { origin: [number, number, number]; direction: [number, number, number] } {
    const { right, up, forward, tan, aspect } = this.#cameraBasis();
    const nx = ((x / (this.canvas.clientWidth || 1)) * 2 - 1) * tan * aspect;
    const ny = (1 - (y / (this.canvas.clientHeight || 1)) * 2) * tan;
    const d: Vec3 = [forward[0] + right[0] * nx + up[0] * ny, forward[1] + right[1] * nx + up[1] * ny, forward[2] + right[2] * nx + up[2] * ny];
    const length = Math.hypot(d[0], d[1], d[2]);
    return { origin: [...this.camera.position], direction: [d[0] / length, d[1] / length, d[2] / length] };
  }

  /** The point of the world under a point of the canvas, `depth` metres in front of the camera (as `project` measures it). */
  unproject(x: number, y: number, depth: number): [number, number, number] {
    const { forward } = this.#cameraBasis();
    const { origin, direction } = this.ray(x, y);
    const along = depth / (direction[0] * forward[0] + direction[1] * forward[1] + direction[2] * forward[2]);
    return [origin[0] + direction[0] * along, origin[1] + direction[1] * along, origin[2] + direction[2] * along];
  }

  /**
   * Points the camera at a box so that all of it is in view, whatever the
   * canvas's shape: `engine.frameBounds(vrm.bounds)` frames an avatar of
   * any size. Returns the camera it chose.
   */
  frameBounds(bounds: Bounds | null, options: FrameOptions = {}): Camera {
    if (!bounds) return this.camera;
    const { min, max } = bounds;
    const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    const radius = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2;
    const fov = options.fov ?? this.camera.fov;
    const aspect = this.canvas.clientHeight > 0 ? this.canvas.clientWidth / this.canvas.clientHeight : 1;
    const tan = Math.tan((fov * Math.PI) / 360);
    let d = options.direction ?? [0, 0, 1];
    const length = Math.hypot(d[0], d[1], d[2]);
    d = length > 0 ? [d[0] / length, d[1] / length, d[2] / length] : [0, 0, 1];
    // The box's half extents as the camera sees them: across, up, and towards it.
    let right: Vec3 = [d[2], 0, -d[0]];
    const rightLength = Math.hypot(right[0], right[2]);
    right = rightLength > 1e-6 ? [right[0] / rightLength, 0, right[2] / rightLength] : [1, 0, 0];
    const up: Vec3 = [d[1] * right[2] - d[2] * right[1], d[2] * right[0] - d[0] * right[2], d[0] * right[1] - d[1] * right[0]];
    const half: Vec3 = [(max[0] - min[0]) / 2, (max[1] - min[1]) / 2, (max[2] - min[2]) / 2];
    const extent = (axis: Vec3): number => Math.abs(axis[0]) * half[0] + Math.abs(axis[1]) * half[1] + Math.abs(axis[2]) * half[2];
    const room = 1 + (options.padding ?? 0.1);
    const distance = Math.max((extent(up) * room) / tan, (extent(right) * room) / (tan * aspect)) + extent(d);
    const camera: Camera = {
      position: [center[0] + d[0] * distance, center[1] + d[1] * distance, center[2] + d[2] * distance],
      target: center,
      fov,
      near: Math.max(0.01, Math.min(this.camera.near, distance / 100)),
      far: Math.max(this.camera.far, distance + radius * 4),
    };
    this.moveCamera(camera, options.seconds ?? 0);
    return camera;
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
   * ordinary 8-bit one (PNG, JPEG, WebP...) or a Radiance `.hdr` file.
   *
   * An 8-bit image reflects scenery and soft light well but cannot hold
   * the brightness of a sun: keep `engine.light` for that. A `.hdr` file
   * holds the real brightness of everything in it, so it can light the
   * scene by itself (image based lighting): it is blurred for every
   * roughness as it loads, so that rough surfaces show the sun as a soft
   * highlight, its diffuse light is worked out from all of it, and as a
   * backdrop it goes through the exposure and tone mapping like the scene.
   * `size` is the width it is kept at (a power of two, default 1024; the
   * preparation takes a few hundred milliseconds at that size, four times
   * as long at 2048).
   */
  async setEnvironmentMap(source: string | URL | Blob | ImageBitmap | null, options: { size?: number } = {}): Promise<void> {
    const load = ++this.#environmentLoad;
    let texture = 0;
    let sh: Float32Array | null = null;
    if (source !== null) {
      let image: Blob | ImageBitmap;
      if (source instanceof Blob || source instanceof ImageBitmap) {
        image = source;
      } else {
        const response = await fetch(source);
        if (!response.ok) throw new Error(`VRM.js: could not load the environment map (${response.status} ${response.statusText})`);
        image = await response.blob();
      }
      const bytes = image instanceof Blob ? new Uint8Array(await image.arrayBuffer()) : null;
      if (bytes && isHdr(bytes)) {
        const prepared = prefilterEnvironment(parseHdr(bytes), options.size ? { size: options.size } : {});
        if (this.#disposed || load !== this.#environmentLoad) return;
        const slot = this.backend.registerImage({ width: prepared.width, height: prepared.height, levels: prepared.levels });
        texture = this.world.addImageTexture(slot, prepared.width, prepared.height, protocol.TextureFormat.Rgba16Float, protocol.TextureFlags.HasMips);
        sh = prepared.sh;
      } else {
        // The backend takes ownership of (and closes) the bitmap it is given.
        const bitmap = await createImageBitmap(image, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
        if (this.#disposed || load !== this.#environmentLoad) {
          bitmap.close();
          return;
        }
        const slot = this.backend.registerImage(bitmap);
        texture = this.world.addImageTexture(slot, bitmap.width, bitmap.height, protocol.TextureFormat.Rgba8UnormSrgb, protocol.TextureFlags.GenerateMips);
      }
    } else if (this.#disposed) {
      return;
    }
    const previous = this.#environmentTexture;
    this.#environmentTexture = texture;
    this.world.setEnvironmentSH(sh);
    this.#applyEnvironment();
    if (previous) this.world.removeTexture(previous);
  }

  /**
   * Shows an image behind everything, inside the canvas: a room, a
   * landscape, a stream overlay's artwork. It is drawn as it is (lights,
   * exposure and tone mapping leave it alone), under the scene's fog-free
   * backdrop, and takes the place of the environment's `background`; the
   * environment still lights the scene. `fit` works as CSS `object-fit`:
   * 'cover' (the default) fills the canvas and crops what overflows,
   * 'contain' shows all of the image with `engine.background` around it,
   * 'fill' stretches it. `null` takes the image away.
   *
   * Unlike a CSS background behind a see-through canvas, the image is part
   * of the picture: it is in screenshots and recordings, behind
   * post-processing, and read by `readPixels`.
   */
  async setBackgroundImage(source: string | URL | Blob | ImageBitmap | null, options: { fit?: 'cover' | 'contain' | 'fill' } = {}): Promise<void> {
    const load = ++this.#backdropLoad;
    const fit = { cover: 0, contain: 1, fill: 2 }[options.fit ?? 'cover'];
    if (fit === undefined) throw new Error(`VRM.js: unknown fit "${options.fit}"`);
    let texture = 0;
    if (source !== null) {
      let image: Blob | ImageBitmap;
      if (source instanceof Blob || source instanceof ImageBitmap) {
        image = source;
      } else {
        const response = await fetch(source);
        if (!response.ok) throw new Error(`VRM.js: could not load the background image (${response.status} ${response.statusText})`);
        image = await response.blob();
      }
      const bitmap = await createImageBitmap(image, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      if (this.#disposed || load !== this.#backdropLoad) {
        bitmap.close();
        return;
      }
      const slot = this.backend.registerImage(bitmap);
      texture = this.world.addImageTexture(slot, bitmap.width, bitmap.height, protocol.TextureFormat.Rgba8UnormSrgb, 0);
    } else if (this.#disposed) {
      return;
    }
    const previous = this.#backdropTexture;
    this.#backdropTexture = texture;
    this.world.setBackdrop(texture, fit);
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
    for (const r of this.#readbacks.splice(0)) r.reject(new Error('VRM.js: the engine has been disposed'));
    this.world.destroy();
    this.backend.destroy();
  }
}
