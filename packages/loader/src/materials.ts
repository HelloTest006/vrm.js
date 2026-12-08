import type { GltfMaterial, GltfMToon, GltfTextureInfo } from './gltf.ts';

export type UvTransform = [number, number, number, number, number, number];
export type Rgb = [number, number, number];

export interface TextureRef {
  /** Index into `textures`. */
  texture: number;
  /** 2x3 row-major affine UV transform (KHR_texture_transform). */
  uvTransform: UvTransform;
  /** Which UV set it is sampled with: 0 (TEXCOORD_0) or 1 (TEXCOORD_1). */
  texCoord: number;
}

export type ModelAlphaMode = 'OPAQUE' | 'MASK' | 'BLEND';
export type ModelShading = 'unlit' | 'mtoon' | 'standard';
export type OutlineWidthMode = 'none' | 'worldCoordinates' | 'screenCoordinates';

/** VRMC_materials_mtoon 1.0, with the schema's defaults filled in. */
export interface MToonInfo {
  shadeColor: Rgb;
  shadeMultiplyTexture: TextureRef | null;
  shadingShift: number;
  shadingShiftTexture: (TextureRef & { scale: number }) | null;
  shadingToony: number;
  giEqualization: number;
  matcapColor: Rgb;
  matcapTexture: TextureRef | null;
  rimColor: Rgb;
  rimMultiplyTexture: TextureRef | null;
  rimLightingMix: number;
  rimFresnelPower: number;
  rimLift: number;
  outlineWidthMode: OutlineWidthMode;
  outlineWidth: number;
  outlineWidthMultiplyTexture: TextureRef | null;
  outlineColor: Rgb;
  outlineLightingMix: number;
  uvAnimationMaskTexture: TextureRef | null;
  /** Scroll x, scroll y (UV per second), rotation (radians per second). */
  uvAnimation: Rgb;
  transparentWithZWrite: boolean;
  renderQueueOffset: number;
}

export interface ModelMaterial {
  name: string;
  /** How the material is lit: MToon when it has VRMC_materials_mtoon, unlit for KHR_materials_unlit, else standard. */
  shading: ModelShading;
  /** Linear RGBA. */
  baseColor: [number, number, number, number];
  baseColorTexture: TextureRef | null;
  alphaMode: ModelAlphaMode;
  alphaCutoff: number;
  doubleSided: boolean;
  /** Whether a blended material writes depth (MToon transparentWithZWrite). */
  depthWrite: boolean;
  /**
   * Draw order among blended materials, as three-vrm's render order: 19 +
   * renderQueueOffsetNumber for MToon (0 + offset with transparentWithZWrite),
   * 0 otherwise.
   */
  renderQueueOffset: number;
  /** Linear. */
  emissive: Rgb;
  /** KHR_materials_emissive_strength (or the archived VRMC_materials_hdr_emissiveMultiplier). */
  emissiveStrength: number;
  emissiveTexture: TextureRef | null;
  normalTexture: (TextureRef & { scale: number }) | null;
  metallic: number;
  roughness: number;
  /** Standard shading only: roughness in green, metallic in blue (linear). */
  metallicRoughnessTexture: TextureRef | null;
  /** Standard shading only: red darkens the ambient light, scaled by `strength`. */
  occlusionTexture: (TextureRef & { strength: number }) | null;
  /**
   * Baked lighting (MOZ_lightmap; standard shading only): light stored in a
   * texture, usually on the second UV set, added to what the lights give.
   */
  lightmapTexture: (TextureRef & { intensity: number }) | null;
  /** Standard shading only: index of refraction (KHR_materials_ior), 1.5 by default. */
  ior: number;
  /** Standard shading only: KHR_materials_specular factors (the colour is linear), or null. */
  specular: { factor: number; color: Rgb } | null;
  /** Standard shading only: KHR_materials_clearcoat factors, or null. */
  clearcoat: { factor: number; roughness: number } | null;
  /**
   * The clearcoat's texture: its amount in red (`clearcoat`) and/or its
   * roughness in green (`roughness`), multiplied with the factors.
   */
  clearcoatTexture: (TextureRef & { clearcoat: boolean; roughness: boolean }) | null;
  /**
   * The specular reflection's texture: its colour in rgb (`color`, sRGB)
   * and/or its strength in alpha (`strength`), multiplied with the factors.
   */
  specularTexture: (TextureRef & { color: boolean; strength: boolean }) | null;
  mtoon: MToonInfo | null;
}

/** MToon spec versions this loader reads (as three-vrm). */
const MTOON_VERSIONS = new Set(['1.0', '1.0-beta']);

export function uvTransform(
  transform: { offset?: number[]; rotation?: number; scale?: number[] } | undefined,
): UvTransform {
  if (!transform) return [1, 0, 0, 0, 1, 0];
  const [ox, oy] = transform.offset ?? [0, 0];
  const [sx, sy] = transform.scale ?? [1, 1];
  const r = transform.rotation ?? 0;
  const c = Math.cos(r);
  const s = Math.sin(r);
  // KHR_texture_transform: T * R * S, with R = [c s; -s c].
  return [c * sx!, s * sy!, ox!, -s * sx!, c * sy!, oy!];
}

const num = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const rgb = (value: number[] | undefined, fallback: Rgb): Rgb =>
  value && value.length >= 3 && value.slice(0, 3).every(Number.isFinite) ? [value[0]!, value[1]!, value[2]!] : fallback;

/**
 * Reads a material. `textureCount` bounds texture references; problems that
 * do not stop the model from rendering are reported in `warnings`.
 */
export function readMaterial(source: GltfMaterial, textureCount: number, warnings: string[]): ModelMaterial {
  const name = source.name ?? '';
  const texture = (info: GltfTextureInfo | undefined, what: string): TextureRef | null => {
    if (!info) return null;
    if (!Number.isInteger(info.index) || info.index < 0 || info.index >= textureCount) {
      warnings.push(`material "${name}": ${what} references missing texture ${info.index}; ignored`);
      return null;
    }
    const transform = info.extensions?.KHR_texture_transform;
    const texCoord = transform?.texCoord ?? info.texCoord ?? 0;
    if (texCoord !== 0 && texCoord !== 1) warnings.push(`material "${name}": ${what} uses TEXCOORD_${texCoord}, which is not supported; using TEXCOORD_0`);
    return { texture: info.index, uvTransform: uvTransform(transform), texCoord: texCoord === 1 ? 1 : 0 };
  };
  const scaled = (info: (GltfTextureInfo & { scale?: number }) | undefined, what: string) => {
    const ref = texture(info, what);
    return ref ? { ...ref, scale: num(info!.scale, 1) } : null;
  };

  const occlusion = (info: (GltfTextureInfo & { strength?: number }) | undefined) => {
    const ref = texture(info, 'occlusionTexture');
    return ref ? { ...ref, strength: num(info!.strength, 1) } : null;
  };

  // MOZ_lightmap samples the second UV set unless it says otherwise.
  const lightmap = (info: (GltfTextureInfo & { intensity?: number }) | undefined) => {
    if (!info || typeof info !== 'object') return null;
    const ref = texture({ ...info, texCoord: info.texCoord ?? 1 }, 'lightmap');
    return ref ? { ...ref, intensity: num(info.intensity, 1) } : null;
  };

  const pbr = source.pbrMetallicRoughness;
  const factor = pbr?.baseColorFactor ?? [1, 1, 1, 1];
  const alphaMode = source.alphaMode === 'MASK' || source.alphaMode === 'BLEND' ? source.alphaMode : 'OPAQUE';
  const ext = source.extensions ?? {};
  let mtoon: MToonInfo | null = null;
  if (ext.VRMC_materials_mtoon) {
    const version = String(ext.VRMC_materials_mtoon.specVersion ?? '');
    if (MTOON_VERSIONS.has(version)) mtoon = readMToon(ext.VRMC_materials_mtoon, texture, scaled);
    else warnings.push(`material "${name}": unsupported VRMC_materials_mtoon specVersion "${version}"; using the glTF material`);
  }
  const shading: ModelShading = mtoon ? 'mtoon' : ext.KHR_materials_unlit ? 'unlit' : 'standard';
  const emissiveStrength = num(
    ext.KHR_materials_emissive_strength?.emissiveStrength ?? ext.VRMC_materials_hdr_emissiveMultiplier?.emissiveMultiplier,
    1,
  );
  // The physical extensions' factors are read; their textures are not.
  const standard = shading === 'standard';
  const specularExt = standard ? ext.KHR_materials_specular : undefined;
  const clearcoatExt = standard ? ext.KHR_materials_clearcoat : undefined;
  // Each extension has two textures that files nearly always give as one
  // (colour with strength in its alpha; clearcoat and its roughness in red
  // and green). One texture each is read: when a file does give two
  // different ones, the first, and the second's factor only.
  const pair = <A extends string, B extends string>(first: GltfTextureInfo | undefined, second: GltfTextureInfo | undefined, a: A, b: B, what: string) => {
    const one = texture(first, `${what} ${a} texture`);
    const two = texture(second, `${what} ${b} texture`);
    if (one && two && (one.texture !== two.texture || one.texCoord !== two.texCoord || one.uvTransform.some((v, i) => v !== two.uvTransform[i]))) {
      warnings.push(`material "${name}": ${what} has separate ${a} and ${b} textures; the ${b} texture is not read (its factor is)`);
      return { ...one, [a]: true, [b]: false } as TextureRef & Record<A | B, boolean>;
    }
    const ref = one ?? two;
    return ref ? ({ ...ref, [a]: !!one, [b]: !!two } as TextureRef & Record<A | B, boolean>) : null;
  };
  const specularTexture = specularExt
    ? pair(specularExt.specularColorTexture as GltfTextureInfo | undefined, specularExt.specularTexture as GltfTextureInfo | undefined, 'color', 'strength', 'KHR_materials_specular')
    : null;
  const clearcoatTexture = clearcoatExt
    ? pair(clearcoatExt.clearcoatTexture as GltfTextureInfo | undefined, clearcoatExt.clearcoatRoughnessTexture as GltfTextureInfo | undefined, 'clearcoat', 'roughness', 'KHR_materials_clearcoat')
    : null;
  if (clearcoatExt?.clearcoatNormalTexture) {
    warnings.push(`material "${name}": the clearcoat's own normal texture is not supported; the coat follows the surface`);
  }
  const ior = standard ? num(ext.KHR_materials_ior?.ior, 1.5) : 1.5;
  const clearcoatFactor = Math.min(Math.max(num(clearcoatExt?.clearcoatFactor, 0), 0), 1);
  const renderQueueOffset = mtoon ? (mtoon.transparentWithZWrite ? 0 : 19) + mtoon.renderQueueOffset : 0;
  return {
    name,
    shading,
    baseColor: [num(factor[0], 1), num(factor[1], 1), num(factor[2], 1), num(factor[3], 1)],
    baseColorTexture: texture(pbr?.baseColorTexture, 'baseColorTexture'),
    alphaMode,
    alphaCutoff: num(source.alphaCutoff, 0.5),
    doubleSided: source.doubleSided === true,
    depthWrite: mtoon?.transparentWithZWrite === true,
    renderQueueOffset,
    emissive: rgb(source.emissiveFactor, [0, 0, 0]),
    emissiveStrength,
    emissiveTexture: texture(source.emissiveTexture, 'emissiveTexture'),
    normalTexture: shading === 'unlit' ? null : scaled(source.normalTexture, 'normalTexture'),
    metallic: num(pbr?.metallicFactor, 1),
    roughness: num(pbr?.roughnessFactor, 1),
    metallicRoughnessTexture: shading === 'standard' ? texture(pbr?.metallicRoughnessTexture, 'metallicRoughnessTexture') : null,
    occlusionTexture: shading === 'standard' ? occlusion(source.occlusionTexture) : null,
    lightmapTexture: shading === 'standard' ? lightmap(ext.MOZ_lightmap) : null,
    // glTF allows an ior of 0 (meaning "infinite": pure Fresnel-less reflection); treated as the default.
    ior: ior >= 1 ? ior : 1.5,
    specular: specularExt
      ? { factor: Math.min(Math.max(num(specularExt.specularFactor, 1), 0), 1), color: rgb(specularExt.specularColorFactor, [1, 1, 1]) }
      : null,
    clearcoat:
      clearcoatExt && clearcoatFactor > 0
        ? { factor: clearcoatFactor, roughness: Math.min(Math.max(num(clearcoatExt.clearcoatRoughnessFactor, 0), 0), 1) }
        : null,
    clearcoatTexture: clearcoatExt && clearcoatFactor > 0 ? clearcoatTexture : null,
    specularTexture,
    mtoon,
  };
}

function readMToon(
  m: GltfMToon,
  texture: (info: GltfTextureInfo | undefined, what: string) => TextureRef | null,
  scaled: (info: (GltfTextureInfo & { scale?: number }) | undefined, what: string) => (TextureRef & { scale: number }) | null,
): MToonInfo {
  const mode = m.outlineWidthMode;
  return {
    shadeColor: rgb(m.shadeColorFactor, [0, 0, 0]),
    shadeMultiplyTexture: texture(m.shadeMultiplyTexture, 'shadeMultiplyTexture'),
    shadingShift: num(m.shadingShiftFactor, 0),
    shadingShiftTexture: scaled(m.shadingShiftTexture, 'shadingShiftTexture'),
    shadingToony: num(m.shadingToonyFactor, 0.9),
    giEqualization: num(m.giEqualizationFactor, 0.9),
    matcapColor: rgb(m.matcapFactor, [1, 1, 1]),
    matcapTexture: texture(m.matcapTexture, 'matcapTexture'),
    rimColor: rgb(m.parametricRimColorFactor, [0, 0, 0]),
    rimMultiplyTexture: texture(m.rimMultiplyTexture, 'rimMultiplyTexture'),
    rimLightingMix: num(m.rimLightingMixFactor, 1),
    rimFresnelPower: num(m.parametricRimFresnelPowerFactor, 5),
    rimLift: num(m.parametricRimLiftFactor, 0),
    outlineWidthMode: mode === 'worldCoordinates' || mode === 'screenCoordinates' ? mode : 'none',
    outlineWidth: num(m.outlineWidthFactor, 0),
    outlineWidthMultiplyTexture: texture(m.outlineWidthMultiplyTexture, 'outlineWidthMultiplyTexture'),
    outlineColor: rgb(m.outlineColorFactor, [0, 0, 0]),
    outlineLightingMix: num(m.outlineLightingMixFactor, 1),
    uvAnimationMaskTexture: texture(m.uvAnimationMaskTexture, 'uvAnimationMaskTexture'),
    uvAnimation: [
      num(m.uvAnimationScrollXSpeedFactor, 0),
      num(m.uvAnimationScrollYSpeedFactor, 0),
      num(m.uvAnimationRotationSpeedFactor, 0),
    ],
    transparentWithZWrite: m.transparentWithZWrite === true,
    renderQueueOffset: Math.trunc(num(m.renderQueueOffsetNumber, 0)),
  };
}
