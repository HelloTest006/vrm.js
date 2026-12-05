import { LoaderError } from './glb.ts';
import type { Gltf, GltfAccessor } from './gltf.ts';

export const ComponentType = {
  Byte: 5120,
  UnsignedByte: 5121,
  Short: 5122,
  UnsignedShort: 5123,
  UnsignedInt: 5125,
  Float: 5126,
} as const;

const COMPONENTS: Record<GltfAccessor['type'], number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

const COMPONENT_BYTES: Record<number, number> = {
  [ComponentType.Byte]: 1,
  [ComponentType.UnsignedByte]: 1,
  [ComponentType.Short]: 2,
  [ComponentType.UnsignedShort]: 2,
  [ComponentType.UnsignedInt]: 4,
  [ComponentType.Float]: 4,
};

export type AccessorArray = Float32Array | Int8Array | Uint8Array | Int16Array | Uint16Array | Uint32Array;

export interface AccessorData {
  /** Tightly packed elements: `count * components` values. */
  array: AccessorArray;
  count: number;
  components: number;
}

/** Resolves buffer indices to bytes. GLB files have a single buffer: the BIN chunk. */
export type BufferResolver = (index: number) => Uint8Array;

function arrayFor(componentType: number, length: number): AccessorArray {
  switch (componentType) {
    case ComponentType.Byte:
      return new Int8Array(length);
    case ComponentType.UnsignedByte:
      return new Uint8Array(length);
    case ComponentType.Short:
      return new Int16Array(length);
    case ComponentType.UnsignedShort:
      return new Uint16Array(length);
    case ComponentType.UnsignedInt:
      return new Uint32Array(length);
    case ComponentType.Float:
      return new Float32Array(length);
    default:
      throw new LoaderError(`unknown accessor component type ${componentType}`);
  }
}

function readComponent(view: DataView, offset: number, componentType: number): number {
  switch (componentType) {
    case ComponentType.Byte:
      return view.getInt8(offset);
    case ComponentType.UnsignedByte:
      return view.getUint8(offset);
    case ComponentType.Short:
      return view.getInt16(offset, true);
    case ComponentType.UnsignedShort:
      return view.getUint16(offset, true);
    case ComponentType.UnsignedInt:
      return view.getUint32(offset, true);
    default:
      return view.getFloat32(offset, true);
  }
}

/** Copies `count` strided elements out of a buffer view into a packed array. */
function readStrided(
  gltf: Gltf,
  buffers: BufferResolver,
  bufferViewIndex: number,
  byteOffset: number,
  componentType: number,
  components: number,
  count: number,
  out: AccessorArray,
): void {
  const bufferView = gltf.bufferViews?.[bufferViewIndex];
  if (!bufferView) throw new LoaderError(`missing bufferView ${bufferViewIndex}`);
  const buffer = buffers(bufferView.buffer);
  const componentBytes = COMPONENT_BYTES[componentType]!;
  const elementBytes = componentBytes * components;
  const stride = bufferView.byteStride ?? elementBytes;
  const start = (bufferView.byteOffset ?? 0) + byteOffset;
  const needed = count === 0 ? 0 : stride * (count - 1) + elementBytes;
  if (start + needed > (bufferView.byteOffset ?? 0) + bufferView.byteLength || start + needed > buffer.byteLength) {
    throw new LoaderError(`accessor reads past the end of bufferView ${bufferViewIndex}`);
  }

  const absolute = buffer.byteOffset + start;
  // Fast path: tightly packed and aligned data is a straight copy.
  if (stride === elementBytes && absolute % componentBytes === 0) {
    const Ctor = out.constructor as { new (buffer: ArrayBufferLike, offset: number, length: number): AccessorArray };
    out.set(new Ctor(buffer.buffer, absolute, count * components) as never);
    return;
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  for (let i = 0; i < count; i++) {
    const base = start + i * stride;
    for (let c = 0; c < components; c++) {
      out[i * components + c] = readComponent(view, base + c * componentBytes, componentType);
    }
  }
}

/**
 * Reads an accessor into a packed typed array of its own component type,
 * applying byte strides and sparse substitution.
 */
export function readAccessor(gltf: Gltf, buffers: BufferResolver, index: number): AccessorData {
  const accessor = gltf.accessors?.[index];
  if (!accessor) throw new LoaderError(`missing accessor ${index}`);
  const components = COMPONENTS[accessor.type];
  if (components === undefined) throw new LoaderError(`unknown accessor type ${accessor.type}`);
  if (COMPONENT_BYTES[accessor.componentType] === undefined) {
    throw new LoaderError(`unknown accessor component type ${accessor.componentType}`);
  }
  if ((accessor.type === 'MAT2' || accessor.type === 'MAT3') && COMPONENT_BYTES[accessor.componentType]! < 4) {
    // These need per-column padding; no VRM exporter produces them.
    throw new LoaderError(`${accessor.type} accessors with ${accessor.componentType} components are not supported`);
  }

  const array = arrayFor(accessor.componentType, accessor.count * components);
  if (accessor.bufferView !== undefined) {
    readStrided(gltf, buffers, accessor.bufferView, accessor.byteOffset ?? 0, accessor.componentType, components, accessor.count, array);
  }

  const sparse = accessor.sparse;
  if (sparse && sparse.count > 0) {
    const indices = arrayFor(sparse.indices.componentType, sparse.count);
    readStrided(gltf, buffers, sparse.indices.bufferView, sparse.indices.byteOffset ?? 0, sparse.indices.componentType, 1, sparse.count, indices);
    const values = arrayFor(accessor.componentType, sparse.count * components);
    readStrided(gltf, buffers, sparse.values.bufferView, sparse.values.byteOffset ?? 0, accessor.componentType, components, sparse.count, values);
    for (let i = 0; i < sparse.count; i++) {
      const target = indices[i]!;
      if (target >= accessor.count) throw new LoaderError(`sparse index ${target} out of range in accessor ${index}`);
      for (let c = 0; c < components; c++) array[target * components + c] = values[i * components + c]!;
    }
  }
  return { array, count: accessor.count, components };
}

/**
 * Reads an accessor as floats. Normalized integer components are mapped to
 * [0, 1] or [-1, 1] as the glTF spec defines; plain integers are converted as-is.
 */
export function readAccessorFloat(gltf: Gltf, buffers: BufferResolver, index: number): Float32Array {
  const accessor = gltf.accessors![index]!;
  const { array } = readAccessor(gltf, buffers, index);
  if (array instanceof Float32Array) return array;
  const out = new Float32Array(array.length);
  if (!accessor.normalized) {
    out.set(array);
    return out;
  }
  switch (accessor.componentType) {
    case ComponentType.Byte:
      for (let i = 0; i < array.length; i++) out[i] = Math.max(array[i]! / 127, -1);
      break;
    case ComponentType.UnsignedByte:
      for (let i = 0; i < array.length; i++) out[i] = array[i]! / 255;
      break;
    case ComponentType.Short:
      for (let i = 0; i < array.length; i++) out[i] = Math.max(array[i]! / 32767, -1);
      break;
    case ComponentType.UnsignedShort:
      for (let i = 0; i < array.length; i++) out[i] = array[i]! / 65535;
      break;
    default:
      throw new LoaderError(`normalized accessor ${index} has non-normalizable component type`);
  }
  return out;
}

export function accessorComponents(gltf: Gltf, index: number): number {
  const accessor = gltf.accessors?.[index];
  if (!accessor) throw new LoaderError(`missing accessor ${index}`);
  return COMPONENTS[accessor.type];
}
