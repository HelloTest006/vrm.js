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
  vrm_world_set_camera(world: number, params: number): void;
  vrm_world_set_clear_color(world: number, r: number, g: number, b: number, a: number): void;
  vrm_world_add_texture(world: number, slot: number, data: number, w: number, h: number, format: number, flags: number): number;
  vrm_world_add_sampler(world: number, mag: number, min: number, mip: number, u: number, v: number): number;
  vrm_world_add_material(world: number, desc: number): number;
  vrm_avatar_create(world: number, nodeCount: number, parents: number, trs: number): number;
  vrm_avatar_set_transform(world: number, avatar: number, matrix: number): void;
  vrm_avatar_add_skin(world: number, avatar: number, jointCount: number, joints: number, inverseBind: number): number;
  vrm_avatar_add_primitive(world: number, avatar: number, desc: number): number;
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

type Typed = Float32Array | Int32Array | Uint32Array | Uint16Array | Uint8Array;

/**
 * Bump allocator for load-time calls: copies arrays into core memory and
 * frees them all at once afterwards.
 */
class Scratch {
  readonly #exports: CoreExports;
  readonly #ptrs: number[] = [];

  constructor(exports: CoreExports) {
    this.#exports = exports;
  }

  /** Copies `data` into core memory (4-byte aligned) and returns its address; null maps to 0. */
  copy(data: Typed | null | undefined): number {
    if (!data || data.length === 0) return 0;
    const ptr = this.alloc(data.byteLength);
    // Re-derive the view after allocating: allocation can grow memory.
    new Uint8Array(this.#exports.memory.buffer, ptr, data.byteLength).set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
    return ptr;
  }

  /** Writes a struct made of 32-bit words; each entry is ['f', value] or ['u'|'i', value]. */
  words(fields: ReadonlyArray<readonly ['f' | 'u' | 'i', number]>): number {
    const ptr = this.alloc(fields.length * 4);
    const view = new DataView(this.#exports.memory.buffer, ptr, fields.length * 4);
    fields.forEach(([kind, value], i) => {
      if (kind === 'f') view.setFloat32(i * 4, value, true);
      else if (kind === 'i') view.setInt32(i * 4, value, true);
      else view.setUint32(i * 4, value >>> 0, true);
    });
    return ptr;
  }

  alloc(bytes: number): number {
    const ptr = this.#exports.vrm_alloc(Math.max(bytes, 4)) >>> 0;
    if (ptr === 0) throw new Error(`VRM.js: core out of memory allocating ${bytes} bytes`);
    this.#ptrs.push(ptr);
    return ptr;
  }

  free(): void {
    for (const ptr of this.#ptrs) this.#exports.vrm_free(ptr);
    this.#ptrs.length = 0;
  }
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

export const AlphaMode = { Opaque: 0, Mask: 1, Blend: 2 } as const;
export type AlphaMode = (typeof AlphaMode)[keyof typeof AlphaMode];

export interface MaterialDesc {
  /** Linear RGBA. */
  baseColor: readonly [number, number, number, number];
  /** 2x3 row-major affine UV transform; defaults to identity. */
  uvTransform?: readonly [number, number, number, number, number, number];
  alphaMode: AlphaMode;
  alphaCutoff?: number;
  doubleSided: boolean;
  /** Blended materials only. */
  depthWrite?: boolean;
  /** Texture handle from `addTexture`, or 0 for white. */
  baseColorTexture?: number;
  /** Sampler handle from `addSampler`, or 0 for the default. */
  sampler?: number;
  renderQueueOffset?: number;
}

export interface PrimitiveDesc {
  /** Node that places a non-skinned primitive. */
  node: number;
  /** Skin handle from `addSkin`, or 0. */
  skin: number;
  /** Material handle, or 0 for the default material. */
  material: number;
  positions: Float32Array;
  normals?: Float32Array | null;
  uvs?: Float32Array | null;
  joints?: Uint16Array | null;
  weights?: Float32Array | null;
  indices?: Uint16Array | Uint32Array | null;
}

export interface CameraDesc {
  position: readonly [number, number, number];
  target: readonly [number, number, number];
  /** Vertical field of view in radians. */
  fovY: number;
  near: number;
  far: number;
}

const IDENTITY_UV = [1, 0, 0, 0, 1, 0] as const;

/** A simulation and render world. All avatars in a world are stepped by one call. */
export class World {
  readonly core: Core;
  readonly #exports: CoreExports;
  readonly #scratch: Scratch;
  #handle: number;
  /** Persistent 64-byte block for per-frame parameters, so frames never allocate. */
  #params = 0;

  /** @internal Use `Core.createWorld()`. */
  constructor(core: Core, exports: unknown, handle: number) {
    this.core = core;
    this.#exports = exports as CoreExports;
    this.#handle = handle;
    this.#scratch = new Scratch(this.#exports);
    this.#params = this.#exports.vrm_alloc(64) >>> 0;
  }

  #live(): number {
    if (this.#handle === 0) throw new Error('VRM.js: world has been destroyed');
    return this.#handle;
  }

  #check(handle: number, what: string): number {
    if (handle === 0) throw new Error(`VRM.js: core rejected ${what}`);
    return handle;
  }

  setCamera(camera: CameraDesc): void {
    const f = new Float32Array(this.core.memory.buffer, this.#params, 9);
    f[0] = camera.position[0];
    f[1] = camera.position[1];
    f[2] = camera.position[2];
    f[3] = camera.target[0];
    f[4] = camera.target[1];
    f[5] = camera.target[2];
    f[6] = camera.fovY;
    f[7] = camera.near;
    f[8] = camera.far;
    this.#exports.vrm_world_set_camera(this.#live(), this.#params);
  }

  setClearColor(r: number, g: number, b: number, a = 1): void {
    this.#exports.vrm_world_set_clear_color(this.#live(), r, g, b, a);
  }

  /** A texture from a host image slot (see the GPU backend's `registerImage`). */
  addImageTexture(imageSlot: number, width: number, height: number, format: number, flags: number): number {
    return this.#check(
      this.#exports.vrm_world_add_texture(this.#live(), imageSlot, 0, width, height, format, flags),
      'texture',
    );
  }

  /** A texture from RGBA8 pixels. */
  addPixelTexture(pixels: Uint8Array, width: number, height: number, format: number, flags: number): number {
    if (pixels.length < width * height * 4) throw new Error('VRM.js: pixel data too short');
    try {
      const ptr = this.#scratch.copy(pixels);
      return this.#check(this.#exports.vrm_world_add_texture(this.#live(), 0, ptr, width, height, format, flags), 'texture');
    } finally {
      this.#scratch.free();
    }
  }

  addSampler(mag: number, min: number, mipmap: number, addressU: number, addressV: number): number {
    return this.#check(this.#exports.vrm_world_add_sampler(this.#live(), mag, min, mipmap, addressU, addressV), 'sampler');
  }

  addMaterial(desc: MaterialDesc): number {
    const uv = desc.uvTransform ?? IDENTITY_UV;
    try {
      const ptr = this.#scratch.words([
        ['f', desc.baseColor[0]],
        ['f', desc.baseColor[1]],
        ['f', desc.baseColor[2]],
        ['f', desc.baseColor[3]],
        ...uv.map((v) => ['f', v] as const),
        ['f', desc.alphaCutoff ?? 0.5],
        ['u', desc.alphaMode],
        ['u', desc.doubleSided ? 1 : 0],
        ['u', desc.depthWrite ? 1 : 0],
        ['u', desc.baseColorTexture ?? 0],
        ['u', desc.sampler ?? 0],
        ['i', desc.renderQueueOffset ?? 0],
      ]);
      return this.#check(this.#exports.vrm_world_add_material(this.#live(), ptr), 'material');
    } finally {
      this.#scratch.free();
    }
  }

  /**
   * Creates an avatar from a node hierarchy. `parents[i]` is -1 for roots;
   * `trs` holds 10 floats per node: translation, rotation quaternion (xyzw), scale.
   */
  createAvatar(parents: Int32Array, trs: Float32Array): number {
    if (trs.length !== parents.length * 10) throw new Error('VRM.js: trs must hold 10 floats per node');
    try {
      const handle = this.#exports.vrm_avatar_create(
        this.#live(),
        parents.length,
        this.#scratch.copy(parents),
        this.#scratch.copy(trs),
      );
      return this.#check(handle, 'avatar (invalid node hierarchy)');
    } finally {
      this.#scratch.free();
    }
  }

  setAvatarTransform(avatar: number, matrix: ArrayLike<number>): void {
    const f = new Float32Array(this.core.memory.buffer, this.#params, 16);
    for (let i = 0; i < 16; i++) f[i] = matrix[i]!;
    this.#exports.vrm_avatar_set_transform(this.#live(), avatar, this.#params);
  }

  addSkin(avatar: number, jointNodes: Uint32Array, inverseBind: Float32Array | null): number {
    if (inverseBind && inverseBind.length < jointNodes.length * 16) {
      throw new Error('VRM.js: inverseBindMatrices too short');
    }
    try {
      const handle = this.#exports.vrm_avatar_add_skin(
        this.#live(),
        avatar,
        jointNodes.length,
        this.#scratch.copy(jointNodes),
        this.#scratch.copy(inverseBind),
      );
      return this.#check(handle, 'skin');
    } finally {
      this.#scratch.free();
    }
  }

  addPrimitive(avatar: number, desc: PrimitiveDesc): number {
    const vertexCount = desc.positions.length / 3;
    const need = (name: string, array: { length: number } | null | undefined, per: number): void => {
      if (array && array.length < vertexCount * per) throw new Error(`VRM.js: ${name} has too few elements`);
    };
    need('normals', desc.normals, 3);
    need('uvs', desc.uvs, 2);
    need('joints', desc.joints, 4);
    need('weights', desc.weights, 4);
    try {
      const s = this.#scratch;
      const ptr = s.words([
        ['u', desc.node],
        ['u', desc.skin],
        ['u', desc.material],
        ['u', vertexCount],
        ['u', s.copy(desc.positions)],
        ['u', s.copy(desc.normals)],
        ['u', s.copy(desc.uvs)],
        ['u', s.copy(desc.joints)],
        ['u', s.copy(desc.weights)],
        ['u', desc.indices?.length ?? 0],
        ['u', s.copy(desc.indices)],
        ['u', desc.indices ? desc.indices.BYTES_PER_ELEMENT : 0],
      ]);
      return this.#check(this.#exports.vrm_avatar_add_primitive(this.#live(), avatar, ptr), 'primitive');
    } finally {
      this.#scratch.free();
    }
  }

  /** Steps the world by `dt` seconds and rebuilds its command stream. */
  frame(dt: number, width: number, height: number): void {
    this.#exports.vrm_world_frame(this.#live(), dt, width, height);
  }

  /** Byte offset in core memory of the command stream from the last `frame()`. */
  get commandPtr(): number {
    return this.#exports.vrm_world_commands(this.#live()) >>> 0;
  }

  /** Length of the command stream in 32-bit words. */
  get commandWords(): number {
    return this.#exports.vrm_world_command_words(this.#live());
  }

  /** A view of the command stream. It is invalidated by the next call into the world. */
  commands(): Uint32Array {
    return new Uint32Array(this.core.memory.buffer, this.commandPtr, this.commandWords);
  }

  destroy(): void {
    if (this.#handle === 0) return;
    this.#exports.vrm_world_destroy(this.#handle);
    this.#exports.vrm_free(this.#params);
    this.#handle = 0;
  }
}
