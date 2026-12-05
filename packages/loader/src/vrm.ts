import { LoaderError } from './glb.ts';
import type { Gltf } from './gltf.ts';

/** The VRM 1.0 humanoid bone names (VRMC_vrm humanoid). */
export const HUMAN_BONES = [
  'hips', 'spine', 'chest', 'upperChest', 'neck', 'head', 'leftEye', 'rightEye', 'jaw',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes',
  'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes',
  'leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand',
  'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftThumbMetacarpal', 'leftThumbProximal', 'leftThumbDistal',
  'leftIndexProximal', 'leftIndexIntermediate', 'leftIndexDistal',
  'leftMiddleProximal', 'leftMiddleIntermediate', 'leftMiddleDistal',
  'leftRingProximal', 'leftRingIntermediate', 'leftRingDistal',
  'leftLittleProximal', 'leftLittleIntermediate', 'leftLittleDistal',
  'rightThumbMetacarpal', 'rightThumbProximal', 'rightThumbDistal',
  'rightIndexProximal', 'rightIndexIntermediate', 'rightIndexDistal',
  'rightMiddleProximal', 'rightMiddleIntermediate', 'rightMiddleDistal',
  'rightRingProximal', 'rightRingIntermediate', 'rightRingDistal',
  'rightLittleProximal', 'rightLittleIntermediate', 'rightLittleDistal',
] as const;

export type HumanBoneName = (typeof HUMAN_BONES)[number];

const REQUIRED_BONES: readonly HumanBoneName[] = [
  'hips', 'spine', 'head',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
  'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperArm', 'rightLowerArm', 'rightHand',
];

export interface VrmMeta {
  name: string;
  version?: string;
  authors: string[];
  copyrightInformation?: string;
  contactInformation?: string;
  references?: string[];
  thirdPartyLicenses?: string;
  /** Index of the thumbnail image, if any. */
  thumbnailImage?: number;
  licenseUrl: string;
  avatarPermission?: string;
  allowExcessivelyViolentUsage?: boolean;
  allowExcessivelySexualUsage?: boolean;
  commercialUsage?: string;
  allowPoliticalOrReligiousUsage?: boolean;
  allowAntisocialOrHateUsage?: boolean;
  creditNotation?: string;
  allowRedistribution?: boolean;
  modification?: string;
  otherLicenseUrl?: string;
}

export interface VrmInfo {
  specVersion: string;
  meta: VrmMeta;
  /** Node index for each humanoid bone the model maps. */
  humanBones: Partial<Record<HumanBoneName, number>>;
}

interface VrmcVrm {
  specVersion?: string;
  meta?: Partial<VrmMeta>;
  humanoid?: { humanBones?: Record<string, { node?: number }> };
}

/**
 * Reads VRMC_vrm (VRM 1.0). Returns null for plain glTF. VRM 0.x files are
 * rejected for now: they need conversion (they face -Z and use different
 * extensions), which is scheduled for milestone M7.
 */
export function readVrm(gltf: Gltf): VrmInfo | null {
  const ext = gltf.extensions?.VRMC_vrm as VrmcVrm | undefined;
  if (!ext) {
    if (gltf.extensions?.VRM) {
      throw new LoaderError('this is a VRM 0.x file; VRM 0.x support is planned (milestone M7), only VRM 1.0 loads today');
    }
    return null;
  }
  const specVersion = String(ext.specVersion ?? '');
  if (!specVersion.startsWith('1.')) throw new LoaderError(`unsupported VRMC_vrm specVersion "${specVersion}"`);

  const nodeCount = gltf.nodes?.length ?? 0;
  const humanBones: VrmInfo['humanBones'] = {};
  const seen = new Set<number>();
  for (const [name, bone] of Object.entries(ext.humanoid?.humanBones ?? {})) {
    if (!(HUMAN_BONES as readonly string[]).includes(name)) continue; // unknown bones are ignored
    const node = bone?.node;
    if (node === undefined || node < 0 || node >= nodeCount) throw new LoaderError(`humanoid bone "${name}" has an invalid node`);
    if (seen.has(node)) throw new LoaderError(`humanoid bone "${name}" reuses node ${node}`);
    seen.add(node);
    humanBones[name as HumanBoneName] = node;
  }
  const missing = REQUIRED_BONES.filter((bone) => humanBones[bone] === undefined);
  if (missing.length > 0) throw new LoaderError(`VRM humanoid is missing required bones: ${missing.join(', ')}`);

  const meta = ext.meta ?? {};
  return {
    specVersion,
    meta: {
      ...meta,
      name: String(meta.name ?? ''),
      authors: Array.isArray(meta.authors) ? meta.authors.map(String) : [],
      licenseUrl: String(meta.licenseUrl ?? ''),
    },
    humanBones,
  };
}
