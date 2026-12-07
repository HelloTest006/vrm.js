import { HUMAN_BONE_COUNT, MOTION_BONE_FLOATS, MOTION_EXPRESSIONS, MOTION_EXPRESSION_FLOATS, MOTION_HIPS, MOTION_LOOK, NODE_MOTION_FLOATS } from '@vrmjs/core';
import { HUMAN_BONES, type HumanBoneName } from '@vrmjs/loader';

const BONE_INDEX = new Map<string, number>(HUMAN_BONES.map((name, i) => [name, i]));

function boneIndex(bone: HumanBoneName): number {
  const index = BONE_INDEX.get(bone);
  if (index === undefined) throw new Error(`VRM.js: unknown humanoid bone "${bone}"`);
  return index;
}

export interface MotionLayerOptions {
  /** A label for your own use (`vrm.motion.find(name)`). */
  name?: string;
  /** How much of the layer shows, 0-1. Default 1. */
  weight?: number;
  /**
   * 'replace' (the default): what the layer sets takes the place of what
   * is underneath, by its weight. 'add': it is added on top instead; a
   * rotation turns the bone further, about the bone's own axes as it then
   * stands (as three.js's additive animations do, so a nod stays a nod
   * whichever way the head is turned), an expression value or hips offset
   * is summed.
   */
  mode?: 'replace' | 'add';
  /**
   * Seconds the layer's values take to catch up with what was last set
   * (about two thirds of the way in that time). 0, the default, follows at
   * once. Use it for motion that arrives in steps, such as tracking data at
   * a lower rate than the picture: 0.05-0.1 hides the steps.
   */
  smoothing?: number;
  /**
   * How the values catch up over `smoothing`. 'ease' (the default): fast
   * at first, then slower, never quite done; it takes the edge off noisy
   * values. 'linear': at an even pace, arriving exactly `smoothing`
   * seconds after the value was set. With `smoothing` at the time between
   * updates, that plays stepped data (a tracker at 15 updates a second)
   * back as continuous motion, one update behind.
   */
  follow?: 'ease' | 'linear';
  /**
   * Seconds a bone, expression, hips position or gaze takes to come in
   * when the layer first sets it, and to go when it is cleared. 0, the
   * default: at once. With it, a hand that a tracker loses sight of eases
   * back to what is underneath instead of jumping.
   */
  blend?: number;
}

/** A value on a layer: what was set, where the layer is now, and how present it is. */
interface Item<T> {
  target: T;
  now: T;
  /** Seconds left to reach the target ('linear' following). */
  left: number;
  /** False once cleared: it fades out and is then dropped. */
  set: boolean;
  /** 0-1: rises over `blend` once set, falls once cleared. */
  presence: number;
}

/**
 * One source of motion on an avatar: it holds rotations for some bones,
 * values for some expressions, perhaps a gaze, and lays them over whatever
 * is underneath (the pose set by hand, animations, the layers before it).
 * What a layer has not set, it leaves alone.
 *
 *   const face = vrm.motion.layer({ name: 'face', smoothing: 0.06 });
 *   face.setEuler('head', pitch, yaw, roll);
 *   face.setExpression('aa', mouthOpen);
 *   face.fadeTo(0, 0.4);     // let go: what is underneath shows again
 *
 * Values stay until set again or cleared, so a layer can be fed at any
 * rate.
 */
export class MotionLayer {
  name: string;
  readonly mode: 'replace' | 'add';
  smoothing: number;
  follow: 'ease' | 'linear';
  blend: number;
  #weight: number;
  #fade: { target: number; rate: number; remove: boolean } | null = null;
  #removed = false;
  readonly #owner: VRMMotion;
  readonly #expressionIndex: ReadonlyMap<string, number>;
  readonly #expressionNames: readonly string[];
  readonly #nodeNames: readonly string[];
  /** Rotations of nodes outside the humanoid, by node index. */
  readonly #nodes = new Map<number, Item<Float32Array>>();
  /** Per bone: whether it is set, what was set, where the layer is now, the time left to get there, how present it is. */
  readonly #boneSet = new Uint8Array(HUMAN_BONE_COUNT);
  readonly #boneTarget = new Float32Array(HUMAN_BONE_COUNT * 4);
  readonly #boneNow = new Float32Array(HUMAN_BONE_COUNT * 4);
  readonly #boneLeft = new Float32Array(HUMAN_BONE_COUNT);
  readonly #bonePresence = new Float32Array(HUMAN_BONE_COUNT);
  /** By expression index. */
  readonly #expressions = new Map<number, Item<number>>();
  #hips: Item<[number, number, number]> | null = null;
  #look: Item<[number, number]> | null = null;

  /** @internal */
  constructor(owner: VRMMotion, expressionNames: readonly string[], expressionIndex: ReadonlyMap<string, number>, nodeNames: readonly string[], options: MotionLayerOptions) {
    this.#owner = owner;
    this.#nodeNames = nodeNames;
    this.#expressionNames = expressionNames;
    this.#expressionIndex = expressionIndex;
    this.name = options.name ?? '';
    this.mode = options.mode ?? 'replace';
    this.smoothing = options.smoothing ?? 0;
    this.follow = options.follow ?? 'ease';
    this.blend = options.blend ?? 0;
    this.#weight = options.weight ?? 1;
  }

  /** How much of the layer shows, 0-1. Setting it cancels a fade. */
  get weight(): number {
    return this.#weight;
  }
  set weight(value: number) {
    this.#weight = value;
    this.#fade = null;
  }

  /** Whether the layer has been taken off the avatar (`remove`). What is set on it then does nothing. */
  get removed(): boolean {
    return this.#removed;
  }

  /** Moves the weight to `weight` over `seconds`, at an even pace. */
  fadeTo(weight: number, seconds: number): this {
    if (seconds > 0 && weight !== this.#weight) this.#fade = { target: weight, rate: Math.abs(weight - this.#weight) / seconds, remove: false };
    else this.weight = weight;
    return this;
  }

  /** Where the layer comes among the others: 0 is the bottom. */
  get index(): number {
    return this.#owner.layers.indexOf(this);
  }

  /** Moves the layer among the others: 0 for the bottom, `Infinity` for the top. */
  moveTo(index: number): this {
    this.#owner.move(this, index);
    return this;
  }

  // --- Bones ------------------------------------------------------------------

  /** Sets a bone's rotation, as a quaternion in normalized space (as `humanoid.setRotation`). */
  setRotation(bone: HumanBoneName, x: number, y: number, z: number, w: number): void {
    const b = boneIndex(bone);
    const length = Math.hypot(x, y, z, w);
    if (!(length > 0) || !Number.isFinite(length)) return;
    const o = b * 4;
    const target = this.#boneTarget;
    target[o] = x / length;
    target[o + 1] = y / length;
    target[o + 2] = z / length;
    target[o + 3] = w / length;
    // A bone the layer did not have starts where it was set, not at rest; one on its way out carries on from where it is.
    if (!(this.#bonePresence[b]! > 0)) this.#boneNow.set(target.subarray(o, o + 4), o);
    if (!(this.blend > 0)) this.#bonePresence[b] = 1;
    this.#boneSet[b] = 1;
    this.#boneLeft[b] = this.smoothing;
  }

  /** Sets a bone's rotation from Euler angles in radians, applied X then Y then Z (as `humanoid.setEuler`). */
  setEuler(bone: HumanBoneName, x: number, y: number, z: number): void {
    const c1 = Math.cos(x / 2);
    const c2 = Math.cos(y / 2);
    const c3 = Math.cos(z / 2);
    const s1 = Math.sin(x / 2);
    const s2 = Math.sin(y / 2);
    const s3 = Math.sin(z / 2);
    this.setRotation(bone, s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3);
  }

  /** The rotation last set for a bone (not where smoothing has it now), or null when the layer does not hold the bone. */
  getRotation(bone: HumanBoneName, out: number[] = [0, 0, 0, 1]): number[] | null {
    const b = boneIndex(bone);
    if (!this.#boneSet[b]) return null;
    for (let i = 0; i < 4; i++) out[i] = this.#boneTarget[b * 4 + i]!;
    return out;
  }

  /** The bones the layer holds. */
  get bones(): HumanBoneName[] {
    return HUMAN_BONES.filter((_, b) => this.#boneSet[b] === 1);
  }

  /** Lets go of a bone (or of all of them): the layer no longer affects it (after `blend` seconds, when that is set). */
  clearRotation(bone?: HumanBoneName): void {
    const from = bone === undefined ? 0 : boneIndex(bone);
    const to = bone === undefined ? HUMAN_BONE_COUNT : from + 1;
    for (let b = from; b < to; b++) {
      this.#boneSet[b] = 0;
      if (!(this.blend > 0)) this.#bonePresence[b] = 0;
    }
  }

  // --- Other nodes ------------------------------------------------------------

  #node(node: number | string): number {
    const index = typeof node === 'number' ? node : this.#nodeNames.indexOf(node);
    if (!Number.isInteger(index) || index < 0 || index >= this.#nodeNames.length) throw new Error(`VRM.js: unknown node ${JSON.stringify(node)}`);
    return index;
  }

  /**
   * Sets the rotation of any node, by its index or its name (see
   * `vrm.nodeNames`): for what the humanoid does not cover, such as a tail
   * or ears. A quaternion in the node's own local space, as in
   * `vrm.nodeTransforms`, whose values are left as they are. Spring bones
   * move after the layers and keep the last word on their own joints.
   */
  setNodeRotation(node: number | string, x: number, y: number, z: number, w: number): void {
    const index = this.#node(node);
    const length = Math.hypot(x, y, z, w);
    if (!(length > 0) || !Number.isFinite(length)) return;
    let item = this.#nodes.get(index);
    if (!item) {
      item = { target: new Float32Array(4), now: new Float32Array([x / length, y / length, z / length, w / length]), left: 0, set: true, presence: this.blend > 0 ? 0 : 1 };
      this.#nodes.set(index, item);
    }
    item.target.set([x / length, y / length, z / length, w / length]);
    item.left = this.smoothing;
    item.set = true;
    if (!(this.blend > 0)) item.presence = 1;
  }

  /** The rotation last set for a node, or null when the layer does not hold it. */
  getNodeRotation(node: number | string): number[] | null {
    const item = this.#nodes.get(this.#node(node));
    return item?.set ? Array.from(item.target) : null;
  }

  /** The indices of the nodes the layer holds (apart from humanoid bones set as such). */
  get nodes(): number[] {
    return [...this.#nodes].filter(([, item]) => item.set).map(([index]) => index);
  }

  /** Lets go of a node (or of all of them). */
  clearNodeRotation(node?: number | string): void {
    const only = node === undefined ? -1 : this.#node(node);
    for (const [index, item] of this.#nodes) {
      if (only >= 0 && only !== index) continue;
      if (!this.#drop(item)) this.#nodes.delete(index);
    }
  }

  // --- Hips, expressions, gaze ----------------------------------------------------

  /**
   * Sets the hips position in avatar space (as `humanoid.setHipsPosition`);
   * in an 'add' layer, an offset from wherever the hips are.
   */
  setHipsPosition(x: number, y: number, z: number): void {
    if (!Number.isFinite(x + y + z)) return;
    this.#hips = this.#put(this.#hips, [x, y, z]);
  }

  getHipsPosition(): [number, number, number] | null {
    return this.#hips?.set ? [...this.#hips.target] : null;
  }

  clearHipsPosition(): void {
    this.#hips = this.#drop(this.#hips);
  }

  /** Sets an expression's value (usually 0-1). Names the avatar does not have are ignored. */
  setExpression(name: string, value: number): void {
    const index = this.#expressionIndex.get(name);
    if (index === undefined || !Number.isFinite(value)) return;
    this.#expressions.set(index, this.#put(this.#expressions.get(index) ?? null, value));
  }

  /** The value last set for an expression, or null when the layer does not hold it. */
  getExpression(name: string): number | null {
    const index = this.#expressionIndex.get(name);
    const item = index === undefined ? undefined : this.#expressions.get(index);
    return item?.set ? item.target : null;
  }

  /** The names of the expressions the layer holds. */
  get expressions(): string[] {
    const names: string[] = [];
    for (const [index, item] of this.#expressions) if (item.set) names.push(this.#expressionNames[index]!);
    return names;
  }

  /** Lets go of an expression (or of all of them). */
  clearExpression(name?: string): void {
    for (const [index, item] of this.#expressions) {
      if (name !== undefined && this.#expressionIndex.get(name) !== index) continue;
      if (!this.#drop(item)) this.#expressions.delete(index);
    }
  }

  /**
   * Sets where the eyes look, as yaw and pitch in degrees (as
   * `vrm.lookAt.yaw` and `pitch`). It wins over a look-at target by the
   * layer's weight. In an 'add' layer, degrees added to wherever the eyes
   * look: a glance aside on top of following the camera.
   */
  setLookAt(yaw: number, pitch: number): void {
    if (!Number.isFinite(yaw + pitch)) return;
    this.#look = this.#put(this.#look, [yaw, pitch]);
  }

  getLookAt(): [number, number] | null {
    return this.#look?.set ? [...this.#look.target] : null;
  }

  clearLookAt(): void {
    this.#look = this.#drop(this.#look);
  }

  /** Lets go of everything; the layer stays, empty. */
  clear(): void {
    this.clearRotation();
    this.clearNodeRotation();
    this.clearExpression();
    this.clearHipsPosition();
    this.clearLookAt();
  }

  /**
   * Takes the layer off the avatar: at once, or after fading it out over
   * `seconds`.
   */
  remove(seconds = 0): void {
    if (this.#removed) return;
    if (seconds > 0 && this.#weight > 0) {
      this.#fade = { target: 0, rate: this.#weight / seconds, remove: true };
      return;
    }
    this.#removed = true;
    this.#owner.remove(this);
  }

  /** Sets a value: a new one starts where it is set, an old one keeps where it is and heads for the new target. */
  #put<T>(item: Item<T> | null, target: T): Item<T> {
    if (!item) return { target, now: (Array.isArray(target) ? [...target] : target) as T, left: this.smoothing, set: true, presence: this.blend > 0 ? 0 : 1 };
    item.target = target;
    item.left = this.smoothing;
    item.set = true;
    if (!(this.blend > 0)) item.presence = 1;
    return item;
  }

  /** Clears a value: gone at once (null), or marked to fade out. */
  #drop<T>(item: Item<T> | null): Item<T> | null {
    if (!item || !(this.blend > 0)) return null;
    item.set = false;
    return item;
  }

  /** @internal Advances the fade, the smoothing and the blending by `dt` seconds. */
  step(dt: number): void {
    const fade = this.#fade;
    if (fade) {
      const step = fade.rate * dt;
      const difference = fade.target - this.#weight;
      if (Math.abs(difference) <= step) {
        this.#weight = fade.target;
        this.#fade = null;
        if (fade.remove) {
          this.remove();
          return;
        }
      } else {
        this.#weight += Math.sign(difference) * step;
      }
    }
    // How far a value moves towards what was set, this frame. Easing: a share of the way that depends
    // on the time alone. Linear: the share of the time it has left, so that it arrives when that is up.
    const linear = this.follow === 'linear';
    const ease = this.smoothing > 0 ? 1 - Math.exp(-dt / this.smoothing) : 1;
    const share = (left: number): number => (linear ? (left > dt ? dt / left : 1) : ease);
    // How present a value is: up while set, down once cleared, over `blend` seconds.
    const pace = this.blend > 0 ? dt / this.blend : 1;
    const present = (presence: number, set: boolean | number): number => (set ? Math.min(1, presence + pace) : Math.max(0, presence - pace));

    const now = this.#boneNow;
    const target = this.#boneTarget;
    const boneLeft = this.#boneLeft;
    const presence = this.#bonePresence;
    for (let b = 0; b < HUMAN_BONE_COUNT; b++) {
      if (!this.#boneSet[b] && !(presence[b]! > 0)) continue;
      presence[b] = present(presence[b]!, this.#boneSet[b]!);
      mixRotation(now, b * 4, target, b * 4, share(boneLeft[b]!));
      boneLeft[b] = Math.max(0, boneLeft[b]! - dt);
    }
    for (const [index, item] of this.#expressions) {
      item.presence = present(item.presence, item.set);
      if (!item.set && item.presence === 0) {
        this.#expressions.delete(index);
        continue;
      }
      item.now += (item.target - item.now) * share(item.left);
      item.left = Math.max(0, item.left - dt);
    }
    for (const [index, item] of this.#nodes) {
      item.presence = present(item.presence, item.set);
      if (!item.set && item.presence === 0) {
        this.#nodes.delete(index);
        continue;
      }
      mixRotation(item.now, 0, item.target, 0, share(item.left));
      item.left = Math.max(0, item.left - dt);
    }
    for (const item of [this.#hips, this.#look]) {
      if (!item) continue;
      item.presence = present(item.presence, item.set);
      const k = share(item.left);
      for (let i = 0; i < item.now.length; i++) item.now[i]! += (item.target[i]! - item.now[i]!) * k;
      item.left = Math.max(0, item.left - dt);
    }
    if (this.#hips && !this.#hips.set && this.#hips.presence === 0) this.#hips = null;
    if (this.#look && !this.#look.set && this.#look.presence === 0) this.#look = null;
  }

  /** @internal Lays the layer over what `overlay` holds so far (see `World.motionOverlay` for its layout). */
  compose(overlay: Float32Array): void {
    const layerWeight = Math.min(Math.max(this.#weight, 0), 1);
    if (!(layerWeight > 0)) return;
    const now = this.#boneNow;
    const add = this.mode === 'add';
    const presence = this.#bonePresence;
    for (let b = 0; b < HUMAN_BONE_COUNT; b++) {
      const weight = layerWeight * presence[b]!;
      if (!(weight > 0)) continue;
      const o = b * MOTION_BONE_FLOATS;
      if (add) {
        // A part of the turn, by the weight, after what is added already.
        SCRATCH.set(IDENTITY);
        mixRotation(SCRATCH, 0, now, b * 4, weight);
        multiplyInto(overlay, o + 5, SCRATCH);
      } else {
        // Laying b over a at weights wb over wa is one rotation at the
        // combined weight: 1 - (1 - wa)(1 - wb), leaning towards b by wb's share.
        const combined = 1 - (1 - overlay[o + 4]!) * (1 - weight);
        mixRotation(overlay, o, now, b * 4, weight / combined);
        overlay[o + 4] = combined;
      }
    }
    for (const [index, item] of this.#expressions) {
      const weight = layerWeight * item.presence;
      const o = MOTION_EXPRESSIONS + index * MOTION_EXPRESSION_FLOATS;
      if (!(weight > 0) || o + 2 >= overlay.length) continue;
      if (add) {
        overlay[o + 2]! += item.now * weight;
      } else {
        const combined = 1 - (1 - overlay[o + 1]!) * (1 - weight);
        overlay[o]! += (item.now - overlay[o]!) * (weight / combined);
        overlay[o + 1] = combined;
      }
    }
    const hips = this.#hips;
    const hipsWeight = hips ? layerWeight * hips.presence : 0;
    if (hips && hipsWeight > 0) {
      const o = MOTION_HIPS;
      if (add) {
        for (let i = 0; i < 3; i++) overlay[o + 4 + i]! += hips.now[i]! * hipsWeight;
      } else {
        const combined = 1 - (1 - overlay[o + 3]!) * (1 - hipsWeight);
        for (let i = 0; i < 3; i++) overlay[o + i]! += (hips.now[i]! - overlay[o + i]!) * (hipsWeight / combined);
        overlay[o + 3] = combined;
      }
    }
    const look = this.#look;
    const lookWeight = look ? layerWeight * look.presence : 0;
    if (look && lookWeight > 0) {
      const o = MOTION_LOOK;
      if (add) {
        for (let i = 0; i < 2; i++) overlay[o + 3 + i]! += look.now[i]! * lookWeight;
      } else {
        const combined = 1 - (1 - overlay[o + 2]!) * (1 - lookWeight);
        for (let i = 0; i < 2; i++) overlay[o + i]! += (look.now[i]! - overlay[o + i]!) * (lookWeight / combined);
        overlay[o + 2] = combined;
      }
    }
  }

  /**
   * @internal The same for the layer's nodes: `entry(node)` gives where the
   * node's entry starts in `entries` (laid out as `World.nodeMotion`).
   */
  composeNodes(entry: (node: number) => number, entries: () => Float32Array): void {
    const layerWeight = Math.min(Math.max(this.#weight, 0), 1);
    if (!(layerWeight > 0)) return;
    for (const [index, item] of this.#nodes) {
      const weight = layerWeight * item.presence;
      if (!(weight > 0)) continue;
      const o = entry(index);
      const out = entries();
      if (this.mode === 'add') {
        SCRATCH.set(IDENTITY);
        mixRotation(SCRATCH, 0, item.now, 0, weight);
        multiplyInto(out, o + 6, SCRATCH);
      } else {
        const combined = 1 - (1 - out[o + 5]!) * (1 - weight);
        mixRotation(out, o + 1, item.now, 0, weight / combined);
        out[o + 5] = combined;
      }
    }
  }

  /** @internal Whether the layer holds nodes outside the humanoid. */
  get hasNodes(): boolean {
    return this.#nodes.size > 0;
  }
}

const IDENTITY = [0, 0, 0, 1];
const SCRATCH = new Float32Array(4);

/** Turns the quaternion at `a[ao]` towards the one at `b[bo]` by `t` (the short way round), in place. */
function mixRotation(a: Float32Array, ao: number, b: Float32Array, bo: number, t: number): void {
  let bx = b[bo]!;
  let by = b[bo + 1]!;
  let bz = b[bo + 2]!;
  let bw = b[bo + 3]!;
  const ax = a[ao]!;
  const ay = a[ao + 1]!;
  const az = a[ao + 2]!;
  const aw = a[ao + 3]!;
  let cos = ax * bx + ay * by + az * bz + aw * bw;
  if (cos < 0) {
    cos = -cos;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  let ka = 1 - t;
  let kb = t;
  if (cos < 0.9995) {
    // Far apart: along the arc (slerp); close together a straight mix is the same.
    const angle = Math.acos(cos);
    const sin = Math.sin(angle);
    ka = Math.sin((1 - t) * angle) / sin;
    kb = Math.sin(t * angle) / sin;
  }
  const x = ax * ka + bx * kb;
  const y = ay * ka + by * kb;
  const z = az * ka + bz * kb;
  const w = aw * ka + bw * kb;
  const length = Math.hypot(x, y, z, w) || 1;
  a[ao] = x / length;
  a[ao + 1] = y / length;
  a[ao + 2] = z / length;
  a[ao + 3] = w / length;
}

/** `out[o..] = out[o..] * q`: turns what is there further by `q`, about its own axes. */
function multiplyInto(out: Float32Array, o: number, q: Float32Array): void {
  const [ax, ay, az, aw] = [out[o]!, out[o + 1]!, out[o + 2]!, out[o + 3]!];
  const [bx, by, bz, bw] = [q[0]!, q[1]!, q[2]!, q[3]!];
  out[o] = aw * bx + ax * bw + ay * bz - az * by;
  out[o + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[o + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** @internal What `VRMMotion` needs of an avatar. */
export interface MotionSource {
  expressionNames: readonly string[];
  nodeNames: readonly string[];
  /** The core's overlay for humanoid bones, hips, gaze and expressions. */
  overlay: () => Float32Array;
  /** The core's overlay for other nodes, with room for `count` entries. */
  nodeOverlay: (count: number) => Float32Array;
  /** What the last frame applied; null without a humanoid. */
  finalPose: () => Float32Array | null;
  finalExpressions: () => Float32Array;
  /** Runs `task` every frame before the core's; returns a function that stops it. */
  schedule: (task: (dt: number) => void) => () => void;
}

/**
 * An avatar's motion layers (`vrm.motion`): motion from several sources
 * laid over each other instead of overwriting each other.
 *
 * From the bottom up, an avatar's pose is: what was set by hand
 * (`vrm.humanoid`, `vrm.expressions`, `vrm.lookAt`), then the animations
 * playing (`vrm.play`), then these layers in the order they were added.
 * Each covers only what it sets, by its weight, so a face-tracking layer
 * can drive the head and the mouth while an animation keeps the body, and
 * fading the layer out gives the head back to the animation.
 *
 *   const tracking = vrm.motion.layer({ name: 'tracking', smoothing: 0.06 });
 *   const sway = vrm.motion.layer({ mode: 'add' });      // on top of everything
 *   engine.onFrame = () => sway.setEuler('spine', 0, Math.sin(performance.now() / 900) * 0.05, 0);
 *
 * Added rotations ('add' layers) are applied after all the replacing ones,
 * whatever the order, as three.js's additive actions are.
 */
export class VRMMotion {
  readonly #layers: MotionLayer[] = [];
  readonly #overlay: () => Float32Array;
  readonly #source: MotionSource;
  /** Node entries being put together for the frame, their slots by node, and how many the core holds. */
  #entries = new Float32Array(8 * NODE_MOTION_FLOATS);
  readonly #slots = new Map<number, number>();
  #coreEntries = 0;
  readonly #schedule: (task: (dt: number) => void) => () => void;
  readonly #expressionIndex: ReadonlyMap<string, number>;
  readonly #expressionNames: readonly string[];
  #unschedule: (() => void) | null = null;

  /** @internal */
  constructor(source: MotionSource) {
    this.#source = source;
    this.#expressionNames = source.expressionNames;
    this.#expressionIndex = new Map(source.expressionNames.map((name, i) => [name, i]));
    this.#overlay = source.overlay;
    this.#schedule = source.schedule;
  }

  /**
   * A humanoid bone's rotation as the last frame drew it: the pose set by
   * hand with the animations and the layers over it, in normalized space.
   * (`vrm.humanoid.getRotation` gives only what was set by hand.)
   */
  getRotation(bone: HumanBoneName, out: number[] = [0, 0, 0, 1]): number[] {
    const pose = this.#source.finalPose();
    const o = boneIndex(bone) * 4;
    for (let i = 0; i < 4; i++) out[i] = pose ? pose[o + i]! : i === 3 ? 1 : 0;
    return out;
  }

  /** The hips position as the last frame drew it, in avatar space. */
  getHipsPosition(out: number[] = [0, 0, 0]): number[] {
    const pose = this.#source.finalPose();
    for (let i = 0; i < 3; i++) out[i] = pose ? pose[HUMAN_BONE_COUNT * 4 + i]! : 0;
    return out;
  }

  /**
   * An expression's value as the last frame drew it, after animations,
   * look-at and the layers (0 for a name the avatar does not have). The
   * gaze is `vrm.lookAt.appliedYaw` and `appliedPitch`.
   */
  getExpression(name: string): number {
    const index = this.#expressionIndex.get(name);
    return index === undefined ? 0 : (this.#source.finalExpressions()[index] ?? 0);
  }

  /** The layers, bottom first. */
  get layers(): readonly MotionLayer[] {
    return this.#layers;
  }

  /** Adds a layer on top of the others (`layer.moveTo` puts it elsewhere). */
  layer(options: MotionLayerOptions = {}): MotionLayer {
    const layer = new MotionLayer(this, this.#expressionNames, this.#expressionIndex, this.#source.nodeNames, options);
    this.#layers.push(layer);
    this.#unschedule ??= this.#schedule((dt) => this.#update(dt));
    return layer;
  }

  /** The first layer with this name. */
  find(name: string): MotionLayer | undefined {
    return this.#layers.find((layer) => layer.name === name);
  }

  /** @internal Use `layer.moveTo()`. */
  move(layer: MotionLayer, index: number): void {
    const from = this.#layers.indexOf(layer);
    if (from < 0 || Number.isNaN(index)) return;
    this.#layers.splice(from, 1);
    this.#layers.splice(Math.min(Math.max(Math.trunc(Math.min(index, this.#layers.length)), 0), this.#layers.length), 0, layer);
  }

  /** Takes every layer off. */
  clear(): void {
    for (const layer of [...this.#layers]) layer.remove();
  }

  /** @internal Use `layer.remove()`. */
  remove(layer: MotionLayer): void {
    const index = this.#layers.indexOf(layer);
    if (index < 0) return;
    this.#layers.splice(index, 1);
    if (this.#layers.length === 0) {
      // Nothing left to lay over the avatar: clear what the last frame left, and stop.
      this.#reset(this.#overlay());
      if (this.#coreEntries > 0) this.#source.nodeOverlay((this.#coreEntries = 0));
      this.#unschedule?.();
      this.#unschedule = null;
    }
  }

  /** @internal Called when the avatar is disposed. */
  dispose(): void {
    this.#layers.length = 0;
    this.#unschedule?.();
    this.#unschedule = null;
  }

  #reset(overlay: Float32Array): void {
    overlay.fill(0);
    for (let b = 0; b < HUMAN_BONE_COUNT; b++) {
      overlay[b * MOTION_BONE_FLOATS + 3] = 1;
      overlay[b * MOTION_BONE_FLOATS + 8] = 1;
    }
  }

  #update(dt: number): void {
    const overlay = this.#overlay();
    this.#reset(overlay);
    // By index: a layer that finishes fading out takes itself off the list as it steps.
    const layers = this.#layers;
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i]!;
      layer.step(dt);
      if (layer.removed) i--;
      else layer.compose(overlay);
    }
    this.#updateNodes();
  }

  /** Puts the layers' node rotations together, one entry per node, and hands them to the core. */
  #updateNodes(): void {
    const slots = this.#slots;
    slots.clear();
    const entry = (node: number): number => {
      let slot = slots.get(node);
      if (slot === undefined) {
        slot = slots.size;
        slots.set(node, slot);
        if ((slot + 1) * NODE_MOTION_FLOATS > this.#entries.length) {
          const grown = new Float32Array(this.#entries.length * 2);
          grown.set(this.#entries);
          this.#entries = grown;
        }
        const o = slot * NODE_MOTION_FLOATS;
        this.#entries.fill(0, o, o + NODE_MOTION_FLOATS);
        this.#entries[o] = node;
        this.#entries[o + 4] = 1;
        this.#entries[o + 9] = 1;
      }
      return slot * NODE_MOTION_FLOATS;
    };
    const entries = (): Float32Array => this.#entries;
    for (const layer of this.#layers) if (layer.hasNodes) layer.composeNodes(entry, entries);
    if (slots.size === 0 && this.#coreEntries === 0) return;
    this.#coreEntries = slots.size;
    this.#source.nodeOverlay(slots.size).set(this.#entries.subarray(0, slots.size * NODE_MOTION_FLOATS));
  }
}
