import type { Engine, Light } from './engine.ts';
import { VRM, multiplyMatrices, type VRMMaterials, type VRMSource } from './vrm.ts';
import { fileMap, type ModelFiles } from './view.ts';

type Vec3 = readonly [number, number, number];

/** What a piece of scenery was loaded from, kept so a scene can be saved whole. */
interface ScenerySource {
  fileName: string;
  /** The model's data; null when it came from a URL. */
  main: Blob | ArrayBuffer | Uint8Array | null;
  files: Map<string, Blob | ArrayBuffer | Uint8Array>;
  lightmaps: Record<string, VRMSource>;
  lightmapIntensity: number;
}

/** Where a piece of scenery stands. */
export interface SceneryPlacement {
  /** Metres. Default the origin. */
  position?: Vec3;
  /** Euler angles in radians, applied X then Y then Z. Default none. */
  rotation?: Vec3;
  /** One number, or one per axis. Default 1. */
  scale?: number | Vec3;
}

export interface SceneryLoadOptions extends SceneryPlacement {
  engine: Engine;
  signal?: AbortSignal;
  /** A label for your own use (and for scene files). Default: the file's name. */
  name?: string;
  /** Whether it casts a shadow. Default false: see `Scenery.castShadow`. */
  castShadow?: boolean;
  /** Whether shadows fall on it. Default true. */
  receiveShadow?: boolean;
  /** Draw its materials unlit. */
  unlit?: boolean;
  /**
   * The other files of a `.gltf` model (its `.bin` and images) when the
   * model is given as a file or as bytes: `File`s (the whole drop or file
   * selection is fine), or data by file name. From a URL they are fetched
   * from next to the model.
   */
  files?: ModelFiles;
  /** Where a `.gltf` model's other files are fetched from, when it is given as bytes. */
  baseUrl?: string | URL;
  /** Whether the lights in the file shine. Default true. See `Scenery.lights`. */
  lights?: boolean;
  /** Scales the file's lights. Default 1. */
  lightIntensity?: number;
  /**
   * Baked lighting: an image per material name (see `VRMLoadOptions.lightmaps`).
   */
  lightmaps?: Record<string, VRMSource>;
  lightmapIntensity?: number;
}

/**
 * A piece of the scene behind and around the avatars: a room, a stage,
 * furniture, a landscape. Any `.glb` or `.gltf` file (or `.vrm`).
 *
 * Scenery is static, and that is what makes it cheap: it is posed and
 * prepared for drawing once, when it is loaded or moved, and after that
 * costs nothing per frame except drawing it. Only the parts of it that are
 * in view are drawn. Animations, spring bones and look-at do not run on
 * scenery; load a model with `VRM.load` for those.
 *
 *   const room = await Scenery.load('/room.glb', { engine });
 *   const chair = await Scenery.load('/chair.glb', { engine, position: [1, 0, -0.5], rotation: [0, 0.6, 0] });
 */
export class Scenery {
  readonly engine: Engine;
  /** The loaded model: its materials, node names, load warnings and metadata. */
  readonly model: VRM;
  name: string;
  /** The URL it was loaded from, when it was loaded from one (scene files refer to it). */
  readonly url: string | null;
  /** Whether the lights in the file shine. */
  lightsEnabled: boolean;
  #lightIntensity: number;
  #position: [number, number, number] = [0, 0, 0];
  #rotation: [number, number, number] = [0, 0, 0];
  #scale: [number, number, number] = [1, 1, 1];
  #visible = true;
  #lights: Light[] = [];
  readonly #removeLights: () => void;
  /** What it was loaded from, kept so a scene can be saved whole. */
  readonly #source: ScenerySource;

  private constructor(model: VRM, name: string, url: string | null, source: ScenerySource, lights: boolean, lightIntensity: number) {
    this.engine = model.engine;
    this.model = model;
    this.name = name;
    this.url = url;
    this.#source = source;
    this.lightsEnabled = lights;
    this.#lightIntensity = lightIntensity;
    this.#removeLights = this.engine.addLightSource(() => (this.#visible && this.lightsEnabled ? this.#lights : []));
  }

  static async load(source: VRMSource, options: SceneryLoadOptions): Promise<Scenery> {
    const { engine } = options;
    const url = typeof source === 'string' || source instanceof URL ? String(source) : null;
    const model = await VRM.load(source, {
      engine,
      signal: options.signal,
      unlit: options.unlit,
      files: options.files,
      baseUrl: options.baseUrl,
      lightmaps: options.lightmaps,
      lightmapIntensity: options.lightmapIntensity,
      scenery: true,
    });
    // A room's walls would otherwise stretch the shadow map over the whole
    // building and leave the avatar's shadow a blur.
    model.castShadow = options.castShadow ?? false;
    model.receiveShadow = options.receiveShadow ?? true;
    const fromUrl = url ? decodeURIComponent(url.split(/[?#]/)[0]!.split('/').pop() ?? '') : '';
    const fileName = fromUrl || (source instanceof File ? source.name : '') || `${options.name ?? 'scenery'}.glb`;
    const kept: ScenerySource = {
      fileName,
      main: url ? null : (source as Blob | ArrayBuffer | Uint8Array),
      files: url ? new Map() : fileMap(options.files),
      lightmaps: { ...options.lightmaps },
      lightmapIntensity: options.lightmapIntensity ?? 1,
    };
    // The model's own file is not one of its "other files".
    kept.files.delete(fileName);
    const scenery = new Scenery(model, options.name ?? fileName.replace(/\.(glb|gltf|vrm)$/i, ''), url, kept, options.lights ?? true, options.lightIntensity ?? 1);
    scenery.place(options);
    return scenery;
  }

  get position(): Vec3 {
    return this.#position;
  }
  get rotation(): Vec3 {
    return this.#rotation;
  }
  get scale(): Vec3 {
    return this.#scale;
  }

  /** Moves, turns or resizes it; what is left out stays as it is. */
  place(placement: SceneryPlacement): void {
    if (placement.position) this.#position = [...placement.position];
    if (placement.rotation) this.#rotation = [...placement.rotation];
    if (placement.scale !== undefined) {
      this.#scale = typeof placement.scale === 'number' ? [placement.scale, placement.scale, placement.scale] : [...placement.scale];
    }
    this.model.setTransform(composeMatrix(this.#position, this.#rotation, this.#scale));
    this.#placeLights();
  }

  /** Hidden scenery costs nothing at all (and its lights go out). */
  get visible(): boolean {
    return this.#visible;
  }
  set visible(value: boolean) {
    this.#visible = value;
    this.engine.world.setAvatarVisible(this.model.handle, value);
  }

  /**
   * Whether it casts a shadow. Off by default: the shadow map is fitted
   * around everything that casts, so a whole room casting spreads it thin.
   * Turn it on for props near the avatar (a chair, a table).
   */
  get castShadow(): boolean {
    return this.model.castShadow;
  }
  set castShadow(value: boolean) {
    this.model.castShadow = value;
  }

  /** Whether shadows fall on it. Default true. */
  get receiveShadow(): boolean {
    return this.model.receiveShadow;
  }
  set receiveShadow(value: boolean) {
    this.model.receiveShadow = value;
  }

  get materials(): VRMMaterials {
    return this.model.materials;
  }

  /**
   * The lights in the file (glTF `KHR_lights_punctual`: lamps, spots,
   * suns), where they are now. They shine like `engine.lights`, without
   * casting shadows, while the scenery is visible and `lightsEnabled`; at
   * most 16 lights shine at once in an engine.
   */
  get lights(): readonly Light[] {
    return this.#lights;
  }

  /** Scales the file's lights. */
  get lightIntensity(): number {
    return this.#lightIntensity;
  }
  set lightIntensity(value: number) {
    this.#lightIntensity = value;
    this.#placeLights();
  }

  /**
   * Applies changes made to the model's node transforms or morph weights
   * (`scenery.model.nodeTransforms`, `setMorphWeight`): scenery is only
   * re-posed when told to.
   */
  refresh(): void {
    this.engine.world.invalidateAvatar(this.model.handle);
  }

  /** @internal What it was loaded from, for saving a scene. */
  get source(): ScenerySource {
    return this.#source;
  }

  dispose(): void {
    this.#removeLights();
    this.model.dispose();
  }

  /** The file's lights in world space: each shines along its node's -Z axis. */
  #placeLights(): void {
    const placement = composeMatrix(this.#position, this.#rotation, this.#scale);
    const size = Math.cbrt(Math.abs(this.#scale[0] * this.#scale[1] * this.#scale[2]));
    this.#lights = this.model.fileLights.map((l): Light => {
      const m = multiplyMatrices(placement, this.model.restNodeMatrix(l.node));
      const length = Math.hypot(m[8]!, m[9]!, m[10]!) || 1;
      const direction: [number, number, number] = [-m[8]! / length, -m[9]! / length, -m[10]! / length];
      const position: [number, number, number] = [m[12]!, m[13]!, m[14]!];
      const intensity = l.intensity * this.#lightIntensity;
      if (l.type === 'directional') return { type: 'directional', direction, color: [...l.color], intensity };
      return {
        type: l.type,
        position,
        target: [position[0] + direction[0], position[1] + direction[1], position[2] + direction[2]],
        color: [...l.color],
        intensity,
        distance: l.range * size,
        ...(l.type === 'spot' ? { angle: l.outerConeAngle, penumbra: 1 - l.innerConeAngle / l.outerConeAngle } : {}),
      };
    });
  }
}

/** Column-major TRS matrix; the rotation is Euler XYZ (three.js order). */
function composeMatrix(p: Vec3, r: Vec3, s: Vec3): number[] {
  const [cx, cy, cz] = [Math.cos(r[0]), Math.cos(r[1]), Math.cos(r[2])];
  const [sx, sy, sz] = [Math.sin(r[0]), Math.sin(r[1]), Math.sin(r[2])];
  // R = Rx * Ry * Rz, as three.js Matrix4.makeRotationFromEuler('XYZ').
  return [
    cy * cz * s[0], (cx * sz + sx * sy * cz) * s[0], (sx * sz - cx * sy * cz) * s[0], 0,
    -cy * sz * s[1], (cx * cz - sx * sy * sz) * s[1], (sx * cz + cx * sy * sz) * s[1], 0,
    sy * s[2], -sx * cy * s[2], cx * cy * s[2], 0,
    p[0], p[1], p[2], 1,
  ];
}
