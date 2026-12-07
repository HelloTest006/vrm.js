import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Channel, ConstraintType, Core, ExpressionGroup, ExpressionOverride, HUMAN_BONE_COUNT, Interpolation, LookAtState, LookAtType, MOTION_EXPRESSIONS, type World } from '@vrmjs/core';
import { VRMMotion } from './motion.ts';

const wasm = readFileSync(new URL('../../core/dist/vrmjs_core.wasm', import.meta.url));
const IDENTITY_TRS = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
const S = Math.SQRT1_2;
/** The angle of a rotation about Y, in degrees, from a node's TRS. */
const yawOf = (trs: Float32Array, node: number): number => (2 * Math.atan2(trs[node * 10 + 4]!, trs[node * 10 + 6]!) * 180) / Math.PI;

/** hips (0, y = 1) -> head (1) -> eyes (2, 3), a tail (4) on the hips, and a probe (5) that copies the tail's rotation as the frame saw it; one expression, 'aa', on a morph target. */
async function rig(): Promise<{ world: World; avatar: number; motion: VRMMotion; frame: (dt: number) => void }> {
  const core = await Core.create({ wasm });
  const world = core.createWorld();
  const trs = new Float32Array(Array.from({ length: 6 }, () => IDENTITY_TRS).flat());
  trs[1] = 1;
  const avatar = world.createAvatar(new Int32Array([-1, 0, 1, 1, 0, -1]), trs);
  world.addConstraint(avatar, { type: ConstraintType.Rotation, source: 4, destination: 5, axis: 0, weight: 1 });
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
  const motion = new VRMMotion({
    expressionNames: ['aa'],
    nodeNames: ['hips', 'head', 'leftEye', 'rightEye', 'tail', 'probe'],
    overlay: () => world.motionOverlay(avatar),
    nodeOverlay: (count) => world.nodeMotion(avatar, count),
    finalPose: () => world.finalPose(avatar),
    finalExpressions: () => world.finalExpressions(avatar),
    schedule: (task) => {
      tasks.add(task);
      return () => tasks.delete(task);
    },
  });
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
    smooth.remove();

    // Linear following: at an even pace, there exactly when the time is up, and from wherever it is when set again.
    const even = motion.layer({ smoothing: 0.1, follow: 'linear' });
    even.setEuler('head', 0, 0, 0);
    even.setExpression('aa', 0);
    frame(0.016);
    even.setEuler('head', 0, Math.PI / 2, 0);
    even.setExpression('aa', 1);
    frame(0.025);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(22.5, 2);
    frame(0.025);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(45, 2);
    expect(world.motionOverlay(avatar)[MOTION_EXPRESSIONS]).toBeCloseTo(0.5, 4);
    even.setEuler('head', 0, 0, 0); // set again half way: back from 45 over the next 0.1 s
    frame(0.05);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(22.5, 2);
    frame(0.2);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(0, 2);
    world.destroy();
  });

  it('add about the bone own axes, as three.js does', async () => {
    const { world, avatar, motion, frame } = await rig();
    world.pose(avatar).set([0, S, 0, S], 5 * 4); // head turned 90 degrees
    const nod = motion.layer({ mode: 'add' });
    nod.setRotation('head', S, 0, 0, S); // a nod of 90 degrees
    frame(0.016);
    // turned * nod: the nod happens where the head now faces. (nod * turned would give z = +0.5.)
    const q = Array.from(world.nodeTrs(avatar).subarray(13, 17));
    expect(q[0]).toBeCloseTo(0.5, 5);
    expect(q[1]).toBeCloseTo(0.5, 5);
    expect(q[2]).toBeCloseTo(-0.5, 5);
    expect(q[3]).toBeCloseTo(0.5, 5);
    // Two added layers: the second turns on from the first.
    const roll = motion.layer({ mode: 'add' });
    roll.setRotation('head', 0, 0, S, S);
    nod.setRotation('head', 0, S, 0, S);
    world.pose(avatar).set([0, 0, 0, 1], 5 * 4);
    frame(0.016);
    const two = Array.from(world.nodeTrs(avatar).subarray(13, 17)); // (0,S,0,S) * (0,0,S,S)
    expect(two[0]).toBeCloseTo(0.5, 5);
    expect(two[1]).toBeCloseTo(0.5, 5);
    expect(two[2]).toBeCloseTo(0.5, 5);
    world.destroy();
  });

  it('blend values in and out, reorder, read back and fade away', async () => {
    const { world, avatar, motion, frame } = await rig();
    const layer = motion.layer({ name: 'hand', blend: 0.2 });
    layer.setEuler('head', 0, Math.PI / 2, 0);
    layer.setExpression('aa', 1);
    frame(0.1); // half way in
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(45, 2);
    expect(world.motionOverlay(avatar)[MOTION_EXPRESSIONS + 1]).toBeCloseTo(0.5, 5);
    frame(0.1);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(90, 2);
    expect(layer.bones).toEqual(['head']);
    expect(layer.expressions).toEqual(['aa']);
    expect(layer.getExpression('aa')).toBe(1);
    expect(layer.getRotation('head')![1]).toBeCloseTo(S, 6);
    expect(layer.getRotation('hips')).toBeNull();

    // Cleared: it eases out instead of jumping, and coming back mid-way carries on from there.
    layer.clearRotation('head');
    layer.clearExpression('aa');
    expect(layer.bones).toEqual([]);
    expect(layer.getExpression('aa')).toBeNull();
    frame(0.05);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(67.5, 2);
    layer.setEuler('head', 0, Math.PI / 2, 0);
    frame(0.05);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(90, 2);
    layer.clear();
    frame(0.3);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(0, 3);
    expect(world.motionOverlay(avatar)[MOTION_EXPRESSIONS + 1]).toBe(0);

    // Order: the layer on top wins; moving it under the other gives that one the say.
    const low = motion.layer({ name: 'low' });
    const high = motion.layer({ name: 'high' });
    low.setEuler('head', 0, 0.2, 0);
    high.setEuler('head', 0, 0.6, 0);
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo((0.6 * 180) / Math.PI, 2);
    expect(high.index).toBe(2);
    high.moveTo(0);
    expect(motion.layers.map((l) => l.name)).toEqual(['high', 'hand', 'low']);
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo((0.2 * 180) / Math.PI, 2);
    high.moveTo(Infinity);
    expect(high.index).toBe(2);

    // Removal with a fade: the layer goes once it has faded, and what is under it shows meanwhile.
    high.remove(0.2);
    frame(0.1);
    expect(high.removed).toBe(false);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo((0.4 * 180) / Math.PI, 1);
    frame(0.1);
    expect(high.removed).toBe(true);
    expect(motion.layers.map((l) => l.name)).toEqual(['hand', 'low']);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo((0.2 * 180) / Math.PI, 2);
    motion.clear();
    expect(motion.layers.length).toBe(0);
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 1)).toBeCloseTo(0, 3);
    world.destroy();
  });

  it('reach nodes outside the humanoid, add to the gaze, clamp expressions and read the result back', async () => {
    const { world, avatar, motion, frame } = await rig();
    const tailYaw = (): number => yawOf(world.nodeTrs(avatar), 4);
    // The tail as the frame drew it: its own transform is not written to, but the probe copies what was used.
    const tailWorld = (): number => yawOf(world.nodeTrs(avatar), 5);
    world.nodeTrs(avatar).set([0, Math.sin(Math.PI / 18), 0, Math.cos(Math.PI / 18)], 43); // the tail, 20 degrees by hand
    const wag = motion.layer({ name: 'wag' });
    wag.setNodeRotation('tail', 0, S, 0, S);
    frame(0.016);
    expect(tailWorld()).toBeCloseTo(90, 2);
    expect(tailYaw()).toBeCloseTo(20, 3); // what was set by hand is kept underneath
    wag.weight = 0.5;
    frame(0.016);
    expect(tailWorld()).toBeCloseTo(55, 2);
    const more = motion.layer({ mode: 'add' });
    more.setNodeRotation(4, 0, Math.sin(Math.PI / 36), 0, Math.cos(Math.PI / 36)); // 10 degrees on top
    frame(0.016);
    expect(tailWorld()).toBeCloseTo(65, 2);
    expect(wag.nodes).toEqual([4]);
    expect(wag.getNodeRotation('tail')![1]).toBeCloseTo(S, 6);
    expect(() => wag.setNodeRotation('wing', 0, 0, 0, 1)).toThrow(/unknown node/);
    wag.clearNodeRotation('tail');
    more.remove();
    frame(0.016);
    expect(tailWorld()).toBeCloseTo(20, 2);

    // The gaze: an added layer turns the eyes on from wherever they look.
    world.lookAtState(avatar)[LookAtState.Yaw] = 10;
    const glance = motion.layer({ mode: 'add' });
    glance.setLookAt(15, 0);
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 2)).toBeCloseTo(25, 2);
    glance.weight = 0.2;
    wag.setLookAt(30, 0); // replaced at half weight: 20, then 3 more
    frame(0.016);
    expect(yawOf(world.nodeTrs(avatar), 2)).toBeCloseTo(23, 2);

    // The result of it all can be read back; expressions that add up stay within 0-1.
    world.pose(avatar).set([0, Math.sin(Math.PI / 18), 0, Math.cos(Math.PI / 18)], 5 * 4);
    wag.weight = 1;
    wag.setEuler('head', 0, Math.PI / 2, 0);
    wag.setExpression('aa', 0.8);
    glance.setExpression('aa', 3);
    glance.weight = 1;
    wag.setHipsPosition(0, 2, 0);
    frame(0.016);
    expect(motion.getRotation('head')[1]).toBeCloseTo(S, 5);
    expect(world.pose(avatar)[5 * 4 + 1]).toBeCloseTo(Math.sin(Math.PI / 18), 6);
    expect(motion.getHipsPosition()).toEqual([0, 2, 0]);
    expect(motion.getExpression('aa')).toBe(1);
    expect(motion.getExpression('none')).toBe(0);
    motion.clear();
    frame(0.016);
    expect(motion.getRotation('head')[1]).toBeCloseTo(Math.sin(Math.PI / 18), 5);
    expect(motion.getExpression('aa')).toBe(0);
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
