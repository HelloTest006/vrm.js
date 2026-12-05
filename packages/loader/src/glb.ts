import type { Gltf } from './gltf.ts';

const GLB_MAGIC = 0x46546c67; // 'glTF'
const CHUNK_JSON = 0x4e4f534a; // 'JSON'
const CHUNK_BIN = 0x004e4942; // 'BIN\0'

export interface GlbContents {
  json: Gltf;
  /** The binary chunk, if present. Buffer 0 of a GLB refers to it. */
  bin: Uint8Array | null;
}

export class LoaderError extends Error {
  constructor(message: string) {
    super(`VRM.js: ${message}`);
    this.name = 'LoaderError';
  }
}

export function isGlb(data: ArrayBuffer | Uint8Array): boolean {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return bytes.byteLength >= 4 && new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) === GLB_MAGIC;
}

/** Splits a binary glTF (.glb / .vrm) into its JSON document and binary chunk. */
export function parseGlb(data: ArrayBuffer | Uint8Array): GlbContents {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 20) throw new LoaderError('file is too small to be a GLB');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) throw new LoaderError('not a GLB file (bad magic)');
  const version = view.getUint32(4, true);
  if (version !== 2) throw new LoaderError(`unsupported GLB version ${version}`);
  const length = Math.min(view.getUint32(8, true), bytes.byteLength);

  let json: Gltf | null = null;
  let bin: Uint8Array | null = null;
  let offset = 12;
  while (offset + 8 <= length) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + chunkLength > length) throw new LoaderError('GLB chunk extends past the end of the file');
    const chunk = bytes.subarray(start, start + chunkLength);
    if (chunkType === CHUNK_JSON && json === null) {
      json = JSON.parse(new TextDecoder().decode(chunk)) as Gltf;
    } else if (chunkType === CHUNK_BIN && bin === null) {
      bin = chunk;
    }
    // Chunks are 4-byte aligned.
    offset = start + ((chunkLength + 3) & ~3);
  }
  if (!json) throw new LoaderError('GLB has no JSON chunk');
  if (!json.asset || !String(json.asset.version).startsWith('2.')) {
    throw new LoaderError(`unsupported glTF version ${json.asset?.version}`);
  }
  return { json, bin };
}
