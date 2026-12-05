import { readAccessorFloat, type BufferResolver } from './accessor.ts';
import { LoaderError, isGlb, parseGlb } from './glb.ts';
import { HUMAN_BONES, type HumanBoneName } from './vrm.ts';

export type AnimationInterpolation = 'LINEAR' | 'STEP' | 'CUBICSPLINE';

/**
 * One animated property, already converted to the normalized humanoid space
 * (the same conversion as three-vrm-animation's VRMAnimationLoaderPlugin).
 */
export type VrmAnimationTrack = {
  interpolation: AnimationInterpolation;
  times: Float32Array;
  /** Per key (x3 for cubic splines): 4 floats for rotations, 3 for the hips position, 1 for expressions. */
  values: Float32Array;
} & (
  | { kind: 'rotation'; bone: HumanBoneName }
  | { kind: 'hipsPosition' }
  | { kind: 'lookAt' }
  | { kind: 'expression'; expression: string }
);

export interface VrmAnimationData {
  name: string;
  /** Seconds: the end of the longest channel in the file. */
  duration: number;
  /** World-space height of the animation rig's hips at rest; hips motion is rescaled to the avatar by it. */
  restHipsY: number;
  tracks: VrmAnimationTrack[];
}

/** Parent of each humanoid bone in the VRM 1.0 hierarchy (three-vrm's VRMHumanBoneParentMap). */
export const HUMAN_BONE_PARENTS: Readonly<Record<HumanBoneName, HumanBoneName | null>> = (() => {
  const map: Partial<Record<HumanBoneName, HumanBoneName | null>> = {
    hips: null, spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck',
    leftEye: 'head', rightEye: 'head', jaw: 'head',
    leftShoulder: 'upperChest', rightShoulder: 'upperChest',
  };
  for (const side of ['left', 'right'] as const) {
    Object.assign(map, {
      [`${side}UpperLeg`]: 'hips', [`${side}LowerLeg`]: `${side}UpperLeg`, [`${side}Foot`]: `${side}LowerLeg`, [`${side}Toes`]: `${side}Foot`,
      [`${side}UpperArm`]: `${side}Shoulder`, [`${side}LowerArm`]: `${side}UpperArm`, [`${side}Hand`]: `${side}LowerArm`,
      [`${side}ThumbMetacarpal`]: `${side}Hand`, [`${side}ThumbProximal`]: `${side}ThumbMetacarpal`, [`${side}ThumbDistal`]: `${side}ThumbProximal`,
    });
    for (const finger of ['Index', 'Middle', 'Ring', 'Little']) {
      Object.assign(map, {
        [`${side}${finger}Proximal`]: `${side}Hand`,
        [`${side}${finger}Intermediate`]: `${side}${finger}Proximal`,
        [`${side}${finger}Distal`]: `${side}${finger}Intermediate`,
      });
    }
  }
  return map as Record<HumanBoneName, HumanBoneName | null>;
})();

interface VrmcVrmAnimation {
  specVersion?: string;
  humanoid?: { humanBones?: Record<string, { node?: number }> };
  expressions?: { preset?: Record<string, { node?: number }>; custom?: Record<string, { node?: number }> };
  lookAt?: { node?: number };
}

const SPEC_VERSIONS = new Set(['1.0', '1.0-draft']);

// ---- Small column-major matrix / quaternion helpers ----

type Mat4 = Float64Array;
type Quat = [number, number, number, number];

function compose(trs: ArrayLike<number>): Mat4 {
  const [tx, ty, tz, x, y, z, w, sx, sy, sz] = Array.from({ length: 10 }, (_, i) => trs[i]!);
  const m = new Float64Array(16);
  m[0] = (1 - 2 * (y * y + z * z)) * sx;
  m[1] = 2 * (x * y + w * z) * sx;
  m[2] = 2 * (x * z - w * y) * sx;
  m[4] = 2 * (x * y - w * z) * sy;
  m[5] = (1 - 2 * (x * x + z * z)) * sy;
  m[6] = 2 * (y * z + w * x) * sy;
  m[8] = 2 * (x * z + w * y) * sz;
  m[9] = 2 * (y * z - w * x) * sz;
  m[10] = (1 - 2 * (x * x + y * y)) * sz;
  m[12] = tx;
  m[13] = ty;
  m[14] = tz;
  m[15] = 1;
  return m;
}

function multiply(a: Mat4, b: Mat4): Mat4 {
  const r = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let row = 0; row < 4; row++) {
      r[c * 4 + row] = a[row]! * b[c * 4]! + a[4 + row]! * b[c * 4 + 1]! + a[8 + row]! * b[c * 4 + 2]! + a[12 + row]! * b[c * 4 + 3]!;
    }
  }
  return r;
}

/** Rotation of an affine matrix (scale removed), as three.js Matrix4.decompose. */
function rotationOf(m: Mat4): Quat {
  let sx = Math.hypot(m[0]!, m[1]!, m[2]!);
  const sy = Math.hypot(m[4]!, m[5]!, m[6]!);
  const sz = Math.hypot(m[8]!, m[9]!, m[10]!);
  const det = m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) - m[4]! * (m[1]! * m[10]! - m[2]! * m[9]!) + m[8]! * (m[1]! * m[6]! - m[2]! * m[5]!);
  if (det < 0) sx = -sx;
  const r00 = m[0]! / sx, r10 = m[1]! / sx, r20 = m[2]! / sx;
  const r01 = m[4]! / sy, r11 = m[5]! / sy, r21 = m[6]! / sy;
  const r02 = m[8]! / sz, r12 = m[9]! / sz, r22 = m[10]! / sz;
  const trace = r00 + r11 + r22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return [(r21 - r12) * s, (r02 - r20) * s, (r10 - r01) * s, 0.25 / s];
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(1 + r00 - r11 - r22);
    return [0.25 * s, (r01 + r10) / s, (r02 + r20) / s, (r21 - r12) / s];
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(1 + r11 - r00 - r22);
    return [(r01 + r10) / s, 0.25 * s, (r12 + r21) / s, (r02 - r20) / s];
  }
  const s = 2 * Math.sqrt(1 + r22 - r00 - r11);
  return [(r02 + r20) / s, (r12 + r21) / s, 0.25 * s, (r10 - r01) / s];
}

function qmul(a: Quat, b: ArrayLike<number>): Quat {
  const [ax, ay, az, aw] = a;
  const bx = b[0]!, by = b[1]!, bz = b[2]!, bw = b[3]!;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

const IDENTITY: Mat4 = compose([0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);

/** Parses a .vrma file (VRMC_vrm_animation 1.0) into normalized animation tracks, one entry per glTF animation. */
export function loadAnimations(data: ArrayBuffer | Uint8Array, warnings: string[] = []): VrmAnimationData[] {
  if (!isGlb(data)) throw new LoaderError('only binary glTF (.vrma) files are supported');
  const { json: gltf, bin } = parseGlb(data);
  const ext = gltf.extensions?.VRMC_vrm_animation as VrmcVrmAnimation | undefined;
  if (!ext || !gltf.extensionsUsed?.includes('VRMC_vrm_animation')) throw new LoaderError('not a VRM animation: VRMC_vrm_animation is missing');
  if (ext.specVersion === undefined) {
    warnings.push('VRMC_vrm_animation has no specVersion; assuming 1.0');
  } else if (!SPEC_VERSIONS.has(ext.specVersion)) {
    throw new LoaderError(`unknown VRMC_vrm_animation specVersion "${ext.specVersion}"`);
  }

  const buffers: BufferResolver = (index) => {
    if (index !== 0 || !bin) throw new LoaderError(`buffer ${index} has no data`);
    return bin;
  };

  // Rest world matrices of the animation's rig (scene root at the origin).
  const nodes = gltf.nodes ?? [];
  const parents = new Int32Array(nodes.length).fill(-1);
  nodes.forEach((node, i) => node.children?.forEach((c) => (parents[c] = i)));
  const world: Array<Mat4 | undefined> = [];
  const worldOf = (n: number): Mat4 => {
    let m = world[n];
    if (m) return m;
    const node = nodes[n]!;
    const local = node.matrix
      ? Float64Array.from(node.matrix)
      : compose([...(node.translation ?? [0, 0, 0]), ...(node.rotation ?? [0, 0, 0, 1]), ...(node.scale ?? [1, 1, 1])]);
    m = parents[n]! >= 0 ? multiply(worldOf(parents[n]!), local) : local;
    world[n] = m;
    return m;
  };

  const boneNodes = new Map<HumanBoneName, number>();
  const nodeBones = new Map<number, HumanBoneName>();
  for (const [name, bone] of Object.entries(ext.humanoid?.humanBones ?? {})) {
    const node = bone?.node;
    if (!(HUMAN_BONES as readonly string[]).includes(name) || node === undefined || node < 0 || node >= nodes.length) continue;
    boneNodes.set(name as HumanBoneName, node);
    nodeBones.set(node, name as HumanBoneName);
  }
  const nodeExpressions = new Map<number, string>();
  for (const group of [ext.expressions?.preset, ext.expressions?.custom]) {
    for (const [name, expression] of Object.entries(group ?? {})) {
      if (expression?.node !== undefined) nodeExpressions.set(expression.node, name);
    }
  }
  const lookAtNode = ext.lookAt?.node;

  const hips = boneNodes.get('hips');
  const restHipsY = hips === undefined ? 0 : worldOf(hips)[13]!;
  if (restHipsY < 1e-3) warnings.push('the animation rig might not be in the VRM T-pose (its rest hips height is about zero or below)');
  const hipsParentWorld = hips !== undefined && parents[hips]! >= 0 ? worldOf(parents[hips]!) : IDENTITY;

  return (gltf.animations ?? []).map((animation, index) => {
    const result: VrmAnimationData = { name: animation.name ?? `animation${index}`, duration: 0, restHipsY, tracks: [] };
    for (const channel of animation.channels) {
      const sampler = animation.samplers[channel.sampler];
      if (!sampler) throw new LoaderError(`animation ${index} references missing sampler ${channel.sampler}`);
      const times = readAccessorFloat(gltf, buffers, sampler.input);
      const values = readAccessorFloat(gltf, buffers, sampler.output);
      if (times.length > 0) result.duration = Math.max(result.duration, times[times.length - 1]!);
      const interpolation = sampler.interpolation ?? 'LINEAR';
      const { node, path } = channel.target;
      if (node === undefined) continue;

      const bone = nodeBones.get(node);
      if (bone !== undefined) {
        if (path === 'translation') {
          if (bone !== 'hips') {
            warnings.push(`translation track on "${bone}" is not allowed by VRMC_vrm_animation; ignored`);
            continue;
          }
          const m = hipsParentWorld;
          const out = new Float32Array(values.length);
          for (let i = 0; i + 2 < values.length; i += 3) {
            const x = values[i]!, y = values[i + 1]!, z = values[i + 2]!;
            out[i] = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
            out[i + 1] = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
            out[i + 2] = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
          }
          result.tracks.push({ kind: 'hipsPosition', interpolation, times, values: out });
        } else if (path === 'rotation') {
          // Into the normalized frame: parentWorldRest * q * boneWorldRest^-1,
          // the parent being the nearest mapped ancestor bone (or the hips' parent).
          let parent = HUMAN_BONE_PARENTS[bone];
          while (parent !== null && !boneNodes.has(parent)) parent = HUMAN_BONE_PARENTS[parent];
          const parentWorld = parent === null ? hipsParentWorld : worldOf(boneNodes.get(parent)!);
          const p = rotationOf(parentWorld);
          const b = rotationOf(worldOf(node));
          const bInverse: Quat = [-b[0], -b[1], -b[2], b[3]];
          const out = new Float32Array(values.length);
          for (let i = 0; i + 3 < values.length; i += 4) out.set(qmul(qmul(p, values.subarray(i, i + 4)), bInverse), i);
          result.tracks.push({ kind: 'rotation', bone, interpolation, times, values: out });
        } else {
          throw new LoaderError(`animation ${index}: invalid path "${path}" on humanoid bone "${bone}"`);
        }
        continue;
      }
      const expression = nodeExpressions.get(node);
      if (expression !== undefined) {
        if (path !== 'translation') throw new LoaderError(`animation ${index}: invalid path "${path}" on expression "${expression}"`);
        const out = new Float32Array(values.length / 3);
        for (let i = 0; i < out.length; i++) out[i] = values[i * 3]!;
        result.tracks.push({ kind: 'expression', expression, interpolation, times, values: out });
        continue;
      }
      if (node === lookAtNode) {
        if (path !== 'rotation') throw new LoaderError(`animation ${index}: invalid path "${path}" on the look-at node`);
        result.tracks.push({ kind: 'lookAt', interpolation, times, values });
      }
    }
    return result;
  });
}

