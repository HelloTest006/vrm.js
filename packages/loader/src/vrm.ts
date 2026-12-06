import { LoaderError } from './glb.ts';
import type { Gltf } from './gltf.ts';
import type { Vrm0Meta } from './vrm0.ts';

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

/** The VRM 1.0 preset expression names. */
export const EXPRESSION_PRESETS = [
  'happy', 'angry', 'sad', 'relaxed', 'surprised',
  'aa', 'ih', 'ou', 'ee', 'oh',
  'blink', 'blinkLeft', 'blinkRight',
  'lookUp', 'lookDown', 'lookLeft', 'lookRight',
  'neutral',
] as const;
export type ExpressionPreset = (typeof EXPRESSION_PRESETS)[number];

export type ExpressionGroupName = 'other' | 'blink' | 'lookAt' | 'mouth';
export type ExpressionOverrideMode = 'none' | 'block' | 'blend';
export type MaterialColorType = 'color' | 'emissionColor' | 'shadeColor' | 'matcapColor' | 'rimColor' | 'outlineColor';

/** Which override group a preset belongs to (the same split as three-vrm). */
function groupOf(name: string, preset: boolean): ExpressionGroupName {
  if (!preset) return 'other';
  if (name === 'blink' || name === 'blinkLeft' || name === 'blinkRight') return 'blink';
  if (name === 'lookUp' || name === 'lookDown' || name === 'lookLeft' || name === 'lookRight') return 'lookAt';
  if (name === 'aa' || name === 'ih' || name === 'ou' || name === 'ee' || name === 'oh') return 'mouth';
  return 'other';
}

export interface VrmExpression {
  name: string;
  preset: boolean;
  group: ExpressionGroupName;
  isBinary: boolean;
  overrideBlink: ExpressionOverrideMode;
  overrideLookAt: ExpressionOverrideMode;
  overrideMouth: ExpressionOverrideMode;
  /** glTF node index (with a mesh), morph target index, weight. */
  morphBinds: Array<{ node: number; index: number; weight: number }>;
  /** glTF material index. */
  colorBinds: Array<{ material: number; type: MaterialColorType; value: [number, number, number, number] }>;
  textureTransformBinds: Array<{ material: number; scale: [number, number]; offset: [number, number] }>;
}

export interface RangeMap {
  inputMaxValue: number;
  outputScale: number;
}

export interface VrmLookAt {
  type: 'bone' | 'expression';
  offsetFromHeadBone: [number, number, number];
  rangeMapHorizontalInner: RangeMap;
  rangeMapHorizontalOuter: RangeMap;
  rangeMapVerticalDown: RangeMap;
  rangeMapVerticalUp: RangeMap;
}

export type FirstPersonType = 'auto' | 'both' | 'thirdPersonOnly' | 'firstPersonOnly';

export interface VrmInfo {
  specVersion: string;
  /**
   * '1' for VRM 1.0; '0' for VRM 0.x files, which the loader converts to VRM
   * 1.0 data and turns to face +Z (see vrm0.ts).
   */
  metaVersion: '0' | '1';
  /** VRM 1.0 meta; for VRM 0.x, the closest equivalents (the original is `metaV0`). */
  meta: VrmMeta;
  /** The VRM 0.x meta as the file states it. */
  metaV0?: Vrm0Meta;
  /** Node index for each humanoid bone the model maps. */
  humanBones: Partial<Record<HumanBoneName, number>>;
  /** Presets first (in file order), then custom expressions. */
  expressions: VrmExpression[];
  /** Look-at settings, or null when the model has none. */
  lookAt: VrmLookAt | null;
  /** First-person annotation per mesh node; unlisted meshes are 'auto'. */
  firstPerson: Map<number, FirstPersonType>;
}

interface VrmcExpression {
  isBinary?: boolean;
  overrideBlink?: string;
  overrideLookAt?: string;
  overrideMouth?: string;
  morphTargetBinds?: Array<{ node?: number; index?: number; weight?: number }>;
  materialColorBinds?: Array<{ material?: number; type?: string; targetValue?: number[] }>;
  textureTransformBinds?: Array<{ material?: number; scale?: number[]; offset?: number[] }>;
}

interface VrmcRangeMap {
  inputMaxValue?: number;
  outputScale?: number;
}

interface VrmcVrm {
  specVersion?: string;
  lookAt?: {
    type?: string;
    offsetFromHeadBone?: number[];
    rangeMapHorizontalInner?: VrmcRangeMap;
    rangeMapHorizontalOuter?: VrmcRangeMap;
    rangeMapVerticalDown?: VrmcRangeMap;
    rangeMapVerticalUp?: VrmcRangeMap;
  };
  firstPerson?: { meshAnnotations?: Array<{ node?: number; type?: string }> };
  meta?: Partial<VrmMeta>;
  humanoid?: { humanBones?: Record<string, { node?: number }> };
  expressions?: { preset?: Record<string, VrmcExpression>; custom?: Record<string, VrmcExpression> };
}

const COLOR_TYPES: readonly string[] = ['color', 'emissionColor', 'shadeColor', 'matcapColor', 'rimColor', 'outlineColor'];

function overrideMode(value: string | undefined): ExpressionOverrideMode {
  return value === 'block' || value === 'blend' ? value : 'none';
}

/** Reads one expression, dropping binds that point at nothing (with a warning). */
function readExpression(
  gltf: Gltf,
  name: string,
  preset: boolean,
  source: VrmcExpression,
  warnings: string[],
): VrmExpression {
  const nodes = gltf.nodes ?? [];
  const materialCount = gltf.materials?.length ?? 0;
  const expression: VrmExpression = {
    name,
    preset,
    group: groupOf(name, preset),
    isBinary: source.isBinary === true,
    overrideBlink: overrideMode(source.overrideBlink),
    overrideLookAt: overrideMode(source.overrideLookAt),
    overrideMouth: overrideMode(source.overrideMouth),
    morphBinds: [],
    colorBinds: [],
    textureTransformBinds: [],
  };
  for (const bind of source.morphTargetBinds ?? []) {
    const node = bind.node ?? -1;
    const mesh = node >= 0 && node < nodes.length ? nodes[node]!.mesh : undefined;
    const targetCount = mesh === undefined ? 0 : (gltf.meshes?.[mesh]?.primitives[0]?.targets?.length ?? 0);
    const index = bind.index ?? -1;
    if (index < 0 || index >= targetCount) {
      warnings.push(`expression "${name}": morph bind to node ${node} target ${index} has no target; ignored`);
      continue;
    }
    expression.morphBinds.push({ node, index, weight: bind.weight ?? 0 });
  }
  for (const bind of source.materialColorBinds ?? []) {
    const material = bind.material ?? -1;
    const value = bind.targetValue ?? [];
    if (material < 0 || material >= materialCount || !COLOR_TYPES.includes(bind.type ?? '') || value.length < 4) {
      warnings.push(`expression "${name}": invalid material color bind; ignored`);
      continue;
    }
    expression.colorBinds.push({
      material,
      type: bind.type as MaterialColorType,
      value: [value[0]!, value[1]!, value[2]!, value[3]!],
    });
  }
  for (const bind of source.textureTransformBinds ?? []) {
    const material = bind.material ?? -1;
    if (material < 0 || material >= materialCount) {
      warnings.push(`expression "${name}": texture transform bind to missing material ${material}; ignored`);
      continue;
    }
    const scale = bind.scale ?? [1, 1];
    const offset = bind.offset ?? [0, 0];
    expression.textureTransformBinds.push({
      material,
      scale: [scale[0] ?? 1, scale[1] ?? 1],
      offset: [offset[0] ?? 0, offset[1] ?? 0],
    });
  }
  return expression;
}

/** Reads VRMC_vrm (VRM 1.0). Returns null without it (plain glTF, or VRM 0.x: see vrm0.ts). */
export function readVrm(gltf: Gltf, warnings: string[] = []): VrmInfo | null {
  const ext = gltf.extensions?.VRMC_vrm as VrmcVrm | undefined;
  if (!ext) return null;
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

  const expressions: VrmExpression[] = [];
  for (const [name, source] of Object.entries(ext.expressions?.preset ?? {})) {
    if (!(EXPRESSION_PRESETS as readonly string[]).includes(name)) {
      warnings.push(`unknown preset expression "${name}"; ignored`);
      continue;
    }
    expressions.push(readExpression(gltf, name, true, source ?? {}, warnings));
  }
  for (const [name, source] of Object.entries(ext.expressions?.custom ?? {})) {
    if ((EXPRESSION_PRESETS as readonly string[]).includes(name)) {
      warnings.push(`custom expression "${name}" shadows a preset; ignored`);
      continue;
    }
    expressions.push(readExpression(gltf, name, false, source ?? {}, warnings));
  }

  // Look-at, with three-vrm's defaults.
  let lookAt: VrmLookAt | null = null;
  if (ext.lookAt) {
    const type = ext.lookAt.type === 'expression' ? 'expression' : 'bone';
    const defaultScale = type === 'expression' ? 1 : 10;
    const rangeMap = (map: VrmcRangeMap | undefined, name: string): RangeMap => {
      let inputMaxValue = map?.inputMaxValue ?? 90;
      if (inputMaxValue < 0.01) {
        warnings.push(`lookAt ${name}: inputMaxValue is too small; clamped to 0.01`);
        inputMaxValue = 0.01;
      }
      return { inputMaxValue, outputScale: map?.outputScale ?? defaultScale };
    };
    const offset = ext.lookAt.offsetFromHeadBone ?? [0, 0.06, 0];
    lookAt = {
      type,
      offsetFromHeadBone: [offset[0] ?? 0, offset[1] ?? 0, offset[2] ?? 0],
      rangeMapHorizontalInner: rangeMap(ext.lookAt.rangeMapHorizontalInner, 'rangeMapHorizontalInner'),
      rangeMapHorizontalOuter: rangeMap(ext.lookAt.rangeMapHorizontalOuter, 'rangeMapHorizontalOuter'),
      rangeMapVerticalDown: rangeMap(ext.lookAt.rangeMapVerticalDown, 'rangeMapVerticalDown'),
      rangeMapVerticalUp: rangeMap(ext.lookAt.rangeMapVerticalUp, 'rangeMapVerticalUp'),
    };
  }

  const firstPerson = new Map<number, FirstPersonType>();
  const FIRST_PERSON_TYPES: readonly string[] = ['auto', 'both', 'thirdPersonOnly', 'firstPersonOnly'];
  for (const annotation of ext.firstPerson?.meshAnnotations ?? []) {
    const node = annotation.node ?? -1;
    if (node < 0 || node >= nodeCount || !FIRST_PERSON_TYPES.includes(annotation.type ?? '')) {
      warnings.push(`firstPerson: invalid mesh annotation for node ${node}; ignored`);
      continue;
    }
    firstPerson.set(node, annotation.type as FirstPersonType);
  }

  const meta = ext.meta ?? {};
  return {
    specVersion,
    metaVersion: '1',
    meta: {
      ...meta,
      name: String(meta.name ?? ''),
      authors: Array.isArray(meta.authors) ? meta.authors.map(String) : [],
      licenseUrl: String(meta.licenseUrl ?? ''),
    },
    humanBones,
    expressions,
    lookAt,
    firstPerson,
  };
}
