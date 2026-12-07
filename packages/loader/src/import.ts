// One way in for every animation format: .vrma as it is, and BVH, binary
// FBX and plain glTF retargeted onto the VRM humanoid.
import { loadAnimations, type VrmAnimationData } from './animation.ts';
import { isBvh, parseBvh } from './bvh.ts';
import { isFbxAscii, isFbxBinary, parseFbx } from './fbx.ts';
import { isGlb, LoaderError, parseGlb } from './glb.ts';
import { parseGltfRig } from './gltfrig.ts';
import { resolveHumanBones, retarget, type RetargetOptions, type Rig } from './retarget.ts';

export type AnimationFormat = 'vrma' | 'gltf' | 'fbx' | 'bvh';

/** What kind of animation file this is, by its contents. */
export function animationFormat(data: ArrayBuffer | Uint8Array): AnimationFormat | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (isGlb(bytes)) return parseGlb(bytes).json.extensionsUsed?.includes('VRMC_vrm_animation') ? 'vrma' : 'gltf';
  if (isFbxBinary(bytes) || isFbxAscii(bytes)) return 'fbx';
  if (isBvh(new TextDecoder().decode(bytes.subarray(0, 256)))) return 'bvh';
  return null;
}

/**
 * Reads the animations of a file, one entry per animation in it: .vrma
 * (VRMC_vrm_animation), .bvh, binary .fbx, or a .glb / .vrm with a
 * humanoid skeleton. All but the first are retargeted: the bones are found
 * by the rig's node names (see `guessHumanBones`), or as `options.bones` says.
 */
export async function loadAnimationFile(data: ArrayBuffer | Uint8Array, options: RetargetOptions = {}, warnings: string[] = []): Promise<VrmAnimationData[]> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const format = animationFormat(bytes);
  if (format === 'vrma') return loadAnimations(bytes, warnings);
  let rig: Rig;
  if (format === 'gltf') rig = parseGltfRig(bytes);
  else if (format === 'fbx') rig = await parseFbx(bytes, warnings);
  else if (format === 'bvh') rig = parseBvh(new TextDecoder().decode(bytes));
  else throw new LoaderError('not an animation file this library reads (.vrma, .bvh, binary .fbx, .glb)');
  if (rig.clips.length === 0) return [];
  const bones = resolveHumanBones(rig, options, warnings);
  // What is true of the rig is said once, not once per clip.
  return rig.clips.map((clip, i) => retarget(rig, clip, bones, i === 0 ? warnings : []));
}
