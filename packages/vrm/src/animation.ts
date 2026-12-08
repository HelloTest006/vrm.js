import { ACTION_FLOATS, ActionState, Channel, Interpolation, type TrackDesc, type World } from '@vrmjs/core';
import {
  HUMAN_BONES,
  inPlaceAnimation,
  loadAnimationFile,
  mirrorAnimation,
  rootMotionAt,
  writeVrma,
  type AnimationInterpolation,
  type HumanBoneName,
  type VrmAnimationData,
} from '@vrmjs/loader';
import type { Engine } from './engine.ts';
import { CoreView, readSource, type VRMSource } from './view.ts';

export interface VRMAnimationLoadOptions {
  engine: Engine;
  signal?: AbortSignal;
  /** Which animation of the file to load (default 0). */
  index?: number;
  /**
   * For files that are not .vrma: which node of the file's skeleton is which
   * humanoid bone, by node name, where the names do not say it themselves
   * (`null` leaves a bone out). Bones not listed are found by name.
   */
  bones?: Partial<Record<HumanBoneName, string | null>>;
}

const INTERPOLATION: Record<AnimationInterpolation, Interpolation> = {
  LINEAR: Interpolation.Linear,
  STEP: Interpolation.Step,
  CUBICSPLINE: Interpolation.CubicSpline,
};
const BONE_INDEX = new Map<string, number>(HUMAN_BONES.map((name, i) => [name, i]));

/**
 * An animation for VRM avatars, uploaded once to an engine's world and
 * playable on any number of its avatars with `vrm.play()`. Loaded from a
 * .vrma file (VRMC_vrm_animation), or from a .bvh, binary .fbx (Mixamo and
 * the like) or .glb file, whose motion is retargeted onto the VRM humanoid.
 */
export class VRMAnimation {
  readonly engine: Engine;
  readonly name: string;
  /** Seconds. */
  readonly duration: number;
  /** Expression names the animation drives, in channel order. */
  readonly expressionNames: readonly string[];
  /** Load-time notes about skipped content. */
  readonly warnings: readonly string[];
  /**
   * The animation itself: its tracks in the normalized humanoid space, as
   * the loader made them. Read only; `VRMAnimation.create` makes a playable
   * animation from changed data.
   */
  readonly data: VrmAnimationData;
  /** @internal Core clip handle (0 once disposed). */
  handle: number;

  private constructor(engine: Engine, data: VrmAnimationData, warnings: readonly string[]) {
    this.engine = engine;
    this.name = data.name;
    this.warnings = warnings;
    this.data = data;
    const expressions: string[] = [];
    const tracks: TrackDesc[] = data.tracks.map((t) => {
      let channel: number;
      if (t.kind === 'rotation') channel = Channel.Bone + BONE_INDEX.get(t.bone)!;
      else if (t.kind === 'hipsPosition') channel = Channel.HipsPosition;
      else if (t.kind === 'lookAt') channel = Channel.LookAt;
      else {
        let index = expressions.indexOf(t.expression);
        if (index < 0) index = expressions.push(t.expression) - 1;
        channel = Channel.Expression + index;
      }
      return { channel, interpolation: INTERPOLATION[t.interpolation], times: t.times, values: t.values };
    });
    this.expressionNames = expressions;
    this.handle = engine.world.addClip({
      tracks,
      restHipsY: data.restHipsY,
      expressionCount: expressions.length,
      duration: data.duration,
    });
    this.duration = engine.world.clipDuration(this.handle);
  }

  /** Loads an animation file (.vrma, .bvh, binary .fbx, .glb) into `options.engine`'s world. */
  static async load(source: VRMSource, options: VRMAnimationLoadOptions): Promise<VRMAnimation> {
    const bytes = await readSource(source, options.signal);
    const warnings: string[] = [];
    const animations = await loadAnimationFile(bytes, options.bones ? { bones: options.bones } : {}, warnings);
    options.signal?.throwIfAborted();
    const data = animations[options.index ?? 0];
    if (!data) throw new Error(`VRM.js: the file has no animation ${options.index ?? 0}`);
    return new VRMAnimation(options.engine, data, warnings);
  }

  /** Loads every animation of a file (a .glb or .fbx may hold several), in the file's order; `index` is not used. */
  static async loadAll(source: VRMSource, options: VRMAnimationLoadOptions): Promise<VRMAnimation[]> {
    const bytes = await readSource(source, options.signal);
    const warnings: string[] = [];
    const animations = await loadAnimationFile(bytes, options.bones ? { bones: options.bones } : {}, warnings);
    options.signal?.throwIfAborted();
    return animations.map((data) => new VRMAnimation(options.engine, data, warnings));
  }

  /** Makes a playable animation from animation data: the loader's (`loadAnimationFile`), edited, or made in code. */
  static create(engine: Engine, data: VrmAnimationData, warnings: readonly string[] = []): VRMAnimation {
    return new VRMAnimation(engine, data, warnings);
  }

  /**
   * Height of the animation's own skeleton at the hips, at rest. Hips
   * motion is in this skeleton's units; an avatar plays it scaled by its
   * own hips height over this one.
   */
  get restHipsY(): number {
    return this.data.restHipsY;
  }

  /**
   * A copy that stays on the spot: the hips' travel over the ground (X and
   * Z) is taken out, their height is kept. For a walk or run that the
   * application moves itself (see `rootMotion`). The copy is a new clip in
   * the same engine, to be disposed like any other.
   */
  inPlace(): VRMAnimation {
    return new VRMAnimation(this.engine, inPlaceAnimation(this.data), this.warnings);
  }

  /**
   * A copy as a mirror shows it: left and right change places, in the
   * bones and in expressions named for a side (blinkLeft, lookRight).
   */
  mirrored(): VRMAnimation {
    return new VRMAnimation(this.engine, mirrorAnimation(this.data), this.warnings);
  }

  /**
   * How far the animation has carried the hips over the ground at `time`
   * (seconds, within the clip), from where they are at its start: [x, 0, z].
   * It is in the units of the animation's skeleton; give `scale` (the
   * avatar's hips height at rest divided by `restHipsY`, times the avatar's
   * own scale) for metres on an avatar. With `inPlace()`, this is the part
   * that was taken out: add it to the avatar's position to move it yourself.
   */
  rootMotion(time: number, scale = 1): [number, number, number] {
    const [x, , z] = rootMotionAt(this.data, time);
    return [x * scale, 0, z * scale];
  }

  /** `rootMotion` at the end of the clip: what one pass (one loop) travels. */
  rootTravel(scale = 1): [number, number, number] {
    return this.rootMotion(this.data.duration, scale);
  }

  /**
   * The animation as a .vrma file (VRMC_vrm_animation), for saving: any
   * file this library can load (.bvh, .fbx, .glb) becomes a .vrma that
   * VRM software plays without retargeting.
   */
  toVRMA(): ArrayBuffer {
    return writeVrma(this.data);
  }

  /** Frees the clip; actions playing it stop. */
  dispose(): void {
    if (this.handle === 0) return;
    this.engine.world.removeClip(this.handle);
    this.handle = 0;
  }
}

export interface PlayOptions {
  /** Repeat (default true) or hold the last frame. */
  loop?: boolean;
  /** Playback rate; 0 pauses, negative plays backwards. Default 1. */
  speed?: number;
  /** Blend weight. Default 1. */
  weight?: number;
  /** Fade the weight in from 0 over this many seconds. */
  fadeIn?: number;
  /** Start time in seconds. */
  time?: number;
  /** Called each time the action loops: see `VRMAnimationAction.onLoop`. */
  onLoop?: (action: VRMAnimationAction) => void;
  /** Called when an action that does not loop reaches its end: see `VRMAnimationAction.onFinish`. */
  onFinish?: (action: VRMAnimationAction) => void;
}

/**
 * One animation playing on one avatar. Its state lives in core memory and
 * is advanced by the core each frame; reads and writes are zero-copy.
 * Several actions blend like three.js AnimationMixer actions, over the pose,
 * expressions and look-at the application sets.
 */
export class VRMAnimationAction {
  readonly animation: VRMAnimation;
  readonly #world: World;
  readonly #avatar: number;
  readonly #view: CoreView;
  #slot: number;
  /** @internal Set by `stop(fadeOut)`: removed once faded out. */
  stopping = false;
  #onLoop: ((action: VRMAnimationAction) => void) | null = null;
  #onFinish: ((action: VRMAnimationAction) => void) | null = null;
  readonly #events: Array<{ time: number; callback: (action: VRMAnimationAction) => void }> = [];
  #finished: Promise<boolean> | null = null;
  #resolveFinished: ((reachedEnd: boolean) => void) | null = null;
  /** Removes the frame task that watches the time, once there is one. */
  #unwatch: (() => void) | null = null;
  #started = false;
  #atEnd = false;

  /** @internal */
  constructor(world: World, avatar: number, animation: VRMAnimation, slot: number, view: CoreView) {
    this.#world = world;
    this.#avatar = avatar;
    this.animation = animation;
    this.#slot = slot;
    this.#view = view;
  }

  #at(field: number): number {
    if (this.#slot === 0) return 0;
    return (this.#slot - 1) * ACTION_FLOATS + field;
  }

  #get(field: number): number {
    return this.#slot === 0 ? 0 : this.#view.get()[this.#at(field)]!;
  }

  #set(field: number, value: number): void {
    if (this.#slot !== 0) this.#view.get()[this.#at(field)] = value;
  }

  /** False once stopped (or once a fade-out finished and a later `play` reclaimed it). */
  get active(): boolean {
    return this.#slot !== 0;
  }

  /**
   * Called each time a looping action passes its end and starts over (or,
   * played backwards, its start).
   */
  get onLoop(): ((action: VRMAnimationAction) => void) | null {
    return this.#onLoop;
  }
  set onLoop(value: ((action: VRMAnimationAction) => void) | null) {
    this.#onLoop = value;
    if (value) this.#watch();
  }

  /**
   * Called when an action that does not loop reaches its end (its start,
   * played backwards) and holds there. It is called again if the action is
   * rewound and gets there again.
   */
  get onFinish(): ((action: VRMAnimationAction) => void) | null {
    return this.#onFinish;
  }
  set onFinish(value: ((action: VRMAnimationAction) => void) | null) {
    this.#onFinish = value;
    if (value) this.#watch();
  }

  /**
   * Resolves when the action is over: with true when it reached its end
   * (an action that does not loop), with false when it was stopped, or
   * its animation or avatar disposed, before that.
   * `await vrm.play(wave, { loop: false }).finished`.
   */
  get finished(): Promise<boolean> {
    if (!this.#finished) {
      if (this.#slot === 0) this.#finished = Promise.resolve(false);
      else {
        this.#finished = new Promise((resolve) => (this.#resolveFinished = resolve));
        this.#watch();
      }
    }
    return this.#finished;
  }

  /**
   * Calls `callback` every time playback passes `time` (seconds into the
   * clip), in either direction: a footstep sound, a prop appearing. Returns
   * the function that takes the event off again. Setting `action.time`
   * yourself is a jump, not playback: it passes nothing.
   */
  addEvent(time: number, callback: (action: VRMAnimationAction) => void): () => void {
    const event = { time, callback };
    this.#events.push(event);
    this.#watch();
    return () => {
      const index = this.#events.indexOf(event);
      if (index >= 0) this.#events.splice(index, 1);
    };
  }

  #watch(): void {
    if (this.#unwatch || this.#slot === 0) return;
    this.#unwatch = this.animation.engine.addFrameTask((dt) => this.#tick(dt));
  }

  /** The action is over: nothing is watched any more, and `finished` is settled. */
  #end(reachedEnd: boolean): void {
    this.#unwatch?.();
    this.#unwatch = null;
    this.#resolveFinished?.(reachedEnd);
    this.#resolveFinished = null;
  }

  #fire(from: number, to: number, includeFrom: boolean): void {
    if (this.#events.length === 0) return;
    const forward = to >= from;
    const passed = this.#events.filter(({ time }) =>
      forward ? (time > from || (includeFrom && time === from)) && time <= to : (time < from || (includeFrom && time === from)) && time >= to,
    );
    passed.sort((a, b) => (forward ? a.time - b.time : b.time - a.time));
    for (const event of passed) event.callback(this);
  }

  /**
   * Runs before each frame is stepped: works out where the core is about to
   * take the time (as World::animate does) and reports what that passes.
   */
  #tick(dt: number): void {
    let time: number, speed: number, loop: boolean;
    try {
      if (this.animation.handle === 0) this.#slot = 0; // the clip is gone, and the action with it
      if (this.finishedStopping) this.stop();
      if (this.#slot === 0) return this.#end(false);
      time = this.time;
      speed = this.speed;
      loop = this.loop;
    } catch {
      // The avatar has been disposed.
      this.#slot = 0;
      return this.#end(false);
    }
    const duration = this.animation.duration;
    const first = !this.#started;
    this.#started = true;
    const step = dt * speed;
    if (!Number.isFinite(step) || !Number.isFinite(time)) return;
    const raw = time + step;
    const forward = step >= 0;
    if (loop && duration > 0) {
      this.#atEnd = false;
      // Whole passes through the clip, then the rest. (More than a handful per frame is a jump, not playback.)
      const wraps = Math.min(Math.abs(Math.floor(raw / duration)), 16);
      let from = time;
      for (let k = 0; k < wraps && this.#slot !== 0; k++) {
        this.#fire(from, forward ? duration : 0, first || k > 0);
        this.#onLoop?.(this);
        from = forward ? 0 : duration;
      }
      if (this.#slot === 0) return;
      const end = raw - Math.floor(raw / duration) * duration;
      if (step !== 0 || first) this.#fire(from, end, first || wraps > 0);
      return;
    }
    const to = Math.min(Math.max(raw, 0), duration);
    if (step !== 0 || first) this.#fire(time, to, first);
    if (this.#slot === 0) return;
    const atEnd = step > 0 ? to >= duration : step < 0 ? to <= 0 : this.#atEnd;
    if (atEnd && !this.#atEnd) {
      this.#atEnd = true;
      this.#onFinish?.(this);
      this.#resolveFinished?.(true);
      this.#resolveFinished = null;
    } else if (!atEnd) {
      this.#atEnd = false;
    }
  }

  get time(): number {
    return this.#get(ActionState.Time);
  }
  set time(value: number) {
    this.#set(ActionState.Time, value);
  }

  get speed(): number {
    return this.#get(ActionState.Speed);
  }
  set speed(value: number) {
    this.#set(ActionState.Speed, value);
  }

  get weight(): number {
    return this.#get(ActionState.Weight);
  }
  /** Setting the weight cancels a running fade. */
  set weight(value: number) {
    this.#set(ActionState.Weight, value);
    this.#set(ActionState.FadeRate, 0);
  }

  get loop(): boolean {
    return this.#get(ActionState.Loop) !== 0;
  }
  set loop(value: boolean) {
    this.#set(ActionState.Loop, value ? 1 : 0);
  }

  /** Moves the weight linearly to `weight` over `seconds` (instantly when 0). */
  fadeTo(weight: number, seconds: number): this {
    if (seconds <= 0) {
      this.weight = weight;
      return this;
    }
    this.#set(ActionState.FadeTarget, weight);
    this.#set(ActionState.FadeRate, Math.abs(weight - this.weight) / seconds);
    return this;
  }

  /** Fades this action out and `next` in over the same time. */
  crossFadeTo(next: VRMAnimationAction, seconds: number): VRMAnimationAction {
    next.fadeTo(1, seconds);
    this.stop(seconds);
    return next;
  }

  /** Stops now, or fades out over `fadeOut` seconds first. */
  stop(fadeOut = 0): void {
    if (this.#slot === 0) return;
    if (fadeOut > 0) {
      this.fadeTo(0, fadeOut);
      this.stopping = true;
      return;
    }
    this.#world.removeAction(this.#avatar, this.#slot);
    this.#slot = 0;
    this.#end(false);
  }

  /** @internal True when a fade-out has finished. */
  get finishedStopping(): boolean {
    return this.stopping && this.#slot !== 0 && this.weight <= 0 && this.#get(ActionState.FadeRate) === 0;
  }
}

/** @internal Creates the action for `vrm.play`. */
export function playOn(
  world: World,
  avatar: number,
  animation: VRMAnimation,
  expressionHandles: ReadonlyMap<string, number>,
  view: CoreView,
  options: PlayOptions,
): VRMAnimationAction {
  if (animation.handle === 0) throw new Error('VRM.js: the animation has been disposed');
  if (animation.engine.world !== world) throw new Error('VRM.js: the animation was loaded into another engine');
  const map = animation.expressionNames.map((name) => expressionHandles.get(name) ?? 0);
  const slot = world.addAction(avatar, animation.handle, map);
  const action = new VRMAnimationAction(world, avatar, animation, slot, view);
  action.loop = options.loop ?? true;
  action.speed = options.speed ?? 1;
  action.time = options.time ?? 0;
  const weight = options.weight ?? 1;
  if (options.fadeIn && options.fadeIn > 0) {
    action.weight = 0;
    action.fadeTo(weight, options.fadeIn);
  } else {
    action.weight = weight;
  }
  if (options.onLoop) action.onLoop = options.onLoop;
  if (options.onFinish) action.onFinish = options.onFinish;
  return action;
}
