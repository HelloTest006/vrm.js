import {
  AlphaMode,
  ColorBindType,
  MaterialColor,
  OutlineMode,
  Shading,
  TextureSlot,
  type MaterialDesc,
  type TextureBinding,
  ColliderShape,
  SPRING_PARAM_FLOATS,
  SpringParam,
  SpringFlags,
  ExpressionGroup,
  ExpressionOverride,
  HUMAN_BONE_COUNT,
  ConstraintType,
  FirstPerson,
  LookAtState,
  LookAtType,
  View,
  type SpringLod,
  protocol,
  type World,
} from '@vrmjs/core';
import type { GpuBackend } from '@vrmjs/gpu';
import {
  HUMAN_BONES,
  decodeKtx2,
  loadModelAsync,
  sniffImageType,
  type ModelLight,
  type ExpressionOverrideMode,
  type FirstPersonType,
  type HumanBoneName,
  type MaterialColorType,
  type ModelData,
  type ModelMaterial,
  type ModelSampler,
  type TextureRef,
  type VrmMeta,
  type Vrm0Meta,
} from '@vrmjs/loader';
import type { Engine } from './engine.ts';
import { playOn, type PlayOptions, type VRMAnimation, type VRMAnimationAction } from './animation.ts';
import { VRMMotion } from './motion.ts';
import { CoreView, fileResolver, readSource, type ModelFiles, type VRMSource } from './view.ts';

export type { VRMSource, ModelFiles } from './view.ts';

export interface VRMLoadOptions {
  engine: Engine;
  /** Aborts the fetch and decoding. */
  signal?: AbortSignal;
  /** Draw every material unlit (base colour x texture), ignoring MToon and lights. */
  unlit?: boolean;
  /**
   * Follow the file's samplers literally, as three.js does: textures whose
   * minFilter is plain NEAREST or LINEAR get no mip chain. Off by default,
   * because sampling level 0 only aliases at a distance.
   */
  exactSamplers?: boolean;
  /**
   * The other files of a `.gltf` model (its `.bin` and images), when the
   * model itself is given as a file or as bytes: `File`s (from a file input
   * or a drop), or data by file name. A model loaded from a URL fetches
   * them from next to it by itself.
   */
  files?: ModelFiles;
  /** Where a `.gltf` model's other files are fetched from, when it is given as bytes. Default: the URL it was loaded from. */
  baseUrl?: string | URL;
  /**
   * Baked lighting: an image per material name, holding the light that
   * falls on the surface, laid out on the model's second UV set (the first
   * when it has only one). Standard (PBR) materials only. Files can also
   * carry their own (the `MOZ_lightmap` extension).
   */
  lightmaps?: Record<string, VRMSource>;
  /** Scales `lightmaps`. Default 1. */
  lightmapIntensity?: number;
  /** @internal Scenery: the model stands still, so its meshes are prepared for culling in parts. */
  scenery?: boolean;
}

/** A custom shader created by `Engine.createShader`. */
export interface Shader {
  /** @internal Core shader handle. */
  readonly handle: number;
}

const FILTER = { nearest: protocol.FilterMode.Nearest, linear: protocol.FilterMode.Linear } as const;
const ADDRESS = {
  repeat: protocol.AddressMode.Repeat,
  'clamp-to-edge': protocol.AddressMode.ClampToEdge,
  'mirror-repeat': protocol.AddressMode.MirrorRepeat,
} as const;
const ALPHA = { OPAQUE: AlphaMode.Opaque, MASK: AlphaMode.Mask, BLEND: AlphaMode.Blend } as const;
const GROUP = {
  other: ExpressionGroup.Other,
  blink: ExpressionGroup.Blink,
  lookAt: ExpressionGroup.LookAt,
  mouth: ExpressionGroup.Mouth,
} as const;
const OVERRIDE: Record<ExpressionOverrideMode, ExpressionOverride> = {
  none: ExpressionOverride.None,
  block: ExpressionOverride.Block,
  blend: ExpressionOverride.Blend,
};
const COLOR_TYPE: Record<MaterialColorType, ColorBindType> = {
  color: ColorBindType.Color,
  emissionColor: ColorBindType.Emission,
  shadeColor: ColorBindType.Shade,
  matcapColor: ColorBindType.Matcap,
  rimColor: ColorBindType.Rim,
  outlineColor: ColorBindType.Outline,
};
const BONE_INDEX = new Map<string, number>(HUMAN_BONES.map((name, i) => [name, i]));
const HIPS_POSITION = HUMAN_BONE_COUNT * 4;

function boneIndex(bone: HumanBoneName): number {
  const index = BONE_INDEX.get(bone);
  if (index === undefined) throw new Error(`VRM.js: unknown humanoid bone "${bone}"`);
  return index;
}

/**
 * The humanoid rig. Poses are set in normalized space, as in three-vrm's
 * normalized bones: every bone's rest orientation is the identity and axes
 * are the avatar's (+Y up, +Z forward for VRM 1.0), whatever the model's own
 * bone orientations. Rotations are applied by the core each frame.
 */
export class VRMHumanoid {
  readonly #bones: Partial<Record<HumanBoneName, number>>;
  readonly #names: readonly string[];
  readonly #pose: CoreView;
  readonly #restHips: [number, number, number];

  /** @internal */
  constructor(bones: Partial<Record<HumanBoneName, number>>, nodeNames: readonly string[], pose: CoreView) {
    this.#bones = bones;
    this.#names = nodeNames;
    this.#pose = pose;
    const view = pose.get();
    this.#restHips = [view[HIPS_POSITION]!, view[HIPS_POSITION + 1]!, view[HIPS_POSITION + 2]!];
  }

  /** Node index of a humanoid bone, or undefined if the model does not map it. */
  getBoneNode(bone: HumanBoneName): number | undefined {
    return this.#bones[bone];
  }

  /** Name of the node a humanoid bone maps to. */
  getBoneNodeName(bone: HumanBoneName): string | undefined {
    const node = this.#bones[bone];
    return node === undefined ? undefined : this.#names[node];
  }

  get bones(): Readonly<Partial<Record<HumanBoneName, number>>> {
    return this.#bones;
  }

  /**
   * The raw pose buffer: a quaternion (xyzw) per bone in HUMAN_BONES order,
   * then the hips position. Writes take effect on the next frame. Do not keep
   * the view across loads: memory growth replaces it.
   */
  get pose(): Float32Array {
    return this.#pose.get();
  }

  /** Sets a bone's normalized rotation from a quaternion (normalized by the core). */
  setRotation(bone: HumanBoneName, x: number, y: number, z: number, w: number): void {
    const o = boneIndex(bone) * 4;
    const pose = this.#pose.get();
    pose[o] = x;
    pose[o + 1] = y;
    pose[o + 2] = z;
    pose[o + 3] = w;
  }

  /** Sets a bone's normalized rotation from Euler angles in radians, applied X then Y then Z (three.js 'XYZ'). */
  setEuler(bone: HumanBoneName, x: number, y: number, z: number): void {
    const c1 = Math.cos(x / 2);
    const c2 = Math.cos(y / 2);
    const c3 = Math.cos(z / 2);
    const s1 = Math.sin(x / 2);
    const s2 = Math.sin(y / 2);
    const s3 = Math.sin(z / 2);
    this.setRotation(
      bone,
      s1 * c2 * c3 + c1 * s2 * s3,
      c1 * s2 * c3 - s1 * c2 * s3,
      c1 * c2 * s3 + s1 * s2 * c3,
      c1 * c2 * c3 - s1 * s2 * s3,
    );
  }

  /** A bone's normalized rotation quaternion (xyzw). */
  getRotation(bone: HumanBoneName, out: number[] = [0, 0, 0, 1]): number[] {
    const o = boneIndex(bone) * 4;
    const pose = this.#pose.get();
    for (let i = 0; i < 4; i++) out[i] = pose[o + i]!;
    return out;
  }

  /** Sets the hips position in avatar space. The rest position is `restHipsPosition`. */
  setHipsPosition(x: number, y: number, z: number): void {
    const pose = this.#pose.get();
    pose[HIPS_POSITION] = x;
    pose[HIPS_POSITION + 1] = y;
    pose[HIPS_POSITION + 2] = z;
  }

  getHipsPosition(out: number[] = [0, 0, 0]): number[] {
    const pose = this.#pose.get();
    for (let i = 0; i < 3; i++) out[i] = pose[HIPS_POSITION + i]!;
    return out;
  }

  get restHipsPosition(): readonly [number, number, number] {
    return this.#restHips;
  }

  /** Back to the rest pose (T-pose for VRM 1.0). */
  resetPose(): void {
    const pose = this.#pose.get();
    for (let b = 0; b < HUMAN_BONE_COUNT; b++) pose.set([0, 0, 0, 1], b * 4);
    pose.set(this.#restHips, HIPS_POSITION);
  }
}

/** Expression weights by name (VRM 1.0 presets such as "happy", "blink", "aa", plus custom ones). */
export class VRMExpressions {
  readonly names: readonly string[];
  readonly #index: Map<string, number>;
  readonly #weights: CoreView;

  /** @internal */
  constructor(names: readonly string[], weights: CoreView) {
    this.names = names;
    this.#index = new Map(names.map((name, i) => [name, i]));
    this.#weights = weights;
  }

  has(name: string): boolean {
    return this.#index.has(name);
  }

  /** Sets an expression's weight (usually 0-1). Unknown names are ignored, as three-vrm does. */
  set(name: string, weight: number): void {
    const index = this.#index.get(name);
    if (index !== undefined) this.#weights.get()[index] = weight;
  }

  get(name: string): number {
    const index = this.#index.get(name);
    return index === undefined ? 0 : this.#weights.get()[index]!;
  }

  /** Sets every weight to 0. */
  reset(): void {
    if (this.names.length > 0) this.#weights.get().fill(0);
  }
}

export interface SpringSettings {
  stiffness?: number;
  dragForce?: number;
  gravityPower?: number;
  gravityDir?: readonly [number, number, number];
  hitRadius?: number;
  /**
   * The furthest a bone may swing from its rest direction, in degrees: keeps
   * skirts from flipping up and hair from folding back through the head.
   * 0 (the default, as in three-vrm) is no limit.
   */
  maxAngle?: number;
}

/**
 * Spring physics beyond what VRM specifies and three-vrm does. Everything is
 * off by default, so an avatar moves exactly as it does in three-vrm.
 */
export interface SpringPhysics {
  /**
   * The same motion at every frame rate. (VRM springs are tuned per frame:
   * without this, hair is stiffer at 30 Hz and floppier at 144 Hz than at
   * the 60 Hz it was authored for.)
   */
  frameRateIndependent: boolean;
  /**
   * Whole bones collide with the model's sphere and capsule colliders, not
   * just their tips: long hair and skirts stop sinking into the body
   * between joints.
   */
  boneCollision: boolean;
}

/**
 * Spring bones (hair, cloth, accessories), simulated by the core every frame.
 * Settings can be changed at any time; they apply from the next frame.
 */
export class VRMSpringBones {
  /**
   * Spring names in file order (VRMC_springBone `springs[].name`). VRM 0.x
   * bone groups (named by their comment) can become several springs with
   * the same name; `set(settings, name)` changes all of them.
   */
  readonly names: readonly string[];
  readonly #ranges: ReadonlyArray<readonly [start: number, count: number]>;
  readonly #params: CoreView;
  readonly #world: World;
  readonly #avatar: number;
  #enabled = true;
  #lodOverride: SpringLod | null = null;
  #physics: SpringPhysics = { frameRateIndependent: false, boneCollision: false };

  /** @internal */
  constructor(world: World, avatar: number, names: string[], ranges: Array<[number, number]>, params: CoreView) {
    this.#world = world;
    this.#avatar = avatar;
    this.names = names;
    this.#ranges = ranges;
    this.#params = params;
  }

  /** Total simulated joints. */
  get jointCount(): number {
    return this.#ranges.reduce((n, [, count]) => n + count, 0);
  }

  /**
   * Live joint parameters, SPRING_PARAM_FLOATS per joint (hitRadius,
   * stiffness, gravityPower, dragForce, gravityDir xyz, maxAngle in radians), springs in
   * file order. Writable; re-read after loading other models.
   */
  get params(): Float32Array {
    return this.#params.get();
  }

  /** Changes settings of every joint of the named spring, or of all springs when `name` is omitted. */
  set(settings: SpringSettings, name?: string): void {
    const view = this.#params.get();
    this.#ranges.forEach(([start, count], i) => {
      if (name !== undefined && this.names[i] !== name) return;
      for (let j = start; j < start + count; j++) {
        const o = j * SPRING_PARAM_FLOATS;
        if (settings.hitRadius !== undefined) view[o + SpringParam.HitRadius] = settings.hitRadius;
        if (settings.stiffness !== undefined) view[o + SpringParam.Stiffness] = settings.stiffness;
        if (settings.gravityPower !== undefined) view[o + SpringParam.GravityPower] = settings.gravityPower;
        if (settings.dragForce !== undefined) view[o + SpringParam.DragForce] = settings.dragForce;
        if (settings.gravityDir) view.set(settings.gravityDir, o + SpringParam.GravityDir);
        if (settings.maxAngle !== undefined) view[o + SpringParam.MaxAngle] = (Math.max(settings.maxAngle, 0) * Math.PI) / 180;
      }
    });
  }

  /**
   * Physics beyond three-vrm's (see `SpringPhysics`). Assign the options to
   * change: `vrm.springs.physics = { frameRateIndependent: true }`; the ones
   * left out keep their value. Combine with `set({ maxAngle })`,
   * `engine.wind` and `engine.windTurbulence`.
   */
  get physics(): Readonly<SpringPhysics> {
    return this.#physics;
  }

  set physics(value: Partial<SpringPhysics>) {
    this.#physics = { ...this.#physics, ...value };
    this.#world.setSpringFlags(
      this.#avatar,
      (this.#physics.frameRateIndependent ? SpringFlags.TimeCorrected : 0) | (this.#physics.boneCollision ? SpringFlags.BoneCollision : 0),
    );
  }

  /** Settles every joint against the next frame's pose. Call after teleporting the avatar. */
  reset(): void {
    this.#world.resetSprings(this.#avatar);
  }

  /** When false, joints keep their last rotation. Re-enabling settles them first. */
  get enabled(): boolean {
    return this.#enabled;
  }

  set enabled(value: boolean) {
    this.#enabled = value;
    this.#world.setSpringsEnabled(this.#avatar, value);
  }

  /** The rate the springs ran at in the last frame (see `engine.springLod`). */
  get lod(): SpringLod {
    return this.#world.avatarSpringLod(this.#avatar);
  }

  /** Pins this avatar's spring rate, whether or not `engine.springLod` is enabled; `null` (default) follows it. */
  get lodOverride(): SpringLod | null {
    return this.#lodOverride;
  }

  set lodOverride(value: SpringLod | null) {
    this.#lodOverride = value;
    this.#world.setAvatarSpringLod(this.#avatar, value);
  }
}

/** A loaded avatar in an engine's world. */
/** The avatar's materials, in file order. */
export class VRMMaterials {
  readonly names: readonly string[];
  readonly #world: World;
  readonly #handles: readonly number[];

  /** @internal */
  constructor(world: World, names: readonly string[], handles: readonly number[]) {
    this.#world = world;
    this.names = names;
    this.#handles = handles;
  }

  #select(material?: number | string): number[] {
    if (material === undefined) return [...this.#handles];
    const index = typeof material === 'number' ? material : this.names.indexOf(material);
    const handle = this.#handles[index];
    if (handle === undefined) throw new Error(`VRM.js: no material ${JSON.stringify(material)}`);
    return [handle];
  }

  /** Switches to a custom shader (null for the built-in one); all materials when none is named. */
  setShader(shader: Shader | null, material?: number | string): void {
    for (const h of this.#select(material)) this.#world.setMaterialShader(h, shader?.handle ?? 0);
  }

  /** Sets the 16 floats a custom shader reads as `materials[s.material].user`. */
  setUser(values: ArrayLike<number>, material?: number | string): void {
    for (const h of this.#select(material)) this.#world.setMaterialUser(h, values);
  }

  /** Sets a colour (linear RGB(A)); expressions blend from it. */
  setColor(type: keyof typeof MaterialColor, rgba: readonly number[], material?: number | string): void {
    for (const h of this.#select(material)) this.#world.setMaterialColor(h, MaterialColor[type], rgba);
  }
}

/**
 * Eye gaze (VRMC_vrm lookAt). Either follow a world-space target, or set
 * yaw and pitch directly (degrees; positive yaw looks to the avatar's left,
 * positive pitch looks down, as in three-vrm). Applied by the core each frame
 * after the pose, rotating the eye bones or driving the look expressions.
 */
export class VRMLookAt {
  readonly type: 'bone' | 'expression';
  /**
   * The avatar's own measure of its gaze, per direction: `inputMaxValue`
   * is the yaw or pitch in degrees at which the eyes are fully turned, and
   * `outputScale` what they do then (degrees of eye rotation for 'bone',
   * an expression weight for 'expression').
   */
  readonly rangeMaps: Readonly<Record<'horizontalInner' | 'horizontalOuter' | 'verticalDown' | 'verticalUp', { inputMaxValue: number; outputScale: number }>>;
  readonly #world: World;
  readonly #avatar: number;
  readonly #state: CoreView;
  #enabled = true;

  /** @internal */
  constructor(world: World, avatar: number, type: 'bone' | 'expression', state: CoreView, rangeMaps: VRMLookAt['rangeMaps']) {
    this.rangeMaps = rangeMaps;
    this.#world = world;
    this.#avatar = avatar;
    this.type = type;
    this.#state = state;
  }

  /** Degrees. Used while there is no target; animations blend over it. */
  get yaw(): number {
    return this.#state.get()[LookAtState.Yaw]!;
  }
  set yaw(value: number) {
    this.#state.get()[LookAtState.Yaw] = value;
  }

  get pitch(): number {
    return this.#state.get()[LookAtState.Pitch]!;
  }
  set pitch(value: number) {
    this.#state.get()[LookAtState.Pitch] = value;
  }

  /** World-space point to look at every frame, or null to use yaw / pitch. */
  get target(): [number, number, number] | null {
    const s = this.#state.get();
    if (s[LookAtState.UseTarget] === 0) return null;
    return [s[LookAtState.Target]!, s[LookAtState.Target + 1]!, s[LookAtState.Target + 2]!];
  }
  set target(value: readonly [number, number, number] | null) {
    const s = this.#state.get();
    if (value) s.set(value, LookAtState.Target);
    s[LookAtState.UseTarget] = value ? 1 : 0;
  }

  /** The yaw applied by the last frame (from the target, animations, or `yaw`). */
  get appliedYaw(): number {
    return this.#state.get()[LookAtState.AppliedYaw]!;
  }

  get appliedPitch(): number {
    return this.#state.get()[LookAtState.AppliedPitch]!;
  }

  /** When false, the eyes (or look expressions) are left to the pose and expression weights. */
  get enabled(): boolean {
    return this.#enabled;
  }
  set enabled(value: boolean) {
    this.#enabled = value;
    this.#world.setLookAtEnabled(this.#avatar, value);
  }
}

/** Node constraints (VRMC_node_constraint), applied by the core after the pose and look-at. */
export class VRMConstraints {
  readonly count: number;
  readonly #world: World;
  readonly #avatar: number;
  readonly #weights: CoreView;
  #enabled = true;

  /** @internal */
  constructor(world: World, avatar: number, count: number, weights: CoreView) {
    this.#world = world;
    this.#avatar = avatar;
    this.count = count;
    this.#weights = weights;
  }

  /** Live weights, one per constraint in file (node) order. Writable. */
  get weights(): Float32Array {
    return this.#weights.get();
  }

  get enabled(): boolean {
    return this.#enabled;
  }
  set enabled(value: boolean) {
    this.#enabled = value;
    this.#world.setConstraintsEnabled(this.#avatar, value);
  }
}

/** Which meshes an avatar draws, by their VRM first-person annotations. */
export type VRMView = 'all' | 'firstPerson' | 'thirdPerson';

/** Where an accessory sits on the avatar it is attached to (see `VRM.attach`). */
export interface AttachOptions {
  /** The humanoid bone to follow, such as 'head' or 'rightHand'. */
  bone?: HumanBoneName;
  /** Or any node of the avatar, by index or name (for avatars without a humanoid, or non-humanoid bones). */
  node?: number | string;
  /** Offset from the bone in metres. Default none: the accessory's origin sits on the bone. */
  position?: readonly [number, number, number];
  /** Extra rotation of the accessory: a quaternion (x, y, z, w). Default none. */
  rotation?: readonly [number, number, number, number];
  /** Size relative to the avatar: one number, or one per axis. Default 1. */
  scale?: number | readonly [number, number, number];
  /**
   * The axes `position` and `rotation` are given in. 'avatar' (the default):
   * the avatar's own axes in its rest pose (x to its left, y up, z forward,
   * in metres), so `position: [0, 0.2, 0]` is 20 cm above the bone on every
   * model and the accessory stands upright as it was modelled. 'bone': the
   * bone node's local axes, which differ from model to model.
   */
  space?: 'avatar' | 'bone';
}

/** a x b for column-major affine 4x4 matrices. */
function multiplyAffine(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 3; r++) {
      out[c * 4 + r] = a[r]! * b[c * 4]! + a[4 + r]! * b[c * 4 + 1]! + a[8 + r]! * b[c * 4 + 2]! + (c === 3 ? a[12 + r]! : 0);
    }
  }
  out[15] = 1;
  return out;
}

/** The inverse of a column-major affine 4x4 matrix, or null when it has none. */
function invertAffine(m: readonly number[]): number[] | null {
  const [a, b, c, d, e, f, g, h, i] = [m[0]!, m[1]!, m[2]!, m[4]!, m[5]!, m[6]!, m[8]!, m[9]!, m[10]!];
  const det = a * (e * i - f * h) - d * (b * i - c * h) + g * (b * f - c * e);
  if (!(Math.abs(det) > 1e-20)) return null;
  const s = 1 / det;
  const r = [
    (e * i - f * h) * s, (c * h - b * i) * s, (b * f - c * e) * s,
    (f * g - d * i) * s, (a * i - c * g) * s, (c * d - a * f) * s,
    (d * h - e * g) * s, (b * g - a * h) * s, (a * e - b * d) * s,
  ];
  const [x, y, z] = [m[12]!, m[13]!, m[14]!];
  return [
    r[0]!, r[1]!, r[2]!, 0, r[3]!, r[4]!, r[5]!, 0, r[6]!, r[7]!, r[8]!, 0,
    -(r[0]! * x + r[3]! * y + r[6]! * z), -(r[1]! * x + r[4]! * y + r[7]! * z), -(r[2]! * x + r[5]! * y + r[8]! * z), 1,
  ];
}

/** A column-major 4x4 matrix from a translation, a quaternion and a scale. */
function composeMatrix(p: readonly number[], q: readonly number[], s: readonly number[]): number[] {
  const length = Math.hypot(q[0]!, q[1]!, q[2]!, q[3]!) || 1;
  const [x, y, z, w] = [q[0]! / length, q[1]! / length, q[2]! / length, q[3]! / length];
  const [sx, sy, sz] = [s[0]!, s[1]!, s[2]!];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    p[0]!, p[1]!, p[2]!, 1,
  ];
}
const VIEW: Record<VRMView, View> = { all: View.All, firstPerson: View.FirstPerson, thirdPerson: View.ThirdPerson };

export class VRM {
  readonly engine: Engine;
  /** VRM metadata, or null when the file is plain glTF. */
  readonly meta: VrmMeta | null;
  /**
   * '1' for VRM 1.0, '0' for VRM 0.x (as three-vrm's `meta.metaVersion`),
   * null for plain glTF. VRM 0.x models are converted on load: they face +Z
   * and pose, look-at and springs follow VRM 1.0 conventions, so there is
   * no `rotateVRM0` step. The file's own 0.x meta is `metaV0`.
   */
  readonly metaVersion: '0' | '1' | null;
  readonly metaV0: Vrm0Meta | null;
  readonly specVersion: string | null;
  readonly humanoid: VRMHumanoid | null;
  readonly expressions: VRMExpressions;
  readonly springs: VRMSpringBones;
  readonly materials: VRMMaterials;
  /** Eye gaze, or null when the model has no lookAt settings. */
  readonly lookAt: VRMLookAt | null;
  /** Motion layers: tracking, procedural motion and the like, laid over the pose and the animations. */
  readonly motion: VRMMotion;
  readonly constraints: VRMConstraints;
  readonly nodeNames: readonly string[];
  /** Load-time notes about skipped or approximated content. */
  readonly warnings: readonly string[];
  /** Lights in the file (glTF `KHR_lights_punctual`). Scenery turns them on; see `Scenery.lights`. */
  readonly fileLights: readonly ModelLight[];
  /** @internal Core avatar handle. */
  readonly handle: number;
  readonly #resources: Uploaded;
  readonly #nodeTrs: CoreView;
  readonly #actionView: CoreView;
  readonly #expressionHandles: Map<string, number>;
  readonly #actions: VRMAnimationAction[] = [];
  #view: VRMView = 'all';
  #castShadow = true;
  #visible = true;
  #receiveShadow = true;
  #disposed = false;
  #attachedTo: VRM | null = null;
  readonly #attachments = new Set<VRM>();
  /** The rest pose: each node's parent and local transform (10 floats) as loaded. */
  readonly #restParents: readonly number[];
  readonly #restTrs: ReadonlyArray<ArrayLike<number>>;

  private constructor(engine: Engine, model: ModelData, uploaded: Uploaded) {
    this.engine = engine;
    this.handle = uploaded.avatar;
    this.#resources = uploaded;
    this.meta = model.vrm?.meta ?? null;
    this.metaVersion = model.vrm?.metaVersion ?? null;
    this.metaV0 = model.vrm?.metaV0 ?? null;
    this.specVersion = model.vrm?.specVersion ?? null;
    this.nodeNames = model.nodes.map((n) => n.name);
    this.#restParents = model.nodes.map((n) => n.parent);
    this.#restTrs = model.nodes.map((n) => Array.from(n.trs));
    this.warnings = model.warnings;
    this.fileLights = model.lights;
    const { world } = engine;
    const memory = engine.core.memory;
    this.materials = new VRMMaterials(world, model.materials.map((m) => m.name), uploaded.materials);
    this.#nodeTrs = new CoreView(memory, () => world.nodeTrs(this.handle));
    this.humanoid = model.vrm
      ? new VRMHumanoid(model.vrm.humanBones, this.nodeNames, new CoreView(memory, () => world.pose(this.handle)))
      : null;
    this.expressions = new VRMExpressions(
      model.vrm?.expressions.map((e) => e.name) ?? [],
      new CoreView(memory, () => world.expressionWeights(this.handle)),
    );
    const springs = model.springBone?.springs ?? [];
    let start = 0;
    const ranges = springs.map((s): [number, number] => {
      // Every joint but the last is simulated; VRM 0.x chains simulate the
      // last one too (with a virtual tail).
      const simulated = s.joints.length - ((s.tailLength ?? 0) > 0 ? 0 : 1);
      const range: [number, number] = [start, simulated];
      start += simulated;
      return range;
    });
    this.springs = new VRMSpringBones(
      world,
      this.handle,
      springs.map((s) => s.name),
      ranges,
      new CoreView(memory, () => world.springParams(this.handle)),
    );
    const lookAt = model.vrm?.lookAt;
    this.lookAt =
      lookAt && uploaded.lookAt
        ? new VRMLookAt(world, this.handle, lookAt.type, new CoreView(memory, () => world.lookAtState(this.handle)), {
            horizontalInner: { ...lookAt.rangeMapHorizontalInner },
            horizontalOuter: { ...lookAt.rangeMapHorizontalOuter },
            verticalDown: { ...lookAt.rangeMapVerticalDown },
            verticalUp: { ...lookAt.rangeMapVerticalUp },
          })
        : null;
    this.constraints = new VRMConstraints(
      world,
      this.handle,
      uploaded.constraints,
      new CoreView(memory, () => world.constraintWeights(this.handle)),
    );
    this.#actionView = new CoreView(memory, () => world.actions(this.handle));
    const motionView = new CoreView(memory, () => world.motionOverlay(this.handle));
    this.motion = new VRMMotion({
      expressionNames: this.expressions.names,
      nodeNames: this.nodeNames,
      overlay: () => motionView.get(),
      nodeOverlay: (count) => world.nodeMotion(this.handle, count),
      finalPose: () => (this.humanoid ? world.finalPose(this.handle) : null),
      finalExpressions: () => world.finalExpressions(this.handle),
      schedule: (task) => engine.addFrameTask(task),
    });
    this.#expressionHandles = new Map(this.expressions.names.map((name, i) => [name, i + 1]));
  }

  /**
   * Which meshes to draw: 'firstPerson' hides what the model marks as
   * third-person only (and, for 'auto' meshes, the triangles skinned to the
   * head), for a camera at the avatar's eyes; 'thirdPerson' hides
   * first-person-only meshes; 'all' (the default) ignores the annotations.
   */
  get view(): VRMView {
    return this.#view;
  }
  set view(value: VRMView) {
    this.#view = value;
    this.engine.world.setView(this.handle, VIEW[value]);
  }

  /** Whether this avatar casts a shadow (see `engine.shadow`). Default true. */
  get castShadow(): boolean {
    return this.#castShadow;
  }
  set castShadow(value: boolean) {
    this.#castShadow = value;
    this.engine.world.setAvatarShadow(this.handle, value, this.#receiveShadow);
  }

  /** Hidden avatars are neither simulated for drawing nor drawn. Default true. */
  get visible(): boolean {
    return this.#visible;
  }
  set visible(value: boolean) {
    this.#visible = value;
    this.engine.world.setAvatarVisible(this.handle, value);
  }

  /** Whether shadows fall on this avatar. Default true. */
  get receiveShadow(): boolean {
    return this.#receiveShadow;
  }
  set receiveShadow(value: boolean) {
    this.#receiveShadow = value;
    this.engine.world.setAvatarShadow(this.handle, this.#castShadow, value);
  }

  /**
   * Attaches an accessory to this avatar: a hat on the head, glasses, a
   * sword in the hand, wings on the chest. The accessory is any model loaded
   * with `VRM.load` into the same engine (a plain .glb is fine); from now on
   * it follows the given bone through animation, look-at and spring bones,
   * placed by the offset in `options`. Its own spring bones, materials,
   * expressions and shadows keep working, and it can carry accessories of
   * its own.
   *
   *   const hat = await VRM.load('hat.glb', { engine });
   *   avatar.attach(hat, { bone: 'head', position: [0, 0.12, 0] });
   *
   * Attaching again moves it. An accessory hangs on one avatar at a time.
   */
  attach(accessory: VRM, options: AttachOptions): void {
    if (accessory.engine !== this.engine) throw new Error('VRM.js: the accessory was loaded into another engine');
    if (this.#disposed || accessory.#disposed) throw new Error('VRM.js: attach on a disposed model');
    let node: number;
    if (options.bone !== undefined) {
      const bone = this.humanoid?.getBoneNode(options.bone);
      if (bone === undefined) throw new Error(`VRM.js: this avatar has no "${options.bone}" bone`);
      node = bone;
    } else if (typeof options.node === 'string') {
      node = this.nodeNames.indexOf(options.node);
      if (node < 0) throw new Error(`VRM.js: no node named "${options.node}"`);
    } else if (options.node !== undefined) {
      node = options.node;
    } else {
      throw new Error('VRM.js: attach needs a bone or a node');
    }
    if (!Number.isInteger(node) || node < 0 || node >= this.nodeNames.length) throw new Error(`VRM.js: no node ${node}`);
    const scale = options.scale ?? 1;
    let matrix = composeMatrix(options.position ?? [0, 0, 0], options.rotation ?? [0, 0, 0, 1], typeof scale === 'number' ? [scale, scale, scale] : scale);
    if ((options.space ?? 'avatar') === 'avatar') {
      // In the rest pose the accessory should sit at the bone's place with
      // the avatar's axes: undo the bone's own rest orientation and scale.
      const rest = this.#restMatrix(node);
      const inverse = invertAffine(rest);
      if (inverse) {
        const atBone = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, rest[12]!, rest[13]!, rest[14]!, 1];
        matrix = multiplyAffine(inverse, multiplyAffine(atBone, matrix));
      }
    }
    try {
      this.engine.world.attachAvatar(accessory.handle, this.handle, node, matrix);
    } catch {
      throw new Error('VRM.js: cannot attach (an unknown node, or the avatar is itself attached to this accessory)');
    }
    const previous = accessory.#attachedTo;
    if (previous) previous.#attachments.delete(accessory);
    accessory.#attachedTo = this;
    this.#attachments.add(accessory);
    // Its springs settle in the new place instead of whipping across the scene.
    accessory.springs.reset();
  }

  /** A node's matrix in the avatar's space, in the rest pose. */
  #restMatrix(node: number): number[] {
    let matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    for (let n = node; n >= 0; n = this.#restParents[n]!) {
      const t = this.#restTrs[n]!;
      matrix = multiplyAffine(composeMatrix([t[0]!, t[1]!, t[2]!], [t[3]!, t[4]!, t[5]!, t[6]!], [t[7]!, t[8]!, t[9]!]), matrix);
    }
    return matrix;
  }

  /** Takes an accessory off. It stays in the world where it was; move it with `setTransform` or `dispose` it. */
  detach(accessory: VRM): void {
    if (accessory.#attachedTo !== this) return;
    if (!accessory.#disposed) this.engine.world.detachAvatar(accessory.handle);
    accessory.#attachedTo = null;
    this.#attachments.delete(accessory);
  }

  /** The accessories attached to this avatar. */
  get attachments(): readonly VRM[] {
    return [...this.#attachments];
  }

  /** The avatar this model is attached to, or null. */
  get attachedTo(): VRM | null {
    return this.#attachedTo;
  }

  /**
   * Plays an animation (see `VRMAnimation.load`) on this avatar. Actions blend
   * over the pose, expression weights and look-at the application sets, so
   * the humanoid and expression APIs keep working underneath.
   */
  play(animation: VRMAnimation, options: PlayOptions = {}): VRMAnimationAction {
    // Actions that finished fading out free their slots first.
    for (let i = this.#actions.length - 1; i >= 0; i--) {
      const action = this.#actions[i]!;
      if (action.finishedStopping) action.stop();
      if (!action.active) this.#actions.splice(i, 1);
    }
    const { world } = this.engine;
    const action = playOn(world, this.handle, animation, this.#expressionHandles, this.#actionView, options);
    this.#actionView.invalidate();
    this.#actions.push(action);
    return action;
  }

  /** Actions started with `play` that have not been stopped. */
  get actions(): readonly VRMAnimationAction[] {
    return this.#actions.filter((a) => a.active);
  }

  /** Loads a .vrm (or .glb) file into `options.engine`'s world. */
  static async load(source: VRMSource, options: VRMLoadOptions): Promise<VRM> {
    const { engine, signal } = options;
    const bytes = await readSource(source, signal);
    const model = await loadModelAsync(bytes, { resolve: fileResolver(source, options.files, options.baseUrl, signal) });
    signal?.throwIfAborted();
    // Lightmaps given by hand become textures of the model, as if the file had named them.
    for (const [name, image] of Object.entries(options.lightmaps ?? {})) {
      const targets = model.materials.filter((m) => m.name === name && m.shading === 'standard');
      if (targets.length === 0) {
        model.warnings.push(`lightmaps: no standard material named "${name}"`);
        continue;
      }
      const data = await readSource(image, signal);
      model.images.push({ bytes: data, mimeType: sniffImageType(data) || 'image/png' });
      model.textures.push({
        image: model.images.length - 1,
        sampler: { magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', mipmaps: true, addressU: 'clamp-to-edge', addressV: 'clamp-to-edge' },
      });
      for (const material of targets) {
        material.lightmapTexture = { texture: model.textures.length - 1, uvTransform: [1, 0, 0, 0, 1, 0], texCoord: 1, intensity: options.lightmapIntensity ?? 1 };
      }
    }
    const uploaded = await upload(engine.world, engine.backend, model, options.unlit === true, options.exactSamplers === true, signal, options.scenery === true);
    // Shaders compile while the load is still pending, not during the first frame.
    await engine.prepare();
    return new VRM(engine, model, uploaded);
  }

  /**
   * Local node transforms, 10 floats per node (translation, rotation xyzw,
   * scale), in file order. Writes take effect on the next frame; humanoid
   * bones are overwritten by the pose unless `humanoidEnabled` is false.
   */
  get nodeTransforms(): Float32Array {
    return this.#nodeTrs.get();
  }

  /** When false, the humanoid pose is not applied and bone nodes keep what `nodeTransforms` holds. */
  set humanoidEnabled(enabled: boolean) {
    this.engine.world.setHumanoidEnabled(this.handle, enabled);
  }

  /** Base weight of a mesh node's morph target; expressions add on top. `node` is an index or name. */
  setMorphWeight(node: number | string, target: number, weight: number): void {
    const index = typeof node === 'number' ? node : this.nodeNames.indexOf(node);
    if (index < 0) throw new Error(`VRM.js: no node named "${node}"`);
    this.engine.world.setMorphWeight(this.handle, index, target, weight);
  }

  /** Removes the avatar from the world and frees its GPU resources. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    // Accessories outlive the avatar (dispose them yourself); they stay where they were.
    this.#attachedTo?.detach(this);
    for (const accessory of this.#attachments) accessory.#attachedTo = null;
    this.#attachments.clear();
    this.motion.dispose();
    const { world } = this.engine;
    const r = this.#resources;
    world.destroyAvatar(r.avatar);
    for (const material of r.materials) world.removeMaterial(material);
    for (const sampler of r.samplers) world.removeSampler(sampler);
    const cache = textureCache(world);
    for (const key of r.textures) cache.release(key);
  }

  /** Places the avatar in the world with a column-major 4x4 matrix. (An attached accessory follows its bone instead.) */
  setTransform(matrix: ArrayLike<number>): void {
    if (matrix.length !== 16) throw new Error('VRM.js: setTransform needs 16 numbers');
    this.engine.world.setAvatarTransform(this.handle, matrix);
  }

  /**
   * A node's matrix in the model's own space, in the pose the file was
   * saved in (column-major 4x4). Multiply by the model's transform for
   * world space.
   */
  restNodeMatrix(node: number): number[] {
    let matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const chain: number[] = [];
    for (let n = node; n >= 0; n = this.#restParents[n]!) chain.push(n);
    for (const n of chain.reverse()) matrix = multiplyMatrices(matrix, trsMatrix(this.#restTrs[n]!));
    return matrix;
  }

  /** Moves the avatar, keeping it upright and unscaled. `yaw` is in radians about +Y. */
  setPosition(x: number, y: number, z: number, yaw = 0): void {
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    this.setTransform([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, x, y, z, 1]);
  }
}

/**
 * Image textures shared by every avatar in a world, keyed by image content
 * and colour space: loading the same model (or models sharing textures)
 * again uploads nothing new. Reference counted; the last release frees the
 * texture.
 */
class TextureCache {
  readonly #world: World;
  readonly #entries = new Map<string, { handle: number; refs: number }>();

  constructor(world: World) {
    this.#world = world;
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  /** The texture's handle with one more reference, or 0 when not cached. */
  acquire(key: string): number {
    const entry = this.#entries.get(key);
    if (!entry) return 0;
    entry.refs++;
    return entry.handle;
  }

  /** Caches a new texture holding one reference. */
  add(key: string, handle: number): void {
    this.#entries.set(key, { handle, refs: 1 });
  }

  release(key: string): void {
    const entry = this.#entries.get(key);
    if (!entry || --entry.refs > 0) return;
    this.#entries.delete(key);
    this.#world.removeTexture(entry.handle);
  }
}

const textureCaches = new WeakMap<World, TextureCache>();

function textureCache(world: World): TextureCache {
  let cache = textureCaches.get(world);
  if (!cache) textureCaches.set(world, (cache = new TextureCache(world)));
  return cache;
}

/** A content key for an image: two 32-bit hashes of its bytes, its length and type. */
function imageKey(image: { bytes: Uint8Array; mimeType: string }): string {
  const bytes = image.bytes;
  let a = 0x811c9dc5, b = 0x9e3779b9;
  const words = bytes.byteLength >>> 2;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < words; i++) {
    const w = view.getUint32(i * 4, true);
    a = Math.imul(a ^ w, 0x01000193);
    b = Math.imul(b ^ w, 0x85ebca6b) ^ (b >>> 13);
  }
  for (let i = words * 4; i < bytes.byteLength; i++) {
    a = Math.imul(a ^ bytes[i]!, 0x01000193);
    b = Math.imul(b ^ bytes[i]!, 0x85ebca6b) ^ (b >>> 13);
  }
  return `${image.mimeType}:${bytes.byteLength}:${(a >>> 0).toString(36)}:${(b >>> 0).toString(36)}`;
}

/** Column-major 4x4 from translation, rotation (xyzw) and scale. */
function trsMatrix(trs: ArrayLike<number>): number[] {
  const [x, y, z, w] = [trs[3]!, trs[4]!, trs[5]!, trs[6]!];
  const [sx, sy, sz] = [trs[7]!, trs[8]!, trs[9]!];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    trs[0]!, trs[1]!, trs[2]!, 1,
  ];
}

/** a x b, both column-major 4x4. */
export function multiplyMatrices(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r]! * b[c * 4]! + a[4 + r]! * b[c * 4 + 1]! + a[8 + r]! * b[c * 4 + 2]! + a[12 + r]! * b[c * 4 + 3]!;
    }
  }
  return out;
}

interface Uploaded {
  avatar: number;
  materials: number[];
  /** Texture cache keys this avatar holds a reference on. */
  textures: string[];
  samplers: number[];
  lookAt: boolean;
  constraints: number;
}

/** The texture slots of a material, in core slot order, with whether each holds colour (sRGB) data. */
function textureSlots(m: ModelMaterial, unlit: boolean): Array<[TextureSlot, TextureRef | null, boolean]> {
  const t = m.mtoon;
  const slots: Array<[TextureSlot, TextureRef | null, boolean]> = [[TextureSlot.Base, m.baseColorTexture, true]];
  if (unlit || m.shading === 'unlit') return slots;
  slots.push([TextureSlot.Normal, m.normalTexture, false], [TextureSlot.Emissive, m.emissiveTexture, true]);
  if (t) {
    // Colour spaces as three-vrm assigns them (it treats the shading shift
    // texture as colour data too).
    slots.push(
      [TextureSlot.Shade, t.shadeMultiplyTexture, true],
      [TextureSlot.ShadingShift, t.shadingShiftTexture, true],
      [TextureSlot.Rim, t.rimMultiplyTexture, true],
      [TextureSlot.Matcap, t.matcapTexture, true],
      [TextureSlot.OutlineWidth, t.outlineWidthMultiplyTexture, false],
      [TextureSlot.UvAnimationMask, t.uvAnimationMaskTexture, false],
    );
  } else {
    slots.push(
      [TextureSlot.MetallicRoughness, m.metallicRoughnessTexture, false],
      [TextureSlot.Occlusion, m.occlusionTexture, false],
      [TextureSlot.Lightmap, m.lightmapTexture, true],
    );
  }
  return slots;
}

const OUTLINE_MODE = { none: OutlineMode.None, worldCoordinates: OutlineMode.World, screenCoordinates: OutlineMode.Screen } as const;
const SHADING = { unlit: Shading.Unlit, mtoon: Shading.MToon, standard: Shading.Standard } as const;
const FIRST_PERSON: Record<FirstPersonType, FirstPerson> = {
  auto: FirstPerson.Auto,
  both: FirstPerson.Both,
  thirdPersonOnly: FirstPerson.ThirdOnly,
  firstPersonOnly: FirstPerson.FirstOnly,
};
const CONSTRAINT = { roll: ConstraintType.Roll, aim: ConstraintType.Aim, rotation: ConstraintType.Rotation } as const;

/** Creates the model's GPU resources and avatar in the world. */
async function upload(world: World, backend: GpuBackend, model: ModelData, unlit: boolean, exactSamplers: boolean, signal?: AbortSignal, scenery = false): Promise<Uploaded> {
  // Only images that some material samples are decoded (not thumbnails),
  // once per colour space they are sampled in, and only when no avatar in
  // this world has uploaded the same image already (see TextureCache).
  const cache = textureCache(world);
  const wanted = new Map<string, { image: number; srgb: boolean; mips: boolean; cacheKey: string }>();
  const contentKeys = new Map<number, string>();
  for (const material of model.materials) {
    for (const [, ref, srgb] of textureSlots(material, unlit)) {
      if (!ref) continue;
      const texture = model.textures[ref.texture]!;
      const image = texture.image;
      let content = contentKeys.get(image);
      if (content === undefined) contentKeys.set(image, (content = imageKey(model.images[image]!)));
      // With exactSamplers, an image skips its mip chain only when every
      // texture sampling it asks for none.
      const key = `${image}/${srgb}`;
      const mips = !exactSamplers || texture.sampler.mipmaps || wanted.get(key)?.mips === true;
      wanted.set(key, { image, srgb, mips, cacheKey: '' });
    }
  }
  for (const w of wanted.values()) w.cacheKey = `${contentKeys.get(w.image)}/${w.srgb}${w.mips ? '' : '/nomips'}`;
  const usedImages = new Set([...wanted.values()].filter((w) => !cache.has(w.cacheKey)).map((w) => w.image));
  const bitmaps = new Map<number, ImageBitmap>();
  await Promise.all(
    [...usedImages].map(async (index) => {
      const image = model.images[index]!;
      const options: ImageBitmapOptions = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
      if (image.mimeType === 'image/ktx2') {
        // Basis Universal: transcoded to plain RGBA.
        const decoded = await decodeKtx2(image.bytes);
        const pixels = new Uint8ClampedArray(decoded.pixels.buffer as ArrayBuffer, decoded.pixels.byteOffset, decoded.pixels.byteLength);
        bitmaps.set(index, await createImageBitmap(new ImageData(pixels, decoded.width, decoded.height), options));
        return;
      }
      const blob = new Blob([image.bytes as Uint8Array<ArrayBuffer>], { type: image.mimeType });
      bitmaps.set(index, await createImageBitmap(blob, options));
    }),
  ).catch((error: unknown) => {
    for (const bitmap of bitmaps.values()) bitmap.close();
    throw error;
  });
  if (signal?.aborted) {
    for (const bitmap of bitmaps.values()) bitmap.close();
    signal.throwIfAborted();
  }

  // Every texture gets a full mip chain (unless exactSamplers says not);
  // colour data is sRGB-encoded. The backend takes ownership of (and closes)
  // each registered bitmap, so an image sampled in both colour spaces gets a copy for its second texture.
  // (The cache is checked again: a concurrent load may have filled it.)
  const imageTextures = new Map<string, number>();
  const acquired: string[] = [];
  const registered = new Set<number>();
  for (const [key, { image, srgb, mips, cacheKey }] of wanted) {
    let handle = cache.acquire(cacheKey);
    if (handle === 0) {
      const decoded = bitmaps.get(image)!;
      const bitmap = registered.has(image) ? await createImageBitmap(decoded) : decoded;
      registered.add(image);
      const slot = backend.registerImage(bitmap);
      const format = srgb ? protocol.TextureFormat.Rgba8UnormSrgb : protocol.TextureFormat.Rgba8Unorm;
      handle = world.addImageTexture(slot, bitmap.width, bitmap.height, format, mips ? protocol.TextureFlags.GenerateMips : 0);
      cache.add(cacheKey, handle);
    }
    acquired.push(cacheKey);
    imageTextures.set(key, handle);
  }
  // Decoded images a concurrent load made redundant.
  for (const [image, bitmap] of bitmaps) if (!registered.has(image)) bitmap.close();

  const samplers = new Map<string, number>();
  const samplerFor = (s: ModelSampler): number => {
    const key = `${s.magFilter}/${s.minFilter}/${s.mipmapFilter}/${s.addressU}/${s.addressV}`;
    let handle = samplers.get(key);
    if (handle === undefined) {
      handle = world.addSampler(FILTER[s.magFilter], FILTER[s.minFilter], FILTER[s.mipmapFilter], ADDRESS[s.addressU], ADDRESS[s.addressV]);
      samplers.set(key, handle);
    }
    return handle;
  };
  const bind = (ref: TextureRef, srgb: boolean): TextureBinding => {
    const texture = model.textures[ref.texture]!;
    return { texture: imageTextures.get(`${texture.image}/${srgb}`)!, sampler: samplerFor(texture.sampler), uvTransform: ref.uvTransform, texCoord: ref.texCoord };
  };

  const materials = model.materials.map((m) => {
    const desc: MaterialDesc = {
      baseColor: m.baseColor,
      alphaMode: ALPHA[m.alphaMode],
      alphaCutoff: m.alphaCutoff,
      doubleSided: m.doubleSided,
      depthWrite: m.depthWrite,
      renderQueueOffset: m.renderQueueOffset,
      shading: unlit ? Shading.Unlit : SHADING[m.shading],
      emissive: m.emissive,
      emissiveStrength: m.emissiveStrength,
      normalScale: m.normalTexture?.scale ?? 1,
      metallic: m.metallic,
      roughness: m.roughness,
      occlusionStrength: m.occlusionTexture?.strength ?? 1,
      lightmapIntensity: m.lightmapTexture?.intensity ?? 1,
      ior: m.ior,
      ...(m.specular ? { specular: m.specular } : {}),
      ...(m.clearcoat ? { clearcoat: m.clearcoat } : {}),
      textures: {},
    };
    for (const [slot, ref, srgb] of textureSlots(m, unlit)) {
      if (!ref) continue;
      const binding = bind(ref, srgb);
      if (slot === TextureSlot.Base) {
        desc.baseColorTexture = binding.texture;
        desc.sampler = binding.sampler;
        desc.uvTransform = binding.uvTransform;
        desc.texCoord = binding.texCoord;
      } else {
        desc.textures![slot] = binding;
      }
    }
    const t = m.mtoon;
    if (t) {
      desc.mtoon = {
        shadeColor: t.shadeColor,
        shadingShift: t.shadingShift,
        shadingToony: t.shadingToony,
        shadingShiftTextureScale: t.shadingShiftTexture?.scale ?? 1,
        giEqualization: t.giEqualization,
        rimColor: t.rimColor,
        rimLightingMix: t.rimLightingMix,
        rimFresnelPower: t.rimFresnelPower,
        rimLift: t.rimLift,
        matcapColor: t.matcapColor,
        outlineMode: OUTLINE_MODE[t.outlineWidthMode],
        outlineWidth: t.outlineWidth,
        outlineColor: t.outlineColor,
        outlineLightingMix: t.outlineLightingMix,
        uvAnimation: t.uvAnimation,
      };
    }
    return world.addMaterial(desc);
  });

  const parents = new Int32Array(model.nodes.length);
  const trs = new Float32Array(model.nodes.length * 10);
  model.nodes.forEach((node, i) => {
    parents[i] = node.parent;
    trs.set(node.trs, i * 10);
  });
  const avatar = world.createAvatar(parents, trs);
  // Before its primitives: a static avatar's meshes are split into cells as they are added.
  if (scenery) world.setAvatarStatic(avatar, true);
  const skins = model.skins.map((skin) => world.addSkin(avatar, skin.joints, skin.inverseBind));
  // The humanoid comes first: 'auto' first-person primitives need its head.
  if (model.vrm) {
    const bones = new Int32Array(HUMAN_BONE_COUNT).fill(-1);
    for (const [name, node] of Object.entries(model.vrm.humanBones)) bones[boneIndex(name as HumanBoneName)] = node;
    world.setHumanoid(avatar, bones);
  }

  for (const prim of model.primitives) {
    world.addPrimitive(avatar, {
      node: prim.node,
      skin: prim.skin >= 0 ? skins[prim.skin]! : 0,
      material: prim.material >= 0 ? materials[prim.material]! : 0,
      positions: prim.positions,
      normals: prim.normals,
      uvs: prim.uvs,
      uvs1: prim.uvs1,
      colors: prim.colors,
      joints: prim.joints,
      weights: prim.weights,
      indices: prim.indices,
      morphTargetCount: prim.morphTargetCount,
      morphPositions: prim.morphPositions,
      morphNormals: prim.morphNormals,
      firstPerson: model.vrm ? FIRST_PERSON[model.vrm.firstPerson.get(prim.node) ?? 'auto'] : FirstPerson.Both,
    });
  }
  model.nodes.forEach((node, index) => {
    node.morphWeights?.forEach((weight, target) => world.setMorphWeight(avatar, index, target, weight));
  });

  let lookAt = false;
  if (model.vrm) {
    for (const e of model.vrm.expressions) {
      world.addExpression(avatar, {
        group: GROUP[e.group],
        isBinary: e.isBinary,
        overrideBlink: OVERRIDE[e.overrideBlink],
        overrideLookAt: OVERRIDE[e.overrideLookAt],
        overrideMouth: OVERRIDE[e.overrideMouth],
        morphBinds: e.morphBinds,
        colorBinds: e.colorBinds.map((b) => ({ material: materials[b.material]!, type: COLOR_TYPE[b.type], value: b.value })),
        uvBinds: e.textureTransformBinds.map((b) => ({ material: materials[b.material]!, scale: b.scale, offset: b.offset })),
      });
    }
  }
  if (model.vrm?.lookAt) {
    const l = model.vrm.lookAt;
    const names = model.vrm.expressions.map((e) => e.name);
    const handle = (name: string): number => names.indexOf(name) + 1;
    try {
      world.setLookAt(avatar, {
        type: l.type === 'expression' ? LookAtType.Expression : LookAtType.Bone,
        offsetFromHeadBone: l.offsetFromHeadBone,
        horizontalInner: l.rangeMapHorizontalInner,
        horizontalOuter: l.rangeMapHorizontalOuter,
        verticalDown: l.rangeMapVerticalDown,
        verticalUp: l.rangeMapVerticalUp,
        expressions: [handle('lookUp'), handle('lookDown'), handle('lookLeft'), handle('lookRight')],
      });
      lookAt = true;
    } catch {
      model.warnings.push('lookAt: the core rejected the settings; look-at is disabled');
    }
  }
  let constraints = 0;
  for (const c of model.constraints) {
    world.addConstraint(avatar, { type: CONSTRAINT[c.type], source: c.source, destination: c.destination, axis: c.axis, weight: c.weight });
    constraints++;
  }
  if (model.springBone) {
    const sb = model.springBone;
    const shapes = { sphere: ColliderShape.Sphere, capsule: ColliderShape.Capsule, plane: ColliderShape.Plane } as const;
    const colliders = sb.colliders.map((c) =>
      world.addSpringCollider(avatar, { node: c.node, shape: shapes[c.shape], offset: c.offset, radius: c.radius, tail: c.tail, inside: c.inside }),
    );
    for (const spring of sb.springs) {
      world.addSpring(avatar, {
        joints: spring.joints,
        colliders: spring.colliderGroups.flatMap((g) => sb.colliderGroups[g]!.colliders.map((c) => colliders[c]!)),
        center: spring.center,
        tailLength: spring.tailLength,
      });
    }
  }
  return { avatar, materials, textures: acquired, samplers: [...samplers.values()], lookAt, constraints };
}
