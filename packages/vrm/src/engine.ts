import { Core, type ShadowCamera, type SpringLodDesc, type WasmSource, type World } from '@vrmjs/core';
import { WebGPUBackend, type GpuBackend } from '@vrmjs/gpu';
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
}

export interface Camera {
  position: [number, number, number];
  target: [number, number, number];
  /** Vertical field of view in degrees. */
  fov: number;
  near: number;
  far: number;
}

/** A directional light, as three.js DirectionalLight (colour is linear). */
export interface DirectionalLight {
  /** The way the light travels (from the light into the scene). */
  direction: [number, number, number];
  color: [number, number, number];
  intensity: number;
}

/** An ambient light, as three.js AmbientLight (colour is linear). */
export interface AmbientLight {
  color: [number, number, number];
  intensity: number;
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
  /** A force on every spring joint, in the same units as gravity: wind. */
  wind: [number, number, number] = [0, 0, 0];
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
   * The key light. The default matches three-vrm's examples: white,
   * intensity pi, shining from the front right, above.
   */
  light: DirectionalLight = { direction: [-1, -1, -1], color: [1, 1, 1], intensity: Math.PI };
  /** Ambient light (none by default). */
  ambient: AmbientLight = { color: [1, 1, 1], intensity: 0 };
  /** The key light's shadow (off by default). Read every frame; mutate it freely. */
  shadow: Shadow = { enabled: false };
  /** Called at the start of every frame with the step in seconds: the place to pose avatars. */
  onFrame: ((dt: number) => void) | null = null;

  readonly #maxPixelRatio: number;
  #raf = 0;
  #lastTime = 0;
  #disposed = false;
  #lightKey = '';
  #shadowKey = '';
  #springLodKey = '';
  #merging = true;

  private constructor(canvas: HTMLCanvasElement, core: Core, backend: GpuBackend, options: EngineOptions) {
    this.canvas = canvas;
    this.core = core;
    this.world = core.createWorld();
    this.backend = backend;
    this.#maxPixelRatio = options.maxPixelRatio ?? 2;
  }

  static async create(canvas: HTMLCanvasElement, options: EngineOptions = {}): Promise<Engine> {
    const [core, backend] = await Promise.all([Core.create({ wasm: options.wasm }), WebGPUBackend.create(canvas, { gpuTiming: options.gpuTiming })]);
    return new Engine(canvas, core, backend, options);
  }

  /** Steps and renders one frame. `start()` calls this for you. */
  renderFrame(dt: number): void {
    this.onFrame?.(dt);
    const ratio = Math.min(globalThis.devicePixelRatio || 1, this.#maxPixelRatio);
    this.backend.resize(Math.round(this.canvas.clientWidth * ratio), Math.round(this.canvas.clientHeight * ratio));

    const c = this.camera;
    this.world.setCamera({ position: c.position, target: c.target, fovY: (c.fov * Math.PI) / 180, near: c.near, far: c.far });
    const [r, g, b, a] = this.background;
    this.world.setClearColor(r, g, b, a);
    this.world.setSpringForce(this.wind[0], this.wind[1], this.wind[2]);
    this.world.setSpringMaxStep(this.springMaxStep);
    if (this.merging !== this.#merging) {
      this.#merging = this.merging;
      this.world.setMerging(this.merging);
    }
    const springLodKey = JSON.stringify(this.springLod);
    if (springLodKey !== this.#springLodKey) {
      this.#springLodKey = springLodKey;
      this.world.setSpringLod(this.springLod);
    }
    const { light: l, ambient: am } = this;
    const key = `${l.direction}|${l.color}|${l.intensity}|${am.color}|${am.intensity}`;
    if (key !== this.#lightKey) {
      this.#lightKey = key;
      this.world.setLight(l.direction, [l.color[0] * l.intensity, l.color[1] * l.intensity, l.color[2] * l.intensity]);
      this.world.setAmbient([am.color[0] * am.intensity, am.color[1] * am.intensity, am.color[2] * am.intensity]);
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
