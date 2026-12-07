// Animations of an ordinary glTF binary (a .glb with a skeleton, or a .vrm
// that carries animations) as a rig to retarget. .vrma files, which are
// made for VRM and need no retargeting, are read by animation.ts.
import { readAccessorFloat, type BufferResolver } from './accessor.ts';
import { LoaderError, parseGlb } from './glb.ts';
import type { Rig, RigNode } from './retarget.ts';
import { HUMAN_BONES, type HumanBoneName } from './vrm.ts';

/** Unity's thumb names in VRM 0.x files to VRM 1.0's. */
const VRM0_THUMBS: Record<string, string> = { ThumbProximal: 'ThumbMetacarpal', ThumbIntermediate: 'ThumbProximal' };

export function parseGltfRig(data: ArrayBuffer | Uint8Array): Rig {
  const { json: gltf, bin } = parseGlb(data);
  const buffers: BufferResolver = (index) => {
    if (index !== 0 || !bin) throw new LoaderError(`buffer ${index} has no data`);
    return bin;
  };
  const source = gltf.nodes ?? [];
  const parents = new Int32Array(source.length).fill(-1);
  source.forEach((node, i) => node.children?.forEach((c) => (parents[c] = i)));
  const nodes: RigNode[] = source.map((node, i) => {
    const m = node.matrix;
    if (m) {
      // Taken apart: fine for the rotations and scales rigs have (no shear).
      const scale = [Math.hypot(m[0]!, m[1]!, m[2]!), Math.hypot(m[4]!, m[5]!, m[6]!), Math.hypot(m[8]!, m[9]!, m[10]!)];
      const r = [m[0]! / scale[0]!, m[1]! / scale[0]!, m[2]! / scale[0]!, m[4]! / scale[1]!, m[5]! / scale[1]!, m[6]! / scale[1]!, m[8]! / scale[2]!, m[9]! / scale[2]!, m[10]! / scale[2]!];
      const w = Math.sqrt(Math.max(0, 1 + r[0]! + r[4]! + r[8]!)) / 2;
      const rotation = w > 1e-4 ? [(r[5]! - r[7]!) / (4 * w), (r[6]! - r[2]!) / (4 * w), (r[1]! - r[3]!) / (4 * w), w] : [1, 0, 0, 0];
      return { name: node.name ?? `node${i}`, parent: parents[i]!, translation: [m[12]!, m[13]!, m[14]!], rotation, scale };
    }
    return { name: node.name ?? `node${i}`, parent: parents[i]!, translation: node.translation ?? [0, 0, 0], rotation: node.rotation ?? [0, 0, 0, 1], scale: node.scale ?? [1, 1, 1] };
  });

  // A VRM file says which nodes are the bones.
  let humanBones: Map<HumanBoneName, number> | undefined;
  const put = (name: string, node: unknown): void => {
    if ((HUMAN_BONES as readonly string[]).includes(name) && typeof node === 'number' && node >= 0 && node < nodes.length) (humanBones ??= new Map()).set(name as HumanBoneName, node);
  };
  const vrm1 = (gltf.extensions?.VRMC_vrm as { humanoid?: { humanBones?: Record<string, { node?: number }> } } | undefined)?.humanoid?.humanBones;
  for (const [name, bone] of Object.entries(vrm1 ?? {})) put(name, bone?.node);
  const vrm0 = (gltf.extensions?.VRM as { humanoid?: { humanBones?: Array<{ bone?: string; node?: number }> } } | undefined)?.humanoid?.humanBones;
  for (const bone of vrm0 ?? []) {
    if (!bone.bone) continue;
    const thumb = /^(left|right)(Thumb\w+)$/.exec(bone.bone);
    put(thumb && VRM0_THUMBS[thumb[2]!] ? `${thumb[1]}${VRM0_THUMBS[thumb[2]!]}` : bone.bone, bone.node);
  }

  const rig: Rig = { nodes, clips: [], ...(humanBones ? { humanBones } : {}) };
  (gltf.animations ?? []).forEach((animation, index) => {
    const clip = { name: animation.name ?? `animation${index}`, rotations: new Map(), translations: new Map() };
    for (const channel of animation.channels) {
      const sampler = animation.samplers[channel.sampler];
      if (!sampler) throw new LoaderError(`animation ${index} references missing sampler ${channel.sampler}`);
      const { node, path } = channel.target;
      if (node === undefined || (path !== 'rotation' && path !== 'translation')) continue;
      const track = { times: readAccessorFloat(gltf, buffers, sampler.input), values: readAccessorFloat(gltf, buffers, sampler.output), interpolation: sampler.interpolation ?? 'LINEAR' };
      (path === 'rotation' ? clip.rotations : clip.translations).set(node, track);
    }
    rig.clips.push(clip);
  });
  return rig;
}
