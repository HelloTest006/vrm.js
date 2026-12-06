import { HUMAN_BONE_COUNT, MOTION_BONE_FLOATS, MOTION_EXPRESSIONS, MOTION_EXPRESSION_FLOATS, MOTION_HIPS, MOTION_LOOK } from '@vrmjs/core';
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
   * rotation turns the bone further (about the avatar's axes), an
   * expression value or hips offset is added.
   */
  mode?: 'replace' | 'add';
  /**
   * Seconds the layer's values take to catch up with what was last set
   * (about two thirds of the way in that time). 0, the default, follows at
   * once. Use it for motion that arrives in steps, such as tracking data at
   * a lower rate than the picture: 0.05-0.1 hides the steps.
   */
  smoothing?: number;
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
  #weight: number;
  #fade: { target: number; rate: number } | null = null;
  #removed = false;
  readonly #owner: VRMMotion;
  readonly #expressionIndex: ReadonlyMap<string, number>;
  /** Per bone: whether it is set, what was set, and where the layer is now (which lags by `smoothing`). */
  readonly #boneSet = new Uint8Array(HUMAN_BONE_COUNT);
  readonly #boneTarget = new Float32Array(HUMAN_BONE_COUNT * 4);
  readonly #boneNow = new Float32Array(HUMAN_BONE_COUNT * 4);
  /** Expression index to [what was set, where the layer is now]. */
  readonly #expressions = new Map<number, [number, number]>();
  #hips: { target: [number, number, number]; now: [number, number, number] } | null = null;
  #look: { target: [number, number]; now: [number, number] } | null = null;

  /** @internal */
  constructor(owner: VRMMotion, expressionIndex: ReadonlyMap<string, number>, options: MotionLayerOptions) {
    this.#owner = owner;
    this.#expressionIndex = expressionIndex;
    this.name = options.name ?? '';
    this.mode = options.mode ?? 'replace';
    this.smoothing = options.smoothing ?? 0;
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

  /** Moves the weight to `weight` over `seconds`. */
  fadeTo(weight: number, seconds: number): this {
    if (seconds > 0) this.#fade = { target: weight, rate: Math.abs(weight - this.#weight) / seconds };
    else this.weight = weight;
    return this;
  }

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
    // A bone set for the first time starts where it was set, not at rest.
    if (!this.#boneSet[b]) this.#boneNow.set(target.subarray(o, o + 4), o);
    this.#boneSet[b] = 1;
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

  /** Lets go of a bone (or of all of them): the layer no longer affects it. */
  clearRotation(bone?: HumanBoneName): void {
    if (bone === undefined) this.#boneSet.fill(0);
    else this.#boneSet[boneIndex(bone)] = 0;
  }

  /**
   * Sets the hips position in avatar space (as `humanoid.setHipsPosition`);
   * in an 'add' layer, an offset from wherever the hips are.
   */
  setHipsPosition(x: number, y: number, z: number): void {
    if (!Number.isFinite(x + y + z)) return;
    if (this.#hips) this.#hips.target = [x, y, z];
    else this.#hips = { target: [x, y, z], now: [x, y, z] };
  }

  clearHipsPosition(): void {
    this.#hips = null;
  }

  /** Sets an expression's value (usually 0-1). Names the avatar does not have are ignored. */
  setExpression(name: string, value: number): void {
    const index = this.#expressionIndex.get(name);
    if (index === undefined || !Number.isFinite(value)) return;
    const entry = this.#expressions.get(index);
    if (entry) entry[0] = value;
    else this.#expressions.set(index, [value, value]);
  }

  /** Lets go of an expression (or of all of them). */
  clearExpression(name?: string): void {
    if (name === undefined) this.#expressions.clear();
    else {
      const index = this.#expressionIndex.get(name);
      if (index !== undefined) this.#expressions.delete(index);
    }
  }

  /**
   * Sets where the eyes look, as yaw and pitch in degrees (as
   * `vrm.lookAt.yaw` and `pitch`). It wins over a look-at target by the
   * layer's weight. 'replace' layers only.
   */
  setLookAt(yaw: number, pitch: number): void {
    if (!Number.isFinite(yaw + pitch)) return;
    if (this.#look) this.#look.target = [yaw, pitch];
    else this.#look = { target: [yaw, pitch], now: [yaw, pitch] };
  }

  clearLookAt(): void {
    this.#look = null;
  }

  /** Lets go of everything; the layer stays, empty. */
  clear(): void {
    this.clearRotation();
    this.clearExpression();
    this.clearHipsPosition();
    this.clearLookAt();
  }

  /** Takes the layer off the avatar. */
  remove(): void {
    if (this.#removed) return;
    this.#removed = true;
    this.#owner.remove(this);
  }

  /** @internal Advances the fade and the smoothing by `dt` seconds. */
  step(dt: number): void {
    const fade = this.#fade;
    if (fade) {
      const step = fade.rate * dt;
      const difference = fade.target - this.#weight;
      if (Math.abs(difference) <= step) {
        this.#weight = fade.target;
        this.#fade = null;
      } else {
        this.#weight += Math.sign(difference) * step;
      }
    }
    // How far the layer moves towards what was set, this frame.
    const k = this.smoothing > 0 ? 1 - Math.exp(-dt / this.smoothing) : 1;
    const now = this.#boneNow;
    const target = this.#boneTarget;
    for (let b = 0; b < HUMAN_BONE_COUNT; b++) {
      if (this.#boneSet[b]) mixRotation(now, b * 4, target, b * 4, k);
    }
    for (const entry of this.#expressions.values()) entry[1] += (entry[0] - entry[1]) * k;
    if (this.#hips) for (let i = 0; i < 3; i++) this.#hips.now[i]! += (this.#hips.target[i]! - this.#hips.now[i]!) * k;
    if (this.#look) for (let i = 0; i < 2; i++) this.#look.now[i]! += (this.#look.target[i]! - this.#look.now[i]!) * k;
  }

  /** @internal Lays the layer over what `overlay` holds so far (see `World.motionOverlay` for its layout). */
  compose(overlay: Float32Array): void {
    const weight = Math.min(Math.max(this.#weight, 0), 1);
    if (!(weight > 0)) return;
    const now = this.#boneNow;
    const add = this.mode === 'add';
    for (let b = 0; b < HUMAN_BONE_COUNT; b++) {
      if (!this.#boneSet[b]) continue;
      const o = b * MOTION_BONE_FLOATS;
      if (add) {
        // A part of the turn, by the weight, on top of what is added already.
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
    for (const [index, [, value]] of this.#expressions) {
      const o = MOTION_EXPRESSIONS + index * MOTION_EXPRESSION_FLOATS;
      if (o + 2 >= overlay.length) continue;
      if (add) {
        overlay[o + 2]! += value * weight;
      } else {
        const combined = 1 - (1 - overlay[o + 1]!) * (1 - weight);
        overlay[o]! += (value - overlay[o]!) * (weight / combined);
        overlay[o + 1] = combined;
      }
    }
    if (this.#hips) {
      const o = MOTION_HIPS;
      const position = this.#hips.now;
      if (add) {
        for (let i = 0; i < 3; i++) overlay[o + 4 + i]! += position[i]! * weight;
      } else {
        const combined = 1 - (1 - overlay[o + 3]!) * (1 - weight);
        for (let i = 0; i < 3; i++) overlay[o + i]! += (position[i]! - overlay[o + i]!) * (weight / combined);
        overlay[o + 3] = combined;
      }
    }
    if (this.#look && !add) {
      const o = MOTION_LOOK;
      const combined = 1 - (1 - overlay[o + 2]!) * (1 - weight);
      for (let i = 0; i < 2; i++) overlay[o + i]! += (this.#look.now[i]! - overlay[o + i]!) * (weight / combined);
      overlay[o + 2] = combined;
    }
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

/** `out[o..] = q * out[o..]`: turns what is there further by `q`. */
function multiplyInto(out: Float32Array, o: number, q: Float32Array): void {
  const [ax, ay, az, aw] = [q[0]!, q[1]!, q[2]!, q[3]!];
  const [bx, by, bz, bw] = [out[o]!, out[o + 1]!, out[o + 2]!, out[o + 3]!];
  out[o] = aw * bx + ax * bw + ay * bz - az * by;
  out[o + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[o + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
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
 * whatever the order.
 */
export class VRMMotion {
  readonly #layers: MotionLayer[] = [];
  readonly #overlay: () => Float32Array;
  readonly #schedule: (task: (dt: number) => void) => () => void;
  readonly #expressionIndex: ReadonlyMap<string, number>;
  #unschedule: (() => void) | null = null;

  /** @internal */
  constructor(expressionNames: readonly string[], overlay: () => Float32Array, schedule: (task: (dt: number) => void) => () => void) {
    this.#expressionIndex = new Map(expressionNames.map((name, i) => [name, i]));
    this.#overlay = overlay;
    this.#schedule = schedule;
  }

  /** The layers, bottom first. */
  get layers(): readonly MotionLayer[] {
    return this.#layers;
  }

  /** Adds a layer on top of the others. */
  layer(options: MotionLayerOptions = {}): MotionLayer {
    const layer = new MotionLayer(this, this.#expressionIndex, options);
    this.#layers.push(layer);
    this.#unschedule ??= this.#schedule((dt) => this.#update(dt));
    return layer;
  }

  /** The first layer with this name. */
  find(name: string): MotionLayer | undefined {
    return this.#layers.find((layer) => layer.name === name);
  }

  /** @internal Use `layer.remove()`. */
  remove(layer: MotionLayer): void {
    const index = this.#layers.indexOf(layer);
    if (index < 0) return;
    this.#layers.splice(index, 1);
    if (this.#layers.length === 0) {
      // Nothing left to lay over the avatar: clear what the last frame left, and stop.
      this.#reset(this.#overlay());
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
    for (const layer of this.#layers) {
      layer.step(dt);
      layer.compose(overlay);
    }
  }
}
