// BVH (Biovision Hierarchy) motion-capture files: a skeleton as a tree of
// joints with offsets, then one line of numbers per frame.
import { LoaderError } from './glb.ts';
import type { Rig, RigNode } from './retarget.ts';

type Quat = [number, number, number, number];

function qmul(a: Quat, b: Quat): Quat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

export function isBvh(text: string): boolean {
  return /^\s*HIERARCHY\b/.test(text);
}

/** Parses a BVH file into a rig with one clip. */
export function parseBvh(text: string, name = 'animation'): Rig {
  const tokens = text.split(/\s+/).filter(Boolean);
  let at = 0;
  const next = (): string => {
    if (at >= tokens.length) throw new LoaderError('the BVH file ends early');
    return tokens[at++]!;
  };
  const expect = (word: string): void => {
    const got = next();
    if (got.toUpperCase() !== word.toUpperCase()) throw new LoaderError(`BVH: expected "${word}", found "${got}"`);
  };
  const number = (): number => {
    const value = Number(next());
    if (Number.isNaN(value)) throw new LoaderError(`BVH: "${tokens[at - 1]}" is not a number`);
    return value;
  };

  const nodes: RigNode[] = [];
  // Per joint, the channels in file order: 0-2 X/Y/Z position, 3-5 X/Y/Z rotation.
  const channels: number[][] = [];
  const joint = (parent: number, end: boolean): void => {
    const index = nodes.length;
    const jointName = end ? `${nodes[parent]!.name}_end` : next();
    if (end) next(); // 'Site'
    expect('{');
    expect('OFFSET');
    nodes.push({ name: jointName, parent, translation: [number(), number(), number()], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
    channels.push([]);
    for (;;) {
      const word = next().toUpperCase();
      if (word === '}') return;
      if (word === 'CHANNELS') {
        const count = number();
        for (let i = 0; i < count; i++) {
          const channel = /^([XYZ])(position|rotation)$/i.exec(next());
          if (!channel) throw new LoaderError(`BVH: unknown channel "${tokens[at - 1]}"`);
          channels[index]!.push('XYZ'.indexOf(channel[1]!.toUpperCase()) + (channel[2]!.toLowerCase() === 'rotation' ? 3 : 0));
        }
      } else if (word === 'JOINT') joint(index, false);
      else if (word === 'END') joint(index, true);
      else throw new LoaderError(`BVH: unexpected "${word}" in a joint`);
    }
  };
  expect('HIERARCHY');
  while (tokens[at]?.toUpperCase() === 'ROOT') {
    at++;
    joint(-1, false);
  }
  expect('MOTION');
  expect('Frames:');
  const frames = number();
  expect('Frame');
  expect('Time:');
  const frameTime = number();
  const perFrame = channels.reduce((sum, list) => sum + list.length, 0);
  if (tokens.length - at < frames * perFrame) throw new LoaderError(`BVH: ${frames} frames of ${perFrame} numbers were promised, fewer are there`);

  const times = new Float32Array(frames);
  for (let f = 0; f < frames; f++) times[f] = f * frameTime;
  const rig: Rig = { nodes, clips: [{ name, rotations: new Map(), translations: new Map() }] };
  const clip = rig.clips[0]!;
  const half = Math.PI / 360;
  let column = 0;
  nodes.forEach((_, n) => {
    const list = channels[n]!;
    if (list.length === 0) return;
    const rotations = list.some((c) => c >= 3) ? new Float32Array(frames * 4) : null;
    const positions = list.some((c) => c < 3) ? new Float32Array(frames * 3) : null;
    let previous: Quat | null = null;
    for (let f = 0; f < frames; f++) {
      const base = at + f * perFrame + column;
      // The rotations multiply in the order the channels are listed.
      let q: Quat = [0, 0, 0, 1];
      const p = [...nodes[n]!.translation];
      list.forEach((channel, i) => {
        const value = Number(tokens[base + i]);
        if (channel < 3) p[channel] = value;
        else {
          const r: Quat = [0, 0, 0, Math.cos(value * half)];
          r[channel - 3] = Math.sin(value * half);
          q = qmul(q, r);
        }
      });
      // Neighbouring keys on the same side of the sphere, so that players need not think about it.
      if (previous && q[0] * previous[0] + q[1] * previous[1] + q[2] * previous[2] + q[3] * previous[3] < 0) q = [-q[0], -q[1], -q[2], -q[3]];
      previous = q;
      rotations?.set(q, f * 4);
      positions?.set(p, f * 3);
    }
    if (rotations) clip.rotations.set(n, { times, values: rotations, interpolation: 'LINEAR' });
    if (positions) clip.translations.set(n, { times, values: positions, interpolation: 'LINEAR' });
    column += list.length;
  });
  return rig;
}
