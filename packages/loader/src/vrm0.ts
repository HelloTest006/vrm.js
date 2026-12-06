// VRM 0.x import: the `VRM` extension, converted to the VRM 1.0 structures
// the rest of the loader produces, following three-vrm's v0 import rules
// (its `_v0Import` paths and VRMMaterialsV0CompatPlugin).
//
// VRM 0.x models face -Z; VRM 1.0 models face +Z. three-vrm leaves VRM 0.x
// models as they are and offers `VRMUtils.rotateVRM0` to turn the scene
// around, which leaves the normalized pose, look-at and springs in the old
// orientation. Here the model itself is rotated half a turn about Y at load
// time (`mirrorVrm0`): every node frame, vertex and inverse bind matrix is
// conjugated by R = diag(-1, 1, -1). The result renders exactly like
// three-vrm after rotateVRM0, and everything else (normalized pose, look-at,
// spring gravity, colliders) follows VRM 1.0 conventions, so one API serves
// both versions. Vectors that the v0 data gives in node or model space are
// rotated the same way below (x and z negated).
import { LoaderError } from './glb.ts';
import type { Gltf, GltfMaterial } from './gltf.ts';
import type { ModelNode, ModelPrimitive, ModelSkin } from './model.ts';
import type { Spring, SpringBoneInfo, SpringCollider, SpringJoint } from './springs.ts';
import {
  EXPRESSION_PRESETS,
  HUMAN_BONES,
  type ExpressionGroupName,
  type FirstPersonType,
  type HumanBoneName,
  type MaterialColorType,
  type RangeMap,
  type VrmExpression,
  type VrmInfo,
  type VrmLookAt,
} from './vrm.ts';

/** VRM 0.x meta, as the file states it (three-vrm's VRM0Meta). */
export interface Vrm0Meta {
  title?: string;
  version?: string;
  author?: string;
  contactInformation?: string;
  reference?: string;
  /** Index of the thumbnail texture, if any. */
  texture?: number;
  allowedUserName?: string;
  violentUssageName?: string;
  sexualUssageName?: string;
  commercialUssageName?: string;
  otherPermissionUrl?: string;
  licenseName?: string;
  otherLicenseUrl?: string;
}

type V3 = { x?: number; y?: number; z?: number };

interface Vrm0Extension {
  exporterVersion?: string;
  specVersion?: string;
  meta?: Vrm0Meta;
  humanoid?: { humanBones?: Array<{ bone?: string; node?: number }> };
  firstPerson?: {
    firstPersonBone?: number;
    firstPersonBoneOffset?: V3;
    meshAnnotations?: Array<{ mesh?: number; firstPersonFlag?: string }>;
    lookAtTypeName?: string;
    lookAtHorizontalInner?: Vrm0DegreeMap;
    lookAtHorizontalOuter?: Vrm0DegreeMap;
    lookAtVerticalDown?: Vrm0DegreeMap;
    lookAtVerticalUp?: Vrm0DegreeMap;
  };
  blendShapeMaster?: {
    blendShapeGroups?: Array<{
      name?: string;
      presetName?: string;
      isBinary?: boolean;
      binds?: Array<{ mesh?: number; index?: number; weight?: number }>;
      materialValues?: Array<{ materialName?: string; propertyName?: string; targetValue?: number[] }>;
    }>;
  };
  secondaryAnimation?: {
    boneGroups?: Array<{
      comment?: string;
      stiffiness?: number; // sic
      gravityPower?: number;
      gravityDir?: V3;
      dragForce?: number;
      center?: number;
      hitRadius?: number;
      bones?: number[];
      colliderGroups?: number[];
    }>;
    colliderGroups?: Array<{ node?: number; colliders?: Array<{ offset?: V3; radius?: number }> }>;
  };
  materialProperties?: Vrm0MaterialProperties[];
}

interface Vrm0DegreeMap {
  curve?: number[];
  xRange?: number;
  yRange?: number;
}

interface Vrm0MaterialProperties {
  name?: string;
  shader?: string;
  renderQueue?: number;
  floatProperties?: Record<string, number>;
  vectorProperties?: Record<string, number[]>;
  textureProperties?: Record<string, number>;
  keywordMap?: Record<string, boolean>;
  tagMap?: Record<string, string>;
}

/** The `VRM` extension of a VRM 0.x file, or undefined. */
export function vrm0Extension(gltf: Gltf): Vrm0Extension | undefined {
  return gltf.extensions?.VRM as Vrm0Extension | undefined;
}

// ---------------------------------------------------------------------------
// Geometry: half a turn about Y

/** Rotates a VRM 0.x model half a turn about Y, in place (see the top of this file). */
export function mirrorVrm0(nodes: ModelNode[], skins: ModelSkin[], primitives: ModelPrimitive[]): void {
  for (const node of nodes) {
    const t = node.trs;
    t[0] = -t[0]!, t[2] = -t[2]!; // translation
    t[3] = -t[3]!, t[5] = -t[5]!; // rotation: R q R^-1 negates x and z
    // Scale is diagonal, which R leaves unchanged.
  }
  // R M R^-1 for a column-major 4x4: element (row r, column c) times s_r s_c.
  const s = [-1, 1, -1, 1];
  for (const skin of skins) {
    const m = skin.inverseBind;
    if (!m) continue;
    for (let j = 0; j < m.length; j += 16) {
      for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) m[j + c * 4 + r]! *= s[r]! * s[c]!;
    }
  }
  const flip = (a: Float32Array | null): void => {
    if (!a) return;
    for (let i = 0; i < a.length; i += 3) a[i] = -a[i]!, a[i + 2] = -a[i + 2]!;
  };
  for (const p of primitives) {
    flip(p.positions);
    flip(p.normals);
    flip(p.morphPositions);
    flip(p.morphNormals);
  }
}

// ---------------------------------------------------------------------------
// Materials: VRM/MToon and VRM/Unlit* to VRMC_materials_mtoon 1.0

const gammaEOTF = (e: number): number => Math.pow(e, 2.2);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/**
 * Rewrites the glTF materials of a VRM 0.x file in place: MToon and unlit
 * shaders become VRMC_materials_mtoon 1.0, with three-vrm's conversions
 * (colours to linear, toony and shift remapped, outline width from
 * centimetres, render queues compacted). VRM_USE_GLTFSHADER keeps the glTF
 * material.
 */
export function convertVrm0Materials(gltf: Gltf, warnings: string[]): void {
  const props = vrm0Extension(gltf)?.materialProperties;
  if (!props) return;
  const queues = renderQueueMaps(props, warnings);
  props.forEach((p, index) => {
    const material = gltf.materials?.[index];
    if (!material) {
      warnings.push(`VRM 0.x: materialProperties[${index}] has no glTF material; ignored`);
      return;
    }
    if (p.shader === 'VRM/MToon') gltf.materials![index] = mtoonMaterial(p, material, queues);
    else if (p.shader?.startsWith('VRM/Unlit')) gltf.materials![index] = unlitMaterial(p, material, queues);
    else if (p.shader !== 'VRM_USE_GLTFSHADER') warnings.push(`VRM 0.x: material "${material.name ?? index}" uses unknown shader "${p.shader}"; using the glTF material`);
  });
}

interface QueueMaps {
  transparent: Map<number, number>;
  transparentZWrite: Map<number, number>;
}

function transparency(p: Vrm0MaterialProperties): { transparent: boolean; zWrite: boolean } {
  const unlitZWrite = p.shader === 'VRM/UnlitTransparentZWrite';
  return {
    transparent: p.keywordMap?._ALPHABLEND_ON != undefined || p.shader === 'VRM/UnlitTransparent' || unlitZWrite,
    zWrite: p.floatProperties?._ZWrite === 1 || unlitZWrite,
  };
}

// The render queues a model uses, in (string) sort order, mapped onto
// VRM 1.0's offsets: -9..0 for transparent, 0..9 with depth writes.
function renderQueueMaps(props: Vrm0MaterialProperties[], warnings: string[]): QueueMaps {
  const transparent = new Set<number>();
  const transparentZWrite = new Set<number>();
  for (const p of props) {
    const t = transparency(p);
    if (!t.transparent || p.renderQueue == null) continue;
    (t.zWrite ? transparentZWrite : transparent).add(p.renderQueue);
  }
  if (transparent.size > 10 || transparentZWrite.size > 10) {
    warnings.push('VRM 0.x: more than 10 transparent render queues; draw order may differ');
  }
  const maps: QueueMaps = { transparent: new Map(), transparentZWrite: new Map() };
  // Array.prototype.sort without a comparator (string order), as three-vrm.
  Array.from(transparent).sort().forEach((queue, i) => {
    maps.transparent.set(queue, Math.min(Math.max(i - transparent.size + 1, -9), 0));
  });
  Array.from(transparentZWrite).sort().forEach((queue, i) => {
    maps.transparentZWrite.set(queue, Math.min(Math.max(i, 0), 9));
  });
  return maps;
}

function renderQueueOffset(p: Vrm0MaterialProperties, maps: QueueMaps): number {
  const t = transparency(p);
  if (!t.transparent || p.renderQueue == null) return 0;
  return (t.zWrite ? maps.transparentZWrite : maps.transparent).get(p.renderQueue) ?? 0;
}

// _MainTex's tiling and offset (Unity's ST) as KHR_texture_transform,
// shared by every texture of the material.
function textureTransform(p: Vrm0MaterialProperties): Record<string, unknown> {
  const st = p.vectorProperties?._MainTex;
  if (st == null) return {};
  const offset = [st[0] ?? 0, st[1] ?? 0];
  const scale = [st[2] ?? 1, st[3] ?? 1];
  offset[1] = 1 - scale[1]! - offset[1]!;
  return { KHR_texture_transform: { offset, scale } };
}

function mtoonMaterial(p: Vrm0MaterialProperties, source: GltfMaterial, maps: QueueMaps): GltfMaterial {
  const f = p.floatProperties ?? {};
  const v = p.vectorProperties ?? {};
  const t = p.textureProperties ?? {};
  const k = p.keywordMap ?? {};
  const transform = textureTransform(p);
  const tex = (index: number | undefined, extra: Record<string, unknown> = {}) =>
    index != null ? { index, ...extra, extensions: { ...transform } } : undefined;

  const isTransparent = k._ALPHABLEND_ON ?? false;
  const transparentWithZWrite = f._ZWrite === 1 && isTransparent;
  const isCutoff = k._ALPHATEST_ON ?? false;
  const baseColorFactor = (v._Color ?? [1, 1, 1, 1]).map((c, i) => (i === 3 ? c : gammaEOTF(c)));
  let shadingShiftFactor = f._ShadeShift ?? 0;
  let shadingToonyFactor = f._ShadeToony ?? 0.9;
  shadingToonyFactor = lerp(shadingToonyFactor, 1, 0.5 + 0.5 * shadingShiftFactor);
  shadingShiftFactor = -shadingShiftFactor - (1 - shadingToonyFactor);
  const giIntensity = f._IndirectLightIntensity ?? 0.1;
  const matcap = t._SphereAdd;
  const outlineColorMode = f._OutlineColorMode ?? 0;
  const scrollY = f._UvAnimScrollY ?? 0;

  const mtoon = {
    specVersion: '1.0',
    transparentWithZWrite,
    renderQueueOffsetNumber: renderQueueOffset(p, maps),
    shadeColorFactor: (v._ShadeColor ?? [0.97, 0.81, 0.86, 1]).map(gammaEOTF),
    shadeMultiplyTexture: tex(t._ShadeTexture),
    shadingShiftFactor,
    shadingToonyFactor,
    giEqualizationFactor: giIntensity ? 1 - giIntensity : undefined,
    matcapFactor: matcap != null ? [1, 1, 1] : undefined,
    matcapTexture: matcap != null ? { index: matcap } : undefined,
    rimLightingMixFactor: f._RimLightingMix ?? 0,
    rimMultiplyTexture: tex(t._RimTexture),
    parametricRimColorFactor: (v._RimColor ?? [0, 0, 0, 1]).map(gammaEOTF),
    parametricRimFresnelPowerFactor: f._RimFresnelPower ?? 1,
    parametricRimLiftFactor: f._RimLift ?? 0,
    outlineWidthMode: ['none', 'worldCoordinates', 'screenCoordinates'][f._OutlineWidthMode ?? 0],
    outlineWidthFactor: 0.01 * (f._OutlineWidth ?? 0),
    outlineWidthMultiplyTexture: tex(t._OutlineWidthTexture),
    outlineColorFactor: (v._OutlineColor ?? [0, 0, 0]).map(gammaEOTF),
    outlineLightingMixFactor: outlineColorMode === 1 ? (f._OutlineLightingMix ?? 1) : 0,
    uvAnimationMaskTexture: tex(t._UvAnimMaskTexture),
    uvAnimationScrollXSpeedFactor: f._UvAnimScrollX ?? 0,
    uvAnimationScrollYSpeedFactor: -scrollY,
    uvAnimationRotationSpeedFactor: f._UvAnimRotation ?? 0,
  };
  return {
    ...source,
    pbrMetallicRoughness: { baseColorFactor, baseColorTexture: tex(t._MainTex) },
    normalTexture: tex(t._BumpMap, { scale: f._BumpScale ?? 1 }),
    emissiveTexture: tex(t._EmissionMap),
    emissiveFactor: (v._EmissionColor ?? [0, 0, 0, 1]).map(gammaEOTF),
    alphaMode: isTransparent ? 'BLEND' : isCutoff ? 'MASK' : 'OPAQUE',
    alphaCutoff: isCutoff ? (f._Cutoff ?? 0.5) : undefined,
    doubleSided: (f._CullMode ?? 2) === 0,
    extensions: { VRMC_materials_mtoon: mtoon },
  } as GltfMaterial;
}

function unlitMaterial(p: Vrm0MaterialProperties, source: GltfMaterial, maps: QueueMaps): GltfMaterial {
  const zWrite = p.shader === 'VRM/UnlitTransparentZWrite';
  const transparent = p.shader === 'VRM/UnlitTransparent' || zWrite;
  const cutoff = p.shader === 'VRM/UnlitCutout';
  const transform = textureTransform(p);
  const main = p.textureProperties?._MainTex;
  const baseColorTexture = main != null ? { index: main, extensions: { ...transform } } : undefined;
  // Unlike MToon, three-vrm converts the alpha channel too here.
  const baseColorFactor = (p.vectorProperties?._Color ?? [1, 1, 1, 1]).map(gammaEOTF);
  return {
    ...source,
    pbrMetallicRoughness: { baseColorFactor, baseColorTexture },
    alphaMode: transparent ? 'BLEND' : cutoff ? 'MASK' : 'OPAQUE',
    alphaCutoff: cutoff ? (p.floatProperties?._Cutoff ?? 0.5) : undefined,
    extensions: {
      VRMC_materials_mtoon: {
        specVersion: '1.0',
        transparentWithZWrite: zWrite,
        renderQueueOffsetNumber: renderQueueOffset(p, maps),
        shadeColorFactor: baseColorFactor,
        shadeMultiplyTexture: baseColorTexture,
      },
    },
  } as GltfMaterial;
}

// ---------------------------------------------------------------------------
// Humanoid, expressions, look-at, first person, meta, springs

const V0_PRESETS: Record<string, string> = {
  a: 'aa', e: 'ee', i: 'ih', o: 'oh', u: 'ou',
  blink: 'blink', joy: 'happy', angry: 'angry', sorrow: 'sad', fun: 'relaxed',
  lookup: 'lookUp', lookdown: 'lookDown', lookleft: 'lookLeft', lookright: 'lookRight',
  blink_l: 'blinkLeft', blink_r: 'blinkRight', neutral: 'neutral',
};

// VRM 0.x thumbs have proximal / intermediate / distal; VRM 1.0 renames the
// first two to metacarpal / proximal.
const THUMBS: Record<string, string> = {
  leftThumbProximal: 'leftThumbMetacarpal',
  leftThumbIntermediate: 'leftThumbProximal',
  rightThumbProximal: 'rightThumbMetacarpal',
  rightThumbIntermediate: 'rightThumbProximal',
};

const V0_COLOR_PROPERTIES: Record<string, MaterialColorType> = {
  _Color: 'color',
  _EmissionColor: 'emissionColor',
  _ShadeColor: 'shadeColor',
  _RimColor: 'rimColor',
  _OutlineColor: 'outlineColor',
};

const REQUIRED_BONES: readonly HumanBoneName[] = [
  'hips', 'spine', 'head',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
  'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperArm', 'rightLowerArm', 'rightHand',
];

function groupOf(name: string, preset: boolean): ExpressionGroupName {
  if (!preset) return 'other';
  if (name === 'blink' || name === 'blinkLeft' || name === 'blinkRight') return 'blink';
  if (name.startsWith('look')) return 'lookAt';
  if (name === 'aa' || name === 'ih' || name === 'ou' || name === 'ee' || name === 'oh') return 'mouth';
  return 'other';
}

/** Mesh index to the nodes that instance it. */
function nodesByMesh(gltf: Gltf): Map<number, number[]> {
  const map = new Map<number, number[]>();
  (gltf.nodes ?? []).forEach((node, i) => {
    if (node.mesh === undefined) return;
    const list = map.get(node.mesh) ?? [];
    list.push(i);
    map.set(node.mesh, list);
  });
  return map;
}

/** Reads the `VRM` extension (VRM 0.x) as VRM 1.0 data, in the rotated orientation. */
export function readVrm0(gltf: Gltf, warnings: string[]): { vrm: VrmInfo; springBone: SpringBoneInfo | null } {
  const ext = vrm0Extension(gltf)!;
  const nodeCount = gltf.nodes?.length ?? 0;
  const meshNodes = nodesByMesh(gltf);

  // ---- Humanoid ----
  const humanBones: VrmInfo['humanBones'] = {};
  const used = new Set<number>();
  for (const { bone, node } of ext.humanoid?.humanBones ?? []) {
    if (bone == null || node == null) continue;
    const name = THUMBS[bone] ?? bone;
    if (!(HUMAN_BONES as readonly string[]).includes(name)) continue;
    if (node < 0 || node >= nodeCount) {
      warnings.push(`VRM 0.x humanoid: bone "${bone}" has an invalid node; ignored`);
      continue;
    }
    if (humanBones[name as HumanBoneName] !== undefined || used.has(node)) {
      warnings.push(`VRM 0.x humanoid: duplicate entry for "${bone}" (node ${node}); ignored`);
      continue;
    }
    used.add(node);
    humanBones[name as HumanBoneName] = node;
  }
  const missing = REQUIRED_BONES.filter((b) => humanBones[b] === undefined);
  if (missing.length > 0) throw new LoaderError(`VRM humanoid is missing required bones: ${missing.join(', ')}`);

  // ---- Expressions (blend shape groups) ----
  const materials = gltf.materials ?? [];
  const presets: VrmExpression[] = [];
  const custom: VrmExpression[] = [];
  const names = new Set<string>();
  for (const group of ext.blendShapeMaster?.blendShapeGroups ?? []) {
    const v1Preset = group.presetName != null ? V0_PRESETS[group.presetName] : undefined;
    const name = v1Preset ?? group.name;
    if (name == null) {
      warnings.push('VRM 0.x: a blend shape group has no name; ignored');
      continue;
    }
    if (names.has(name)) {
      warnings.push(`VRM 0.x: duplicate blend shape group "${name}"; ignored`);
      continue;
    }
    names.add(name);
    const preset = (EXPRESSION_PRESETS as readonly string[]).includes(name);
    const expression: VrmExpression = {
      name,
      preset,
      group: groupOf(name, preset),
      isBinary: group.isBinary === true,
      overrideBlink: 'none',
      overrideLookAt: 'none',
      overrideMouth: 'none',
      morphBinds: [],
      colorBinds: [],
      textureTransformBinds: [],
    };
    for (const bind of group.binds ?? []) {
      if (bind.mesh === undefined || bind.index === undefined) continue;
      const nodes = meshNodes.get(bind.mesh) ?? [];
      if (nodes.length === 0) {
        warnings.push(`expression "${name}": morph bind to unused mesh ${bind.mesh}; ignored`);
        continue;
      }
      const targets = gltf.meshes?.[bind.mesh]?.primitives[0]?.targets?.length ?? 0;
      if (bind.index < 0 || bind.index >= targets) {
        warnings.push(`expression "${name}": morph bind to mesh ${bind.mesh} target ${bind.index} has no target; ignored`);
        continue;
      }
      // Weights are 0..100 in VRM 0.x.
      for (const node of nodes) expression.morphBinds.push({ node, index: bind.index, weight: 0.01 * (bind.weight ?? 100) });
    }
    for (const value of group.materialValues ?? []) {
      if (value.materialName === undefined || value.propertyName === undefined || value.targetValue === undefined) continue;
      const targets = materials.flatMap((m, i) => (m.name === value.materialName ? [i] : []));
      const tv = value.targetValue;
      for (const material of targets) {
        if (value.propertyName === '_MainTex_ST') {
          const scale: [number, number] = [tv[0] ?? 1, tv[1] ?? 1];
          expression.textureTransformBinds.push({ material, scale, offset: [tv[2] ?? 0, 1 - (tv[3] ?? 0) - scale[1]] });
          continue;
        }
        const type = V0_COLOR_PROPERTIES[value.propertyName];
        if (!type) {
          warnings.push(`expression "${name}": material property ${value.propertyName} is not supported; ignored`);
          continue;
        }
        // three-vrm takes these as they are (no gamma conversion).
        expression.colorBinds.push({ material, type, value: [tv[0] ?? 0, tv[1] ?? 0, tv[2] ?? 0, tv[3] ?? 1] });
      }
    }
    (preset ? presets : custom).push(expression);
  }

  // ---- First person and look-at ----
  const fp = ext.firstPerson;
  const firstPerson = new Map<number, FirstPersonType>();
  for (const annotation of fp?.meshAnnotations ?? []) {
    if (annotation.mesh === undefined) continue;
    const flag = annotation.firstPersonFlag;
    const type: FirstPersonType =
      flag === 'FirstPersonOnly' ? 'firstPersonOnly' : flag === 'ThirdPersonOnly' ? 'thirdPersonOnly' : flag === 'Both' ? 'both' : 'auto';
    for (const node of meshNodes.get(annotation.mesh) ?? []) if (!firstPerson.has(node)) firstPerson.set(node, type);
  }
  let lookAt: VrmLookAt | null = null;
  if (fp) {
    const type = fp.lookAtTypeName === 'BlendShape' ? 'expression' : 'bone';
    const defaultScale = type === 'expression' ? 1 : 10;
    let curveWarned = false;
    const map = (m: Vrm0DegreeMap | undefined): RangeMap => {
      if (!curveWarned && m?.curve && JSON.stringify(m.curve) !== '[0,0,0,1,1,1,1,0]') {
        warnings.push('VRM 0.x look-at: degree map curves are not supported; using linear maps');
        curveWarned = true;
      }
      let inputMaxValue = m?.xRange ?? 90;
      if (inputMaxValue < 0.01) {
        warnings.push('VRM 0.x look-at: xRange is too small; clamped to 0.01');
        inputMaxValue = 0.01;
      }
      return { inputMaxValue, outputScale: m?.yRange ?? defaultScale };
    };
    // three-vrm: (x, y, -z) in the -Z-facing model; rotated: (-x, y, z).
    const o = fp.firstPersonBoneOffset;
    const offset: [number, number, number] = o ? [-(o.x ?? 0), o.y ?? 0.06, o.z ?? 0] : [0, 0.06, 0];
    lookAt = {
      type,
      offsetFromHeadBone: offset.map((c) => c + 0) as [number, number, number], // -0 to 0
      rangeMapHorizontalInner: map(fp.lookAtHorizontalInner),
      rangeMapHorizontalOuter: map(fp.lookAtHorizontalOuter),
      rangeMapVerticalDown: map(fp.lookAtVerticalDown),
      rangeMapVerticalUp: map(fp.lookAtVerticalUp),
    };
  }

  // ---- Meta ----
  const m0 = ext.meta ?? {};
  const thumbnail = m0.texture != null && m0.texture >= 0 ? gltf.textures?.[m0.texture]?.source : undefined;
  const vrm: VrmInfo = {
    specVersion: '0.0',
    metaVersion: '0',
    meta: {
      name: String(m0.title ?? ''),
      version: m0.version,
      authors: m0.author ? [String(m0.author)] : [],
      contactInformation: m0.contactInformation,
      references: m0.reference ? [String(m0.reference)] : undefined,
      thumbnailImage: thumbnail,
      licenseUrl: String(m0.otherLicenseUrl ?? ''),
    },
    metaV0: { ...m0 },
    humanBones,
    expressions: [...presets, ...custom],
    lookAt,
    firstPerson,
  };
  return { vrm, springBone: readSprings(gltf, ext, warnings) };
}

/** VRM 0.x leaf joints get a virtual tail this long (three-vrm). */
const VRM0_TAIL = 0.07;

function readSprings(gltf: Gltf, ext: Vrm0Extension, warnings: string[]): SpringBoneInfo | null {
  const sa = ext.secondaryAnimation;
  if (!sa?.boneGroups || !gltf.extensionsUsed?.includes('VRM')) return null;
  const nodes = gltf.nodes ?? [];
  const valid = (n: number | undefined): n is number => Number.isInteger(n) && n! >= 0 && n! < nodes.length;

  // Collider groups keep their indices even when invalid (bone groups refer
  // to them by index); an invalid one is empty.
  const colliders: SpringCollider[] = [];
  const colliderGroups = (sa.colliderGroups ?? []).map((group, i) => {
    const list: number[] = [];
    if (!valid(group.node)) {
      warnings.push(`VRM 0.x: collider group ${i} references a missing node; skipped`);
    } else {
      for (const c of group.colliders ?? []) {
        const o = c.offset ?? {};
        // three-vrm: (x, y, -z) in the -Z-facing model; rotated: (-x, y, z).
        list.push(colliders.length);
        colliders.push({
          node: group.node,
          shape: 'sphere',
          offset: [-(o.x ?? 0) + 0, o.y ?? 0, o.z ?? 0],
          radius: c.radius ?? 0,
          tail: [0, 0, 0],
          inside: false,
        });
      }
    }
    return { name: `colliderGroup${i}`, colliders: list };
  });

  // Every node under a bone group's root bones is a joint whose tail is its
  // first child, or a virtual tail for leaves. Here each root's tree becomes
  // chains: follow first children down; other children start new chains.
  const springs: Spring[] = [];
  const simulated = new Set<number>();
  sa.boneGroups.forEach((group, i) => {
    const g = group.gravityDir;
    const joint = (node: number): SpringJoint => ({
      node,
      hitRadius: group.hitRadius ?? 0,
      stiffness: group.stiffiness ?? 1,
      gravityPower: group.gravityPower ?? 0,
      // World space, so turning the model leaves it as it is (as three-vrm
      // after rotateVRM0). Node-space vectors (collider offsets, the look-at
      // offset) turn with the model instead.
      gravityDir: g ? [g.x ?? 0, g.y ?? 0, g.z ?? 0] : [0, -1, 0],
      dragForce: group.dragForce ?? 0.4,
    });
    const groups = (group.colliderGroups ?? []).filter((c) => {
      const ok = Number.isInteger(c) && c >= 0 && c < colliderGroups.length;
      if (!ok) warnings.push(`VRM 0.x: bone group ${i} references missing collider group ${c}`);
      return ok;
    });
    const center = valid(group.center) ? group.center : -1;
    const name = group.comment || `boneGroup${i}`;
    const pending: number[] = [];
    for (const root of group.bones ?? []) {
      if (!valid(root)) {
        warnings.push(`VRM 0.x: bone group ${i} references a missing node; skipped`);
        continue;
      }
      pending.push(root);
    }
    while (pending.length > 0) {
      let node = pending.shift()!;
      if (simulated.has(node)) {
        warnings.push(`VRM 0.x: node ${node} is in more than one spring; simulated once`);
        continue;
      }
      const chain: number[] = [];
      for (;;) {
        simulated.add(node);
        chain.push(node);
        const children = (nodes[node]!.children ?? []).filter(valid);
        pending.push(...children.slice(1));
        const next = children[0];
        if (next === undefined || simulated.has(next)) break;
        node = next;
      }
      springs.push({ name, joints: chain.map(joint), colliderGroups: groups, center, tailLength: VRM0_TAIL });
    }
  });
  return { specVersion: '0.0', colliders, colliderGroups, springs };
}
