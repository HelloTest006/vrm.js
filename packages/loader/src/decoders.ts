// Decoders for compressed glTF data (see ../vendor). Each one is fetched and
// started the first time a file needs it, and shared afterwards.

/** Reads a file that ships with the library. Replaceable, for hosts where `fetch` cannot read it. */
let readAsset = async (url: URL): Promise<Uint8Array> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`VRM.js: failed to fetch ${url} (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
};

export function setDecoderAssetReader(reader: (url: URL) => Promise<Uint8Array>): void {
  readAsset = reader;
}

export interface MeshoptDecoder {
  decodeGltfBuffer(target: Uint8Array, count: number, size: number, source: Uint8Array, mode: string, filter?: string): void;
}

let meshopt: Promise<MeshoptDecoder> | null = null;
export function meshoptDecoder(): Promise<MeshoptDecoder> {
  return (meshopt ??= import('../vendor/meshopt_decoder.js').then(async ({ MeshoptDecoder }) => {
    await MeshoptDecoder.ready;
    return MeshoptDecoder;
  }));
}

/** The parts of the Draco decoder module the loader calls. */
export interface DracoModule {
  Decoder: new () => any;
  Mesh: new () => any;
  TRIANGULAR_MESH: number;
  DT_INT8: number;
  DT_UINT8: number;
  DT_INT16: number;
  DT_UINT16: number;
  DT_UINT32: number;
  DT_FLOAT32: number;
  HEAPU8: Uint8Array;
  _malloc(bytes: number): number;
  _free(pointer: number): void;
  destroy(object: unknown): void;
}

let draco: Promise<DracoModule> | null = null;
export function dracoDecoder(): Promise<DracoModule> {
  return (draco ??= (async () => {
    const [{ default: create }, wasmBinary] = await Promise.all([
      import('../vendor/draco_decoder.js'),
      readAsset(new URL('../vendor/draco_decoder.wasm', import.meta.url)),
    ]);
    return new Promise<DracoModule>((resolve) => {
      create({ wasmBinary, onModuleLoaded: (module: DracoModule) => resolve(module) });
    });
  })());
}

/** The Basis Universal transcoder module (its KTX2File class reads .ktx2). */
export interface BasisModule {
  KTX2File: new (data: Uint8Array) => any;
}

let basis: Promise<BasisModule> | null = null;
export function basisTranscoder(): Promise<BasisModule> {
  return (basis ??= (async () => {
    const [{ default: create }, wasmBinary] = await Promise.all([
      import('../vendor/basis_transcoder.js'),
      readAsset(new URL('../vendor/basis_transcoder.wasm', import.meta.url)),
    ]);
    const module = await create({ wasmBinary });
    module.initializeBasis();
    return module as BasisModule;
  })());
}

export interface DecodedImage {
  width: number;
  height: number;
  /** RGBA, 8 bits per channel, not premultiplied. */
  pixels: Uint8Array;
}

/** Decodes the first level of a KTX2 (Basis Universal: ETC1S or UASTC) image to RGBA. */
export async function decodeKtx2(bytes: Uint8Array): Promise<DecodedImage> {
  const module = await basisTranscoder();
  const file = new module.KTX2File(bytes);
  try {
    if (!file.isValid()) throw new Error('VRM.js: not a valid KTX2 file');
    if (!file.isUASTC() && !file.isETC1S()) throw new Error('VRM.js: only Basis Universal (ETC1S / UASTC) KTX2 textures are supported');
    const width = file.getWidth();
    const height = file.getHeight();
    if (!file.startTranscoding()) throw new Error('VRM.js: KTX2 transcoding failed to start');
    const RGBA32 = 13;
    const pixels = new Uint8Array(file.getImageTranscodedSizeInBytes(0, 0, 0, RGBA32));
    if (!file.transcodeImage(pixels, 0, 0, 0, RGBA32, 0, -1, -1)) throw new Error('VRM.js: KTX2 transcoding failed');
    return { width, height, pixels };
  } finally {
    file.close();
    file.delete();
  }
}

/** The MIME type of image bytes, from their signature ('' when unknown). */
export function sniffImageType(bytes: Uint8Array): string {
  const starts = (...signature: number[]) => signature.every((value, i) => bytes[i] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30)) return 'image/ktx2';
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70 && bytes[8] === 0x61 && bytes[9] === 0x76) return 'image/avif';
  return '';
}
