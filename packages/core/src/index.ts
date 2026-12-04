import { PROTOCOL_VERSION } from './protocol.ts';

export * as protocol from './protocol.ts';

/** Where to get the core binary: a URL, the bytes, or a compiled module. */
export type WasmSource = string | URL | BufferSource | WebAssembly.Module;

export interface CoreOptions {
  /** Defaults to the `vrmjs_core.wasm` shipped next to this package. */
  wasm?: WasmSource;
}

interface CoreExports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  vrm_protocol_version(): number;
  vrm_alloc(size: number): number;
  vrm_free(ptr: number): void;
  vrm_world_create(): number;
  vrm_world_destroy(world: number): void;
  vrm_world_frame(world: number, dt: number, width: number, height: number): void;
  vrm_world_commands(world: number): number;
  vrm_world_command_words(world: number): number;
}

async function instantiate(source: WasmSource, imports: WebAssembly.Imports): Promise<WebAssembly.Instance> {
  if (source instanceof WebAssembly.Module) {
    return WebAssembly.instantiate(source, imports);
  }
  if (typeof source === 'string' || source instanceof URL) {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`VRM.js: failed to fetch core binary (${response.status} ${source})`);
    // Streaming compilation needs the application/wasm MIME type; fall back
    // to buffering for servers that do not send it.
    if (response.headers.get('content-type')?.startsWith('application/wasm')) {
      return (await WebAssembly.instantiateStreaming(response, imports)).instance;
    }
    return (await WebAssembly.instantiate(await response.arrayBuffer(), imports)).instance;
  }
  return (await WebAssembly.instantiate(source, imports)).instance;
}

/** The instantiated WASM core. One per page is enough; worlds are created from it. */
export class Core {
  readonly memory: WebAssembly.Memory;
  readonly #exports: CoreExports;

  private constructor(exports: CoreExports) {
    this.#exports = exports;
    this.memory = exports.memory;
  }

  static async create(options: CoreOptions = {}): Promise<Core> {
    const source = options.wasm ?? new URL('../dist/vrmjs_core.wasm', import.meta.url);
    const instance = await instantiate(source, {
      env: {
        // Views are always re-derived from `memory.buffer`, so there is
        // nothing to invalidate here.
        emscripten_notify_memory_growth() {},
      },
    });
    const exports = instance.exports as unknown as CoreExports;
    exports._initialize?.();

    const version = exports.vrm_protocol_version();
    if (version !== PROTOCOL_VERSION) {
      throw new Error(`VRM.js: core binary speaks protocol ${version}, but this package expects ${PROTOCOL_VERSION}`);
    }
    return new Core(exports);
  }

  createWorld(): World {
    const handle = this.#exports.vrm_world_create();
    if (handle === 0) throw new Error('VRM.js: out of memory creating world');
    return new World(this, this.#exports, handle);
  }
}

/** A simulation and render world. All avatars in a world are stepped by one call. */
export class World {
  readonly core: Core;
  readonly #exports: CoreExports;
  #handle: number;

  /** @internal Use `Core.createWorld()`. */
  constructor(core: Core, exports: unknown, handle: number) {
    this.core = core;
    this.#exports = exports as CoreExports;
    this.#handle = handle;
  }

  /** Steps the world by `dt` seconds and rebuilds its command stream. */
  frame(dt: number, width: number, height: number): void {
    this.#exports.vrm_world_frame(this.#handle, dt, width, height);
  }

  /** Byte offset in core memory of the command stream from the last `frame()`. */
  get commandPtr(): number {
    return this.#exports.vrm_world_commands(this.#handle) >>> 0;
  }

  /** Length of the command stream in 32-bit words. */
  get commandWords(): number {
    return this.#exports.vrm_world_command_words(this.#handle);
  }

  /** A view of the command stream. It is invalidated by the next `frame()`. */
  commands(): Uint32Array {
    return new Uint32Array(this.core.memory.buffer, this.commandPtr, this.commandWords);
  }

  destroy(): void {
    if (this.#handle === 0) return;
    this.#exports.vrm_world_destroy(this.#handle);
    this.#handle = 0;
  }
}
