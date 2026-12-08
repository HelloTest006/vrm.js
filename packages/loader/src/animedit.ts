// Edits of loaded animations (in place, mirrored, root motion) and writing
// them out as .vrma (VRMC_vrm_animation) files.
import { HUMAN_BONE_PARENTS, type VrmAnimationData, type VrmAnimationTrack } from './animation.ts';
import { HUMAN_BONES, type HumanBoneName } from './vrm.ts';

/** Floats per value of a track. */
function valueSize(track: VrmAnimationTrack): number {
  return track.kind === 'expression' ? 1 : track.kind === 'hipsPosition' ? 3 : 4;
}

function copyTrack<T extends VrmAnimationTrack>(track: T): T {
  return { ...track, times: track.times.slice(), values: track.values.slice() };
}

/**
 * Which of a cubic spline key's three values (in-tangent, value,
 * out-tangent) an index is: 1 is the value itself. Other tracks have only
 * values.
 */
function isTangent(track: VrmAnimationTrack, valueIndex: number): boolean {
  return track.interpolation === 'CUBICSPLINE' && valueIndex % 3 !== 1;
}

/**
 * The hips position of an animation at a time (clamped to the clip), in the
 * animation rig's own units, or null when it does not move the hips.
 */
export function sampleHipsPosition(data: VrmAnimationData, time: number): [number, number, number] | null {
  const track = data.tracks.find((t) => t.kind === 'hipsPosition');
  if (!track || track.times.length === 0) return null;
  const { times, values } = track;
  const cubic = track.interpolation === 'CUBICSPLINE';
  const stride = cubic ? 9 : 3;
  const at = (key: number): [number, number, number] => {
    const o = key * stride + (cubic ? 3 : 0);
    return [values[o]!, values[o + 1]!, values[o + 2]!];
  };
  const last = times.length - 1;
  if (!(time > times[0]!)) return at(0);
  if (time >= times[last]!) return at(last);
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= time) lo = mid;
    else hi = mid;
  }
  const a = at(lo);
  if (track.interpolation === 'STEP') return a;
  const b = at(hi);
  const span = times[hi]! - times[lo]!;
  const t = span > 0 ? (time - times[lo]!) / span : 0;
  if (!cubic) return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  // glTF's cubic Hermite spline: the out-tangent of the key before, the in-tangent of the key after.
  const t2 = t * t;
  const t3 = t2 * t;
  const out: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const m0 = values[lo * 9 + 6 + k]! * span;
    const m1 = values[hi * 9 + k]! * span;
    out[k] = (2 * t3 - 3 * t2 + 1) * a[k]! + (t3 - 2 * t2 + t) * m0 + (-2 * t3 + 3 * t2) * b[k]! + (t3 - t2) * m1;
  }
  return out;
}

/**
 * How far the hips have travelled over the ground at a time, from where
 * they are at the start of the clip: [x, 0, z], in the animation rig's own
 * units (see `VrmAnimationData.restHipsY`). Zero when the clip does not
 * move the hips.
 */
export function rootMotionAt(data: VrmAnimationData, time: number): [number, number, number] {
  const start = sampleHipsPosition(data, 0);
  const now = sampleHipsPosition(data, time);
  return start && now ? [now[0] - start[0], 0, now[2] - start[2]] : [0, 0, 0];
}

/**
 * The animation with the hips kept over the spot where they start: travel
 * over the ground (X and Z) is taken out, height is kept. For a walk that
 * the application moves itself.
 */
export function inPlaceAnimation(data: VrmAnimationData): VrmAnimationData {
  return {
    ...data,
    tracks: data.tracks.map((track) => {
      const copy = copyTrack(track);
      if (copy.kind !== 'hipsPosition' || copy.values.length < 3) return copy;
      const v = copy.values;
      const first = copy.interpolation === 'CUBICSPLINE' ? 3 : 0;
      const x = v[first]!;
      const z = v[first + 2]!;
      for (let i = 0; i + 2 < v.length; i += 3) {
        const tangent = isTangent(copy, i / 3);
        v[i] = tangent ? 0 : x;
        v[i + 2] = tangent ? 0 : z;
      }
      return copy;
    }),
  };
}

function otherSide(name: string): string {
  if (name.startsWith('left')) return `right${name.slice(4)}`;
  if (name.startsWith('right')) return `left${name.slice(5)}`;
  if (name.endsWith('Left')) return `${name.slice(0, -4)}Right`;
  if (name.endsWith('Right')) return `${name.slice(0, -5)}Left`;
  return name;
}

/**
 * The animation as a mirror shows it: left and right bones change places,
 * and so do expressions named for a side (blinkLeft and blinkRight,
 * lookLeft and lookRight); a wave of the right hand becomes one of the left.
 */
export function mirrorAnimation(data: VrmAnimationData): VrmAnimationData {
  return {
    ...data,
    tracks: data.tracks.map((track) => {
      const copy = copyTrack(track);
      const v = copy.values;
      if (copy.kind === 'rotation' || copy.kind === 'lookAt') {
        // Mirrored in the plane between left and right: the turn about X stays, those about Y and Z reverse.
        for (let i = 0; i + 3 < v.length; i += 4) {
          v[i + 1] = -v[i + 1]!;
          v[i + 2] = -v[i + 2]!;
        }
        if (copy.kind === 'rotation') copy.bone = otherSide(copy.bone) as HumanBoneName;
      } else if (copy.kind === 'hipsPosition') {
        for (let i = 0; i < v.length; i += 3) v[i] = -v[i]!;
      } else {
        copy.expression = otherSide(copy.expression);
      }
      return copy;
    }),
  };
}

// ---- Writing .vrma ----

const PRESET_EXPRESSIONS = new Set([
  'happy', 'angry', 'sad', 'relaxed', 'surprised', 'aa', 'ih', 'ou', 'ee', 'oh',
  'blink', 'blinkLeft', 'blinkRight', 'lookUp', 'lookDown', 'lookLeft', 'lookRight', 'neutral',
]);

/** Where each bone of the written skeleton sits from its parent, in hip heights: a plain T-pose figure. */
function boneOffset(bone: HumanBoneName): [number, number, number] {
  const side = bone.startsWith('left') ? 1 : bone.startsWith('right') ? -1 : 0;
  const part = side === 0 ? bone : bone.slice(side > 0 ? 4 : 5);
  switch (part) {
    case 'hips': return [0, 1, 0];
    case 'spine': return [0, 0.1, 0];
    case 'chest': return [0, 0.12, 0];
    case 'upperChest': return [0, 0.12, 0];
    case 'neck': return [0, 0.15, 0];
    case 'head': return [0, 0.08, 0];
    case 'jaw': return [0, 0.02, 0.05];
    case 'Eye': return [side * 0.035, 0.07, 0.08];
    case 'Shoulder': return [side * 0.03, 0.12, 0];
    case 'UpperArm': return [side * 0.12, 0, 0];
    case 'LowerArm': return [side * 0.27, 0, 0];
    case 'Hand': return [side * 0.25, 0, 0];
    case 'UpperLeg': return [side * 0.09, -0.05, 0];
    case 'LowerLeg': return [0, -0.45, 0];
    case 'Foot': return [0, -0.44, 0];
    case 'Toes': return [0, -0.06, 0.12];
    case 'ThumbMetacarpal': return [side * 0.03, 0, 0.03];
    case 'IndexProximal': return [side * 0.09, 0, 0.03];
    case 'MiddleProximal': return [side * 0.09, 0, 0.01];
    case 'RingProximal': return [side * 0.09, 0, -0.01];
    case 'LittleProximal': return [side * 0.085, 0, -0.03];
    default: return [side * 0.03, 0, 0]; // the further joints of a finger
  }
}

/**
 * Writes an animation as a .vrma file (a binary glTF with
 * VRMC_vrm_animation 1.0), which this library, three-vrm and other VRM
 * software can play: with `loadAnimationFile`, this turns a .bvh or .fbx
 * into a .vrma. The skeleton written is a plain T-pose figure of the
 * animation's size; the motion is what the file is for.
 */
export function writeVrma(data: VrmAnimationData): ArrayBuffer {
  const h = data.restHipsY > 0 ? data.restHipsY : 1;
  interface Node {
    name: string;
    translation?: number[];
    children?: number[];
  }
  const nodes: Node[] = [];
  const boneNode = new Map<HumanBoneName, number>();
  for (const bone of HUMAN_BONES) {
    const o = boneOffset(bone);
    boneNode.set(bone, nodes.push({ name: bone, translation: [o[0] * h, o[1] * h, o[2] * h] }) - 1);
  }
  const roots: number[] = [];
  for (const bone of HUMAN_BONES) {
    const parent = HUMAN_BONE_PARENTS[bone];
    if (parent === null) roots.push(boneNode.get(bone)!);
    else (nodes[boneNode.get(parent)!]!.children ??= []).push(boneNode.get(bone)!);
  }

  // The binary part: every accessor's floats, one after the other.
  const chunks: Float32Array[] = [];
  let byteLength = 0;
  const bufferViews: Array<{ buffer: 0; byteOffset: number; byteLength: number }> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const accessor = (values: Float32Array, type: 'SCALAR' | 'VEC3' | 'VEC4', bounds: boolean): number => {
    const size = type === 'SCALAR' ? 1 : type === 'VEC3' ? 3 : 4;
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: values.byteLength });
    chunks.push(values);
    byteLength += values.byteLength;
    const entry: Record<string, unknown> = { bufferView: bufferViews.length - 1, componentType: 5126, count: values.length / size, type };
    if (bounds) {
      let min = Infinity;
      let max = -Infinity;
      for (const v of values) {
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
      entry.min = [min];
      entry.max = [max];
    }
    return accessors.push(entry) - 1;
  };

  const samplers: Array<{ input: number; output: number; interpolation: string }> = [];
  const channels: Array<{ sampler: number; target: { node: number; path: string } }> = [];
  const preset: Record<string, { node: number }> = {};
  const custom: Record<string, { node: number }> = {};
  let lookAtNode: number | undefined;
  let longest = 0;
  for (const track of data.tracks) {
    if (track.times.length === 0) continue;
    let node: number;
    let path: 'rotation' | 'translation';
    let output: number;
    if (track.kind === 'rotation') {
      node = boneNode.get(track.bone)!;
      path = 'rotation';
      output = accessor(track.values, 'VEC4', false);
    } else if (track.kind === 'hipsPosition') {
      node = boneNode.get('hips')!;
      path = 'translation';
      output = accessor(track.values, 'VEC3', false);
    } else if (track.kind === 'lookAt') {
      lookAtNode ??= (roots.push(nodes.push({ name: 'lookAt' }) - 1), nodes.length - 1);
      node = lookAtNode;
      path = 'rotation';
      output = accessor(track.values, 'VEC4', false);
    } else {
      // An expression's value is the X of its node's translation.
      const group = PRESET_EXPRESSIONS.has(track.expression) ? preset : custom;
      const entry = (group[track.expression] ??= { node: (roots.push(nodes.push({ name: track.expression }) - 1), nodes.length - 1) });
      node = entry.node;
      path = 'translation';
      const values = new Float32Array(track.values.length * 3);
      for (let i = 0; i < track.values.length; i++) values[i * 3] = track.values[i]!;
      output = accessor(values, 'VEC3', false);
    }
    longest = Math.max(longest, track.times[track.times.length - 1]!);
    samplers.push({ input: accessor(track.times, 'SCALAR', true), output, interpolation: track.interpolation });
    channels.push({ sampler: samplers.length - 1, target: { node, path } });
  }
  // A clip longer than its last key keeps its length: a channel on a node
  // that is nothing, holding still to the end.
  if (data.duration > longest + 1e-6 || channels.length === 0) {
    const still = nodes.push({ name: 'duration' }) - 1;
    roots.push(still);
    const times = new Float32Array([0, Math.max(data.duration, 0)]);
    samplers.push({ input: accessor(times, 'SCALAR', true), output: accessor(new Float32Array(6), 'VEC3', false), interpolation: 'STEP' });
    channels.push({ sampler: samplers.length - 1, target: { node: still, path: 'translation' } });
  }

  const humanBones: Record<string, { node: number }> = {};
  for (const [bone, node] of boneNode) humanBones[bone] = { node };
  const extension: Record<string, unknown> = { specVersion: '1.0', humanoid: { humanBones } };
  if (Object.keys(preset).length > 0 || Object.keys(custom).length > 0) {
    extension.expressions = {
      ...(Object.keys(preset).length > 0 ? { preset } : {}),
      ...(Object.keys(custom).length > 0 ? { custom } : {}),
    };
  }
  if (lookAtNode !== undefined) extension.lookAt = { node: lookAtNode };
  const gltf = {
    asset: { version: '2.0', generator: 'VRM.js' },
    extensionsUsed: ['VRMC_vrm_animation'],
    extensions: { VRMC_vrm_animation: extension },
    scene: 0,
    scenes: [{ nodes: roots }],
    nodes,
    animations: [{ name: data.name, samplers, channels }],
    accessors,
    bufferViews,
    buffers: [{ byteLength }],
  };

  // GLB: a header, the JSON padded with spaces, the binary part.
  const json = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const total = 12 + 8 + jsonLength + 8 + byteLength;
  const out = new ArrayBuffer(total);
  const view = new DataView(out);
  const bytes = new Uint8Array(out);
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  bytes.fill(0x20, 20, 20 + jsonLength);
  bytes.set(json, 20);
  view.setUint32(20 + jsonLength, byteLength, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true); // 'BIN'
  let offset = 28 + jsonLength;
  for (const chunk of chunks) {
    bytes.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength), offset);
    offset += chunk.byteLength;
  }
  return out;
}
