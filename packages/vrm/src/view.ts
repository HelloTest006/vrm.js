export type VRMSource = string | URL | ArrayBuffer | Uint8Array | Blob;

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
