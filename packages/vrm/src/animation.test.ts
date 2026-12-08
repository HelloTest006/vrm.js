import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Core, HUMAN_BONE_COUNT, type World } from '@vrmjs/core';
import type { VrmAnimationData } from '@vrmjs/loader';
import { VRMAnimation, playOn, type PlayOptions, type VRMAnimationAction } from './animation.ts';
import type { Engine } from './engine.ts';
import { CoreView } from './view.ts';

const wasm = readFileSync(new URL('../../core/dist/vrmjs_core.wasm', import.meta.url));
const IDENTITY_TRS = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];

/** A two second clip that walks the hips along X and Z. */
const data = (): VrmAnimationData => ({
  name: 'walk',
  duration: 2,
  restHipsY: 1,
  tracks: [
    { kind: 'hipsPosition', interpolation: 'LINEAR', times: new Float32Array([0, 2]), values: new Float32Array([0, 1, 0, 1, 1.5, 2]) },
    { kind: 'rotation', bone: 'leftUpperArm', interpolation: 'LINEAR', times: new Float32Array([0, 2]), values: new Float32Array([0, 0, 0, 1, 0, 0, Math.SQRT1_2, Math.SQRT1_2]) },
  ],
});

async function rig(): Promise<{
  world: World;
  engine: Engine;
  avatar: number;
  tasks: Set<(dt: number) => void>;
  frame: (dt: number) => void;
  play: (animation: VRMAnimation, options?: PlayOptions) => VRMAnimationAction;
}> {
  const core = await Core.create({ wasm });
  const world = core.createWorld();
  const trs = new Float32Array([IDENTITY_TRS, IDENTITY_TRS, IDENTITY_TRS].flat());
  trs[1] = 1;
  const avatar = world.createAvatar(new Int32Array([-1, 0, 0]), trs);
  const bones = new Int32Array(HUMAN_BONE_COUNT).fill(-1);
  bones[0] = 0;
  bones[18] = 1; // leftUpperArm
  bones[22] = 2; // rightUpperArm
  world.setHumanoid(avatar, bones);
  const tasks = new Set<(dt: number) => void>();
  const engine = {
    world,
    addFrameTask: (task: (dt: number) => void) => {
      tasks.add(task);
      return () => void tasks.delete(task);
    },
  } as unknown as Engine;
  const view = new CoreView(core.memory, () => world.actions(avatar));
  const frame = (dt: number): void => {
    for (const task of tasks) task(dt);
    world.frame(dt, 10, 10);
  };
  const play = (animation: VRMAnimation, options: PlayOptions = {}): VRMAnimationAction => {
    const action = playOn(world, avatar, animation, new Map(), view, options);
    view.invalidate();
    return action;
  };
  return { world, engine, avatar, tasks, frame, play };
}

describe('animation copies', () => {
  it('in place holds the hips over their start; root motion says what was taken out', async () => {
    const { world, engine, avatar, frame, play } = await rig();
    const walk = VRMAnimation.create(engine, data());
    expect(walk.restHipsY).toBe(1);
    expect(walk.rootMotion(1)).toEqual([0.5, 0, 1]);
    expect(walk.rootTravel(2)).toEqual([2, 0, 4]);
    const still = walk.inPlace();
    expect(still.handle).not.toBe(walk.handle);
    expect(still.duration).toBe(2);
    expect(still.rootTravel()).toEqual([0, 0, 0]);
    const action = play(still, { loop: false });
    frame(1);
    expect(action.time).toBeCloseTo(1);
    const hips = world.nodeTrs(avatar).subarray(0, 3);
    expect(hips[0]).toBeCloseTo(0);
    expect(hips[1]).toBeCloseTo(1.25);
    expect(hips[2]).toBeCloseTo(0);
    action.stop();
    play(walk, { loop: false, time: 1 });
    frame(0);
    expect(world.nodeTrs(avatar)[0]).toBeCloseTo(0.5);
  });

  it('mirrored turns the other arm the other way', async () => {
    const { world, engine, avatar, frame, play } = await rig();
    const walk = VRMAnimation.create(engine, data());
    play(walk.mirrored(), { loop: false, time: 2 });
    frame(0);
    const trs = world.nodeTrs(avatar);
    expect(trs[10 + 5]).toBeCloseTo(0); // the left arm rests
    expect(trs[20 + 5]).toBeCloseTo(-Math.SQRT1_2); // the right arm: about -Z
    expect(trs[0]).toBeCloseTo(-1); // the hips go the other way
  });

  it('toVRMA loads back as the same clip', async () => {
    const { engine } = await rig();
    const walk = VRMAnimation.create(engine, data());
    const copy = await VRMAnimation.load(walk.toVRMA(), { engine });
    expect(copy.name).toBe('walk');
    expect(copy.duration).toBe(2);
    expect(copy.restHipsY).toBeCloseTo(1);
    expect(copy.data.tracks.length).toBe(2);
    expect(copy.rootTravel()).toEqual([1, 0, 2]);
  });
});

describe('action events', () => {
  it('a looping action reports each loop and the times it passes', async () => {
    const { engine, tasks, frame, play } = await rig();
    const walk = VRMAnimation.create(engine, data());
    const log: string[] = [];
    const action = play(walk, { onLoop: () => log.push('loop') });
    action.addEvent(0, () => log.push('start'));
    action.addEvent(0.5, () => log.push('step'));
    const off = action.addEvent(1.5, () => log.push('late'));
    expect(tasks.size).toBe(1);
    frame(0.25);
    expect(log).toEqual(['start']);
    frame(0.25); // to 0.5 exactly: passed
    expect(log).toEqual(['start', 'step']);
    frame(1.25); // to 1.75
    expect(log).toEqual(['start', 'step', 'late']);
    frame(0.5); // around the end, to 0.25
    expect(log).toEqual(['start', 'step', 'late', 'loop', 'start']);
    expect(action.time).toBeCloseTo(0.25);
    off();
    log.length = 0;
    frame(4.5); // two whole passes and a bit more
    expect(log).toEqual(['step', 'loop', 'start', 'step', 'loop', 'start', 'step']);
    log.length = 0;
    action.time = 1.9; // a jump passes nothing
    frame(0);
    expect(log).toEqual([]);
    action.stop();
    expect(tasks.size).toBe(0);
    frame(1);
    expect(log).toEqual([]);
  });

  it('plays backwards through events and the start', async () => {
    const { engine, frame, play } = await rig();
    const walk = VRMAnimation.create(engine, data());
    const log: string[] = [];
    const action = play(walk, { speed: -1, time: 1, onLoop: () => log.push('loop') });
    action.addEvent(0.5, () => log.push('a'));
    action.addEvent(1.5, () => log.push('b'));
    frame(0.75); // to 0.25
    expect(log).toEqual(['a']);
    frame(1); // through 0, to 1.25
    expect(log).toEqual(['a', 'loop', 'b']);
    expect(action.time).toBeCloseTo(1.25);
  });

  it('an action that does not loop finishes once, and again after a rewind', async () => {
    const { engine, tasks, frame, play } = await rig();
    const walk = VRMAnimation.create(engine, data());
    let finishes = 0;
    let loops = 0;
    const action = play(walk, { loop: false, onFinish: () => finishes++, onLoop: () => loops++ });
    let result: boolean | null = null;
    void action.finished.then((value) => (result = value));
    frame(1.5);
    expect(finishes).toBe(0);
    frame(1);
    expect(finishes).toBe(1);
    expect(action.time).toBe(2);
    await Promise.resolve();
    expect(result).toBe(true);
    frame(1);
    frame(1);
    expect(finishes).toBe(1);
    action.time = 0.5;
    frame(1);
    expect(finishes).toBe(1);
    frame(1);
    expect(finishes).toBe(2);
    expect(loops).toBe(0);
    action.stop();
    expect(tasks.size).toBe(0);
    expect(await action.finished).toBe(true);
  });

  it('finished resolves false when the action is stopped, faded out, or its clip disposed', async () => {
    const { engine, tasks, frame, play } = await rig();
    const walk = VRMAnimation.create(engine, data());
    const stopped = play(walk);
    const first = stopped.finished;
    stopped.stop();
    expect(await first).toBe(false);
    const crossed = play(walk);
    const next = crossed.crossFadeTo(play(walk, { weight: 0 }), 0);
    expect(await crossed.finished).toBe(false);
    next.stop();

    const faded = play(walk, { loop: false });
    const second = faded.finished;
    faded.stop(0.5);
    frame(0.25);
    expect(faded.active).toBe(true);
    frame(0.5);
    frame(0.1); // the fade is over: the action is taken off
    expect(faded.active).toBe(false);
    expect(await second).toBe(false);

    const orphan = play(walk);
    const third = orphan.finished;
    walk.dispose();
    frame(0.1);
    expect(await third).toBe(false);
    expect(orphan.active).toBe(false);
    expect(tasks.size).toBe(0);
    // Asking afterwards settles at once, without watching anything.
    expect(await orphan.finished).toBe(false);
    orphan.onLoop = () => {};
    expect(tasks.size).toBe(0);
  });

  it('an action nobody listens to schedules nothing', async () => {
    const { engine, tasks, world, avatar, frame, play } = await rig();
    const walk = VRMAnimation.create(engine, data());
    const action = play(walk);
    expect(tasks.size).toBe(0);
    const gone = play(walk, { onLoop: () => {} });
    expect(tasks.size).toBe(1);
    void action;
    // The avatar goes away under a watched action: the watch ends.
    const settled = gone.finished;
    world.destroyAvatar(avatar);
    frame(0.1);
    expect(tasks.size).toBe(0);
    expect(await settled).toBe(false);
  });
});
