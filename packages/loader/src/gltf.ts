// The subset of the glTF 2.0 JSON schema the loader reads.

export interface GltfAccessorSparse {
  count: number;
  indices: { bufferView: number; byteOffset?: number; componentType: number };
  values: { bufferView: number; byteOffset?: number };
}

export interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: 'SCALAR' | 'VEC2' | 'VEC3' | 'VEC4' | 'MAT2' | 'MAT3' | 'MAT4';
  sparse?: GltfAccessorSparse;
}

export interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  extensions?: {
    EXT_meshopt_compression?: GltfMeshoptView;
    KHR_meshopt_compression?: GltfMeshoptView;
    [name: string]: unknown;
  };
}

export interface GltfNode {
  name?: string;
  children?: number[];
  mesh?: number;
  skin?: number;
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  weights?: number[];
  extensions?: Record<string, unknown>;
}

export interface GltfPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
  targets?: Record<string, number>[];
  extensions?: {
    KHR_draco_mesh_compression?: { bufferView: number; attributes: Record<string, number> };
    [name: string]: unknown;
  };
}

export interface GltfMesh {
  name?: string;
  primitives: GltfPrimitive[];
  weights?: number[];
}

export interface GltfSkin {
  joints: number[];
  inverseBindMatrices?: number;
  skeleton?: number;
}

export interface GltfTextureInfo {
  index: number;
  texCoord?: number;
  extensions?: {
    KHR_texture_transform?: { offset?: number[]; rotation?: number; scale?: number[]; texCoord?: number };
  };
}

export interface GltfMaterial {
  name?: string;
  pbrMetallicRoughness?: {
    baseColorFactor?: number[];
    baseColorTexture?: GltfTextureInfo;
    metallicFactor?: number;
    roughnessFactor?: number;
    metallicRoughnessTexture?: GltfTextureInfo;
  };
  normalTexture?: GltfTextureInfo & { scale?: number };
  occlusionTexture?: GltfTextureInfo & { strength?: number };
  emissiveTexture?: GltfTextureInfo;
  emissiveFactor?: number[];
  alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
  alphaCutoff?: number;
  doubleSided?: boolean;
  extensions?: {
    VRMC_materials_mtoon?: GltfMToon;
    KHR_materials_unlit?: object;
    MOZ_lightmap?: GltfTextureInfo & { intensity?: number };
    KHR_materials_emissive_strength?: { emissiveStrength?: number };
    VRMC_materials_hdr_emissiveMultiplier?: { emissiveMultiplier?: number };
    KHR_materials_ior?: { ior?: number };
    KHR_materials_specular?: { specularFactor?: number; specularColorFactor?: number[]; specularTexture?: object; specularColorTexture?: object };
    KHR_materials_clearcoat?: {
      clearcoatFactor?: number;
      clearcoatRoughnessFactor?: number;
      clearcoatTexture?: object;
      clearcoatRoughnessTexture?: object;
      clearcoatNormalTexture?: object;
    };
    [name: string]: unknown;
  };
}

/** VRMC_materials_mtoon 1.0. */
export interface GltfMToon {
  specVersion?: string;
  transparentWithZWrite?: boolean;
  renderQueueOffsetNumber?: number;
  shadeColorFactor?: number[];
  shadeMultiplyTexture?: GltfTextureInfo;
  shadingShiftFactor?: number;
  shadingShiftTexture?: GltfTextureInfo & { scale?: number };
  shadingToonyFactor?: number;
  giEqualizationFactor?: number;
  matcapFactor?: number[];
  matcapTexture?: GltfTextureInfo;
  parametricRimColorFactor?: number[];
  rimMultiplyTexture?: GltfTextureInfo;
  rimLightingMixFactor?: number;
  parametricRimFresnelPowerFactor?: number;
  parametricRimLiftFactor?: number;
  outlineWidthMode?: 'none' | 'worldCoordinates' | 'screenCoordinates';
  outlineWidthFactor?: number;
  outlineWidthMultiplyTexture?: GltfTextureInfo;
  outlineColorFactor?: number[];
  outlineLightingMixFactor?: number;
  uvAnimationMaskTexture?: GltfTextureInfo;
  uvAnimationScrollXSpeedFactor?: number;
  uvAnimationScrollYSpeedFactor?: number;
  uvAnimationRotationSpeedFactor?: number;
}

export interface GltfTexture {
  source?: number;
  sampler?: number;
  extensions?: {
    KHR_texture_basisu?: { source?: number };
    EXT_texture_webp?: { source?: number };
    EXT_texture_avif?: { source?: number };
    [name: string]: unknown;
  };
}

/** KHR_lights_punctual. */
export interface GltfLight {
  name?: string;
  type: 'directional' | 'point' | 'spot';
  color?: number[];
  intensity?: number;
  range?: number;
  spot?: { innerConeAngle?: number; outerConeAngle?: number };
}

export interface GltfImage {
  bufferView?: number;
  mimeType?: string;
  uri?: string;
}

export interface GltfSampler {
  magFilter?: number;
  minFilter?: number;
  wrapS?: number;
  wrapT?: number;
}

export interface GltfAnimation {
  name?: string;
  channels: { sampler: number; target: { node?: number; path: string } }[];
  samplers: { input: number; output: number; interpolation?: 'LINEAR' | 'STEP' | 'CUBICSPLINE' }[];
}

export interface Gltf {
  asset: { version: string };
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  scene?: number;
  scenes?: { nodes?: number[] }[];
  nodes?: GltfNode[];
  meshes?: GltfMesh[];
  skins?: GltfSkin[];
  accessors?: GltfAccessor[];
  bufferViews?: GltfBufferView[];
  buffers?: { byteLength: number; uri?: string }[];
  materials?: GltfMaterial[];
  textures?: GltfTexture[];
  images?: GltfImage[];
  samplers?: GltfSampler[];
  animations?: GltfAnimation[];
  extensions?: Record<string, unknown>;
}

/** A meshopt-compressed buffer view (`EXT_meshopt_compression` and `KHR_meshopt_compression`). */
export interface GltfMeshoptView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride: number;
  count: number;
  mode: string;
  filter?: string;
}
