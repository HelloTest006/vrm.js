export type VRMSource = string | URL | ArrayBuffer | Uint8Array | Blob;

/** Files that belong to a model, by name: `File`s, or data keyed by file name (or relative path). */
export type ModelFiles = Iterable<File> | Record<string, Blob | ArrayBuffer | Uint8Array>;

/** The files as a map from name to data; `File`s go by their names (and by their paths within a dropped folder). */
export function fileMap(files: ModelFiles | undefined): Map<string, Blob | ArrayBuffer | Uint8Array> {
  const map = new Map<string, Blob | ArrayBuffer | Uint8Array>();
  if (!files) return map;
  if (Symbol.iterator in files) {
    for (const file of files as Iterable<File>) {
      map.set(file.name, file);
      if (file.webkitRelativePath) map.set(file.webkitRelativePath, file);
    }
  } else {
    for (const [name, data] of Object.entries(files)) map.set(name, data);
  }
  return map;
}

/**
 * How a model's other files (a .gltf's .bin and images) are found: among
 * the files given, by path or by file name, and otherwise next to the URL
 * the model came from.
 */
export function fileResolver(
  source: VRMSource,
  files: ModelFiles | undefined,
  baseUrl: string | URL | undefined,
  signal?: AbortSignal,
): (uri: string) => Promise<Uint8Array> {
  const given = fileMap(files);
  const page = globalThis.location?.href;
  const base = baseUrl !== undefined ? new URL(baseUrl, page) : typeof source === 'string' || source instanceof URL ? new URL(source, page) : null;
  return async (uri) => {
    let name = uri;
    try {
      name = decodeURIComponent(uri);
    } catch {
      // Not percent-encoded after all.
    }
    name = name.replace(/^\.\//, '');
    const hit = given.get(name) ?? given.get(name.split('/').pop()!) ?? [...given].find(([key]) => key.endsWith(`/${name}`))?.[1];
    if (hit) return readSource(hit, signal);
    if (base) return readSource(new URL(uri, base), signal);
    throw new Error(`VRM.js: the model needs "${name}", which was not among the files given`);
  };
}

/**
 * Caches a zero-copy view into core memory, re-deriving it when the memory
 * grows (growth detaches the old buffer).
 */
export class CoreView {
  #view: Float32Array | null = null;
  readonly #memory: WebAssembly.Memory;
  readonly #derive: () => Float32Array;

  constructor(memory: WebAssembly.Memory, derive: () => Float32Array) {
    this.#memory = memory;
    this.#derive = derive;
  }

  /** Forces the next `get()` to re-derive (after the core reallocated the data). */
  invalidate(): void {
    this.#view = null;
  }

  get(): Float32Array {
    if (this.#view === null || this.#view.buffer !== this.#memory.buffer) this.#view = this.#derive();
    return this.#view;
  }
}

export async function readSource(source: VRMSource, signal?: AbortSignal): Promise<Uint8Array> {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (source instanceof Blob) return new Uint8Array(await source.arrayBuffer());
  const response = await fetch(source, { signal });
  if (!response.ok) throw new Error(`VRM.js: failed to fetch ${source} (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}
