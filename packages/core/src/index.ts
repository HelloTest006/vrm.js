import { PROTOCOL_VERSION } from './protocol.ts';

export * as protocol from './protocol.ts';

/** Where to get the core binary: a URL, the bytes, or a compiled module. */
export type WasmSource = string | URL | BufferSource | WebAssembly.Module;

export interface CoreOptions {
  /** Defaults to the `vrmjs_core.wasm` shipped next to this package. */
  wasm?: WasmSource;
}

interface CoreExports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  vrm_protocol_version(): number;
  vrm_alloc(size: number): number;
  vrm_free(ptr: number): void;
  vrm_world_create(): number;
  vrm_world_create_with(flags: number): number;
  vrm_world_destroy(world: number): void;
  vrm_world_set_camera(world: number, params: number): void;
  vrm_world_set_clear_color(world: number, r: number, g: number, b: number, a: number): void;
  vrm_world_add_texture(world: number, slot: number, data: number, w: number, h: number, format: number, flags: number): number;
  vrm_world_add_sampler(world: number, mag: number, min: number, mip: number, u: number, v: number): number;
  vrm_world_add_material(world: number, desc: number): number;
  vrm_world_remove_texture(world: number, texture: number): void;
  vrm_world_remove_sampler(world: number, sampler: number): void;
  vrm_world_remove_material(world: number, material: number): void;
  vrm_world_create_shader(world: number, hooks: number, length: number): number;
  vrm_world_set_material_shader(world: number, material: number, shader: number): number;
  vrm_world_set_material_user(world: number, material: number, values: number): void;
  vrm_world_set_material_color(world: number, material: number, type: number, rgba: number): void;
  vrm_world_set_light(world: number, direction: number, color: number): void;
  vrm_world_set_ambient(world: number, color: number): void;
  vrm_world_set_lights(world: number, count: number, lights: number): number;
  vrm_world_set_hemisphere(world: number, sky: number, ground: number): void;
  vrm_world_set_exposure(world: number, exposure: number): void;
  vrm_world_set_fog(world: number, mode: number, color: number, near: number, far: number, density: number): void;
  vrm_world_set_tone_mapping(world: number, mode: number): void;
  vrm_world_culled_cells(world: number): number;
  vrm_world_draw_calls(world: number): number;
  vrm_world_set_environment(world: number, desc: number): number;
  vrm_world_set_backdrop(world: number, texture: number, fit: number): number;
  vrm_world_set_environment_sh(world: number, sh: number): void;
  vrm_world_set_post(world: number, desc: number): number;
  vrm_avatar_attach(world: number, avatar: number, parent: number, node: number, matrix: number): number;
  vrm_avatar_detach(world: number, avatar: number): void;
  vrm_world_set_spring_turbulence(world: number, strength: number, frequency: number, scale: number): void;
  vrm_avatar_set_spring_flags(world: number, avatar: number, flags: number): void;
  vrm_world_set_shadow(world: number, desc: number): number;
  vrm_world_shadow_matrix(world: number): number;
  vrm_avatar_set_shadow(world: number, avatar: number, cast: number, receive: number): void;
  vrm_avatar_set_static(world: number, avatar: number, isStatic: number): void;
  vrm_avatar_invalidate(world: number, avatar: number): void;
  vrm_avatar_set_visible(world: number, avatar: number, visible: number): void;
  vrm_world_skinned_chunks(world: number): number;
  vrm_world_culled_avatars(world: number): number;
  vrm_avatar_create(world: number, nodeCount: number, parents: number, trs: number): number;
  vrm_avatar_destroy(world: number, avatar: number): void;
  vrm_avatar_node_trs(world: number, avatar: number): number;
  vrm_avatar_set_morph_weight(world: number, avatar: number, node: number, index: number, weight: number): void;
  vrm_avatar_set_humanoid(world: number, avatar: number, boneNodes: number): number;
  vrm_avatar_pose(world: number, avatar: number): number;
  vrm_avatar_set_humanoid_enabled(world: number, avatar: number, enabled: number): void;
  vrm_avatar_add_expression(world: number, avatar: number, desc: number): number;
  vrm_avatar_expression_weights(world: number, avatar: number): number;
  vrm_avatar_motion_overlay(world: number, avatar: number): number;
  vrm_avatar_node_motion(world: number, avatar: number, count: number): number;
  vrm_avatar_final_pose(world: number, avatar: number): number;
  vrm_avatar_node_worlds(world: number, avatar: number): number;
  vrm_avatar_bounds(world: number, avatar: number, out: number): number;
  vrm_avatar_ik(world: number, avatar: number): number;
  vrm_avatar_final_expressions(world: number, avatar: number): number;
  vrm_avatar_add_spring_collider(world: number, avatar: number, desc: number): number;
  vrm_avatar_add_spring(world: number, avatar: number, desc: number): number;
  vrm_avatar_spring_params(world: number, avatar: number): number;
  vrm_avatar_reset_springs(world: number, avatar: number): void;
  vrm_avatar_link_springs(world: number, avatar: number, a: number, b: number, stiffness: number): number;
  vrm_avatar_clear_spring_links(world: number, avatar: number): void;
  vrm_avatar_set_springs_enabled(world: number, avatar: number, enabled: number): void;
  vrm_world_set_spring_force(world: number, x: number, y: number, z: number): void;
  vrm_world_set_spring_wind(world: number, x: number, y: number, z: number): void;
  vrm_world_set_spring_max_step(world: number, maxStep: number): void;
  vrm_world_set_merging(world: number, enabled: number): void;
  vrm_world_set_profiling(world: number, enabled: number): void;
  vrm_world_set_spring_lod(world: number, desc: number): number;
  vrm_avatar_set_spring_lod(world: number, avatar: number, level: number): void;
  vrm_avatar_spring_lod(world: number, avatar: number): number;
  vrm_avatar_set_transform(world: number, avatar: number, matrix: number): void;
  vrm_avatar_add_skin(world: number, avatar: number, jointCount: number, joints: number, inverseBind: number): number;
  vrm_avatar_add_primitive(world: number, avatar: number, desc: number): number;
  vrm_avatar_set_view(world: number, avatar: number, view: number): void;
  vrm_avatar_add_constraint(world: number, avatar: number, desc: number): number;
  vrm_avatar_constraint_weights(world: number, avatar: number): number;
  vrm_avatar_set_constraints_enabled(world: number, avatar: number, enabled: number): void;
  vrm_avatar_set_look_at(world: number, avatar: number, desc: number): number;
  vrm_avatar_look_at(world: number, avatar: number): number;
  vrm_avatar_set_look_at_enabled(world: number, avatar: number, enabled: number): void;
  vrm_world_add_clip(world: number, desc: number): number;
  vrm_world_remove_clip(world: number, clip: number): void;
  vrm_world_clip_duration(world: number, clip: number): number;
  vrm_avatar_add_action(world: number, avatar: number, clip: number, map: number, mapCount: number): number;
  vrm_avatar_remove_action(world: number, avatar: number, action: number): void;
  vrm_avatar_actions(world: number, avatar: number): number;
  vrm_world_frame(world: number, dt: number, width: number, height: number): void;
  vrm_world_flush(world: number): void;
  vrm_world_commands(world: number): number;
  vrm_world_command_words(world: number): number;
}

async function instantiate(source: WasmSource, imports: WebAssembly.Imports): Promise<WebAssembly.Instance> {
  if (source instanceof WebAssembly.Module) {
    return WebAssembly.instantiate(source, imports);
  }
  if (typeof source === 'string' || source instanceof URL) {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`VRM.js: failed to fetch core binary (${response.status} ${source})`);
    // Streaming compilation needs the application/wasm MIME type; fall back
    // to buffering for servers that do not send it.
    if (response.headers.get('content-type')?.startsWith('application/wasm')) {
      return (await WebAssembly.instantiateStreaming(response, imports)).instance;
    }
    return (await WebAssembly.instantiate(await response.arrayBuffer(), imports)).instance;
  }
  return (await WebAssembly.instantiate(source, imports)).instance;
}

type Typed = Float32Array | Int32Array | Uint32Array | Uint16Array | Uint8Array;

/**
 * Bump allocator for load-time calls: copies arrays into core memory and
 * frees them all at once afterwards.
 */
class Scratch {
  readonly #exports: CoreExports;
  readonly #ptrs: number[] = [];

  constructor(exports: CoreExports) {
    this.#exports = exports;
  }

  /** Copies `data` into core memory (4-byte aligned) and returns its address; null maps to 0. */
  copy(data: Typed | null | undefined): number {
    if (!data || data.length === 0) return 0;
    const ptr = this.alloc(data.byteLength);
    // Re-derive the view after allocating: allocation can grow memory.
    new Uint8Array(this.#exports.memory.buffer, ptr, data.byteLength).set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
    return ptr;
  }

  /** Writes a struct made of 32-bit words; each entry is ['f', value] or ['u'|'i', value]. */
  words(fields: ReadonlyArray<readonly ['f' | 'u' | 'i', number]>): number {
    const ptr = this.alloc(fields.length * 4);
    const view = new DataView(this.#exports.memory.buffer, ptr, fields.length * 4);
    fields.forEach(([kind, value], i) => {
      if (kind === 'f') view.setFloat32(i * 4, value, true);
      else if (kind === 'i') view.setInt32(i * 4, value, true);
      else view.setUint32(i * 4, value >>> 0, true);
    });
    return ptr;
  }

  alloc(bytes: number): number {
    const ptr = this.#exports.vrm_alloc(Math.max(bytes, 4)) >>> 0;
    if (ptr === 0) throw new Error(`VRM.js: core out of memory allocating ${bytes} bytes`);
    this.#ptrs.push(ptr);
    return ptr;
  }

  free(): void {
    for (const ptr of this.#ptrs) this.#exports.vrm_free(ptr);
    this.#ptrs.length = 0;
  }
}

/** The instantiated WASM core. One per page is enough; worlds are created from it. */
export class Core {
  readonly memory: WebAssembly.Memory;
  readonly #exports: CoreExports;

  private constructor(exports: CoreExports) {
    this.#exports = exports;
    this.memory = exports.memory;
  }

  static async create(options: CoreOptions = {}): Promise<Core> {
    const source = options.wasm ?? new URL('../dist/vrmjs_core.wasm', import.meta.url);
    const instance = await instantiate(source, {
      env: {
        // Views are always re-derived from `memory.buffer`, so there is
        // nothing to invalidate here.
        emscripten_notify_memory_growth() {},
      },
    });
    const exports = instance.exports as unknown as CoreExports;
    exports._initialize?.();

    const version = exports.vrm_protocol_version();
    if (version !== PROTOCOL_VERSION) {
      throw new Error(`VRM.js: core binary speaks protocol ${version}, but this package expects ${PROTOCOL_VERSION}`);
    }
    return new Core(exports);
  }

  /**
   * `compute: false` makes a world for backends without compute shaders
   * (WebGL2): the joint palette and morphs are computed on the CPU and
   * vertices are skinned in feedback passes.
   */
  createWorld(options: { compute?: boolean } = {}): World {
    const handle = this.#exports.vrm_world_create_with(options.compute === false ? 1 : 0);
    if (handle === 0) throw new Error('VRM.js: out of memory creating world');
    return new World(this, this.#exports, handle);
  }
}

export const AlphaMode = { Opaque: 0, Mask: 1, Blend: 2 } as const;
export type AlphaMode = (typeof AlphaMode)[keyof typeof AlphaMode];

export const Shading = { Unlit: 0, MToon: 1, Standard: 2 } as const;
export type Shading = (typeof Shading)[keyof typeof Shading];

export const OutlineMode = { None: 0, World: 1, Screen: 2 } as const;
export type OutlineMode = (typeof OutlineMode)[keyof typeof OutlineMode];

/** Material texture slots (VRM_TEXTURE_* in core.h). */
export const TextureSlot = {
  Base: 0,
  Shade: 1,
  ShadingShift: 2,
  Normal: 3,
  Rim: 4,
  Matcap: 5,
  Emissive: 6,
  OutlineWidth: 7,
  UvAnimationMask: 8,
  /** Standard shading: glTF metallicRoughnessTexture (shares the Shade slot). */
  MetallicRoughness: 1,
  /** Standard shading: glTF occlusionTexture (shares the ShadingShift slot). */
  Occlusion: 2,
  /** Standard shading: baked light (shares the Rim slot). */
  Lightmap: 4,
  /** Standard shading: clearcoat in red, its roughness in green (shares the Matcap slot). See `MaterialDesc.textureChannels`. */
  Clearcoat: 5,
  /** Standard shading: specular colour in rgb, strength in alpha (shares the UvAnimationMask slot). */
  Specular: 8,
} as const;
export type TextureSlot = (typeof TextureSlot)[keyof typeof TextureSlot];
export const TEXTURE_SLOT_COUNT = 9;
/** Floats of per-material data custom shaders read as `user` (4 x vec4). */
export const MATERIAL_USER_FLOATS = 16;

export type Rgb = readonly [number, number, number];
export type UvTransform = readonly [number, number, number, number, number, number];

export interface TextureBinding {
  /** Texture handle from `addTexture`. */
  texture: number;
  /** Sampler handle from `addSampler`, or 0 for the default. */
  sampler?: number;
  /** 2x3 row-major affine UV transform; defaults to identity. */
  uvTransform?: UvTransform;
  /** The UV set it is sampled with: 0 (the default) or 1. */
  texCoord?: number;
}

/** MToon parameters, named as in VRMC_materials_mtoon (defaults are the schema's). */
export interface MToonDesc {
  shadeColor?: Rgb;
  shadingShift?: number;
  shadingToony?: number;
  shadingShiftTextureScale?: number;
  giEqualization?: number;
  rimColor?: Rgb;
  rimLightingMix?: number;
  rimFresnelPower?: number;
  rimLift?: number;
  matcapColor?: Rgb;
  outlineMode?: OutlineMode;
  outlineWidth?: number;
  outlineColor?: Rgb;
  outlineLightingMix?: number;
  /** Scroll x, scroll y (UV per second), rotation (radians per second). */
  uvAnimation?: Rgb;
}

export interface MaterialDesc {
  /** Linear RGBA. */
  baseColor: readonly [number, number, number, number];
  /** 2x3 row-major affine UV transform of the base texture; defaults to identity. */
  uvTransform?: UvTransform;
  alphaMode: AlphaMode;
  alphaCutoff?: number;
  doubleSided: boolean;
  /** Blended materials only. */
  depthWrite?: boolean;
  /** Texture handle from `addTexture`, or 0 for white. */
  baseColorTexture?: number;
  /** Sampler handle from `addSampler`, or 0 for the default. */
  sampler?: number;
  /** The UV set the base texture is sampled with: 0 (the default) or 1. */
  texCoord?: number;
  renderQueueOffset?: number;
  /** Defaults to unlit. */
  shading?: Shading;
  /** Custom shader handle from `createShader`, or 0 for the built-in shader. */
  shader?: number;
  /** Textures of the other slots (the base texture is above). */
  textures?: Partial<Record<Exclude<TextureSlot, 0>, TextureBinding>>;
  mtoon?: MToonDesc;
  emissive?: Rgb;
  emissiveStrength?: number;
  normalScale?: number;
  /** Standard shading. */
  metallic?: number;
  roughness?: number;
  /** Standard shading: glTF occlusionTexture.strength. Default 1. */
  occlusionStrength?: number;
  /** Standard shading: index of refraction (KHR_materials_ior). Default 1.5. */
  ior?: number;
  /** Standard shading: strength and tint of the specular reflection of non-metals (KHR_materials_specular). */
  specular?: { factor?: number; color?: Rgb };
  /** Standard shading: a clear lacquer layer on top (KHR_materials_clearcoat). */
  clearcoat?: { factor: number; roughness?: number };
  /** Standard shading: scales the Lightmap texture. Default 1. */
  lightmapIntensity?: number;
  /**
   * Standard shading: which channels of the Clearcoat and Specular textures
   * hold something: 1 clearcoat (red), 2 its roughness (green), 4 specular
   * colour (rgb), 8 specular strength (alpha). Default 0.
   */
  textureChannels?: number;
}

/** Effects over the finished picture; see `World.setPost`. */
export interface PostDesc {
  enabled: boolean;
  /** 0 (the default): no bloom. */
  bloomStrength?: number;
  /** How bright, 0-1 as displayed, a pixel must be to glow. Default 0.8. */
  bloomThreshold?: number;
  /** 0-1: how far the glow spreads. Default 0.6. */
  bloomRadius?: number;
  /** 0-1: how much the corners darken. Default 0. */
  vignette?: number;
  /** 0-1: where the darkening starts (1: the corners). Default 0.5. */
  vignetteRadius?: number;
  brightness?: number;
  contrast?: number;
  saturation?: number;
  tint?: Rgb;
  grain?: number;
}

/** Light from all around; see `World.setEnvironment`. Colours are linear. */
export interface EnvironmentDesc {
  sky?: Rgb;
  horizon?: Rgb;
  ground?: Rgb;
  /** 0 (the default) turns the environment off. */
  intensity?: number;
  /** An equirectangular image instead of the gradient: a texture handle added with mips, used by nothing else. */
  texture?: number;
  /** Radians about +Y. */
  rotation?: number;
  /** Draws the environment behind everything: its brightness as a backdrop. 0 (the default): not drawn. */
  background?: number;
  /** How blurred the backdrop is, 0 (sharp) to 1. */
  backgroundBlur?: number;
}

/** Material colours that can be set and that expressions can bind (VRM_COLOR_BIND_*). */
export const MaterialColor = { Color: 0, Emission: 1, Shade: 2, Matcap: 3, Rim: 4, Outline: 5 } as const;
export type MaterialColor = (typeof MaterialColor)[keyof typeof MaterialColor];

export interface PrimitiveDesc {
  /** Node that places a non-skinned primitive. */
  node: number;
  /** Skin handle from `addSkin`, or 0. */
  skin: number;
  /** Material handle, or 0 for the default material. */
  material: number;
  positions: Float32Array;
  normals?: Float32Array | null;
  uvs?: Float32Array | null;
  /** The second UV set, x2 per vertex. */
  uvs1?: Float32Array | null;
  /** Vertex colours: linear RGBA, x4 per vertex. */
  colors?: Float32Array | null;
  joints?: Uint16Array | null;
  weights?: Float32Array | null;
  indices?: Uint16Array | Uint32Array | null;
  /**
   * Morph targets as dense deltas: `[target][vertex]` x3 floats. Zero deltas
   * are dropped by the core, so dense input costs nothing at render time.
   */
  morphTargetCount?: number;
  morphPositions?: Float32Array | null;
  morphNormals?: Float32Array | null;
  /** First-person annotation (default Both). */
  firstPerson?: FirstPerson;
}

/** First-person annotations of a primitive (VRM_FIRST_PERSON_*). */
export const FirstPerson = { Both: 0, FirstOnly: 1, ThirdOnly: 2, Auto: 3 } as const;
export type FirstPerson = (typeof FirstPerson)[keyof typeof FirstPerson];
/** Which primitives an avatar draws (VRM_VIEW_*). */
/**
 * Spring bone update rates (see `World.setSpringLod`): every frame, every
 * 2nd, every 4th, or frozen (joints keep their last rotation).
 */
export const SpringLod = { Full: 0, Half: 1, Quarter: 2, Frozen: 3 } as const;
export type SpringLod = (typeof SpringLod)[keyof typeof SpringLod];

export interface SpringLodDesc {
  enabled: boolean;
  /**
   * Decreasing on-screen sizes (bounding radius / (distance x tan(fovY / 2)),
   * about the fraction of the screen height an avatar covers) at or above
   * which an avatar simulates every frame, every 2nd and every 4th frame;
   * below the last it is frozen. Default [0.25, 0.1, 0.03].
   */
  thresholds?: readonly [number, number, number];
  /** Avatars outside the view simulate every 4th frame at most. Default true. */
  offscreen?: boolean;
}

export const View = { All: 0, FirstPerson: 1, ThirdPerson: 2 } as const;
export type View = (typeof View)[keyof typeof View];

export const ConstraintType = { Roll: 0, Aim: 1, Rotation: 2 } as const;
export type ConstraintType = (typeof ConstraintType)[keyof typeof ConstraintType];

export interface ConstraintDesc {
  type: ConstraintType;
  source: number;
  destination: number;
  /** Roll: 0 X, 1 Y, 2 Z. Aim: 0 +X, 1 -X, 2 +Y, 3 -Y, 4 +Z, 5 -Z. */
  axis: number;
  weight: number;
}

export const LookAtType = { Bone: 0, Expression: 1 } as const;
export type LookAtType = (typeof LookAtType)[keyof typeof LookAtType];

export interface RangeMap {
  inputMaxValue: number;
  outputScale: number;
}

/**
 * The directional light's shadow map, as three.js DirectionalLightShadow
 * with PCFShadowMap. Without `camera`, the light's view is fitted to the
 * casting avatars every frame.
 */
export interface ShadowDesc {
  enabled: boolean;
  /** Texels per side. Default 1024. */
  mapSize?: number;
  /** Added to the receiver's depth (0-1 depth range). Default -0.0005. */
  bias?: number;
  /** Receiver offset along its normal, world units. Default 0. */
  normalBias?: number;
  /** Filter radius in texels. Default 1. */
  radius?: number;
  /** 0 = no darkening, 1 = full. Default 1. */
  intensity?: number;
  /** A fixed light camera (three.js light.shadow.camera). */
  camera?: ShadowCamera;
}

export interface ShadowCamera {
  /** The light camera looks at this point... */
  target: readonly [number, number, number];
  /** ...from this far back along the light direction. */
  distance: number;
  left: number;
  right: number;
  bottom: number;
  top: number;
  near: number;
  far: number;
}

export interface LookAtDesc {
  type: LookAtType;
  offsetFromHeadBone: Rgb;
  faceFront?: Rgb;
  horizontalInner: RangeMap;
  horizontalOuter: RangeMap;
  verticalDown: RangeMap;
  verticalUp: RangeMap;
  /** Expression handles for lookUp, lookDown, lookLeft, lookRight (0 = none). */
  expressions?: readonly [number, number, number, number];
}

/** Floats in the look-at state view. */
export const LOOK_AT_FLOATS = 8;
/** Offsets into the look-at state view (degrees; target in world space). */
export const LookAtState = { Yaw: 0, Pitch: 1, Target: 2, UseTarget: 5, AppliedYaw: 6, AppliedPitch: 7 } as const;

/** Animation channels: bone rotations, hips position, look-at, then expressions. */
export const Channel = { Bone: 0, HipsPosition: 55, LookAt: 56, Expression: 57 } as const;
export const Interpolation = { Linear: 0, Step: 1, CubicSpline: 2 } as const;
export type Interpolation = (typeof Interpolation)[keyof typeof Interpolation];

export interface TrackDesc {
  /** Channel.Bone + bone index, Channel.HipsPosition, Channel.LookAt or Channel.Expression + index. */
  channel: number;
  interpolation: Interpolation;
  times: Float32Array;
  /** 4 floats per key for rotations, 3 for the hips, 1 for expressions; x3 for cubic splines. */
  values: Float32Array;
}

export interface ClipDesc {
  tracks: readonly TrackDesc[];
  /** Rest hips height of the animation's rig (0 = do not rescale hips motion). */
  restHipsY: number;
  /** Number of expression channels. */
  expressionCount: number;
  /** Length in seconds; loops wrap here. Defaults to the end of the longest track. */
  duration?: number;
}

/** Floats per action in the action view. */
export const ACTION_FLOATS = 6;
/** Offsets into an action's state: time (s), speed, weight, loop (1/0), fade target weight, fade rate (weight/s). */
export const ActionState = { Time: 0, Speed: 1, Weight: 2, Loop: 3, FadeTarget: 4, FadeRate: 5 } as const;

/** Number of VRM 1.0 humanoid bones shared by host and core (hips first). */
export const HUMAN_BONE_COUNT = 55;
/** Floats in a pose buffer: a quaternion per bone, then the hips position and padding. */
export const POSE_FLOATS = HUMAN_BONE_COUNT * 4 + 4;
/**
 * The motion overlay's layout, in floats (see `World.motionOverlay`): per
 * bone a rotation (xyzw), its weight, and an added rotation (xyzw); then
 * the hips (position, weight, added offset), the gaze (yaw, pitch, weight,
 * added yaw and pitch) and per expression a value, its weight and an added value.
 */
export const MOTION_BONE_FLOATS = 9;
export const MOTION_HIPS = HUMAN_BONE_COUNT * MOTION_BONE_FLOATS;
export const MOTION_LOOK = MOTION_HIPS + 7;
export const MOTION_EXPRESSIONS = MOTION_LOOK + 5;
/** Floats per entry of `World.nodeMotion`: the node, a rotation and its weight, a rotation added. */
export const NODE_MOTION_FLOATS = 10;
/** Limbs IK places (left hand, right hand, left foot, right foot) and the floats of each: see `World.ik`. */
export const IK_LIMBS = 4;
export const IK_FLOATS = 16;
export const MOTION_EXPRESSION_FLOATS = 3;

export const ExpressionGroup = { Other: 0, Blink: 1, LookAt: 2, Mouth: 3 } as const;
export type ExpressionGroup = (typeof ExpressionGroup)[keyof typeof ExpressionGroup];
export const ExpressionOverride = { None: 0, Block: 1, Blend: 2 } as const;
export type ExpressionOverride = (typeof ExpressionOverride)[keyof typeof ExpressionOverride];
export const ColorBindType = { Color: 0, Emission: 1, Shade: 2, Matcap: 3, Rim: 4, Outline: 5 } as const;
export type ColorBindType = (typeof ColorBindType)[keyof typeof ColorBindType];

export const ColliderShape = { Sphere: 0, Capsule: 1, Plane: 2 } as const;
export type ColliderShape = (typeof ColliderShape)[keyof typeof ColliderShape];

/** Floats per joint in the spring parameter view. */
export const SPRING_PARAM_FLOATS = 8;
/** Offsets within one joint's parameters. */
export const SpringParam = { HitRadius: 0, Stiffness: 1, GravityPower: 2, DragForce: 3, GravityDir: 4, MaxAngle: 7 } as const;
/** Spring physics beyond three-vrm's (`World.setSpringFlags`); all off by default. */
export const SpringFlags = { TimeCorrected: 1, BoneCollision: 2 } as const;
/** Most lights a world takes (`World.setLights`). */
export const MAX_LIGHTS = 16;

/** How bright colours are brought into the displayable range (`World.setToneMapping`). */
export const ToneMapping = { None: 0, Reinhard: 1, Cineon: 2, Aces: 3, Agx: 4, Neutral: 5 } as const;
export type ToneMapping = (typeof ToneMapping)[keyof typeof ToneMapping];

/** Fog for `World.setFog`; `color` is sRGB, like the clear colour. */
export type FogDesc =
  | { color: Rgb; near: number; far: number }
  | { color: Rgb; density: number };

/** A light for `World.setLights`: colours are linear and already multiplied by intensity. */
export interface LightDesc {
  type: 'directional' | 'point' | 'spot';
  /** The way the light travels. For a point key light: the direction its shadow is rendered along. */
  direction: Rgb;
  /** Point lights: where it is. */
  position?: Rgb;
  color: Rgb;
  /** Point lights: where the light has faded out (0: never). */
  distance?: number;
  /** Point lights: falloff exponent. Default 2 (physical). */
  decay?: number;
  /** Spot lights: the half angles (radians) where the cone starts to fade and where it ends. */
  innerCone?: number;
  outerCone?: number;
}

export interface SpringColliderDesc {
  node: number;
  shape: ColliderShape;
  offset: readonly [number, number, number];
  /** Sphere and capsule. */
  radius?: number;
  /** Capsule tail (node space) or plane normal. */
  tail?: readonly [number, number, number];
  /** Sphere and capsule: keep joints inside. */
  inside?: boolean;
}

export interface SpringJointDesc {
  node: number;
  hitRadius: number;
  stiffness: number;
  gravityPower: number;
  gravityDir: readonly [number, number, number];
  dragForce: number;
}

export interface SpringDesc {
  /** At least two (one with `tailLength`); every joint but the last is simulated. */
  joints: readonly SpringJointDesc[];
  /** Collider handles from `addSpringCollider`, collider groups expanded. */
  colliders: readonly number[];
  /** Node whose space the spring is simulated in, or -1. */
  center: number;
  /**
   * When > 0, the last joint is simulated too, with a virtual tail this far
   * along its own local translation (VRM 0.x leaf bones use 0.07).
   */
  tailLength?: number;
}

export interface ExpressionDesc {
  group: ExpressionGroup;
  isBinary: boolean;
  overrideBlink: ExpressionOverride;
  overrideLookAt: ExpressionOverride;
  overrideMouth: ExpressionOverride;
  morphBinds: ReadonlyArray<{ node: number; index: number; weight: number }>;
  colorBinds: ReadonlyArray<{ material: number; type: ColorBindType; value: readonly [number, number, number, number] }>;
  uvBinds: ReadonlyArray<{
    material: number;
    scale: readonly [number, number];
    offset: readonly [number, number];
  }>;
}

export interface CameraDesc {
  position: readonly [number, number, number];
  target: readonly [number, number, number];
  /** Vertical field of view in radians. */
  fovY: number;
  near: number;
  far: number;
}

const IDENTITY_UV = [1, 0, 0, 0, 1, 0] as const;

/** A simulation and render world. All avatars in a world are stepped by one call. */
interface AvatarInfo {
  nodes: number;
  expressions: number;
  springJoints: number;
  constraints: number;
  actionSlots: number;
}

export class World {
  readonly core: Core;
  readonly #exports: CoreExports;
  readonly #scratch: Scratch;
  #handle: number;
  /** Persistent 64-byte block for per-frame parameters, so frames never allocate. */
  #params = 0;
  /** Sizes of each live avatar's zero-copy views. */
  readonly #avatars = new Map<number, AvatarInfo>();

  /** @internal Use `Core.createWorld()`. */
  constructor(core: Core, exports: unknown, handle: number) {
    this.core = core;
    this.#exports = exports as CoreExports;
    this.#handle = handle;
    this.#scratch = new Scratch(this.#exports);
    this.#params = this.#exports.vrm_alloc(64) >>> 0;
  }

  #live(): number {
    if (this.#handle === 0) throw new Error('VRM.js: world has been destroyed');
    return this.#handle;
  }

  #check(handle: number, what: string): number {
    if (handle === 0) throw new Error(`VRM.js: core rejected ${what}`);
    return handle;
  }

  setCamera(camera: CameraDesc): void {
    const f = new Float32Array(this.core.memory.buffer, this.#params, 9);
    f[0] = camera.position[0];
    f[1] = camera.position[1];
    f[2] = camera.position[2];
    f[3] = camera.target[0];
    f[4] = camera.target[1];
    f[5] = camera.target[2];
    f[6] = camera.fovY;
    f[7] = camera.near;
    f[8] = camera.far;
    this.#exports.vrm_world_set_camera(this.#live(), this.#params);
  }

  setClearColor(r: number, g: number, b: number, a = 1): void {
    this.#exports.vrm_world_set_clear_color(this.#live(), r, g, b, a);
  }

  /** A texture from a host image slot (see the GPU backend's `registerImage`). */
  addImageTexture(imageSlot: number, width: number, height: number, format: number, flags: number): number {
    return this.#check(
      this.#exports.vrm_world_add_texture(this.#live(), imageSlot, 0, width, height, format, flags),
      'texture',
    );
  }

  /** A texture from RGBA8 pixels. */
  addPixelTexture(pixels: Uint8Array, width: number, height: number, format: number, flags: number): number {
    if (pixels.length < width * height * 4) throw new Error('VRM.js: pixel data too short');
    try {
      const ptr = this.#scratch.copy(pixels);
      return this.#check(this.#exports.vrm_world_add_texture(this.#live(), 0, ptr, width, height, format, flags), 'texture');
    } finally {
      this.#scratch.free();
    }
  }

  addSampler(mag: number, min: number, mipmap: number, addressU: number, addressV: number): number {
    return this.#check(this.#exports.vrm_world_add_sampler(this.#live(), mag, min, mipmap, addressU, addressV), 'sampler');
  }

  addMaterial(desc: MaterialDesc): number {
    const uv = desc.uvTransform ?? IDENTITY_UV;
    const m = desc.mtoon ?? {};
    const f = (v: number) => ['f', v] as const;
    const u = (v: number) => ['u', v] as const;
    const rgb = (c: Rgb | undefined, fallback: Rgb) => (c ?? fallback).map(f);
    const slots = Array.from({ length: TEXTURE_SLOT_COUNT }, (_, i) =>
      i === 0 ? undefined : desc.textures?.[i as Exclude<TextureSlot, 0>],
    );
    // Bit per slot sampled with the second UV set.
    const texCoords = slots.reduce((bits, slot, i) => bits | (slot?.texCoord === 1 ? 1 << i : 0), desc.texCoord === 1 ? 1 : 0);
    try {
      const ptr = this.#scratch.words([
        ...desc.baseColor.map(f),
        ...uv.map(f),
        f(desc.alphaCutoff ?? 0.5),
        u(desc.alphaMode),
        u(desc.doubleSided ? 1 : 0),
        u(desc.depthWrite ? 1 : 0),
        u(desc.baseColorTexture ?? 0),
        u(desc.sampler ?? 0),
        ['i', desc.renderQueueOffset ?? 0],
        u(desc.shading ?? Shading.Unlit),
        u(desc.shader ?? 0),
        ...slots.map((t) => u(t?.texture ?? 0)),
        ...slots.map((t) => u(t?.sampler ?? 0)),
        ...slots.flatMap((t) => (t ? (t.uvTransform ?? IDENTITY_UV) : [0, 0, 0, 0, 0, 0]).map(f)),
        ...rgb(m.shadeColor, [0, 0, 0]),
        f(m.shadingShift ?? 0),
        f(m.shadingToony ?? 0.9),
        f(m.shadingShiftTextureScale ?? 1),
        f(m.giEqualization ?? 0.9),
        ...rgb(m.rimColor, [0, 0, 0]),
        f(m.rimLightingMix ?? 1),
        f(m.rimFresnelPower ?? 5),
        f(m.rimLift ?? 0),
        ...rgb(m.matcapColor, [1, 1, 1]),
        ...rgb(desc.emissive, [0, 0, 0]),
        f(desc.emissiveStrength ?? 1),
        f(desc.normalScale ?? 1),
        ...rgb(m.outlineColor, [0, 0, 0]),
        f(m.outlineLightingMix ?? 1),
        f(m.outlineWidth ?? 0),
        u(m.outlineMode ?? OutlineMode.None),
        ...rgb(m.uvAnimation, [0, 0, 0]),
        f(desc.metallic ?? 1),
        f(desc.roughness ?? 1),
        f(desc.occlusionStrength ?? 1),
        f(desc.ior ?? 1.5),
        u(desc.specular ? 1 : 0),
        f(desc.specular?.factor ?? 1),
        ...rgb(desc.specular?.color, [1, 1, 1]),
        f(desc.clearcoat?.factor ?? 0),
        f(desc.clearcoat?.roughness ?? 0),
        u(texCoords),
        f(desc.lightmapIntensity ?? 1),
        u(desc.textureChannels ?? 0),
      ]);
      return this.#check(this.#exports.vrm_world_add_material(this.#live(), ptr), 'material');
    } finally {
      this.#scratch.free();
    }
  }

  /**
   * Creates a shader from WGSL hook functions (see material.wgsl): each
   * function named like a hook replaces that hook; the others keep their
   * defaults. Compile errors are reported on the console when the shader
   * reaches the GPU.
   */
  createShader(hooks: string): number {
    const bytes = new TextEncoder().encode(hooks);
    try {
      return this.#check(this.#exports.vrm_world_create_shader(this.#live(), this.#scratch.copy(bytes), bytes.length), 'shader');
    } finally {
      this.#scratch.free();
    }
  }

  /** Switches a material to a custom shader (0 for the built-in one). */
  setMaterialShader(material: number, shader: number): void {
    if (!this.#exports.vrm_world_set_material_shader(this.#live(), material, shader)) {
      throw new Error(`VRM.js: cannot set shader ${shader} on material ${material}`);
    }
  }

  /** Sets the 16 floats (4 x vec4) a custom shader reads as `materials[i].user`. */
  setMaterialUser(material: number, values: ArrayLike<number>): void {
    const data = new Float32Array(MATERIAL_USER_FLOATS);
    data.set(Array.from(values).slice(0, MATERIAL_USER_FLOATS));
    try {
      this.#exports.vrm_world_set_material_user(this.#live(), material, this.#scratch.copy(data));
    } finally {
      this.#scratch.free();
    }
  }

  /** Sets a material colour (linear); expressions blend from the new value. Alpha applies to `Color` only. */
  setMaterialColor(material: number, type: MaterialColor, rgba: readonly number[]): void {
    const data = new Float32Array([rgba[0] ?? 0, rgba[1] ?? 0, rgba[2] ?? 0, rgba[3] ?? 1]);
    try {
      this.#exports.vrm_world_set_material_color(this.#live(), material, type, this.#scratch.copy(data));
    } finally {
      this.#scratch.free();
    }
  }

  /** The directional light: travel direction, and linear colour already multiplied by intensity. */
  setLight(direction: Rgb, color: Rgb): void {
    try {
      const s = this.#scratch;
      this.#exports.vrm_world_set_light(this.#live(), s.copy(new Float32Array(direction)), s.copy(new Float32Array(color)));
    } finally {
      this.#scratch.free();
    }
  }

  /** Configures the directional light's shadow map. */
  setShadow(desc: ShadowDesc): void {
    const c = desc.camera;
    const f = (v: number) => ['f', v] as const;
    try {
      const ptr = this.#scratch.words([
        ['u', desc.enabled ? 1 : 0],
        ['u', desc.mapSize ?? 1024],
        f(desc.bias ?? -0.0005),
        f(desc.normalBias ?? 0),
        f(desc.radius ?? 1),
        f(desc.intensity ?? 1),
        ['u', c ? 0 : 1],
        ...(c?.target ?? [0, 0, 0]).map(f),
        f(c?.distance ?? 0),
        f(c?.left ?? 0),
        f(c?.right ?? 0),
        f(c?.bottom ?? 0),
        f(c?.top ?? 0),
        f(c?.near ?? 0),
        f(c?.far ?? 0),
      ]);
      this.#check(this.#exports.vrm_world_set_shadow(this.#live(), ptr), 'shadow');
    } finally {
      this.#scratch.free();
    }
  }

  /** The light's view-projection of the last frame (WebGPU clip space), or null when no shadow map was drawn. */
  shadowMatrix(): Float32Array | null {
    const ptr = this.#exports.vrm_world_shadow_matrix(this.#live()) >>> 0;
    return ptr === 0 ? null : new Float32Array(this.core.memory.buffer, ptr, 16).slice();
  }

  /** Whether the avatar casts and receives shadows (both by default). */
  setAvatarShadow(avatar: number, cast: boolean, receive: boolean): void {
    this.#info(avatar);
    this.#exports.vrm_avatar_set_shadow(this.#live(), avatar, cast ? 1 : 0, receive ? 1 : 0);
  }

  /**
   * Scenery: a static avatar is posed and skinned once, then costs nothing
   * per frame beyond its draws, which are skipped while it is out of view.
   * Moving it updates it; after writing its node transforms or morph
   * weights call `invalidateAvatar`. Animations and springs do not run on it.
   */
  setAvatarStatic(avatar: number, isStatic: boolean): void {
    this.#info(avatar);
    this.#exports.vrm_avatar_set_static(this.#live(), avatar, isStatic ? 1 : 0);
  }

  /** Poses and skins a static avatar again on the next frame. */
  invalidateAvatar(avatar: number): void {
    this.#exports.vrm_avatar_invalidate(this.#live(), avatar);
  }

  /** Hidden avatars are neither skinned nor drawn. */
  setAvatarVisible(avatar: number, visible: boolean): void {
    this.#info(avatar);
    this.#exports.vrm_avatar_set_visible(this.#live(), avatar, visible ? 1 : 0);
  }

  /** Last frame: vertex chunks skinned (primitives on WebGL2), and static avatars skipped as out of view. */
  get frameStats(): { skinnedChunks: number; culledAvatars: number; culledCells: number; drawCalls: number } {
    const w = this.#live();
    return {
      skinnedChunks: this.#exports.vrm_world_skinned_chunks(w),
      culledAvatars: this.#exports.vrm_world_culled_avatars(w),
      culledCells: this.#exports.vrm_world_culled_cells(w),
      drawCalls: this.#exports.vrm_world_draw_calls(w),
    };
  }

  /** Fog: surfaces fade to a colour with distance from the camera. `null` turns it off. */
  setFog(fog: FogDesc | null): void {
    try {
      const color = this.#scratch.copy(new Float32Array(fog?.color ?? [0, 0, 0]));
      if (!fog) this.#exports.vrm_world_set_fog(this.#live(), 0, color, 0, 1, 0);
      else if ('density' in fog) this.#exports.vrm_world_set_fog(this.#live(), 2, color, 0, 1, fog.density);
      else this.#exports.vrm_world_set_fog(this.#live(), 1, color, fog.near, fog.far, 0);
    } finally {
      this.#scratch.free();
    }
  }

  setToneMapping(mode: ToneMapping): void {
    this.#exports.vrm_world_set_tone_mapping(this.#live(), mode);
  }

  /** Every light at once (1 to MAX_LIGHTS); the first is the key light, which casts the shadow. */
  setLights(lights: readonly LightDesc[]): void {
    if (lights.length < 1 || lights.length > MAX_LIGHTS) throw new Error(`VRM.js: a world takes 1 to ${MAX_LIGHTS} lights`);
    const f = (v: number) => ['f', v] as const;
    try {
      const ptr = this.#scratch.words(
        lights.flatMap((l) => [
          ['u', l.type === 'point' ? 1 : l.type === 'spot' ? 2 : 0] as const,
          ...l.direction.map(f),
          ...(l.position ?? [0, 0, 0]).map(f),
          ...l.color.map(f),
          f(l.distance ?? 0),
          f(l.decay ?? 2),
          f(l.innerCone ?? 0),
          f(l.outerCone ?? Math.PI / 4),
        ]),
      );
      this.#check(this.#exports.vrm_world_set_lights(this.#live(), lights.length, ptr), 'lights');
    } finally {
      this.#scratch.free();
    }
  }

  /** A hemisphere light pointing up: sky and ground colours, linear and already multiplied by intensity. */
  setHemisphere(sky: Rgb, ground: Rgb): void {
    try {
      const s = this.#scratch;
      this.#exports.vrm_world_set_hemisphere(this.#live(), s.copy(new Float32Array(sky)), s.copy(new Float32Array(ground)));
    } finally {
      this.#scratch.free();
    }
  }

  /**
   * Post-processing: while enabled the scene is drawn into a texture, and
   * passes over it (bloom, colour adjustments, vignette, grain) produce what
   * the canvas shows.
   */
  setPost(desc: PostDesc): void {
    try {
      const f = (v: number) => ['f', v] as const;
      const tint = desc.tint ?? [1, 1, 1];
      const ptr = this.#scratch.words([
        ['u', desc.enabled ? 1 : 0],
        f(desc.bloomStrength ?? 0),
        f(desc.bloomThreshold ?? 0.8),
        f(desc.bloomRadius ?? 0.6),
        f(desc.vignette ?? 0),
        f(desc.vignetteRadius ?? 0.5),
        f(desc.brightness ?? 1),
        f(desc.contrast ?? 1),
        f(desc.saturation ?? 1),
        ...tint.map(f),
        f(desc.grain ?? 0),
      ]);
      this.#check(this.#exports.vrm_world_set_post(this.#live(), ptr), 'post-processing settings');
    } finally {
      this.#scratch.free();
    }
  }

  /**
   * Diffuse light for the environment's map: nine RGB spherical harmonics
   * coefficients (27 numbers, see vrm_world_set_environment_sh in core.h),
   * or null to take it from the map's blurriest level again.
   */
  setEnvironmentSH(sh: ArrayLike<number> | null): void {
    if (sh !== null && sh.length !== 27) throw new Error('VRM.js: setEnvironmentSH needs 27 numbers');
    try {
      this.#exports.vrm_world_set_environment_sh(this.#live(), sh ? this.#scratch.copy(Float32Array.from(sh)) : 0);
    } finally {
      this.#scratch.free();
    }
  }

  /**
   * A flat image behind everything, in place of the environment's backdrop:
   * an sRGB texture that no material uses, set before the next frame is
   * rendered, or 0 for none. `fit`: 0 cover, 1 contain, 2 fill.
   */
  setBackdrop(texture: number, fit = 0): void {
    this.#check(this.#exports.vrm_world_set_backdrop(this.#live(), texture, fit), 'backdrop');
  }

  /**
   * Image-based lighting: standard materials reflect it, blurred by their
   * roughness; every lit material receives it as diffuse light. A gradient
   * (sky, horizon, ground), or an equirectangular image when `texture` is
   * given: a texture added with mips that no material uses, set before the
   * next frame is rendered.
   */
  setEnvironment(desc: EnvironmentDesc): void {
    try {
      const sky = desc.sky ?? [1, 1, 1];
      const ground = desc.ground ?? sky;
      const horizon = desc.horizon ?? [(sky[0] + ground[0]) / 2, (sky[1] + ground[1]) / 2, (sky[2] + ground[2]) / 2];
      const f = (v: number) => ['f', v] as const;
      const ptr = this.#scratch.words([
        ...sky.map(f),
        ...horizon.map(f),
        ...ground.map(f),
        f(desc.intensity ?? 0),
        ['u', desc.texture ?? 0],
        f(desc.rotation ?? 0),
        f(desc.background ?? 0),
        f(desc.backgroundBlur ?? 0),
      ]);
      this.#check(this.#exports.vrm_world_set_environment(this.#live(), ptr), 'environment');
    } finally {
      this.#scratch.free();
    }
  }

  /** Scales the lit colour before display encoding. Default 1. */
  setExposure(exposure: number): void {
    this.#exports.vrm_world_set_exposure(this.#live(), exposure);
  }

  /** The ambient light: linear colour already multiplied by intensity. */
  setAmbient(color: Rgb): void {
    try {
      this.#exports.vrm_world_set_ambient(this.#live(), this.#scratch.copy(new Float32Array(color)));
    } finally {
      this.#scratch.free();
    }
  }

  /**
   * Creates an avatar from a node hierarchy. `parents[i]` is -1 for roots;
   * `trs` holds 10 floats per node: translation, rotation quaternion (xyzw), scale.
   */
  createAvatar(parents: Int32Array, trs: Float32Array): number {
    if (trs.length !== parents.length * 10) throw new Error('VRM.js: trs must hold 10 floats per node');
    try {
      const handle = this.#exports.vrm_avatar_create(
        this.#live(),
        parents.length,
        this.#scratch.copy(parents),
        this.#scratch.copy(trs),
      );
      this.#check(handle, 'avatar (invalid node hierarchy)');
      this.#avatars.set(handle, { nodes: parents.length, expressions: 0, springJoints: 0, constraints: 0, actionSlots: 0 });
      return handle;
    } finally {
      this.#scratch.free();
    }
  }

  setAvatarTransform(avatar: number, matrix: ArrayLike<number>): void {
    const f = new Float32Array(this.core.memory.buffer, this.#params, 16);
    for (let i = 0; i < 16; i++) f[i] = matrix[i]!;
    this.#exports.vrm_avatar_set_transform(this.#live(), avatar, this.#params);
  }

  /**
   * Attaches an avatar to a node of another: its transform becomes the
   * node's world matrix times `matrix` (column-major 4x4), every frame,
   * after the parent's animation and spring bones.
   */
  attachAvatar(avatar: number, parent: number, node: number, matrix: ArrayLike<number>): void {
    const f = new Float32Array(this.core.memory.buffer, this.#params, 16);
    for (let i = 0; i < 16; i++) f[i] = matrix[i]!;
    this.#check(this.#exports.vrm_avatar_attach(this.#live(), avatar, parent, node, this.#params), 'attachment');
  }

  /** Detaches an attached avatar; it stays where it was last. */
  detachAvatar(avatar: number): void {
    this.#exports.vrm_avatar_detach(this.#live(), avatar);
  }

  addSkin(avatar: number, jointNodes: Uint32Array, inverseBind: Float32Array | null): number {
    if (inverseBind && inverseBind.length < jointNodes.length * 16) {
      throw new Error('VRM.js: inverseBindMatrices too short');
    }
    try {
      const handle = this.#exports.vrm_avatar_add_skin(
        this.#live(),
        avatar,
        jointNodes.length,
        this.#scratch.copy(jointNodes),
        this.#scratch.copy(inverseBind),
      );
      return this.#check(handle, 'skin');
    } finally {
      this.#scratch.free();
    }
  }

  addPrimitive(avatar: number, desc: PrimitiveDesc): number {
    const vertexCount = desc.positions.length / 3;
    const need = (name: string, array: { length: number } | null | undefined, per: number): void => {
      if (array && array.length < vertexCount * per) throw new Error(`VRM.js: ${name} has too few elements`);
    };
    need('normals', desc.normals, 3);
    need('uvs', desc.uvs, 2);
    need('uvs1', desc.uvs1, 2);
    need('colors', desc.colors, 4);
    need('joints', desc.joints, 4);
    need('weights', desc.weights, 4);
    const targets = desc.morphTargetCount ?? 0;
    need('morphPositions', desc.morphPositions, 3 * targets);
    need('morphNormals', desc.morphNormals, 3 * targets);
    try {
      const s = this.#scratch;
      const ptr = s.words([
        ['u', desc.node],
        ['u', desc.skin],
        ['u', desc.material],
        ['u', vertexCount],
        ['u', s.copy(desc.positions)],
        ['u', s.copy(desc.normals)],
        ['u', s.copy(desc.uvs)],
        ['u', s.copy(desc.joints)],
        ['u', s.copy(desc.weights)],
        ['u', desc.indices?.length ?? 0],
        ['u', s.copy(desc.indices)],
        ['u', desc.indices ? desc.indices.BYTES_PER_ELEMENT : 0],
        ['u', targets],
        ['u', targets ? s.copy(desc.morphPositions) : 0],
        ['u', targets ? s.copy(desc.morphNormals) : 0],
        ['u', desc.firstPerson ?? FirstPerson.Both],
        ['u', s.copy(desc.uvs1)],
        ['u', s.copy(desc.colors)],
      ]);
      return this.#check(this.#exports.vrm_avatar_add_primitive(this.#live(), avatar, ptr), 'primitive');
    } finally {
      this.#scratch.free();
    }
  }

  removeTexture(texture: number): void {
    this.#exports.vrm_world_remove_texture(this.#live(), texture);
  }

  removeSampler(sampler: number): void {
    this.#exports.vrm_world_remove_sampler(this.#live(), sampler);
  }

  /** The material must no longer be used by any live primitive. */
  removeMaterial(material: number): void {
    this.#exports.vrm_world_remove_material(this.#live(), material);
  }

  /** Releases an avatar and its GPU ranges. Its handle may be reused. */
  destroyAvatar(avatar: number): void {
    if (!this.#avatars.delete(avatar)) return;
    this.#exports.vrm_avatar_destroy(this.#live(), avatar);
  }

  #info(avatar: number): AvatarInfo {
    const info = this.#avatars.get(avatar);
    if (!info) throw new Error(`VRM.js: no avatar ${avatar}`);
    return info;
  }

  /**
   * Zero-copy view of an avatar's local node transforms (10 floats per node).
   * Re-derive it after any structural call or memory growth.
   */
  nodeTrs(avatar: number): Float32Array {
    const { nodes } = this.#info(avatar);
    const ptr = this.#exports.vrm_avatar_node_trs(this.#live(), avatar) >>> 0;
    return new Float32Array(this.core.memory.buffer, ptr, nodes * 10);
  }

  setMorphWeight(avatar: number, node: number, index: number, weight: number): void {
    this.#exports.vrm_avatar_set_morph_weight(this.#live(), avatar, node, index, weight);
  }

  /** Maps the HUMAN_BONE_COUNT humanoid bones to nodes (-1 for absent); the current pose is the rest pose. */
  setHumanoid(avatar: number, boneNodes: Int32Array): void {
    if (boneNodes.length !== HUMAN_BONE_COUNT) throw new Error(`VRM.js: humanoid needs ${HUMAN_BONE_COUNT} bones`);
    this.#info(avatar);
    try {
      this.#check(this.#exports.vrm_avatar_set_humanoid(this.#live(), avatar, this.#scratch.copy(boneNodes)), 'humanoid');
    } finally {
      this.#scratch.free();
    }
  }

  /** Zero-copy view of the normalized pose (POSE_FLOATS floats). */
  pose(avatar: number): Float32Array {
    this.#info(avatar);
    const ptr = this.#exports.vrm_avatar_pose(this.#live(), avatar) >>> 0;
    if (ptr === 0) throw new Error('VRM.js: avatar has no humanoid');
    return new Float32Array(this.core.memory.buffer, ptr, POSE_FLOATS);
  }

  setHumanoidEnabled(avatar: number, enabled: boolean): void {
    this.#exports.vrm_avatar_set_humanoid_enabled(this.#live(), avatar, enabled ? 1 : 0);
  }

  addExpression(avatar: number, desc: ExpressionDesc): number {
    const info = this.#info(avatar);
    try {
      const s = this.#scratch;
      const morphTargets = new Uint32Array(desc.morphBinds.flatMap((b) => [b.node, b.index]));
      const morphWeights = new Float32Array(desc.morphBinds.map((b) => b.weight));
      const colorMaterials = new Uint32Array(desc.colorBinds.map((b) => b.material));
      const colorTypes = new Uint32Array(desc.colorBinds.map((b) => b.type));
      const colorValues = new Float32Array(desc.colorBinds.flatMap((b) => [...b.value]));
      const uvMaterials = new Uint32Array(desc.uvBinds.map((b) => b.material));
      const uvValues = new Float32Array(desc.uvBinds.flatMap((b) => [...b.scale, ...b.offset]));
      const ptr = s.words([
        ['u', desc.group],
        ['u', desc.isBinary ? 1 : 0],
        ['u', desc.overrideBlink],
        ['u', desc.overrideLookAt],
        ['u', desc.overrideMouth],
        ['u', desc.morphBinds.length],
        ['u', s.copy(morphTargets)],
        ['u', s.copy(morphWeights)],
        ['u', desc.colorBinds.length],
        ['u', s.copy(colorMaterials)],
        ['u', s.copy(colorTypes)],
        ['u', s.copy(colorValues)],
        ['u', desc.uvBinds.length],
        ['u', s.copy(uvMaterials)],
        ['u', s.copy(uvValues)],
      ]);
      const handle = this.#check(this.#exports.vrm_avatar_add_expression(this.#live(), avatar, ptr), 'expression');
      info.expressions = handle;
      return handle;
    } finally {
      this.#scratch.free();
    }
  }

  /**
   * Zero-copy view of an avatar's motion overlay: what is laid over its
   * pose, gaze and expressions after the animations (tracking, procedural
   * layers). All weights 0 and added rotations identity changes nothing.
   * Ask again after adding an expression.
   */
  /**
   * Rotations laid over any nodes of an avatar for the frames to come, in
   * each node's local space: `count` entries of `NODE_MOTION_FLOATS` (the
   * node's index, a rotation xyzw and the weight it replaces the node's
   * with, a rotation xyzw turned on top). The nodes' own transforms are
   * kept. Zeroed (node -1) when the count changes; 0 ends it. The view is
   * valid until the next call or memory growth.
   */
  nodeMotion(avatar: number, count: number): Float32Array {
    this.#info(avatar);
    const ptr = this.#exports.vrm_avatar_node_motion(this.#live(), avatar, count) >>> 0;
    if (count > 0 && ptr === 0) throw new Error('VRM.js: too many node motion entries');
    return new Float32Array(this.core.memory.buffer, ptr, count * NODE_MOTION_FLOATS);
  }

  /** Where the avatar's nodes are in the world as of the last frame: a column-major matrix (16 floats) per node. Read only. */
  nodeWorlds(avatar: number): Float32Array {
    const { nodes } = this.#info(avatar);
    const ptr = this.#exports.vrm_avatar_node_worlds(this.#live(), avatar) >>> 0;
    return new Float32Array(this.core.memory.buffer, ptr, ptr === 0 ? 0 : nodes * 16);
  }

  /** A world-space box (min xyz, max xyz) around the avatar's meshes as the last frame posed them, or null when it draws nothing. */
  bounds(avatar: number): [number, number, number, number, number, number] | null {
    this.#info(avatar);
    if (this.#exports.vrm_avatar_bounds(this.#live(), avatar, this.#params) === 0) return null;
    const f = new Float32Array(this.core.memory.buffer, this.#params, 6);
    return [f[0]!, f[1]!, f[2]!, f[3]!, f[4]!, f[5]!];
  }

  /**
   * The avatar's IK goals: IK_FLOATS per limb (see vrm_avatar_ik in core.h
   * for the layout). Zero-copy; all off at first.
   */
  ik(avatar: number): Float32Array {
    this.#info(avatar);
    const ptr = this.#exports.vrm_avatar_ik(this.#live(), avatar) >>> 0;
    if (ptr === 0) throw new Error('VRM.js: the avatar has no humanoid');
    return new Float32Array(this.core.memory.buffer, ptr, IK_LIMBS * IK_FLOATS);
  }

  /** The pose the last frame applied, after animations and the motion overlay (laid out as `pose`). Read only. */
  finalPose(avatar: number): Float32Array {
    this.#info(avatar);
    const ptr = this.#exports.vrm_avatar_final_pose(this.#live(), avatar) >>> 0;
    if (ptr === 0) throw new Error('VRM.js: the avatar has no humanoid');
    return new Float32Array(this.core.memory.buffer, ptr, POSE_FLOATS);
  }

  /** The expression values the last frame applied, after animations, look-at and the motion overlay. Read only. */
  finalExpressions(avatar: number): Float32Array {
    const { expressions } = this.#info(avatar);
    const ptr = this.#exports.vrm_avatar_final_expressions(this.#live(), avatar) >>> 0;
    return new Float32Array(this.core.memory.buffer, ptr, expressions);
  }

  motionOverlay(avatar: number): Float32Array {
    const { expressions } = this.#info(avatar);
    const ptr = this.#exports.vrm_avatar_motion_overlay(this.#live(), avatar) >>> 0;
    return new Float32Array(this.core.memory.buffer, ptr, MOTION_EXPRESSIONS + expressions * MOTION_EXPRESSION_FLOATS);
  }

  /** Zero-copy view of an avatar's expression weights, in the order they were added. */
  expressionWeights(avatar: number): Float32Array {
    const { expressions } = this.#info(avatar);
    if (expressions === 0) return new Float32Array(0);
    const ptr = this.#exports.vrm_avatar_expression_weights(this.#live(), avatar) >>> 0;
    return new Float32Array(this.core.memory.buffer, ptr, expressions);
  }

  addSpringCollider(avatar: number, desc: SpringColliderDesc): number {
    this.#info(avatar);
    const tail = desc.tail ?? [0, 0, 0];
    try {
      const ptr = this.#scratch.words([
        ['u', desc.node],
        ['u', desc.shape],
        ['f', desc.offset[0]],
        ['f', desc.offset[1]],
        ['f', desc.offset[2]],
        ['f', desc.radius ?? 0],
        ['f', tail[0]],
        ['f', tail[1]],
        ['f', tail[2]],
        ['u', desc.inside ? 1 : 0],
      ]);
      return this.#check(this.#exports.vrm_avatar_add_spring_collider(this.#live(), avatar, ptr), 'spring collider');
    } finally {
      this.#scratch.free();
    }
  }

  /** Adds a spring; its simulated joints (all but the last, unless `tailLength`) append to the parameter view. */
  addSpring(avatar: number, desc: SpringDesc): number {
    const info = this.#info(avatar);
    const n = desc.joints.length;
    const nodes = new Uint32Array(n);
    const params = new Float32Array(n * SPRING_PARAM_FLOATS);
    desc.joints.forEach((j, i) => {
      nodes[i] = j.node;
      params.set([j.hitRadius, j.stiffness, j.gravityPower, j.dragForce, ...j.gravityDir, 0], i * SPRING_PARAM_FLOATS);
    });
    try {
      const s = this.#scratch;
      const ptr = s.words([
        ['u', n],
        ['u', s.copy(nodes)],
        ['u', s.copy(params)],
        ['u', desc.colliders.length],
        ['u', s.copy(new Uint32Array(desc.colliders))],
        ['i', desc.center],
        ['f', desc.tailLength ?? 0],
      ]);
      const handle = this.#check(this.#exports.vrm_avatar_add_spring(this.#live(), avatar, ptr), 'spring');
      info.springJoints += (desc.tailLength ?? 0) > 0 ? n : n - 1;
      return handle;
    } finally {
      this.#scratch.free();
    }
  }

  /** Zero-copy view of the live spring joint parameters (SPRING_PARAM_FLOATS per simulated joint). */
  springParams(avatar: number): Float32Array {
    const { springJoints } = this.#info(avatar);
    if (springJoints === 0) return new Float32Array(0);
    const ptr = this.#exports.vrm_avatar_spring_params(this.#live(), avatar) >>> 0;
    return new Float32Array(this.core.memory.buffer, ptr, springJoints * SPRING_PARAM_FLOATS);
  }

  /**
   * Cloth: ties two springs (1-based, in the order they were added) together
   * side by side, so their joints' tails cannot move further apart than at
   * rest. `stiffness` 0-1.
   */
  linkSprings(avatar: number, a: number, b: number, stiffness = 1): void {
    this.#info(avatar);
    this.#check(this.#exports.vrm_avatar_link_springs(this.#live(), avatar, a, b, stiffness), 'spring link');
  }

  /** Removes every cloth link of the avatar's springs. */
  clearSpringLinks(avatar: number): void {
    this.#info(avatar);
    this.#exports.vrm_avatar_clear_spring_links(this.#live(), avatar);
  }

  /** Settles every spring joint against the next frame's pose (after a teleport). */
  resetSprings(avatar: number): void {
    this.#exports.vrm_avatar_reset_springs(this.#live(), avatar);
  }

  setSpringsEnabled(avatar: number, enabled: boolean): void {
    this.#exports.vrm_avatar_set_springs_enabled(this.#live(), avatar, enabled ? 1 : 0);
  }

  /** Gusts: the spring force varies by up to `strength` times its size, `frequency` times a second, in cells of 1 / `scale` metres. */
  setSpringTurbulence(strength: number, frequency: number, scale: number): void {
    this.#exports.vrm_world_set_spring_turbulence(this.#live(), strength, frequency, scale);
  }

  /** `SpringFlags` bits for the avatar's springs. */
  setSpringFlags(avatar: number, flags: number): void {
    this.#exports.vrm_avatar_set_spring_flags(this.#live(), avatar, flags);
  }

  /** Wind on every spring joint, relative to what holds each bone: length 1 leans a chain's tip about 45 degrees on any model. */
  setSpringWind(x: number, y: number, z: number): void {
    this.#exports.vrm_world_set_spring_wind(this.#live(), x, y, z);
  }

  /** A raw acceleration on every spring joint, in the units of gravity. Soft or long springs are carried away by it; for wind use `setSpringWind`. */
  setSpringForce(x: number, y: number, z: number): void {
    this.#exports.vrm_world_set_spring_force(this.#live(), x, y, z);
  }

  /**
   * Primitive merging (on by default): an avatar's opaque and masked
   * primitives that share pipelines and textures draw as one draw call.
   * Turn off to keep one draw per primitive.
   */
  setMerging(enabled: boolean): void {
    this.#exports.vrm_world_set_merging(this.#live(), enabled ? 1 : 0);
  }

  /**
   * Profiling aid: the joint palette, morph and skin dispatches go in
   * separate compute passes, so GPU timestamps (WebGPU backend `gpuTiming`)
   * time each one. Off by default.
   */
  setProfiling(enabled: boolean): void {
    this.#exports.vrm_world_set_profiling(this.#live(), enabled ? 1 : 0);
  }

  /** Longest simulation step in seconds; longer frames are sub-stepped. 0 disables sub-stepping. */
  setSpringMaxStep(seconds: number): void {
    this.#exports.vrm_world_set_spring_max_step(this.#live(), seconds);
  }

  /**
   * Spring bone level of detail: distant avatars simulate less often (the
   * skipped time is banked into the next step), tiny ones not at all, and
   * off-screen ones slowly. Off by default.
   */
  setSpringLod(desc: SpringLodDesc): void {
    const t = desc.thresholds ?? [0.25, 0.1, 0.03];
    try {
      const ptr = this.#scratch.words([
        ['u', desc.enabled ? 1 : 0],
        ['f', t[0]],
        ['f', t[1]],
        ['f', t[2]],
        ['u', desc.offscreen === false ? 0 : 1],
      ]);
      this.#check(this.#exports.vrm_world_set_spring_lod(this.#live(), ptr), 'spring LOD');
    } finally {
      this.#scratch.free();
    }
  }

  /** Pins an avatar's spring rate (`SpringLod`), or `null` for the automatic rule. */
  setAvatarSpringLod(avatar: number, level: SpringLod | null): void {
    this.#info(avatar);
    this.#exports.vrm_avatar_set_spring_lod(this.#live(), avatar, level ?? -1);
  }

  /** The rate the avatar's springs ran at in the last frame. */
  avatarSpringLod(avatar: number): SpringLod {
    this.#info(avatar);
    return this.#exports.vrm_avatar_spring_lod(this.#live(), avatar) as SpringLod;
  }

  /** Which primitives the avatar draws, by their first-person annotation. */
  setView(avatar: number, view: View): void {
    this.#exports.vrm_avatar_set_view(this.#live(), avatar, view);
  }

  addConstraint(avatar: number, desc: ConstraintDesc): number {
    const info = this.#info(avatar);
    try {
      const ptr = this.#scratch.words([
        ['u', desc.type],
        ['u', desc.source],
        ['u', desc.destination],
        ['u', desc.axis],
        ['f', desc.weight],
      ]);
      const handle = this.#check(this.#exports.vrm_avatar_add_constraint(this.#live(), avatar, ptr), 'constraint');
      info.constraints = handle;
      return handle;
    } finally {
      this.#scratch.free();
    }
  }

  /** Zero-copy view of the constraint weights, in the order added. */
  constraintWeights(avatar: number): Float32Array {
    const { constraints } = this.#info(avatar);
    if (constraints === 0) return new Float32Array(0);
    const ptr = this.#exports.vrm_avatar_constraint_weights(this.#live(), avatar) >>> 0;
    return new Float32Array(this.core.memory.buffer, ptr, constraints);
  }

  setConstraintsEnabled(avatar: number, enabled: boolean): void {
    this.#exports.vrm_avatar_set_constraints_enabled(this.#live(), avatar, enabled ? 1 : 0);
  }

  setLookAt(avatar: number, desc: LookAtDesc): void {
    this.#info(avatar);
    const maps = [desc.horizontalInner, desc.horizontalOuter, desc.verticalDown, desc.verticalUp];
    const front = desc.faceFront ?? [0, 0, 1];
    const expressions = desc.expressions ?? [0, 0, 0, 0];
    try {
      const ptr = this.#scratch.words([
        ['u', desc.type],
        ...desc.offsetFromHeadBone.map((v) => ['f', v] as const),
        ...front.map((v) => ['f', v] as const),
        ...maps.flatMap((m) => [['f', m.inputMaxValue] as const, ['f', m.outputScale] as const]),
        ...expressions.map((e) => ['u', e] as const),
      ]);
      this.#check(this.#exports.vrm_avatar_set_look_at(this.#live(), avatar, ptr), 'look-at');
    } finally {
      this.#scratch.free();
    }
  }

  /** Zero-copy view of the look-at state (LOOK_AT_FLOATS, see LookAtState). */
  lookAtState(avatar: number): Float32Array {
    this.#info(avatar);
    const ptr = this.#exports.vrm_avatar_look_at(this.#live(), avatar) >>> 0;
    if (ptr === 0) throw new Error('VRM.js: avatar has no look-at');
    return new Float32Array(this.core.memory.buffer, ptr, LOOK_AT_FLOATS);
  }

  setLookAtEnabled(avatar: number, enabled: boolean): void {
    this.#exports.vrm_avatar_set_look_at_enabled(this.#live(), avatar, enabled ? 1 : 0);
  }

  /** Adds an animation clip shared by every avatar of the world. */
  addClip(desc: ClipDesc): number {
    try {
      const s = this.#scratch;
      const words: Array<readonly ['u', number]> = [];
      for (const t of desc.tracks) {
        const width = t.channel < Channel.HipsPosition || t.channel === Channel.LookAt ? 4 : t.channel === Channel.HipsPosition ? 3 : 1;
        const per = width * (t.interpolation === Interpolation.CubicSpline ? 3 : 1);
        if (t.values.length < t.times.length * per) throw new Error('VRM.js: track has too few values');
        words.push(['u', t.channel], ['u', t.interpolation], ['u', t.times.length], ['u', s.copy(t.times)], ['u', s.copy(t.values)]);
      }
      const tracks = words.length ? s.words(words) : 0;
      const ptr = s.words([
        ['u', desc.tracks.length],
        ['u', tracks],
        ['f', desc.restHipsY],
        ['u', desc.expressionCount],
        ['f', desc.duration ?? 0],
      ]);
      return this.#check(this.#exports.vrm_world_add_clip(this.#live(), ptr), 'clip');
    } finally {
      this.#scratch.free();
    }
  }

  /** Removes a clip; actions playing it are removed too. */
  removeClip(clip: number): void {
    this.#exports.vrm_world_remove_clip(this.#live(), clip);
  }

  clipDuration(clip: number): number {
    return this.#exports.vrm_world_clip_duration(this.#live(), clip);
  }

  /**
   * Plays a clip on an avatar. `expressionMap[i]` is the avatar expression
   * handle for the clip's expression channel i (0 = unbound).
   */
  addAction(avatar: number, clip: number, expressionMap: ArrayLike<number> = []): number {
    const info = this.#info(avatar);
    try {
      const map = this.#scratch.copy(new Uint32Array(Array.from(expressionMap)));
      const handle = this.#check(this.#exports.vrm_avatar_add_action(this.#live(), avatar, clip, map, expressionMap.length), 'action');
      info.actionSlots = Math.max(info.actionSlots, handle);
      return handle;
    } finally {
      this.#scratch.free();
    }
  }

  removeAction(avatar: number, action: number): void {
    this.#exports.vrm_avatar_remove_action(this.#live(), avatar, action);
  }

  /** Zero-copy view of the avatar's action states (ACTION_FLOATS per action handle, see ActionState). */
  actions(avatar: number): Float32Array {
    const { actionSlots } = this.#info(avatar);
    if (actionSlots === 0) return new Float32Array(0);
    const ptr = this.#exports.vrm_avatar_actions(this.#live(), avatar) >>> 0;
    return new Float32Array(this.core.memory.buffer, ptr, actionSlots * ACTION_FLOATS);
  }

  /** Steps the world by `dt` seconds and rebuilds its command stream. */
  /**
   * Builds a command stream with only the resource creation pending since
   * the last frame or flush, without stepping or drawing. Execute it like a
   * frame's (`commandPtr`, `commandWords`).
   */
  flush(): void {
    this.#exports.vrm_world_flush(this.#live());
  }

  frame(dt: number, width: number, height: number): void {
    this.#exports.vrm_world_frame(this.#live(), dt, width, height);
  }

  /** Byte offset in core memory of the command stream from the last `frame()`. */
  get commandPtr(): number {
    return this.#exports.vrm_world_commands(this.#live()) >>> 0;
  }

  /** Length of the command stream in 32-bit words. */
  get commandWords(): number {
    return this.#exports.vrm_world_command_words(this.#live());
  }

  /** A view of the command stream. It is invalidated by the next call into the world. */
  commands(): Uint32Array {
    return new Uint32Array(this.core.memory.buffer, this.commandPtr, this.commandWords);
  }

  destroy(): void {
    if (this.#handle === 0) return;
    this.#exports.vrm_world_destroy(this.#handle);
    this.#exports.vrm_free(this.#params);
    this.#handle = 0;
  }
}
