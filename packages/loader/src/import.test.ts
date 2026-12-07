import { describe, expect, it } from 'vitest';
import {
  animationFormat,
  guessHumanBones,
  loadAnimationFile,
  parseBvh,
  parseFbx,
  resolveHumanBones,
  retarget,
  type HumanBoneName,
  type Rig,
  type RigNode,
  type VrmAnimationData,
} from './index.ts';

type Quat = [number, number, number, number];

function qmul(a: ArrayLike<number>, b: ArrayLike<number>): Quat {
  return [
    a[3]! * b[0]! + a[0]! * b[3]! + a[1]! * b[2]! - a[2]! * b[1]!,
    a[3]! * b[1]! - a[0]! * b[2]! + a[1]! * b[3]! + a[2]! * b[0]!,
    a[3]! * b[2]! + a[0]! * b[1]! - a[1]! * b[0]! + a[2]! * b[3]!,
    a[3]! * b[3]! - a[0]! * b[0]! - a[1]! * b[1]! - a[2]! * b[2]!,
  ];
}
const conjugate = (q: ArrayLike<number>): Quat => [-q[0]!, -q[1]!, -q[2]!, q[3]!];
function axisAngle(axis: 0 | 1 | 2, degrees: number): Quat {
  const q: Quat = [0, 0, 0, Math.cos((degrees * Math.PI) / 360)];
  q[axis] = Math.sin((degrees * Math.PI) / 360);
  return q;
}
function rotate(q: ArrayLike<number>, v: ArrayLike<number>): number[] {
  const r = qmul(qmul(q, [v[0]!, v[1]!, v[2]!, 0]), conjugate(q));
  return [r[0], r[1], r[2]];
}
/** Both are the same rotation (q and -q are). */
function expectRotation(actual: ArrayLike<number>, expected: ArrayLike<number>): void {
  const dot = Math.abs(actual[0]! * expected[0]! + actual[1]! * expected[1]! + actual[2]! * expected[2]! + actual[3]! * expected[3]!);
  expect(dot, `[${Array.from(actual)}] is not [${Array.from(expected)}]`).toBeGreaterThan(1 - 1e-6);
}

/**
 * A small humanoid standing on the origin in a T-pose, +Y up, facing +Z
 * (its left is +X), every rest rotation the identity. `armsDown` lowers
 * the arms by that many degrees (an A-pose).
 */
function makeRig(armsDown = 0): Rig {
  const nodes: RigNode[] = [];
  const add = (name: string, parent: string | null, translation: number[]): void => {
    nodes.push({ name, parent: parent === null ? -1 : nodes.findIndex((n) => n.name === parent), translation, rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
  };
  const c = Math.cos((armsDown * Math.PI) / 180);
  const s = Math.sin((armsDown * Math.PI) / 180);
  add('Hips', null, [0, 90, 0]);
  add('Spine', 'Hips', [0, 10, 0]);
  add('Chest', 'Spine', [0, 15, 0]);
  add('Neck', 'Chest', [0, 20, 0]);
  add('Head', 'Neck', [0, 8, 0]);
  for (const [side, x] of [['Left', 1], ['Right', -1]] as const) {
    add(`${side}Shoulder`, 'Chest', [3 * x, 17, 0]);
    add(`${side}Arm`, `${side}Shoulder`, [10 * x, 0, 0]);
    add(`${side}ForeArm`, `${side}Arm`, [25 * c * x, -25 * s, 0]);
    add(`${side}Hand`, `${side}ForeArm`, [22 * c * x, -22 * s, 0]);
    add(`${side}HandMiddle1`, `${side}Hand`, [8 * c * x, -8 * s, 0]);
    add(`${side}UpLeg`, 'Hips', [9 * x, -5, 0]);
    add(`${side}Leg`, `${side}UpLeg`, [0, -40, 0]);
    add(`${side}Foot`, `${side}Leg`, [0, -40, 0]);
    add(`${side}ToeBase`, `${side}Foot`, [0, -5, 10]);
  }
  return { nodes, clips: [] };
}

/** One key per given node rotation (and hips position). */
function addClip(rig: Rig, rotations: Record<string, Quat>, hips?: number[]): void {
  const node = (name: string): number => rig.nodes.findIndex((n) => n.name === name);
  const clip = { name: 'clip', rotations: new Map(), translations: new Map() };
  for (const [name, q] of Object.entries(rotations)) clip.rotations.set(node(name), { times: new Float32Array([0]), values: new Float32Array(q), interpolation: 'LINEAR' });
  if (hips) clip.translations.set(node('Hips'), { times: new Float32Array([0]), values: new Float32Array(hips), interpolation: 'LINEAR' });
  rig.clips.push(clip);
}

/** The same rig and animation, the whole of it turned by `turn`. */
function turned(rig: Rig, turn: Quat): Rig {
  const around = (q: ArrayLike<number>): Quat => qmul(qmul(turn, q), conjugate(turn));
  return {
    nodes: rig.nodes.map((n) => ({ ...n, translation: rotate(turn, n.translation), rotation: around(n.rotation) })),
    clips: rig.clips.map((clip) => ({
      name: clip.name,
      rotations: new Map([...clip.rotations].map(([n, t]) => [n, { ...t, values: new Float32Array(around(t.values)) }])),
      translations: new Map([...clip.translations].map(([n, t]) => [n, { ...t, values: new Float32Array(rotate(turn, t.values)) }])),
    })),
  };
}

function run(rig: Rig, warnings: string[] = []): VrmAnimationData {
  return retarget(rig, rig.clips[0]!, resolveHumanBones(rig, {}, warnings), warnings);
}
function rotationOf(data: VrmAnimationData, bone: HumanBoneName): Float32Array {
  const track = data.tracks.find((t) => t.kind === 'rotation' && t.bone === bone);
  if (!track) throw new Error(`no track for ${bone}`);
  return track.values;
}
function hipsOf(data: VrmAnimationData): Float32Array {
  return data.tracks.find((t) => t.kind === 'hipsPosition')!.values;
}
function rotatedBones(data: VrmAnimationData): string[] {
  return data.tracks.flatMap((t) => (t.kind === 'rotation' ? [t.bone] : []));
}

describe('bone names', () => {
  const guess = (names: string[]): Record<string, string> => {
    // A chain, each name the child of the one before: only the names matter here.
    const nodes: RigNode[] = names.map((name, i) => ({ name, parent: i - 1, translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }));
    return Object.fromEntries([...guessHumanBones(nodes)].map(([bone, n]) => [bone, nodes[n]!.name]));
  };

  it('reads Mixamo, Biped, VRoid, Blender and motion-capture names', () => {
    expect(guess(['mixamorig:Hips', 'mixamorig:Spine', 'mixamorig:Spine1', 'mixamorig:Spine2', 'mixamorig:Neck', 'mixamorig:Head', 'mixamorig:LeftArm', 'mixamorig:LeftForeArm', 'mixamorig:LeftHandPinky2', 'mixamorig:RightUpLeg', 'mixamorig:RightLeg', 'mixamorig:RightToeBase'])).toEqual({
      hips: 'mixamorig:Hips', spine: 'mixamorig:Spine', chest: 'mixamorig:Spine1', upperChest: 'mixamorig:Spine2', neck: 'mixamorig:Neck', head: 'mixamorig:Head',
      leftUpperArm: 'mixamorig:LeftArm', leftLowerArm: 'mixamorig:LeftForeArm', leftLittleIntermediate: 'mixamorig:LeftHandPinky2',
      rightUpperLeg: 'mixamorig:RightUpLeg', rightLowerLeg: 'mixamorig:RightLeg', rightToes: 'mixamorig:RightToeBase',
    });
    expect(guess(['Bip001 Pelvis', 'Bip001 Spine', 'Bip001 Head', 'Bip001 L Clavicle', 'Bip001 L UpperArm', 'Bip001 L Forearm', 'Bip001 R Thigh', 'Bip001 R Calf', 'Bip001 R Foot', 'Bip001 R Toe0'])).toEqual({
      hips: 'Bip001 Pelvis', spine: 'Bip001 Spine', head: 'Bip001 Head', leftShoulder: 'Bip001 L Clavicle', leftUpperArm: 'Bip001 L UpperArm', leftLowerArm: 'Bip001 L Forearm',
      rightUpperLeg: 'Bip001 R Thigh', rightLowerLeg: 'Bip001 R Calf', rightFoot: 'Bip001 R Foot', rightToes: 'Bip001 R Toe0',
    });
    expect(guess(['J_Bip_C_Hips', 'J_Bip_C_Spine', 'J_Bip_C_Chest', 'J_Bip_C_UpperChest', 'J_Bip_C_Neck', 'J_Bip_C_Head', 'J_Bip_L_UpperArm', 'J_Bip_L_Thumb1', 'J_Bip_R_UpperLeg', 'J_Bip_R_LowerLeg'])).toMatchObject({
      hips: 'J_Bip_C_Hips', upperChest: 'J_Bip_C_UpperChest', neck: 'J_Bip_C_Neck', leftUpperArm: 'J_Bip_L_UpperArm', leftThumbMetacarpal: 'J_Bip_L_Thumb1', rightLowerLeg: 'J_Bip_R_LowerLeg',
    });
    expect(guess(['hips', 'spine', 'head', 'upper_arm.L', 'forearm.L', 'hand.L', 'thigh.R', 'shin.R', 'foot.R'])).toMatchObject({
      leftUpperArm: 'upper_arm.L', leftLowerArm: 'forearm.L', leftHand: 'hand.L', rightUpperLeg: 'thigh.R', rightLowerLeg: 'shin.R', rightFoot: 'foot.R',
    });
    // Joint names: the shoulder joint is the upper arm.
    expect(guess(['Hips', 'Chest', 'Head', 'LeftCollar', 'LeftShoulder', 'LeftElbow', 'LeftWrist', 'RightShoulder', 'RightElbow', 'RightHip', 'RightKnee', 'RightAnkle'])).toMatchObject({
      leftShoulder: 'LeftCollar', leftUpperArm: 'LeftShoulder', rightUpperArm: 'RightShoulder', leftLowerArm: 'LeftElbow', leftHand: 'LeftWrist', rightUpperLeg: 'RightHip', rightLowerLeg: 'RightKnee', rightFoot: 'RightAnkle',
    });
  });

  it('takes the bones from the options over the names', () => {
    const rig = makeRig();
    rig.nodes.find((n) => n.name === 'LeftArm')!.name = 'Bone.017';
    const warnings: string[] = [];
    const bones = resolveHumanBones(rig, { bones: { leftUpperArm: 'Bone.017', rightHand: null, head: 'Nothing' } }, warnings);
    expect(rig.nodes[bones.get('leftUpperArm')!]!.name).toBe('Bone.017');
    expect(bones.has('rightHand')).toBe(false);
    expect(rig.nodes[bones.get('head')!]!.name).toBe('Head');
    expect(warnings).toEqual(['the rig has no node named "Nothing" (given for head)']);
  });
});

describe('retargeting', () => {
  it('passes a T-pose rig through and keeps the rest height of the hips', () => {
    const rig = makeRig();
    const bend = axisAngle(2, 30);
    addClip(rig, { LeftArm: bend, Spine: axisAngle(0, 10), Hips: axisAngle(1, 45) }, [1, 95, 2]);
    const warnings: string[] = [];
    const data = run(rig, warnings);
    expectRotation(rotationOf(data, 'leftUpperArm'), bend);
    expectRotation(rotationOf(data, 'spine'), axisAngle(0, 10));
    expectRotation(rotationOf(data, 'hips'), axisAngle(1, 45));
    expect(Array.from(hipsOf(data))).toEqual([1, 95, 2]);
    expect(data.restHipsY).toBe(90);
    expect(warnings).toEqual([]);
  });

  it('undoes rest rotations baked into the joints', () => {
    // The left elbow joint drawn with its own axes turned: the motion is the same in the world.
    const rig = makeRig();
    const baked = axisAngle(1, 90);
    const elbow = rig.nodes.find((n) => n.name === 'LeftForeArm')!;
    const hand = rig.nodes.find((n) => n.name === 'LeftHand')!;
    elbow.rotation = baked;
    hand.translation = rotate(conjugate(baked), hand.translation);
    // Bending the elbow 40 degrees about the world's Y, on top of the rest rotation.
    const bend = axisAngle(1, 40);
    addClip(rig, { LeftForeArm: qmul(bend, baked), LeftHand: [0, 0, 0, 1] });
    const data = run(rig);
    expectRotation(rotationOf(data, 'leftLowerArm'), bend);
    expectRotation(rotationOf(data, 'leftHand'), [0, 0, 0, 1]);
  });

  it('turns a rig that is Z-up or faces another way', () => {
    const plain = makeRig();
    addClip(plain, { LeftArm: axisAngle(2, 30), RightUpLeg: axisAngle(0, -50), Hips: axisAngle(1, 20) }, [3, 92, -4]);
    const expected = run(plain);
    // Z up facing -Y (as Blender has it), and Y up facing -Z.
    for (const turn of [axisAngle(0, 90), axisAngle(1, 180)]) {
      const warnings: string[] = [];
      const data = run(turned(plain, turn), warnings);
      for (const bone of ['leftUpperArm', 'rightUpperLeg', 'hips'] as const) expectRotation(rotationOf(data, bone), rotationOf(expected, bone));
      Array.from(hipsOf(data)).forEach((v, i) => expect(v).toBeCloseTo(hipsOf(expected)[i]!, 4));
      expect(data.restHipsY).toBeCloseTo(90, 4);
      expect(warnings).toEqual(['the rig does not stand with +Y up and facing +Z; it is turned so that it does']);
    }
  });

  it('brings an A-pose rig to the T-pose', () => {
    // Held at rest, the arms hang 40 degrees down: that is what the avatar must show.
    const atRest = makeRig(40);
    const still: Quat = [0, 0, 0, 1];
    addClip(atRest, { LeftArm: still, LeftForeArm: still, LeftHand: still, RightArm: still, LeftShoulder: still });
    const warnings: string[] = [];
    const data = run(atRest, warnings);
    expectRotation(rotationOf(data, 'leftUpperArm'), axisAngle(2, -40));
    expectRotation(rotationOf(data, 'rightUpperArm'), axisAngle(2, 40));
    expectRotation(rotationOf(data, 'leftLowerArm'), still);
    expectRotation(rotationOf(data, 'leftHand'), still);
    expectRotation(rotationOf(data, 'leftShoulder'), still);
    expect(warnings).toEqual(['the rig rests with its left arm away from the T-pose; the difference is taken out', 'the rig rests with its right arm away from the T-pose; the difference is taken out']);

    // Raised to the T-pose, with the elbow bent forward: the avatar's arm is level and bent the same.
    const raised = makeRig(40);
    addClip(raised, { LeftArm: axisAngle(2, 40), LeftForeArm: axisAngle(1, -60) });
    const up = run(raised);
    expectRotation(rotationOf(up, 'leftUpperArm'), still);
    // The avatar's forearm, level at rest, points where the rig's does.
    const rigForearm = rotate(qmul(axisAngle(2, 40), axisAngle(1, -60)), [Math.cos((40 * Math.PI) / 180), -Math.sin((40 * Math.PI) / 180), 0]);
    const forearm = rotate(rotationOf(up, 'leftLowerArm'), [1, 0, 0]);
    forearm.forEach((v, i) => expect(v).toBeCloseTo(rigForearm[i]!, 4));
    expect(forearm[2]).toBeGreaterThan(0.5);
  });

  it('counts joints that are not bones into the bone below them', () => {
    // A twist joint between the upper arm and the forearm, and a root above the hips.
    const rig = makeRig();
    const index = (name: string): number => rig.nodes.findIndex((n) => n.name === name);
    rig.nodes.push({ name: 'ArmTwist', parent: index('LeftArm'), translation: [12, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
    rig.nodes[index('LeftForeArm')]!.parent = index('ArmTwist');
    rig.nodes[index('LeftForeArm')]!.translation = [13, 0, 0];
    rig.nodes.push({ name: 'Root', parent: -1, translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
    rig.nodes[0]!.parent = index('Root');
    addClip(rig, { ArmTwist: axisAngle(0, 50), LeftForeArm: axisAngle(1, -30), Root: axisAngle(1, 90) }, [0, 90, 10]);
    rig.clips[0]!.translations.set(index('Root'), { times: new Float32Array([0, 2]), values: new Float32Array([0, 0, 0, 4, 0, 0]), interpolation: 'LINEAR' });
    const warnings: string[] = [];
    const data = run(rig, warnings);
    expectRotation(rotationOf(data, 'leftLowerArm'), qmul(axisAngle(0, 50), axisAngle(1, -30)));
    // The root's turn is the hips' turn, and carries the hips' own offset round with it.
    expectRotation(rotationOf(data, 'hips'), axisAngle(1, 90));
    const hips = hipsOf(data);
    Array.from(hips).forEach((v, i) => expect(v).toBeCloseTo([10, 90, 0, 14, 90, 0][i]!, 4));
    expect(data.duration).toBe(2);
    expect(warnings).toEqual([]);
  });

  it('brings a rig that rests sitting to its feet', () => {
    const sitting = (): Rig => {
      const rig = makeRig();
      for (const side of ['Left', 'Right']) rig.nodes.find((n) => n.name === `${side}Leg`)!.translation = [0, 0, 40];
      return rig;
    };
    // Held at rest it sits: thighs forward, shins down.
    const atRest = sitting();
    const still: Quat = [0, 0, 0, 1];
    addClip(atRest, { LeftUpLeg: still, LeftLeg: still, LeftFoot: still, Hips: still });
    const warnings: string[] = [];
    const data = run(atRest, warnings);
    expectRotation(rotationOf(data, 'leftUpperLeg'), axisAngle(0, -90));
    expectRotation(rotationOf(data, 'leftLowerLeg'), axisAngle(0, 90));
    expectRotation(rotationOf(data, 'leftFoot'), still);
    expectRotation(rotationOf(data, 'hips'), still);
    // Its standing height is its legs laid straight: 5 + 40 + 40 + 5.
    expect(data.restHipsY).toBeCloseTo(90, 4);
    expect(warnings).toEqual(['the rig does not rest standing upright; the difference from a standing pose is taken out']);
    // Stood up (thighs turned down, knees straightened), the avatar stands as it rests.
    const stood = sitting();
    addClip(stood, { LeftUpLeg: axisAngle(0, 90), LeftLeg: axisAngle(0, -90) });
    const up = run(stood);
    expectRotation(rotationOf(up, 'leftUpperLeg'), still);
    expectRotation(rotationOf(up, 'leftLowerLeg'), still);
  });

  it('measures a rig that hangs from the origin by its legs', () => {
    const rig = makeRig();
    rig.nodes[0]!.translation = [0, 0, 0];
    addClip(rig, { Hips: [0, 0, 0, 1] }, [0, 88, 0]);
    const data = run(rig);
    expect(data.restHipsY).toBe(90); // 5 + 40 + 40 + 5
    expect(Array.from(hipsOf(data))).toEqual([0, 88, 0]);
  });

  it('refuses a rig without hips', () => {
    const rig: Rig = { nodes: [{ name: 'Cube', parent: -1, translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }], clips: [] };
    addClip(rig, { Cube: [0, 0, 0, 1] });
    expect(() => run(rig)).toThrow(/no hips bone/);
  });
});

// ---- BVH --------------------------------------------------------------------------

const BVH = `HIERARCHY
ROOT Hips
{
  OFFSET 0.0 0.0 0.0
  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation
  JOINT Chest
  {
    OFFSET 0 20 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    JOINT Head
    {
      OFFSET 0 30 0
      CHANNELS 3 Zrotation Xrotation Yrotation
      End Site
      {
        OFFSET 0 10 0
      }
    }
    JOINT LeftShoulder
    {
      OFFSET 15 25 0
      CHANNELS 3 Zrotation Xrotation Yrotation
      JOINT LeftElbow
      {
        OFFSET 25 0 0
        CHANNELS 3 Zrotation Xrotation Yrotation
        End Site
        {
          OFFSET 25 0 0
        }
      }
    }
    JOINT RightShoulder
    {
      OFFSET -15 25 0
      CHANNELS 3 Zrotation Xrotation Yrotation
      End Site
      {
        OFFSET -25 0 0
      }
    }
  }
  JOINT LeftHip
  {
    OFFSET 10 0 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    JOINT LeftKnee
    {
      OFFSET 0 -45 0
      CHANNELS 3 Zrotation Xrotation Yrotation
      End Site
      {
        OFFSET 0 -45 0
      }
    }
  }
  JOINT RightHip
  {
    OFFSET -10 0 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    End Site
    {
      OFFSET 0 -90 0
    }
  }
}
MOTION
Frames: 2
Frame Time: 0.04
0 90 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0  0 0 0
5 91 -2  0 0 90  30 20 0  0 0 0  -45 0 0  0 0 60  0 0 0  0 -30 0  0 0 0  0 0 0
`;

describe('BVH', () => {
  it('reads the skeleton and the frames', () => {
    const rig = parseBvh(BVH);
    expect(rig.nodes.map((n) => n.name)).toEqual(['Hips', 'Chest', 'Head', 'Head_end', 'LeftShoulder', 'LeftElbow', 'LeftElbow_end', 'RightShoulder', 'RightShoulder_end', 'LeftHip', 'LeftKnee', 'LeftKnee_end', 'RightHip', 'RightHip_end']);
    expect(rig.nodes.map((n) => n.parent)).toEqual([-1, 0, 1, 2, 1, 4, 5, 1, 7, 0, 9, 10, 0, 12]);
    expect(rig.nodes[4]!.translation).toEqual([15, 25, 0]);
    const clip = rig.clips[0]!;
    expect(clip.rotations.size).toBe(9);
    expect(Array.from(clip.rotations.get(0)!.times)).toEqual([0, Math.fround(0.04)]);
    expect(Array.from(clip.translations.get(0)!.values)).toEqual([0, 90, 0, 5, 91, -2]);
    // Channels multiply in the order they are listed: Z, then X, then Y.
    expectRotation(clip.rotations.get(1)!.values.subarray(4), qmul(axisAngle(2, 30), axisAngle(0, 20)));
    expectRotation(clip.rotations.get(0)!.values.subarray(4), axisAngle(1, 90));
    expectRotation(clip.rotations.get(1)!.values.subarray(0, 4), [0, 0, 0, 1]);
  });

  it('retargets through loadAnimationFile', async () => {
    const bytes = new TextEncoder().encode(BVH);
    expect(animationFormat(bytes)).toBe('bvh');
    const warnings: string[] = [];
    const [data] = await loadAnimationFile(bytes, {}, warnings);
    expect(data!.duration).toBeCloseTo(0.04, 6);
    expect(data!.restHipsY).toBe(90);
    expectRotation(rotationOf(data!, 'leftUpperArm').subarray(4), axisAngle(2, -45));
    expectRotation(rotationOf(data!, 'leftLowerArm').subarray(4), axisAngle(1, 60));
    expectRotation(rotationOf(data!, 'leftUpperLeg').subarray(4), axisAngle(0, -30));
    expectRotation(rotationOf(data!, 'spine').subarray(4), qmul(axisAngle(2, 30), axisAngle(0, 20)));
    expect(warnings).toEqual([]);
  });

  it('rejects files that are cut short', () => {
    expect(() => parseBvh(BVH.slice(0, BVH.lastIndexOf('5 91')) + '5 91')).toThrow(/2 frames of 30 numbers were promised/);
    expect(() => parseBvh('HIERARCHY\nROOT Hips\n{\n OFFSET 0 0')).toThrow(/ends early/);
  });
});

// ---- FBX --------------------------------------------------------------------------

type FbxValue = number | bigint | string | { array: 'd' | 'l'; values: number[] | bigint[]; compressed?: boolean };
interface FbxRecord {
  name: string;
  props?: FbxValue[];
  children?: FbxRecord[];
}

/** Writes a binary FBX file: enough of the format for a skeleton and its curves. */
async function writeFbx(records: FbxRecord[], version: number): Promise<Uint8Array> {
  const wide = version >= 7500;
  const head = wide ? 25 : 13;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const push = (bytes: Uint8Array): void => {
    chunks.push(bytes);
    size += bytes.length;
  };
  const make = (length: number, fill: (view: DataView) => void): Uint8Array => {
    const bytes = new Uint8Array(length);
    fill(new DataView(bytes.buffer));
    return bytes;
  };
  const encode = async (value: FbxValue): Promise<Uint8Array> => {
    if (typeof value === 'bigint') return make(9, (v) => (v.setUint8(0, 76), v.setBigInt64(1, value, true))); // L
    if (typeof value === 'number') return make(9, (v) => (v.setUint8(0, 68), v.setFloat64(1, value, true))); // D
    if (typeof value === 'string') {
      const text = new TextEncoder().encode(value);
      const out = make(5 + text.length, (v) => (v.setUint8(0, 83), v.setUint32(1, text.length, true))); // S
      out.set(text, 5);
      return out;
    }
    let data = make(value.values.length * 8, (v) => value.values.forEach((x, i) => (value.array === 'd' ? v.setFloat64(i * 8, x as number, true) : v.setBigInt64(i * 8, x as bigint, true))));
    if (value.compressed) data = new Uint8Array(await new Response(new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
    const out = make(13 + data.length, (v) => {
      v.setUint8(0, value.array.charCodeAt(0));
      v.setUint32(1, value.values.length, true);
      v.setUint32(5, value.compressed ? 1 : 0, true);
      v.setUint32(9, data.length, true);
    });
    out.set(data, 13);
    return out;
  };
  const write = async (record: FbxRecord): Promise<void> => {
    const props = await Promise.all((record.props ?? []).map(encode));
    const propsLength = props.reduce((sum, p) => sum + p.length, 0);
    const name = new TextEncoder().encode(record.name);
    const header = new Uint8Array(head + name.length);
    push(header);
    props.forEach(push);
    if (record.children) {
      for (const child of record.children) await write(child);
      push(new Uint8Array(head)); // the empty record that closes the list
    }
    // The header says where the record ends, known only now.
    const view = new DataView(header.buffer);
    if (wide) {
      view.setBigUint64(0, BigInt(size), true);
      view.setBigUint64(8, BigInt(props.length), true);
      view.setBigUint64(16, BigInt(propsLength), true);
    } else {
      view.setUint32(0, size, true);
      view.setUint32(4, props.length, true);
      view.setUint32(8, propsLength, true);
    }
    view.setUint8(head - 1, name.length);
    header.set(name, head);
  };
  const magic = new Uint8Array(27);
  magic.set(new TextEncoder().encode('Kaydara FBX Binary  \0'));
  magic.set([0x1a, 0x00], 21);
  new DataView(magic.buffer).setUint32(23, version, true);
  push(magic);
  for (const record of records) await write(record);
  push(new Uint8Array(head));
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** A Mixamo-like file: hips, a spine, a head, an arm and legs, with a take that turns the arm and moves the hips. */
function fbxScene(compressed: boolean, pivot = false): FbxRecord[] {
  const P = (name: string, x: number, y: number, z: number): FbxRecord => ({ name: 'P', props: [name, 'Vector3D', 'Vector', '', x, y, z] });
  const N = (name: string, value: number): FbxRecord => ({ name: 'P', props: [name, 'Number', '', 'A', value] });
  const model = (id: bigint, name: string, properties: FbxRecord[]): FbxRecord => ({ name: 'Model', props: [id, `${name}\0\x01Model`, 'LimbNode'], children: [{ name: 'Properties70', children: properties }] });
  const curve = (id: bigint, seconds: number[], values: number[]): FbxRecord => ({
    name: 'AnimationCurve',
    props: [id, '\0\x01AnimCurve', ''],
    children: [
      { name: 'KeyTime', props: [{ array: 'l', values: seconds.map((s) => BigInt(Math.round(s * 46186158000))), compressed }] },
      { name: 'KeyValueFloat', props: [{ array: 'd', values, compressed }] },
    ],
  });
  const C = (...props: FbxValue[]): FbxRecord => ({ name: 'C', props });
  return [
    {
      name: 'Objects',
      children: [
        model(1n, 'mixamorig:Hips', [P('Lcl Translation', 0, 100, 0)]),
        model(2n, 'mixamorig:Spine', [P('Lcl Translation', 0, 10, 0)]),
        model(3n, 'mixamorig:Head', [P('Lcl Translation', 0, 50, 0)]),
        // The arm's joint is drawn turned: a pre-rotation of 90 degrees about Z, undone by its rest rotation.
        model(4n, 'mixamorig:LeftArm', [P('Lcl Translation', 20, 40, 0), P('PreRotation', 0, 0, 90), P('Lcl Rotation', 0, 0, -90)]),
        model(5n, 'mixamorig:LeftForeArm', [P('Lcl Translation', 30, 0, 0)]),
        model(6n, 'mixamorig:LeftUpLeg', [P('Lcl Translation', 10, 0, 0)]),
        model(7n, 'mixamorig:RightUpLeg', [P('Lcl Translation', -10, 0, 0)]),
        model(8n, 'mixamorig:LeftFoot', [P('Lcl Translation', 0, -100, 0)]),
        { name: 'AnimationStack', props: [100n, 'wave\0\x01AnimStack', ''] },
        { name: 'AnimationLayer', props: [101n, 'BaseLayer\0\x01AnimLayer', ''] },
        { name: 'AnimationCurveNode', props: [110n, 'R\0\x01AnimCurveNode', ''], children: [{ name: 'Properties70', children: [N('d|X', 0), N('d|Y', 0), N('d|Z', -90)] }] },
        { name: 'AnimationCurveNode', props: [120n, 'T\0\x01AnimCurveNode', ''] },
        // The arm: Z from rest (-90) to -60 over a second that starts at 0.5 s; X and Y have no curve.
        curve(111n, [0.5, 1.5], [-90, -60]),
        curve(121n, [0.5, 1.0, 1.5], [0, 5, 0]),
        curve(122n, [0.5, 1.5], [100, 110]),
        // A root above the hips that turns a quarter about a point 10 to its side.
        ...(pivot ? [model(9n, 'Root', [P('Lcl Translation', 1, 2, 3), P('RotationPivot', 10, 0, 0)]), { name: 'AnimationCurveNode', props: [130n, 'R AnimCurveNode', ''] }, curve(131n, [0.5, 1.5], [0, 90])] : []),
      ],
    },
    {
      name: 'Connections',
      children: [
        C('OO', 1n, 0n), C('OO', 2n, 1n), C('OO', 3n, 2n), C('OO', 4n, 2n), C('OO', 5n, 4n), C('OO', 6n, 1n), C('OO', 7n, 1n), C('OO', 8n, 6n),
        C('OO', 101n, 100n), C('OO', 110n, 101n), C('OO', 120n, 101n),
        C('OP', 110n, 4n, 'Lcl Rotation'), C('OP', 120n, 1n, 'Lcl Translation'),
        C('OP', 111n, 110n, 'd|Z'), C('OP', 121n, 120n, 'd|X'), C('OP', 122n, 120n, 'd|Y'),
        ...(pivot ? [C('OO', 1n, 9n), C('OO', 130n, 101n), C('OP', 130n, 9n, 'Lcl Rotation'), C('OP', 131n, 130n, 'd|Z')] : []),
      ],
    },
  ];
}

describe('FBX', () => {
  it.each([
    [7400, false],
    [7500, true],
  ])('reads the skeleton and a take (version %i, compressed %s)', async (version, compressed) => {
    const bytes = await writeFbx(fbxScene(compressed), version);
    expect(animationFormat(bytes)).toBe('fbx');
    const warnings: string[] = [];
    const rig = await parseFbx(bytes, warnings);
    expect(rig.nodes.map((n) => n.name)).toEqual(['mixamorig:Hips', 'mixamorig:Spine', 'mixamorig:Head', 'mixamorig:LeftArm', 'mixamorig:LeftForeArm', 'mixamorig:LeftUpLeg', 'mixamorig:RightUpLeg', 'mixamorig:LeftFoot']);
    expect(rig.nodes.map((n) => n.parent)).toEqual([-1, 0, 1, 1, 3, 0, 0, 5]);
    // Pre-rotation times the rest rotation: no turn at all.
    expectRotation(rig.nodes[3]!.rotation, [0, 0, 0, 1]);
    const clip = rig.clips[0]!;
    expect(clip.name).toBe('wave');
    // Times start at the take's first key.
    const arm = clip.rotations.get(3)!;
    expect(Array.from(arm.times)).toEqual([0, 1]);
    expectRotation(arm.values.subarray(4), axisAngle(2, 30));
    const hips = clip.translations.get(0)!;
    expect(Array.from(hips.times)).toEqual([0, 0.5, 1]);
    // Keys where any axis has one; an axis without a curve stays at rest.
    expect(Array.from(hips.values)).toEqual([0, 100, 0, 5, 105, 0, 0, 110, 0]);

    const [data] = await loadAnimationFile(bytes, {}, warnings);
    expect(data!.name).toBe('wave');
    expect(data!.duration).toBe(1);
    expect(data!.restHipsY).toBe(100);
    expectRotation(rotationOf(data!, 'leftUpperArm').subarray(4), axisAngle(2, 30));
    expect(warnings).toEqual([]);
  });

  it('turns a node about its pivot', async () => {
    const warnings: string[] = [];
    const rig = await parseFbx(await writeFbx(fbxScene(false, true), 7400), warnings);
    const root = rig.nodes.findIndex((n) => n.name === 'Root');
    expect(rig.nodes[0]!.parent).toBe(root);
    // At rest the pivot changes nothing; turned a quarter about Z, the node has swung round the point (10, 0, 0).
    expect(rig.nodes[root]!.translation).toEqual([1, 2, 3]);
    const moved = rig.clips[0]!.translations.get(root)!;
    expect(Array.from(moved.times)).toEqual([0, 1]);
    Array.from(moved.values).forEach((v, i) => expect(v).toBeCloseTo([1, 2, 3, 11, -8, 3][i]!, 5));
    expectRotation(rig.clips[0]!.rotations.get(root)!.values.subarray(4), axisAngle(2, 90));
    expect(warnings).toEqual([]);

    // Retargeted, the hips swing round with it: a quarter turn, and from (1, 102, 3) to (11, -8, 3) + (-110, 0, 0).
    const [data] = await loadAnimationFile(await writeFbx(fbxScene(false, true), 7400));
    expectRotation(rotationOf(data!, 'hips').subarray(-4), axisAngle(2, 90));
    const hips = hipsOf(data!);
    Array.from(hips.subarray(0, 3)).forEach((v, i) => expect(v).toBeCloseTo([1, 102, 3][i]!, 4));
    Array.from(hips.subarray(-3)).forEach((v, i) => expect(v).toBeCloseTo([-99, -8, 3][i]!, 4));
  });

  it('says what to do with a text FBX and with a damaged file', async () => {
    const text = new TextEncoder().encode('; FBX 7.4.0 project file\nFBXHeaderExtension:  {\n}\n');
    expect(animationFormat(text)).toBe('fbx');
    await expect(loadAnimationFile(text)).rejects.toThrow(/export the file as binary FBX/);
    const bytes = await writeFbx(fbxScene(false), 7400);
    await expect(parseFbx(bytes.subarray(0, 400))).rejects.toThrow(/cut short|runs past the end/);
  });
});

// ---- glTF -------------------------------------------------------------------------

function makeGlb(json: object, bin: Uint8Array): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPadded = (jsonBytes.length + 3) & ~3;
  const binPadded = (bin.length + 3) & ~3;
  const out = new Uint8Array(28 + jsonPadded + binPadded);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, out.length, true);
  view.setUint32(12, jsonPadded, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonPadded);
  view.setUint32(20 + jsonPadded, binPadded, true);
  view.setUint32(24 + jsonPadded, 0x004e4942, true);
  out.set(bin, 28 + jsonPadded);
  return out;
}

/** The test rig as a .glb with one animation: the left arm turns and the hips rise. */
function rigGlb(extensions?: object): Uint8Array {
  const rig = makeRig();
  const bin = new Uint8Array(new Float32Array([0, 1, ...[0, 0, 0, 1], ...axisAngle(2, 30), ...[0, 90, 0], ...[0, 99, 0]]).buffer);
  const children = rig.nodes.map((_, i) => rig.nodes.flatMap((n, j) => (n.parent === i ? [j] : [])));
  const node = (name: string): number => rig.nodes.findIndex((n) => n.name === name);
  return makeGlb(
    {
      asset: { version: '2.0' },
      ...(extensions ? { extensions } : {}),
      nodes: rig.nodes.map((n, i) => ({ name: n.name, translation: n.translation, ...(children[i]!.length ? { children: children[i] } : {}) })),
      buffers: [{ byteLength: bin.length }],
      bufferViews: [{ buffer: 0, byteLength: bin.length }],
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 2, type: 'SCALAR' },
        { bufferView: 0, byteOffset: 8, componentType: 5126, count: 2, type: 'VEC4' },
        { bufferView: 0, byteOffset: 40, componentType: 5126, count: 2, type: 'VEC3' },
      ],
      animations: [
        {
          name: 'wave',
          samplers: [
            { input: 0, output: 1 },
            { input: 0, output: 2 },
          ],
          channels: [
            { sampler: 0, target: { node: node('LeftArm'), path: 'rotation' } },
            { sampler: 1, target: { node: node('Hips'), path: 'translation' } },
          ],
        },
      ],
    },
    bin,
  );
}

describe('glTF animations', () => {
  it('retargets a skeleton by its node names', async () => {
    const bytes = rigGlb();
    expect(animationFormat(bytes)).toBe('gltf');
    const [data] = await loadAnimationFile(bytes);
    expect(data!.name).toBe('wave');
    expect(data!.duration).toBe(1);
    expect(data!.restHipsY).toBe(90);
    expectRotation(rotationOf(data!, 'leftUpperArm').subarray(4), axisAngle(2, 30));
    expect(Array.from(hipsOf(data!))).toEqual([0, 90, 0, 0, 99, 0]);
  });

  it('takes the bones a VRM file names, and the bones option over those', async () => {
    const rig = makeRig();
    const node = (name: string): number => rig.nodes.findIndex((n) => n.name === name);
    // The file says the node called LeftArm is the right upper arm.
    const humanBones = { hips: { node: node('Hips') }, rightUpperArm: { node: node('LeftArm') } };
    const bytes = rigGlb({ VRMC_vrm: { humanoid: { humanBones } } });
    const [data] = await loadAnimationFile(bytes);
    expect(rotatedBones(data!)).toEqual(['rightUpperArm']);
    const [named] = await loadAnimationFile(bytes, { bones: { rightUpperArm: null, leftUpperArm: 'LeftArm' } });
    expect(rotatedBones(named!)).toEqual(['leftUpperArm']);
  });

  it('rejects what is not an animation file', async () => {
    await expect(loadAnimationFile(new TextEncoder().encode('hello'))).rejects.toThrow(/not an animation file/);
  });
});
