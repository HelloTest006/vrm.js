import { IK_FLOATS } from '@vrmjs/core';
import type { CoreView } from './view.ts';

type Vec3 = readonly [number, number, number];
type Quat = readonly [number, number, number, number];

/** The four limbs IK can place, in the core's order. */
export type IKLimbName = 'leftHand' | 'rightHand' | 'leftFoot' | 'rightFoot';
const LIMBS: readonly IKLimbName[] = ['leftHand', 'rightHand', 'leftFoot', 'rightFoot'];

/**
 * One hand or foot placed by inverse kinematics: the two bones above it
 * (upper and lower arm, or upper and lower leg) are turned so that it
 * reaches `target`, on top of whatever pose animations, the humanoid and
 * motion layers arrived at. Everything is in world space and read every
 * frame; set a property again to move it.
 */
export class VRMIKLimb {
  readonly name: IKLimbName;
  readonly #view: CoreView;
  readonly #base: number;
  #target: Vec3 | null = null;
  #weight = 1;
  #pole: Vec3 | null = null;
  #poleWeight = 1;
  #rotation: Quat | null = null;
  #rotationWeight = 1;
  #floor: number | null = null;
  #floorWeight = 1;

  /** @internal */
  constructor(name: IKLimbName, view: CoreView) {
    this.name = name;
    this.#view = view;
    this.#base = LIMBS.indexOf(name) * IK_FLOATS;
  }

  #write(): void {
    const g = this.#view.get();
    const o = this.#base;
    if (this.#target) g.set(this.#target, o);
    g[o + 3] = this.#target ? this.#weight : 0;
    if (this.#pole) g.set(this.#pole, o + 4);
    g[o + 7] = this.#pole ? this.#poleWeight : 0;
    if (this.#rotation) g.set(this.#rotation, o + 8);
    g[o + 12] = this.#rotation ? this.#rotationWeight : 0;
    g[o + 13] = this.#floor ?? 0;
    g[o + 14] = this.#floor === null ? 0 : this.#floorWeight;
  }

  /** Where the hand or foot should be (its wrist or ankle joint), or null to let it be. */
  get target(): Vec3 | null {
    return this.#target;
  }
  set target(value: Vec3 | null) {
    this.#target = value ? [value[0], value[1], value[2]] : null;
    this.#write();
  }

  /** How far towards `target` it goes, 0 to 1. Default 1. Fade it for a soft start and end. */
  get weight(): number {
    return this.#weight;
  }
  set weight(value: number) {
    this.#weight = value;
    this.#write();
  }

  /** A point the elbow or knee leans towards, or null to leave the bend the way the pose has it. */
  get pole(): Vec3 | null {
    return this.#pole;
  }
  set pole(value: Vec3 | null) {
    this.#pole = value ? [value[0], value[1], value[2]] : null;
    this.#write();
  }

  get poleWeight(): number {
    return this.#poleWeight;
  }
  set poleWeight(value: number) {
    this.#poleWeight = value;
    this.#write();
  }

  /**
   * The rotation of the hand or foot itself (a world-space quaternion,
   * xyzw), or null: it then keeps facing the way the pose had it.
   */
  get rotation(): Quat | null {
    return this.#rotation;
  }
  set rotation(value: Quat | null) {
    this.#rotation = value ? [value[0], value[1], value[2], value[3]] : null;
    this.#write();
  }

  get rotationWeight(): number {
    return this.#rotationWeight;
  }
  set rotationWeight(value: number) {
    this.#rotationWeight = value;
    this.#write();
  }

  /**
   * Feet: the height of a floor (world Y), or null for none. A foot that
   * the pose puts below the floor is lifted onto it, bending the knee;
   * one above it is left alone. Keeps an avatar with short legs from
   * sinking into the ground in an animation made for long ones.
   */
  get floor(): number | null {
    return this.#floor;
  }
  set floor(value: number | null) {
    this.#floor = value;
    this.#write();
  }

  get floorWeight(): number {
    return this.#floorWeight;
  }
  set floorWeight(value: number) {
    this.#floorWeight = value;
    this.#write();
  }

  /** Turns everything off. */
  clear(): void {
    this.#target = this.#pole = this.#rotation = null;
    this.#floor = null;
    this.#weight = this.#poleWeight = this.#rotationWeight = this.#floorWeight = 1;
    this.#write();
  }
}

/** Inverse kinematics for a humanoid's hands and feet: `vrm.ik`. */
export class VRMIK {
  readonly leftHand: VRMIKLimb;
  readonly rightHand: VRMIKLimb;
  readonly leftFoot: VRMIKLimb;
  readonly rightFoot: VRMIKLimb;

  /** @internal */
  constructor(view: CoreView) {
    this.leftHand = new VRMIKLimb('leftHand', view);
    this.rightHand = new VRMIKLimb('rightHand', view);
    this.leftFoot = new VRMIKLimb('leftFoot', view);
    this.rightFoot = new VRMIKLimb('rightFoot', view);
  }

  get limbs(): readonly VRMIKLimb[] {
    return [this.leftHand, this.rightHand, this.leftFoot, this.rightFoot];
  }

  /** A floor under both feet (see `VRMIKLimb.floor`), or null for none. */
  set floor(value: number | null) {
    this.leftFoot.floor = this.rightFoot.floor = value;
  }

  clear(): void {
    for (const limb of this.limbs) limb.clear();
  }
}
