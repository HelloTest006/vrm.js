import type { HumanBoneName } from '@vrmjs/loader';
import type { MotionLayer } from './motion.ts';

type Vec3 = readonly [number, number, number];

/** Blinking: see `VRMIdle.blink`. */
export interface BlinkOptions {
  /** Shortest and longest time between blinks, in seconds. Default [1.5, 6]. */
  interval?: readonly [number, number];
  /** How long a blink takes, in seconds. Default 0.15. */
  duration?: number;
  /** The chance that a blink is followed at once by a second one. Default 0.15. */
  double?: number;
}

/** Breathing: see `VRMIdle.breathing`. */
export interface BreathingOptions {
  /** Breaths per minute. Default 14. */
  rate?: number;
  /** How deep, as a multiple of the default (about a degree at the chest). */
  amount?: number;
}

/** Idle sway: see `VRMIdle.sway`. */
export interface SwayOptions {
  /** How far, as a multiple of the default (a degree or two through the spine and head). */
  amount?: number;
  /** How fast, as a multiple of the default. */
  speed?: number;
}

/** How the head and spine follow `VRMIdle.lookTarget`. */
export interface HeadLookOptions {
  /**
   * How much of the turn towards the target the body makes, 0-1, the eyes
   * (`vrm.lookAt`) being left the rest. Default 0.7.
   */
  amount?: number;
  /** The share of that turn the spine and chest take; the neck and head take the rest. Default 0.25. */
  spine?: number;
  /** The furthest the body turns to a side and up or down, in degrees. Default 70 and 35. */
  maxYaw?: number;
  maxPitch?: number;
  /** Seconds the turn takes to catch up with the target (about two thirds of the way). Default 0.25. */
  smoothing?: number;
}

/** What `VRMIdle` needs from its avatar. */
export interface IdleSource {
  layer(): MotionLayer;
  hasBone(bone: HumanBoneName): boolean;
  hasExpression(name: string): boolean;
  bonePosition(bone: HumanBoneName): [number, number, number] | null;
  cameraPosition(): Vec3;
  schedule(task: (dt: number) => void): () => void;
}

const RAD = Math.PI / 180;
const firstOf = (source: IdleSource, bones: readonly HumanBoneName[]): HumanBoneName | null => bones.find((bone) => source.hasBone(bone)) ?? null;

/**
 * Small motion that keeps an avatar alive when nothing else moves it:
 * blinking, breathing, a slow sway, and a head that turns to what it looks
 * at. Each is off until turned on, and all of it is laid over the pose and
 * the animations (a motion layer named 'idle', added on top), so it goes
 * with any of them:
 *
 *   vrm.idle.blink = true;
 *   vrm.idle.breathing = true;
 *   vrm.idle.sway = { amount: 0.5 };
 *   vrm.idle.lookTarget = 'camera';
 *
 * or `vrm.idle.enable()` for the first three at once.
 */
export class VRMIdle {
  readonly #source: IdleSource;
  #layer: MotionLayer | null = null;
  #unschedule: (() => void) | null = null;
  #blink: BlinkOptions | null = null;
  #breathing: BreathingOptions | null = null;
  #sway: SwayOptions | null = null;
  #lookTarget: Vec3 | 'camera' | null = null;
  #weight = 1;
  #time = Math.random() * 100; // so that two avatars do not move in step
  #nextBlink = 1 + Math.random() * 2;
  #blinkAt = -1; // seconds into the blink, or -1
  #blinksLeft = 0;
  #yaw = 0;
  #pitch = 0;
  #disposed = false;

  /** How the head and spine follow `lookTarget`. Change its fields at any time. */
  look: HeadLookOptions = {};

  /** @internal */
  constructor(source: IdleSource) {
    this.#source = source;
  }

  /** Blinks at irregular intervals (the 'blink' expression). `true`, options, or `false`. */
  get blink(): BlinkOptions | boolean {
    return this.#blink ?? false;
  }
  set blink(value: BlinkOptions | boolean) {
    this.#blink = value === true ? {} : value || null;
    if (!this.#blink) {
      this.#blinkAt = -1;
      this.#layer?.clearExpression('blink');
    }
    this.#update();
  }

  /** Breathes: the chest rises and falls, the shoulders with it, the head stays level. */
  get breathing(): BreathingOptions | boolean {
    return this.#breathing ?? false;
  }
  set breathing(value: BreathingOptions | boolean) {
    this.#breathing = value === true ? {} : value || null;
    this.#update();
  }

  /** Shifts its weight slowly and never quite repeats: the spine and head drift a degree or two. The feet stay put. */
  get sway(): SwayOptions | boolean {
    return this.#sway ?? false;
  }
  set sway(value: SwayOptions | boolean) {
    this.#sway = value === true ? {} : value || null;
    this.#update();
  }

  /**
   * What the avatar turns its head and upper body to: a point in world
   * space, 'camera' (the viewer), or null for nothing. The eyes are
   * `vrm.lookAt`'s; give both the same target and the eyes lead while the
   * head follows. See `look` for how far it turns.
   */
  get lookTarget(): Vec3 | 'camera' | null {
    return this.#lookTarget;
  }
  set lookTarget(value: Vec3 | 'camera' | null) {
    this.#lookTarget = value === 'camera' || value === null ? value : [value[0], value[1], value[2]];
    this.#update();
  }

  /** How much of all of it shows, 0-1. Default 1. */
  get weight(): number {
    return this.#weight;
  }
  set weight(value: number) {
    this.#weight = value;
    if (this.#layer) this.#layer.weight = value;
  }

  /** Turns blinking, breathing and the sway on (or, with `false`, everything off). */
  enable(on = true): void {
    this.blink = on;
    this.breathing = on;
    this.sway = on;
    if (!on) this.lookTarget = null;
  }

  get #active(): boolean {
    return !!(this.#blink || this.#breathing || this.#sway || this.#lookTarget) || Math.abs(this.#yaw) + Math.abs(this.#pitch) > 1e-4;
  }

  #update(): void {
    if (this.#disposed) return;
    if (this.#active && !this.#unschedule) {
      if (!this.#layer || this.#layer.removed) {
        this.#layer = this.#source.layer();
        this.#layer.weight = this.#weight;
      }
      this.#unschedule = this.#source.schedule((dt) => this.#step(dt));
    }
  }

  #step(dt: number): void {
    const layer = this.#layer!;
    const source = this.#source;
    if (layer.removed || !this.#active) {
      // Nothing left to do: let go of the avatar until something is turned on again.
      if (!layer.removed) layer.remove();
      this.#layer = null;
      this.#unschedule?.();
      this.#unschedule = null;
      return;
    }
    this.#time += dt;
    const t = this.#time;

    // Blinking.
    const blink = this.#blink;
    if (blink && source.hasExpression('blink')) {
      const duration = Math.max(blink.duration ?? 0.15, 0.01);
      if (this.#blinkAt < 0) {
        this.#nextBlink -= dt;
        if (this.#nextBlink <= 0) {
          this.#blinkAt = 0;
          this.#blinksLeft = Math.random() < (blink.double ?? 0.15) ? 1 : 0;
        }
      } else {
        this.#blinkAt += dt;
        if (this.#blinkAt >= duration) {
          if (this.#blinksLeft > 0) {
            this.#blinksLeft--;
            this.#blinkAt = 0;
          } else {
            this.#blinkAt = -1;
            const [shortest, longest] = blink.interval ?? [1.5, 6];
            this.#nextBlink = shortest + Math.random() * Math.max(longest - shortest, 0);
          }
        }
      }
      // The lids shut quickly (the first third) and open more slowly.
      const phase = this.#blinkAt < 0 ? 0 : this.#blinkAt / duration;
      const shut = phase <= 0 ? 0 : phase < 1 / 3 ? phase * 3 : 1 - (phase - 1 / 3) * 1.5;
      layer.setExpression('blink', shut * shut * (3 - 2 * shut));
    }

    // What each bone is turned by (radians about x, y, z), summed over the parts.
    const turn = new Map<HumanBoneName, [number, number, number]>();
    const add = (bone: HumanBoneName | null, x: number, y: number, z: number): void => {
      if (!bone) return;
      const now = turn.get(bone);
      if (now) (now[0] += x), (now[1] += y), (now[2] += z);
      else turn.set(bone, [x, y, z]);
    };
    const chest = firstOf(source, ['upperChest', 'chest', 'spine']);
    const spine = firstOf(source, ['spine', 'chest']);
    const neck = firstOf(source, ['neck', 'head']);
    const head = source.hasBone('head') ? 'head' : null;

    const breathing = this.#breathing;
    if (breathing) {
      const amount = breathing.amount ?? 1;
      // In a little faster than out.
      const cycle = (t * (breathing.rate ?? 14)) / 60;
      const phase = cycle - Math.floor(cycle);
      const breath = phase < 0.42 ? 0.5 - 0.5 * Math.cos((phase / 0.42) * Math.PI) : 0.5 + 0.5 * Math.cos(((phase - 0.42) / 0.58) * Math.PI);
      const lift = (breath - 0.5) * amount;
      add(chest, -1.6 * RAD * lift, 0, 0);
      add(neck, 1.3 * RAD * lift, 0, 0); // the head stays level
      if (source.hasBone('leftShoulder')) add('leftShoulder', 0, 0, 1.2 * RAD * lift);
      if (source.hasBone('rightShoulder')) add('rightShoulder', 0, 0, -1.2 * RAD * lift);
    }

    const sway = this.#sway;
    if (sway) {
      const a = (sway.amount ?? 1) * RAD;
      const s = t * (sway.speed ?? 1);
      // Sines whose periods share no beat: the motion does not visibly repeat.
      const side = Math.sin(s * 0.53) * 0.6 + Math.sin(s * 0.31 + 1.3) * 0.4;
      const fore = Math.sin(s * 0.41 + 0.7) * 0.6 + Math.sin(s * 0.23 + 2.1) * 0.4;
      const twist = Math.sin(s * 0.37 + 4.0) * 0.6 + Math.sin(s * 0.19 + 0.4) * 0.4;
      add(spine, 0.7 * a * fore, 1.0 * a * twist, 1.0 * a * side);
      if (chest !== spine) add(chest, 0.4 * a * fore, 0.8 * a * twist, 0.5 * a * side);
      // The head keeps most of its bearing, lagging a little behind the body.
      add(neck, -0.5 * a * fore, -0.9 * a * Math.sin(s * 0.37 + 3.4), -0.9 * a * side);
      if (head && head !== neck) add(head, 0.6 * a * Math.sin(s * 0.47 + 1.9), 0.8 * a * Math.sin(s * 0.29 + 5.2), -0.4 * a * side);
    }

    // The head and upper body turn to the target.
    let wantYaw = 0;
    let wantPitch = 0;
    const look = this.look;
    if (this.#lookTarget && head) {
      const target = this.#lookTarget === 'camera' ? source.cameraPosition() : this.#lookTarget;
      const from = source.bonePosition('head');
      const hips = source.bonePosition('hips');
      const above = source.bonePosition(spine ?? 'head');
      const left = source.bonePosition('leftUpperLeg');
      const right = source.bonePosition('rightUpperLeg');
      if (from && hips && above && left && right) {
        // The body's own frame, from the pelvis (which this does not turn): its left, up and front.
        const unit = (v: number[]): number[] => {
          const length = Math.hypot(v[0]!, v[1]!, v[2]!) || 1;
          return [v[0]! / length, v[1]! / length, v[2]! / length];
        };
        const up = unit([above[0] - hips[0], above[1] - hips[1], above[2] - hips[2]]);
        let side = [left[0] - right[0], left[1] - right[1], left[2] - right[2]];
        const along = side[0]! * up[0]! + side[1]! * up[1]! + side[2]! * up[2]!;
        side = unit([side[0]! - up[0]! * along, side[1]! - up[1]! * along, side[2]! - up[2]! * along]);
        const front = [side[1]! * up[2]! - side[2]! * up[1]!, side[2]! * up[0]! - side[0]! * up[2]!, side[0]! * up[1]! - side[1]! * up[0]!];
        const d = [target[0] - from[0], target[1] - from[1], target[2] - from[2]];
        const x = d[0]! * side[0]! + d[1]! * side[1]! + d[2]! * side[2]!;
        const y = d[0]! * up[0]! + d[1]! * up[1]! + d[2]! * up[2]!;
        const z = d[0]! * front[0]! + d[1]! * front[1]! + d[2]! * front[2]!;
        if (Number.isFinite(x + y + z) && Math.hypot(x, y, z) > 1e-6) {
          const amount = look.amount ?? 0.7;
          const maxYaw = (look.maxYaw ?? 70) * RAD;
          const maxPitch = (look.maxPitch ?? 35) * RAD;
          wantYaw = Math.min(Math.max(Math.atan2(x, z) * amount, -maxYaw), maxYaw);
          wantPitch = Math.min(Math.max(Math.atan2(y, Math.hypot(x, z)) * amount, -maxPitch), maxPitch);
        }
      }
    }
    const smoothing = look.smoothing ?? 0.25;
    const follow = smoothing > 0 ? 1 - Math.exp(-dt / smoothing) : 1;
    this.#yaw += (wantYaw - this.#yaw) * follow;
    this.#pitch += (wantPitch - this.#pitch) * follow;
    if (Math.abs(this.#yaw) + Math.abs(this.#pitch) > 1e-5) {
      const low = Math.min(Math.max(look.spine ?? 0.25, 0), 1);
      const shares: Array<[HumanBoneName | null, number]> = [[spine, low / 2], [chest !== spine ? chest : null, low / 2], [neck !== head ? neck : null, (1 - low) * 0.35], [head, (1 - low) * 0.65]];
      // Bones the model lacks hand their share to the head.
      const lost = shares.reduce((sum, [bone, share]) => sum + (bone ? 0 : share), 0);
      for (const [bone, share] of shares) {
        if (!bone) continue;
        const part = share + (bone === head ? lost : 0);
        // About +X a bone nods forward, so looking up is a negative turn.
        add(bone, -this.#pitch * part, this.#yaw * part, 0);
      }
    }

    for (const bone of layer.bones) if (!turn.has(bone)) layer.clearRotation(bone);
    for (const [bone, [x, y, z]] of turn) layer.setEuler(bone, x, y, z);
  }

  /** @internal */
  dispose(): void {
    this.#disposed = true;
    this.#unschedule?.();
    this.#unschedule = null;
    this.#layer = null;
  }
}
