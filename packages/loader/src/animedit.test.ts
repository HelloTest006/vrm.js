import { describe, expect, it } from 'vitest';
import { inPlaceAnimation, loadAnimations, mirrorAnimation, rootMotionAt, sampleHipsPosition, writeVrma, type VrmAnimationData } from './index.ts';

const S = Math.SQRT1_2;

/** A two second clip: a walk forward and to the side, an arm and a leg turning, a blink, a look. */
function clip(): VrmAnimationData {
  return {
    name: 'walk',
    duration: 2,
    restHipsY: 0.9,
    tracks: [
      { kind: 'hipsPosition', interpolation: 'LINEAR', times: new Float32Array([0, 1, 2]), values: new Float32Array([0.1, 0.9, 0.2, 0.5, 0.8, 1.2, 0.9, 0.95, 2.2]) },
      { kind: 'rotation', bone: 'leftUpperArm', interpolation: 'LINEAR', times: new Float32Array([0, 2]), values: new Float32Array([0, 0, 0, 1, 0.1, 0.2, 0.3, Math.sqrt(1 - 0.14)]) },
      { kind: 'rotation', bone: 'rightUpperLeg', interpolation: 'STEP', times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 1, S, 0, 0, S]) },
      { kind: 'rotation', bone: 'head', interpolation: 'CUBICSPLINE', times: new Float32Array([0, 2]), values: new Float32Array([0, 0, 0, 0, 0, 0, 0, 1, 0, 0.1, 0, 0, 0, 0.2, 0, 0, 0, S, 0, S, 0, 0, 0, 0]) },
      { kind: 'expression', expression: 'blinkLeft', interpolation: 'LINEAR', times: new Float32Array([0, 0.5, 1]), values: new Float32Array([0, 1, 0]) },
      { kind: 'expression', expression: 'myCustom', interpolation: 'LINEAR', times: new Float32Array([0, 1]), values: new Float32Array([0.25, 0.75]) },
      { kind: 'lookAt', interpolation: 'LINEAR', times: new Float32Array([0, 1]), values: new Float32Array([0, 0, 0, 1, 0, 0.2, 0.1, Math.sqrt(1 - 0.05)]) },
    ],
  };
}

function expectSame(a: VrmAnimationData, b: VrmAnimationData): void {
  expect(b.name).toBe(a.name);
  expect(b.duration).toBeCloseTo(a.duration, 6);
  expect(b.restHipsY).toBeCloseTo(a.restHipsY, 6);
  expect(b.tracks.length).toBe(a.tracks.length);
  const key = (t: VrmAnimationData['tracks'][number]): string => (t.kind === 'rotation' ? `rotation:${t.bone}` : t.kind === 'expression' ? `expression:${t.expression}` : t.kind);
  for (const track of a.tracks) {
    const other = b.tracks.find((t) => key(t) === key(track));
    expect(other, key(track)).toBeDefined();
    expect(other!.interpolation).toBe(track.interpolation);
    expect(Array.from(other!.times)).toEqual(Array.from(track.times));
    expect(other!.values.length).toBe(track.values.length);
    for (let i = 0; i < track.values.length; i++) expect(other!.values[i]).toBeCloseTo(track.values[i]!, 6);
  }
}

describe('animation edits', () => {
  it('in place keeps the hips over their start and their height', () => {
    const source = clip();
    const fixed = inPlaceAnimation(source);
    const hips = fixed.tracks.find((t) => t.kind === 'hipsPosition')!;
    expect(Array.from(hips.values)).toEqual(Array.from(new Float32Array([0.1, 0.9, 0.2, 0.1, 0.8, 0.2, 0.1, 0.95, 0.2])));
    // The source is untouched, and so is everything else.
    expect(source.tracks[0]!.values[3]).toBeCloseTo(0.5);
    expectSame({ ...source, tracks: source.tracks.slice(1) }, { ...fixed, tracks: fixed.tracks.slice(1) });
    expect(rootMotionAt(fixed, 2)).toEqual([0, 0, 0]);
  });

  it('in place zeroes the tangents of a cubic spline', () => {
    const data: VrmAnimationData = {
      name: 'c', duration: 1, restHipsY: 1,
      tracks: [{ kind: 'hipsPosition', interpolation: 'CUBICSPLINE', times: new Float32Array([0, 1]), values: new Float32Array([9, 9, 9, 1, 2, 3, 4, 5, 6, 7, 8, 9, 5, 2.5, 7, 1, 1, 1]) }],
    };
    const v = inPlaceAnimation(data).tracks[0]!.values;
    expect(Array.from(v)).toEqual([0, 9, 0, 1, 2, 3, 0, 5, 0, 0, 8, 0, 1, 2.5, 3, 0, 1, 0]);
  });

  it('root motion is the travel over the ground from the start', () => {
    const data = clip();
    const at = (t: number): number[] => rootMotionAt(data, t).map((v) => Math.round(v * 1e5) / 1e5);
    expect(at(0)).toEqual([0, 0, 0]);
    expect(at(0.5)).toEqual([0.2, 0, 0.5]);
    expect(at(2)).toEqual([0.8, 0, 2]);
    expect(at(5)).toEqual([0.8, 0, 2]);
    expect(at(-1)).toEqual([0, 0, 0]);
    expect(sampleHipsPosition(data, 1.5)![1]).toBeCloseTo(0.875);
    expect(rootMotionAt({ ...data, tracks: data.tracks.slice(1) }, 1)).toEqual([0, 0, 0]);
  });

  it('mirroring swaps the sides and reverses the turns about Y and Z', () => {
    const mirrored = mirrorAnimation(clip());
    const arm = mirrored.tracks.find((t) => t.kind === 'rotation' && t.bone === 'rightUpperArm')!;
    expect(arm).toBeDefined();
    expect(arm.values[4]).toBeCloseTo(0.1);
    expect(arm.values[5]).toBeCloseTo(-0.2);
    expect(arm.values[6]).toBeCloseTo(-0.3);
    expect(mirrored.tracks.some((t) => t.kind === 'rotation' && t.bone === 'leftUpperLeg')).toBe(true);
    expect(mirrored.tracks.some((t) => t.kind === 'rotation' && t.bone === 'head')).toBe(true);
    expect(mirrored.tracks.some((t) => t.kind === 'expression' && t.expression === 'blinkRight')).toBe(true);
    expect(mirrored.tracks.some((t) => t.kind === 'expression' && t.expression === 'myCustom')).toBe(true);
    const hips = mirrored.tracks.find((t) => t.kind === 'hipsPosition')!;
    expect(Array.from(hips.values.subarray(3, 6))).toEqual(Array.from(new Float32Array([-0.5, 0.8, 1.2])));
    const look = mirrored.tracks.find((t) => t.kind === 'lookAt')!;
    expect(look.values[5]).toBeCloseTo(-0.2);
  });

  it('mirroring twice gives the animation back', () => {
    expectSame(clip(), mirrorAnimation(mirrorAnimation(clip())));
  });
});

describe('writing .vrma', () => {
  it('reads back as the same animation', () => {
    const source = clip();
    const warnings: string[] = [];
    const loaded = loadAnimations(writeVrma(source), warnings);
    expect(warnings).toEqual([]);
    expect(loaded.length).toBe(1);
    expectSame(source, loaded[0]!);
  });

  it('keeps the length of a clip that is longer than its keys, and an empty one', () => {
    const source = { ...clip(), duration: 3.5 };
    const loaded = loadAnimations(writeVrma(source))[0]!;
    expectSame(source, loaded);
    const empty = loadAnimations(writeVrma({ name: 'empty', duration: 1.25, restHipsY: 1, tracks: [] }))[0]!;
    expect(empty.tracks).toEqual([]);
    expect(empty.duration).toBeCloseTo(1.25);
  });

  it('is a well-formed GLB with the extension, bones and expressions in place', () => {
    const bytes = writeVrma(clip());
    const view = new DataView(bytes);
    expect(view.getUint32(0, true)).toBe(0x46546c67);
    expect(view.getUint32(8, true)).toBe(bytes.byteLength);
    const jsonLength = view.getUint32(12, true);
    expect(jsonLength % 4).toBe(0);
    const gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, jsonLength)));
    expect(view.getUint32(20 + jsonLength, true)).toBe(gltf.buffers[0].byteLength);
    const ext = gltf.extensions.VRMC_vrm_animation;
    expect(ext.specVersion).toBe('1.0');
    expect(gltf.nodes[ext.humanoid.humanBones.hips.node].translation[1]).toBeCloseTo(0.9);
    expect(Object.keys(ext.humanoid.humanBones).length).toBe(55);
    expect(Object.keys(ext.expressions.preset)).toEqual(['blinkLeft']);
    expect(Object.keys(ext.expressions.custom)).toEqual(['myCustom']);
    expect(gltf.nodes[ext.lookAt.node].name).toBe('lookAt');
    // Every node is in the scene exactly once.
    const seen = new Set<number>();
    const walk = (n: number): void => {
      expect(seen.has(n)).toBe(false);
      seen.add(n);
      (gltf.nodes[n].children ?? []).forEach(walk);
    };
    gltf.scenes[0].nodes.forEach(walk);
    expect(seen.size).toBe(gltf.nodes.length);
    for (const sampler of gltf.animations[0].samplers) {
      expect(gltf.accessors[sampler.input].min).toBeDefined();
      expect(gltf.accessors[sampler.input].max).toBeDefined();
    }
  });
});
