import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Channel, Core, ExpressionGroup, ExpressionOverride, HUMAN_BONE_COUNT, Interpolation, LookAtState, LookAtType, MOTION_EXPRESSIONS, type World } from '@vrmjs/core';
import { VRMMotion } from './motion.ts';

const wasm = readFileSync(new URL('../../core/dist/vrmjs_core.wasm', import.meta.url));
const IDENTITY_TRS = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
const S = Math.SQRT1_2;
/** The angle of a rotation about Y, in degrees, from a node's TRS. */
const yawOf = (trs: Float32Array, node: number): number => (2 * Math.atan2(trs[node * 10 + 4]!, trs[node * 10 + 6]!) * 180) / Math.PI;

/** hips (0, y = 1) -> head (1) -> eyes (2, 3); one expression, 'aa', on a morph target. */
async function rig(): Promise<{ world: World; avatar: number; motion: VRMMotion; frame: (dt: number) => void }> {
  const core = await Core.create({ wasm });
  const world = core.createWorld();
  const trs = new Float32Array(Array.from({ length: 4 }, () => IDENTITY_TRS).flat());
  trs[1] = 1;
  const avatar = world.createAvatar(new Int32Array([-1, 0, 1, 1]), trs);
  const bones = new Int32Array(HUMAN_BONE_COUNT).fill(-1);
  bones.set([0, -1, -1, -1, -1, 1, 2, 3]);
  world.setHumanoid(avatar, bones);
  const map = { inputMaxValue: 90, outputScale: 90 };
  world.setLookAt(avatar, { type: LookAtType.Bone, offsetFromHeadBone: [0, 0, 0], horizontalInner: map, horizontalOuter: map, verticalDown: map, verticalUp: map });
  const morphPositions = new Float32Array(9);
  morphPositions[4] = 1;
  world.addPrimitive(avatar, { node: 0, skin: 0, material: 0, positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), morphTargetCount: 1, morphPositions });
  world.addExpression(avatar, {
    group: ExpressionGroup.Other,
    isBinary: false,
    overrideBlink: ExpressionOverride.None,
    overrideLookAt: ExpressionOverride.None,
    overrideMouth: ExpressionOverride.None,
    morphBinds: [{ node: 0, index: 0, weight: 1 }],
    colorBinds: [],
    uvBinds: [],
  });
  const tasks = new Set<(dt: number) => void>();
  const motion = new VRMMotion(
    ['aa'],
    () => world.motionOverlay(avatar),
    (task) => {
      tasks.add(task);
      return () => tasks.delete(task);
    },
  );
  const frame = (dt: number): void => {
    for (const task of tasks) task(dt);
    world.frame(dt, 10, 10);
  };
  return { world, avatar, motion, frame };
}

describe('motion layers', () => {
  it('lay rotations over the pose by weight, in order', async () => {
    const { world, avatar, motion, frame } = await rig();
    world.pose(avatar)[5 * 4 + 1] = Math.sin(Math.PI / 18); // head: 20 degrees about Y, by hand
    world.pose(avatar)[5 * 4 + 3] = Math.cos(Math.PI / 18);
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(20, 3);

    const a = motion.layer({ name: 'a' });
    a.setRotation('head', 0, S, 0, S); // 90 degrees
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(90, 3);
    expect(yawOf(world.nodeTrs(avatar), 0)).toBeCloseTo(0, 3); // the hips are not the layer's

    a.weight = 0.5;
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(55, 3);

    // A second layer at half weight covers half of what is under it.
    const b = motion.layer({ name: 'b', weight: 0.5 });
    b.setEuler('head', 0, 0, 0);
    a.weight = 1;
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(45, 3);
    a.weight = 0.5; // a covers half of 20 -> 55; b half of that -> 27.5
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(27.5, 2);
    expect(motion.find('b')).toBe(b);

    // Letting go of the bone, and removing the layers, gives it back.
    b.clearRotation('head');
    a.weight = 1;
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(90, 3);
    a.remove();
    b.remove();
    expect(motion.layers.length).toBe(0);
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(20, 3);
    expect(() => a.setRotation('nose' as never, 0, 0, 0, 1)).toThrow(/unknown humanoid bone/);
    world.destroy();
  });

  it('add on top of animation, fade and smooth', async () => {
    const { world, avatar, motion, frame } = await rig();
    const clip = world.addClip({
      tracks: [{ channel: Channel.Bone, interpolation: Interpolation.Linear, times: new Float32Array([0, 1]), values: new Float32Array([0, S, 0, S, 0, S, 0, S]) }],
      restHipsY: 0,
      expressionCount: 0,
    });
    world.addAction(avatar, clip); // hips held at 90 degrees
    const sway = motion.layer({ mode: 'add' });
    sway.setEuler('hips', 0, Math.PI / 6, 0);
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 0)).toBeCloseTo(120, 2);
    sway.weight = 0.5;
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 0)).toBeCloseTo(105, 2);

    // Hips position: replaced, then an offset on top.
    const move = motion.layer();
    move.setHipsPosition(0, 2, 0);
    sway.setHipsPosition(1, 0, 0);
    frame(0.016);
    expect(world.nodeTrs(avatar)[1]).toBeCloseTo(2, 4);
    expect(world.nodeTrs(avatar)[0]).toBeCloseTo(0.5, 4);
    sway.remove();

    // A fade is linear in time.
    move.fadeTo(0, 1);
    frame(0.25);
    expect(move.weight).toBeCloseTo(0.75, 5);
    frame(1);
    expect(move.weight).toBe(0);
    move.remove();

    // Smoothing: the first value is taken at once, later ones are approached.
    const smooth = motion.layer({ smoothing: 0.1 });
    smooth.setEuler('head', 0, 0, 0);
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(0, 3);
    smooth.setEuler('head', 0, Math.PI / 2, 0);
    frame(0.1);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(90 * (1 - Math.exp(-1)), 2);
    for (let i = 0; i < 100; i++) frame(0.05);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(90, 2);
    world.destroy();
  });

  it('drive expressions and the gaze', async () => {
    const { world, avatar, motion, frame } = await rig();
    const weights = world.expressionWeights(avatar);
    weights[0] = 0.2;
    const face = motion.layer();
    face.setExpression('aa', 1);
    face.setExpression('no such expression', 1); // ignored
    frame(0.016);
    const overlay = world.motionOverlay(avatar);
    expect(Array.from(overlay.subarray(MOTION_EXPRESSIONS, MOTION_EXPRESSIONS + 3))).toEqual([1, 1, 0]);
    expect(weights[0]).toBeCloseTo(0.2); // what was set by hand is kept underneath
    face.weight = 0.5;
    const extra = motion.layer({ mode: 'add' });
    extra.setExpression('aa', 0.1);
    frame(0.016);
    const mixed = world.motionOverlay(avatar);
    expect(mixed[MOTION_EXPRESSIONS]).toBeCloseTo(1);
    expect(mixed[MOTION_EXPRESSIONS + 1]).toBeCloseTo(0.5);
    expect(mixed[MOTION_EXPRESSIONS + 2]).toBeCloseTo(0.1);

    // Gaze: the layer's yaw wins over the one set by hand, by its weight.
    world.lookAtState(avatar)[LookAtState.Yaw] = 10;
    face.weight = 1;
    face.setLookAt(30, 0);
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 2)).toBeCloseTo(30, 2);
    face.weight = 0.5;
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 2)).toBeCloseTo(20, 2);
    face.clear();
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 2)).toBeCloseTo(10, 2);
    motion.dispose();
    world.destroy();
  });
});
