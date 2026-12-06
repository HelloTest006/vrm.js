import { ComponentType, accessorComponents, readAccessor, readAccessorFloat, type BufferResolver } from './accessor.ts';
import { dracoDecoder, meshoptDecoder, sniffImageType } from './decoders.ts';
import { LoaderError, isGlb, parseGlb, type GlbContents } from './glb.ts';
import type { Gltf, GltfLight, GltfSampler } from './gltf.ts';
import { readMaterial, type ModelMaterial } from './materials.ts';
import { decompose } from './matrix.ts';
import { readNodeConstraints, type NodeConstraint } from './constraints.ts';
import { readSpringBone, type SpringBoneInfo } from './springs.ts';
import { readVrm, type VrmInfo } from './vrm.ts';
import { convertVrm0Materials, mirrorVrm0, readVrm0, vrm0Extension } from './vrm0.ts';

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
  /** The second UV set (TEXCOORD_1), or null. */
  uvs1: Float32Array | null;
  /** Vertex colours (COLOR_0) as linear RGBA, or null. */
  colors: Float32Array | null;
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
  /**
   * False when the file's minFilter is plain NEAREST or LINEAR (no mipmaps).
   * The renderer still builds mips by default; `exactSamplers` honours this.
   */
  mipmaps: boolean;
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

/** A KHR_lights_punctual light on a node: it shines along the node's -Z axis. */
export interface ModelLight {
  name: string;
  type: 'directional' | 'point' | 'spot';
  node: number;
  /** Linear RGB. */
  color: [number, number, number];
  /** Lux for directional lights, candela for the others (as three.js). */
  intensity: number;
  /** Where the light ends, in metres; 0 for no limit. */
  range: number;
  /** Spot lights: the cone's half angles, in radians. */
  innerConeAngle: number;
  outerConeAngle: number;
}

export interface ModelData {
  gltf: Gltf;
  nodes: ModelNode[];
  skins: ModelSkin[];
  primitives: ModelPrimitive[];
  materials: ModelMaterial[];
  textures: ModelTexture[];
  images: ModelImage[];
  /** VRM data (VRM 0.x converted to 1.0, see `vrm.metaVersion`), or null for plain glTF. */
  vrm: VrmInfo | null;
  /** VRMC_springBone data (or VRM 0.x secondary animation, converted), or null. */
  springBone: SpringBoneInfo | null;
  /** VRMC_node_constraint constraints, in node order. */
  constraints: NodeConstraint[];
  /** Lights in the file (KHR_lights_punctual). */
  lights: ModelLight[];
  /** Things that were skipped or approximated while loading. */
  warnings: string[];
}

/** Required extensions the loader can honour. Others make the file unloadable. */
const SUPPORTED_REQUIRED = new Set([
  'KHR_materials_unlit',
  'KHR_materials_emissive_strength',
  'KHR_texture_transform',
  'KHR_mesh_quantization',
  'KHR_materials_ior',
  'KHR_materials_specular',
  'KHR_materials_clearcoat',
  'KHR_draco_mesh_compression',
  'EXT_meshopt_compression',
  'KHR_meshopt_compression',
  'KHR_texture_basisu',
  'EXT_texture_webp',
  'EXT_texture_avif',
  'KHR_lights_punctual',
]);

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
    mipmaps: min !== GL_NEAREST && min !== GL_LINEAR,
    addressU: wrap(source?.wrapS),
    addressV: wrap(source?.wrapT),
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

/** Data the model's JSON refers to that is not in the file itself. */
export interface ModelResources {
  /** Buffers by index: separate .bin files and decoded (meshopt, Draco) data. */
  buffers?: Map<number, Uint8Array>;
  /** Images by index: separate image files. */
  images?: Map<number, ModelImage>;
}

export interface LoadModelOptions {
  /** Fetches a file the model names by (relative) URI: the .bin and images beside a .gltf. */
  resolve?: (uri: string) => Promise<Uint8Array>;
}

/** Splits a .glb / .vrm, or reads a .gltf (JSON) document. */
function parseContainer(data: ArrayBuffer | Uint8Array): GlbContents {
  if (isGlb(data)) return parseGlb(data);
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (start < bytes.length && (bytes[start] === 0x20 || bytes[start] === 0x0a || bytes[start] === 0x0d || bytes[start] === 0x09)) start++;
  if (bytes[start] !== 0x7b) throw new LoaderError('not a glTF file (.vrm, .glb or .gltf)');
  let json: Gltf;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes.subarray(start))) as Gltf;
  } catch {
    throw new LoaderError('the .gltf file is not valid JSON');
  }
  if (typeof json !== 'object' || json === null || !json.asset) throw new LoaderError('not a glTF file (no asset)');
  return { json, bin: null };
}

const DRACO_TYPES = {
  [ComponentType.Byte]: [Int8Array, 'DT_INT8'],
  [ComponentType.UnsignedByte]: [Uint8Array, 'DT_UINT8'],
  [ComponentType.Short]: [Int16Array, 'DT_INT16'],
  [ComponentType.UnsignedShort]: [Uint16Array, 'DT_UINT16'],
  [ComponentType.UnsignedInt]: [Uint32Array, 'DT_UINT32'],
  [ComponentType.Float]: [Float32Array, 'DT_FLOAT32'],
} as const;

/**
 * Loads a .vrm, .glb or .gltf file, including what `loadModel` cannot do in
 * one synchronous step: separate .bin and image files (through
 * `options.resolve`), and meshopt- and Draco-compressed geometry.
 */
export async function loadModelAsync(data: ArrayBuffer | Uint8Array, options: LoadModelOptions = {}): Promise<ModelData> {
  const contents = parseContainer(data);
  const gltf = contents.json;
  const buffers = new Map<number, Uint8Array>();
  const images = new Map<number, ModelImage>();
  const resolve = (uri: string, what: string): Promise<Uint8Array> => {
    if (!options.resolve) {
      throw new LoaderError(`${what} "${uri}" is a separate file: load the model from a URL, or pass its files along`);
    }
    return options.resolve(uri);
  };
  const pending: Promise<void>[] = [];
  (gltf.buffers ?? []).forEach((buffer, index) => {
    if (buffer.uri === undefined || buffer.uri.startsWith('data:')) return;
    pending.push(resolve(buffer.uri, 'buffer').then((bytes) => void buffers.set(index, bytes)));
  });
  (gltf.images ?? []).forEach((image, index) => {
    if (image.bufferView !== undefined || image.uri === undefined || image.uri.startsWith('data:')) return;
    pending.push(
      resolve(image.uri, 'image').then((bytes) => void images.set(index, { bytes, mimeType: sniffImageType(bytes) || image.mimeType || 'image/png' })),
    );
  });
  await Promise.all(pending);

  const bufferBytes = (index: number): Uint8Array => {
    const known = buffers.get(index);
    if (known) return known;
    const desc = gltf.buffers?.[index];
    if (!desc) throw new LoaderError(`missing buffer ${index}`);
    if (desc.uri === undefined && index === 0 && contents.bin) return contents.bin;
    if (desc.uri?.startsWith('data:')) {
      const bytes = decodeDataUri(desc.uri).bytes;
      buffers.set(index, bytes);
      return bytes;
    }
    throw new LoaderError(`buffer ${index} has no data`);
  };
  // Decoded data becomes a new buffer, with a view over all of it.
  const addView = (bytes: Uint8Array, byteStride?: number): number => {
    gltf.buffers ??= [];
    gltf.bufferViews ??= [];
    buffers.set(gltf.buffers.length, bytes);
    gltf.buffers.push({ byteLength: bytes.byteLength });
    gltf.bufferViews.push({ buffer: gltf.buffers.length - 1, byteLength: bytes.byteLength, ...(byteStride ? { byteStride } : {}) });
    return gltf.bufferViews.length - 1;
  };

  // Meshopt compression (the EXT and KHR extensions share a layout): each
  // compressed view is decoded into a buffer of its own.
  const compressedViews = (gltf.bufferViews ?? []).filter((view) => meshoptOf(view));
  if (compressedViews.length > 0) {
    const decoder = await meshoptDecoder();
    for (const view of compressedViews) {
      const c = meshoptOf(view)!;
      const source = bufferBytes(c.buffer);
      const start = c.byteOffset ?? 0;
      if (start + c.byteLength > source.byteLength) throw new LoaderError('meshopt data extends past its buffer');
      const decoded = new Uint8Array(c.count * c.byteStride);
      try {
        decoder.decodeGltfBuffer(decoded, c.count, c.byteStride, source.subarray(start, start + c.byteLength), c.mode, c.filter);
      } catch {
        throw new LoaderError('meshopt-compressed data could not be decoded');
      }
      gltf.buffers ??= [];
      buffers.set(gltf.buffers.length, decoded);
      gltf.buffers.push({ byteLength: decoded.byteLength });
      view.buffer = gltf.buffers.length - 1;
      view.byteOffset = 0;
      view.byteLength = decoded.byteLength;
      // Only vertex data keeps a stride (index views have none).
      if (c.mode === 'ATTRIBUTES' && view.byteStride !== undefined) view.byteStride = c.byteStride;
      delete view.extensions!.EXT_meshopt_compression;
      delete view.extensions!.KHR_meshopt_compression;
    }
  }

  // KHR_draco_mesh_compression: each primitive's accessors get the decoded data.
  const dracoPrimitives = (gltf.meshes ?? []).flatMap((mesh) => mesh.primitives.filter((p) => p.extensions?.KHR_draco_mesh_compression));
  if (dracoPrimitives.length > 0) {
    const draco = await dracoDecoder();
    for (const primitive of dracoPrimitives) {
      const ext = primitive.extensions!.KHR_draco_mesh_compression!;
      const view = gltf.bufferViews?.[ext.bufferView];
      if (!view) throw new LoaderError('Draco data references a missing bufferView');
      const source = bufferBytes(view.buffer);
      const start = view.byteOffset ?? 0;
      const encoded = source.subarray(start, start + view.byteLength);
      const decoder = new draco.Decoder();
      const mesh = new draco.Mesh();
      try {
        if (decoder.GetEncodedGeometryType(encoded) !== draco.TRIANGULAR_MESH) throw new LoaderError('Draco data is not a triangle mesh');
        const status = decoder.DecodeArrayToMesh(encoded, encoded.byteLength, mesh);
        if (!status.ok() || mesh.ptr === 0) throw new LoaderError(`Draco decoding failed: ${status.error_msg()}`);
        const points: number = mesh.num_points();
        for (const [name, id] of Object.entries(ext.attributes)) {
          const accessor = gltf.accessors?.[primitive.attributes[name] ?? -1];
          const types = accessor && DRACO_TYPES[accessor.componentType as keyof typeof DRACO_TYPES];
          if (!accessor || !types) continue;
          const attribute = decoder.GetAttributeByUniqueId(mesh, id);
          const components: number = attribute.num_components();
          if (components !== accessorComponents(gltf, primitive.attributes[name]!)) {
            throw new LoaderError(`Draco attribute ${name} does not match its accessor`);
          }
          const [Ctor, dataType] = types;
          const byteLength = points * components * Ctor.BYTES_PER_ELEMENT;
          const pointer = draco._malloc(byteLength);
          decoder.GetAttributeDataArrayForAllPoints(mesh, attribute, draco[dataType], byteLength, pointer);
          const bytes = draco.HEAPU8.slice(pointer, pointer + byteLength);
          draco._free(pointer);
          accessor.bufferView = addView(bytes);
          accessor.byteOffset = 0;
          accessor.count = points;
          delete accessor.sparse;
        }
        const indexAccessor = primitive.indices === undefined ? undefined : gltf.accessors?.[primitive.indices];
        if (indexAccessor) {
          const count: number = mesh.num_faces() * 3;
          const pointer = draco._malloc(count * 4);
          decoder.GetTrianglesUInt32Array(mesh, count * 4, pointer);
          const bytes = draco.HEAPU8.slice(pointer, pointer + count * 4);
          draco._free(pointer);
          indexAccessor.bufferView = addView(bytes);
          indexAccessor.byteOffset = 0;
          indexAccessor.componentType = ComponentType.UnsignedInt;
          indexAccessor.count = count;
        }
      } finally {
        draco.destroy(mesh);
        draco.destroy(decoder);
      }
      delete primitive.extensions!.KHR_draco_mesh_compression;
    }
  }
  return buildModel(contents, { buffers, images });
}

/**
 * Parses a .vrm / .glb file (or a .gltf document with its `resources`) into
 * renderer-ready data. Pure: no DOM or GPU access. Files with separate or
 * compressed data need `loadModelAsync`.
 */
export function loadModel(data: ArrayBuffer | Uint8Array, resources: ModelResources = {}): ModelData {
  return buildModel(parseContainer(data), resources);
}

function meshoptOf(view: NonNullable<Gltf['bufferViews']>[number]) {
  return view.extensions?.KHR_meshopt_compression ?? view.extensions?.EXT_meshopt_compression;
}

function buildModel({ json: gltf, bin }: GlbContents, resources: ModelResources): ModelData {
  const warnings: string[] = [];
  if (
    gltf.bufferViews?.some((view) => meshoptOf(view)) ||
    gltf.meshes?.some((mesh) => mesh.primitives.some((p) => p.extensions?.KHR_draco_mesh_compression))
  ) {
    throw new LoaderError('the file has compressed geometry: load it with loadModelAsync');
  }

  const unsupported = (gltf.extensionsRequired ?? []).filter((e) => !SUPPORTED_REQUIRED.has(e));
  if (unsupported.length > 0) throw new LoaderError(`file requires unsupported extensions: ${unsupported.join(', ')}`);

  // VRM 0.x: converted to VRM 1.0 data. Its materials are rewritten as
  // VRMC_materials_mtoon before they are read, and the model is turned to
  // face +Z once the geometry is read (see vrm0.ts).
  const isVrm0 = !gltf.extensions?.VRMC_vrm && vrm0Extension(gltf) !== undefined;
  let vrm: VrmInfo | null;
  let springBone: SpringBoneInfo | null;
  if (isVrm0) {
    convertVrm0Materials(gltf, warnings);
    ({ vrm, springBone } = readVrm0(gltf, warnings));
  } else {
    vrm = readVrm(gltf, warnings);
    springBone = readSpringBone(gltf, warnings);
  }
  const constraints = readNodeConstraints(gltf, warnings);

  const bufferCache = new Map<number, Uint8Array>(resources.buffers);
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
      throw new LoaderError(`buffer "${desc.uri}" is a separate file: load the model with loadModelAsync`);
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

      // COLOR_0: RGB or RGBA; always handed on as RGBA.
      let colors: Float32Array | null = null;
      if (attrs.COLOR_0 !== undefined) {
        const components = accessorComponents(gltf, attrs.COLOR_0);
        const raw = readAccessorFloat(gltf, buffers, attrs.COLOR_0);
        if ((components !== 3 && components !== 4) || raw.length !== vertexCount * components) {
          warnings.push(`${label}: COLOR_0 has the wrong shape; ignored`);
        } else if (components === 4) {
          colors = raw;
        } else {
          colors = new Float32Array(vertexCount * 4);
          for (let v = 0; v < vertexCount; v++) {
            colors[v * 4] = raw[v * 3]!;
            colors[v * 4 + 1] = raw[v * 3 + 1]!;
            colors[v * 4 + 2] = raw[v * 3 + 2]!;
            colors[v * 4 + 3] = 1;
          }
        }
      }

      const skinned = joints !== null;
      primitives.push({
        node: nodeIndex,
        skin: skinned ? skin : -1,
        material,
        positions,
        normals: read('NORMAL', 3),
        uvs: read('TEXCOORD_0', 2),
        uvs1: read('TEXCOORD_1', 2),
        colors,
        joints,
        weights,
        indices,
        morphTargetCount: targets.length,
        morphPositions,
        morphNormals,
      });
    });
  });

  if (isVrm0) mirrorVrm0(nodes, skins, primitives);

  // ---- Materials, textures, images ----
  const textures: ModelTexture[] = (gltf.textures ?? []).map((texture, index) => {
    // Compressed variants first: every one of them can be decoded.
    const e = texture.extensions;
    const source = e?.KHR_texture_basisu?.source ?? e?.EXT_texture_webp?.source ?? e?.EXT_texture_avif?.source ?? texture.source;
    if (source === undefined || source >= (gltf.images?.length ?? 0)) {
      throw new LoaderError(`texture ${index} has no usable image`);
    }
    return { image: source, sampler: sampler(texture.sampler === undefined ? undefined : gltf.samplers?.[texture.sampler]) };
  });
  const materials = (gltf.materials ?? []).map((m) => readMaterial(m, textures.length, warnings));

  const images: ModelImage[] = (gltf.images ?? []).map((image, index) => {
    if (image.bufferView !== undefined) {
      const view = gltf.bufferViews?.[image.bufferView];
      if (!view) throw new LoaderError(`image ${index} references missing bufferView`);
      const buffer = buffers(view.buffer);
      const start = view.byteOffset ?? 0;
      if (start + view.byteLength > buffer.byteLength) throw new LoaderError(`image ${index} extends past its buffer`);
      const bytes = buffer.subarray(start, start + view.byteLength);
      return { bytes, mimeType: sniffImageType(bytes) || image.mimeType || 'image/png' };
    }
    const external = resources.images?.get(index);
    if (external) return external;
    if (image.uri?.startsWith('data:')) {
      const decoded = decodeDataUri(image.uri);
      return { bytes: decoded.bytes, mimeType: sniffImageType(decoded.bytes) || decoded.mimeType };
    }
    // Only an error if some material uses it (see the upload): images nothing samples are never decoded.
    return { bytes: new Uint8Array(0), mimeType: '' };
  });
  images.forEach((image, index) => {
    if (image.bytes.byteLength === 0 && textures.some((t) => t.image === index)) {
      throw new LoaderError(`image ${index} ("${gltf.images![index]!.uri ?? ''}") is a separate file: load the model with loadModelAsync`);
    }
  });

  // ---- Lights (KHR_lights_punctual) ----
  const lightDefs = (gltf.extensions?.KHR_lights_punctual as { lights?: GltfLight[] } | undefined)?.lights ?? [];
  const lights: ModelLight[] = [];
  sourceNodes.forEach((node, nodeIndex) => {
    const index = (node.extensions?.KHR_lights_punctual as { light?: number } | undefined)?.light;
    if (index === undefined) return;
    const def = lightDefs[index];
    if (!def || (def.type !== 'directional' && def.type !== 'point' && def.type !== 'spot')) {
      warnings.push(`node "${nodes[nodeIndex]!.name}": unknown light ${index}; ignored`);
      return;
    }
    const finite = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
    const color = def.color && def.color.length >= 3 && def.color.every(Number.isFinite) ? def.color : [1, 1, 1];
    const outer = Math.min(Math.max(finite(def.spot?.outerConeAngle, Math.PI / 4), 0.001), Math.PI / 2);
    lights.push({
      name: def.name ?? nodes[nodeIndex]!.name,
      type: def.type,
      node: nodeIndex,
      color: [color[0]!, color[1]!, color[2]!],
      intensity: Math.max(finite(def.intensity, 1), 0),
      range: Math.max(finite(def.range, 0), 0),
      innerConeAngle: Math.min(Math.max(finite(def.spot?.innerConeAngle, 0), 0), outer),
      outerConeAngle: outer,
    });
  });

  return { gltf, nodes, skins, primitives, materials, textures, images, vrm, springBone, constraints, lights, warnings };
}
