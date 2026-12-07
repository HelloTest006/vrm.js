import { ACTION_FLOATS, ActionState, Channel, Interpolation, type TrackDesc, type World } from '@vrmjs/core';
import { HUMAN_BONES, loadAnimationFile, type AnimationInterpolation, type HumanBoneName, type VrmAnimationData } from '@vrmjs/loader';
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
  /** @internal Core clip handle (0 once disposed). */
  handle: number;

  private constructor(engine: Engine, data: VrmAnimationData, warnings: string[]) {
    this.engine = engine;
    this.name = data.name;
    this.warnings = warnings;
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
  return action;
}
