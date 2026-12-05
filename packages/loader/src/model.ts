import { accessorComponents, readAccessor, readAccessorFloat, type BufferResolver } from './accessor.ts';
import { LoaderError, isGlb, parseGlb } from './glb.ts';
import type { Gltf, GltfMaterial, GltfSampler } from './gltf.ts';
import { decompose } from './matrix.ts';
import { readSpringBone, type SpringBoneInfo } from './springs.ts';
import { readVrm, type VrmInfo } from './vrm.ts';

export interface ModelNode {
  name: string;
  /** Index of the parent node, or -1 for roots. */
  parent: number;
  /** Translation (3), rotation quaternion xyzw (4), scale (3). */
  trs: Float32Array;
  /** Default morph weights of the node's mesh (node.weights, else mesh.weights), or null. */
  morphWeights: Float32Array | null;
  /** Number of morph targets of the node's mesh (0 without a mesh). */
  morphTargetCount: number;
}

export interface ModelSkin {
  joints: Uint32Array;
  /** 16 floats per joint, or null for identity matrices. */
  inverseBind: Float32Array | null;
}

export interface ModelPrimitive {
  /** The node the mesh is attached to. */
  node: number;
  /** Index into `skins`, or -1. */
  skin: number;
  /** Index into `materials`, or -1 for the default material. */
  material: number;
  positions: Float32Array;
  normals: Float32Array | null;
  uvs: Float32Array | null;
  joints: Uint16Array | null;
  weights: Float32Array | null;
  indices: Uint16Array | Uint32Array | null;
  morphTargetCount: number;
  /** Dense position deltas, `[target][vertex]` x3, or null. */
  morphPositions: Float32Array | null;
  /** Dense normal deltas, `[target][vertex]` x3, or null. */
  morphNormals: Float32Array | null;
}

export type FilterMode = 'nearest' | 'linear';
export type AddressMode = 'repeat' | 'clamp-to-edge' | 'mirror-repeat';

export interface ModelSampler {
  magFilter: FilterMode;
  minFilter: FilterMode;
  mipmapFilter: FilterMode;
  addressU: AddressMode;
  addressV: AddressMode;
}

export interface ModelTexture {
  /** Index into `images`. */
  image: number;
  sampler: ModelSampler;
}

export interface ModelImage {
  bytes: Uint8Array;
  mimeType: string;
}

export type ModelAlphaMode = 'OPAQUE' | 'MASK' | 'BLEND';

export interface ModelMaterial {
  name: string;
  /** Linear RGBA. */
  baseColor: [number, number, number, number];
  baseColorTexture: {
    /** Index into `textures`. */
    texture: number;
    /** 2x3 row-major affine UV transform (KHR_texture_transform). */
    uvTransform: [number, number, number, number, number, number];
  } | null;
  alphaMode: ModelAlphaMode;
  alphaCutoff: number;
  doubleSided: boolean;
  /** Whether a blended material writes depth (MToon transparentWithZWrite). */
  depthWrite: boolean;
  renderQueueOffset: number;
}

export interface ModelData {
  gltf: Gltf;
  nodes: ModelNode[];
  skins: ModelSkin[];
  primitives: ModelPrimitive[];
  materials: ModelMaterial[];
  textures: ModelTexture[];
  images: ModelImage[];
  /** VRM 1.0 data, or null for plain glTF. */
  vrm: VrmInfo | null;
  /** VRMC_springBone data, or null. */
  springBone: SpringBoneInfo | null;
  /** Things that were skipped or approximated while loading. */
  warnings: string[];
}

/** Required extensions the loader can honour. Others make the file unloadable. */
const SUPPORTED_REQUIRED = new Set(['KHR_materials_unlit', 'KHR_texture_transform', 'KHR_mesh_quantization']);

const GL_NEAREST = 9728;
const GL_LINEAR = 9729;
const GL_NEAREST_MIPMAP_NEAREST = 9984;
const GL_LINEAR_MIPMAP_NEAREST = 9985;
const GL_NEAREST_MIPMAP_LINEAR = 9986;
const GL_CLAMP_TO_EDGE = 33071;
const GL_MIRRORED_REPEAT = 33648;
const MODE_TRIANGLES = 4;

function sampler(source: GltfSampler | undefined): ModelSampler {
  const wrap = (mode: number | undefined): AddressMode =>
    mode === GL_CLAMP_TO_EDGE ? 'clamp-to-edge' : mode === GL_MIRRORED_REPEAT ? 'mirror-repeat' : 'repeat';
  const min = source?.minFilter;
  return {
    magFilter: source?.magFilter === GL_NEAREST ? 'nearest' : 'linear',
    minFilter: min === GL_NEAREST || min === GL_NEAREST_MIPMAP_NEAREST || min === GL_NEAREST_MIPMAP_LINEAR ? 'nearest' : 'linear',
    // NEAREST and LINEAR (no mipmaps) still get a mip chain here: sampling
    // level 0 only would alias badly at a distance, which no exporter intends.
    mipmapFilter: min === GL_NEAREST_MIPMAP_NEAREST || min === GL_LINEAR_MIPMAP_NEAREST ? 'nearest' : 'linear',
    addressU: wrap(source?.wrapS),
    addressV: wrap(source?.wrapT),
  };
}

function uvTransform(
  transform: { offset?: number[]; rotation?: number; scale?: number[] } | undefined,
): [number, number, number, number, number, number] {
  if (!transform) return [1, 0, 0, 0, 1, 0];
  const [ox, oy] = transform.offset ?? [0, 0];
  const [sx, sy] = transform.scale ?? [1, 1];
  const r = transform.rotation ?? 0;
  const c = Math.cos(r);
  const s = Math.sin(r);
  // KHR_texture_transform: T * R * S, with R = [c s; -s c].
  return [c * sx!, s * sy!, ox!, -s * sx!, c * sy!, oy!];
}

function material(source: GltfMaterial, textureCount: number, warnings: string[]): ModelMaterial {
  const pbr = source.pbrMetallicRoughness;
  const factor = pbr?.baseColorFactor ?? [1, 1, 1, 1];
  const info = pbr?.baseColorTexture;
  let baseColorTexture: ModelMaterial['baseColorTexture'] = null;
  if (info && info.index < textureCount) {
    const transform = info.extensions?.KHR_texture_transform;
    const texCoord = transform?.texCoord ?? info.texCoord ?? 0;
    if (texCoord !== 0) warnings.push(`material "${source.name}": TEXCOORD_${texCoord} is not supported; using TEXCOORD_0`);
    baseColorTexture = { texture: info.index, uvTransform: uvTransform(transform) };
  }
  const mtoon = source.extensions?.VRMC_materials_mtoon;
  const alphaMode = source.alphaMode ?? 'OPAQUE';
  return {
    name: source.name ?? '',
    baseColor: [factor[0] ?? 1, factor[1] ?? 1, factor[2] ?? 1, factor[3] ?? 1],
    baseColorTexture,
    alphaMode: alphaMode === 'MASK' || alphaMode === 'BLEND' ? alphaMode : 'OPAQUE',
    alphaCutoff: source.alphaCutoff ?? 0.5,
    doubleSided: source.doubleSided === true,
    depthWrite: mtoon?.transparentWithZWrite === true,
    renderQueueOffset: Math.trunc(mtoon?.renderQueueOffsetNumber ?? 0),
  };
}

function decodeDataUri(uri: string): { bytes: Uint8Array; mimeType: string } {
  const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(uri);
  if (!match) throw new LoaderError('malformed data URI');
  const payload = match[3]!;
  const bytes = match[2]
    ? Uint8Array.from(atob(payload), (c) => c.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(payload));
  return { bytes, mimeType: match[1] || 'application/octet-stream' };
}

/** Parses a .vrm / .glb file into renderer-ready data. Pure: no DOM or GPU access. */
export function loadModel(data: ArrayBuffer | Uint8Array): ModelData {
  if (!isGlb(data)) throw new LoaderError('only binary glTF (.vrm / .glb) files are supported');
  const { json: gltf, bin } = parseGlb(data);
  const warnings: string[] = [];

  const unsupported = (gltf.extensionsRequired ?? []).filter((e) => !SUPPORTED_REQUIRED.has(e));
  if (unsupported.length > 0) throw new LoaderError(`file requires unsupported extensions: ${unsupported.join(', ')}`);

  const vrm = readVrm(gltf, warnings);
  const springBone = readSpringBone(gltf, warnings);

  const bufferCache = new Map<number, Uint8Array>();
  const buffers: BufferResolver = (index) => {
    let buffer = bufferCache.get(index);
    if (buffer) return buffer;
    const desc = gltf.buffers?.[index];
    if (!desc) throw new LoaderError(`missing buffer ${index}`);
    if (desc.uri === undefined) {
      if (index !== 0 || !bin) throw new LoaderError(`buffer ${index} has no data`);
      buffer = bin;
    } else if (desc.uri.startsWith('data:')) {
      buffer = decodeDataUri(desc.uri).bytes;
    } else {
      throw new LoaderError(`external buffer "${desc.uri}" is not supported in a GLB`);
    }
    bufferCache.set(index, buffer);
    return buffer;
  };

  // ---- Nodes ----
  const sourceNodes = gltf.nodes ?? [];
  const parents = new Int32Array(sourceNodes.length).fill(-1);
  sourceNodes.forEach((node, index) => {
    for (const child of node.children ?? []) {
      if (child < 0 || child >= sourceNodes.length) throw new LoaderError(`node ${index} has invalid child ${child}`);
      if (parents[child] !== -1) throw new LoaderError(`node ${child} has more than one parent`);
      parents[child] = index;
    }
  });
  // Every chain of parents must end at a root within nodeCount steps.
  for (let start = 0; start < sourceNodes.length; start++) {
    let n = start;
    for (let steps = 0; n !== -1; steps++) {
      if (steps > sourceNodes.length) throw new LoaderError(`node hierarchy has a cycle through node ${start}`);
      n = parents[n]!;
    }
  }
  const nodes: ModelNode[] = sourceNodes.map((node, index) => {
    const trs = new Float32Array(10);
    if (node.matrix) {
      decompose(node.matrix, trs);
    } else {
      trs.set(node.translation ?? [0, 0, 0], 0);
      trs.set(node.rotation ?? [0, 0, 0, 1], 3);
      trs.set(node.scale ?? [1, 1, 1], 7);
    }
    const mesh = node.mesh === undefined ? undefined : gltf.meshes?.[node.mesh];
    const morphTargetCount = mesh?.primitives[0]?.targets?.length ?? 0;
    const defaults = node.weights ?? mesh?.weights;
    let morphWeights: Float32Array | null = null;
    if (morphTargetCount > 0 && defaults) {
      morphWeights = new Float32Array(morphTargetCount);
      morphWeights.set(defaults.slice(0, morphTargetCount));
    }
    return { name: node.name ?? `node${index}`, parent: parents[index]!, trs, morphWeights, morphTargetCount };
  });

  // ---- Skins ----
  const skins: ModelSkin[] = (gltf.skins ?? []).map((skin, index) => {
    const joints = Uint32Array.from(skin.joints);
    for (const joint of joints) {
      if (joint >= nodes.length) throw new LoaderError(`skin ${index} references missing node ${joint}`);
    }
    let inverseBind: Float32Array | null = null;
    if (skin.inverseBindMatrices !== undefined) {
      inverseBind = readAccessorFloat(gltf, buffers, skin.inverseBindMatrices);
      if (inverseBind.length < joints.length * 16) throw new LoaderError(`skin ${index} has too few inverse bind matrices`);
    }
    return { joints, inverseBind };
  });

  // ---- Primitives ----
  const primitives: ModelPrimitive[] = [];
  sourceNodes.forEach((node, nodeIndex) => {
    if (node.mesh === undefined) return;
    const mesh = gltf.meshes?.[node.mesh];
    if (!mesh) throw new LoaderError(`node ${nodeIndex} references missing mesh ${node.mesh}`);
    const skin = node.skin ?? -1;
    if (skin >= skins.length) throw new LoaderError(`node ${nodeIndex} references missing skin ${skin}`);

    mesh.primitives.forEach((primitive, primitiveIndex) => {
      const label = `mesh "${mesh.name ?? node.mesh}" primitive ${primitiveIndex}`;
      if ((primitive.mode ?? MODE_TRIANGLES) !== MODE_TRIANGLES) {
        warnings.push(`${label}: draw mode ${primitive.mode} is not supported; skipped`);
        return;
      }
      const attrs = primitive.attributes;
      if (attrs.POSITION === undefined) {
        warnings.push(`${label}: no POSITION attribute; skipped`);
        return;
      }
      const positions = readAccessorFloat(gltf, buffers, attrs.POSITION);
      const vertexCount = positions.length / 3;
      const read = (name: string, components: number): Float32Array | null => {
        const index = attrs[name];
        if (index === undefined) return null;
        if (accessorComponents(gltf, index) !== components) throw new LoaderError(`${label}: ${name} has the wrong type`);
        const array = readAccessorFloat(gltf, buffers, index);
        if (array.length !== vertexCount * components) throw new LoaderError(`${label}: ${name} count mismatch`);
        return array;
      };

      let joints: Uint16Array | null = null;
      let weights: Float32Array | null = null;
      if (skin >= 0) {
        if (attrs.JOINTS_0 === undefined || attrs.WEIGHTS_0 === undefined) {
          warnings.push(`${label}: skinned node without JOINTS_0/WEIGHTS_0; drawn unskinned`);
        } else {
          const raw = readAccessor(gltf, buffers, attrs.JOINTS_0);
          if (raw.components !== 4 || raw.count !== vertexCount) throw new LoaderError(`${label}: JOINTS_0 has the wrong shape`);
          joints = raw.array instanceof Uint16Array ? raw.array : Uint16Array.from(raw.array);
          weights = read('WEIGHTS_0', 4);
        }
        if (attrs.JOINTS_1 !== undefined) warnings.push(`${label}: more than 4 joint influences; extra ones ignored`);
      }

      let indices: Uint16Array | Uint32Array | null = null;
      if (primitive.indices !== undefined) {
        const raw = readAccessor(gltf, buffers, primitive.indices).array;
        indices = raw instanceof Uint32Array || raw instanceof Uint16Array ? raw : Uint16Array.from(raw);
        for (let i = 0; i < indices.length; i++) {
          if (indices[i]! >= vertexCount) throw new LoaderError(`${label}: index ${indices[i]} out of range`);
        }
      }

      const material = primitive.material ?? -1;
      if (material >= (gltf.materials?.length ?? 0)) throw new LoaderError(`${label}: missing material ${material}`);

      // Morph targets: glTF requires every primitive of a mesh to have the
      // same number. Deltas are expanded to dense arrays here (sparse
      // accessors included); the core keeps only the non-zero ones.
      const targets = primitive.targets ?? [];
      const expected = nodes[nodeIndex]!.morphTargetCount;
      if (targets.length !== expected) throw new LoaderError(`${label}: morph target count differs between primitives`);
      let morphPositions: Float32Array | null = null;
      let morphNormals: Float32Array | null = null;
      targets.forEach((target, t) => {
        const readDelta = (name: string): Float32Array | null => {
          const index = target[name];
          if (index === undefined) return null;
          if (accessorComponents(gltf, index) !== 3) throw new LoaderError(`${label}: target ${t} ${name} has the wrong type`);
          const array = readAccessorFloat(gltf, buffers, index);
          if (array.length !== vertexCount * 3) throw new LoaderError(`${label}: target ${t} ${name} count mismatch`);
          return array;
        };
        const p = readDelta('POSITION');
        const n = readDelta('NORMAL');
        if (p) (morphPositions ??= new Float32Array(targets.length * vertexCount * 3)).set(p, t * vertexCount * 3);
        if (n) (morphNormals ??= new Float32Array(targets.length * vertexCount * 3)).set(n, t * vertexCount * 3);
      });

      const skinned = joints !== null;
      primitives.push({
        node: nodeIndex,
        skin: skinned ? skin : -1,
        material,
        positions,
        normals: read('NORMAL', 3),
        uvs: read('TEXCOORD_0', 2),
        joints,
        weights,
        indices,
        morphTargetCount: targets.length,
        morphPositions,
        morphNormals,
      });
    });
  });

  // ---- Materials, textures, images ----
  const textures: ModelTexture[] = (gltf.textures ?? []).map((texture, index) => {
    if (texture.source === undefined || texture.source >= (gltf.images?.length ?? 0)) {
      throw new LoaderError(`texture ${index} has no usable image`);
    }
    return { image: texture.source, sampler: sampler(texture.sampler === undefined ? undefined : gltf.samplers?.[texture.sampler]) };
  });
  const materials = (gltf.materials ?? []).map((m) => material(m, textures.length, warnings));

  const images: ModelImage[] = (gltf.images ?? []).map((image, index) => {
    if (image.bufferView !== undefined) {
      const view = gltf.bufferViews?.[image.bufferView];
      if (!view) throw new LoaderError(`image ${index} references missing bufferView`);
      const buffer = buffers(view.buffer);
      const start = view.byteOffset ?? 0;
      if (start + view.byteLength > buffer.byteLength) throw new LoaderError(`image ${index} extends past its buffer`);
      return { bytes: buffer.subarray(start, start + view.byteLength), mimeType: image.mimeType ?? 'image/png' };
    }
    if (image.uri?.startsWith('data:')) return decodeDataUri(image.uri);
    throw new LoaderError(`image ${index}: external image "${image.uri}" is not supported in a GLB`);
  });

  return { gltf, nodes, skins, primitives, materials, textures, images, vrm, springBone, warnings };
}
