import { AlphaMode, protocol, type World } from '@vrmjs/core';
import type { GpuBackend } from '@vrmjs/gpu';
import {
  loadModel,
  type HumanBoneName,
  type ModelData,
  type ModelSampler,
  type VrmMeta,
} from '@vrmjs/loader';
import type { Engine } from './engine.ts';

export type VRMSource = string | URL | ArrayBuffer | Uint8Array | Blob;

export interface VRMLoadOptions {
  engine: Engine;
  /** Aborts the fetch and decoding. */
  signal?: AbortSignal;
}

const FILTER = { nearest: protocol.FilterMode.Nearest, linear: protocol.FilterMode.Linear } as const;
const ADDRESS = {
  repeat: protocol.AddressMode.Repeat,
  'clamp-to-edge': protocol.AddressMode.ClampToEdge,
  'mirror-repeat': protocol.AddressMode.MirrorRepeat,
} as const;
const ALPHA = { OPAQUE: AlphaMode.Opaque, MASK: AlphaMode.Mask, BLEND: AlphaMode.Blend } as const;

async function readSource(source: VRMSource, signal?: AbortSignal): Promise<Uint8Array> {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (source instanceof Blob) return new Uint8Array(await source.arrayBuffer());
  const response = await fetch(source, { signal });
  if (!response.ok) throw new Error(`VRM.js: failed to fetch ${source} (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Humanoid bone lookup. Bones map to node indices in the source file. */
export class VRMHumanoid {
  readonly #bones: Partial<Record<HumanBoneName, number>>;
  readonly #names: readonly string[];

  constructor(bones: Partial<Record<HumanBoneName, number>>, nodeNames: readonly string[]) {
    this.#bones = bones;
    this.#names = nodeNames;
  }

  /** Node index of a humanoid bone, or undefined if the model does not map it. */
  getBoneNode(bone: HumanBoneName): number | undefined {
    return this.#bones[bone];
  }

  /** Name of the node a humanoid bone maps to. */
  getBoneNodeName(bone: HumanBoneName): string | undefined {
    const node = this.#bones[bone];
    return node === undefined ? undefined : this.#names[node];
  }

  get bones(): Readonly<Partial<Record<HumanBoneName, number>>> {
    return this.#bones;
  }
}

/** A loaded avatar in an engine's world. */
export class VRM {
  readonly engine: Engine;
  /** VRM metadata, or null when the file is plain glTF. */
  readonly meta: VrmMeta | null;
  readonly specVersion: string | null;
  readonly humanoid: VRMHumanoid | null;
  readonly nodeNames: readonly string[];
  /** Load-time notes about skipped or approximated content. */
  readonly warnings: readonly string[];
  /** @internal Core avatar handle. */
  readonly handle: number;

  private constructor(engine: Engine, model: ModelData, handle: number) {
    this.engine = engine;
    this.handle = handle;
    this.meta = model.vrm?.meta ?? null;
    this.specVersion = model.vrm?.specVersion ?? null;
    this.nodeNames = model.nodes.map((n) => n.name);
    this.humanoid = model.vrm ? new VRMHumanoid(model.vrm.humanBones, this.nodeNames) : null;
    this.warnings = model.warnings;
  }

  /** Loads a .vrm (or .glb) file into `options.engine`'s world. */
  static async load(source: VRMSource, options: VRMLoadOptions): Promise<VRM> {
    const { engine, signal } = options;
    const bytes = await readSource(source, signal);
    const model = loadModel(bytes);
    const handle = await upload(engine.world, engine.backend, model, signal);
    return new VRM(engine, model, handle);
  }

  /** Places the avatar in the world with a column-major 4x4 matrix. */
  setTransform(matrix: ArrayLike<number>): void {
    if (matrix.length !== 16) throw new Error('VRM.js: setTransform needs 16 numbers');
    this.engine.world.setAvatarTransform(this.handle, matrix);
  }

  /** Moves the avatar, keeping it upright and unscaled. `yaw` is in radians about +Y. */
  setPosition(x: number, y: number, z: number, yaw = 0): void {
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    this.setTransform([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, x, y, z, 1]);
  }
}

/** Creates the model's GPU resources and avatar in the world. Returns the avatar handle. */
async function upload(world: World, backend: GpuBackend, model: ModelData, signal?: AbortSignal): Promise<number> {
  // Only images that some material samples are decoded; the rest (thumbnails,
  // MToon extras until M4) cost nothing.
  const usedTextures = new Set<number>();
  for (const material of model.materials) {
    if (material.baseColorTexture) usedTextures.add(material.baseColorTexture.texture);
  }
  const usedImages = new Set([...usedTextures].map((t) => model.textures[t]!.image));
  const bitmaps = new Map<number, ImageBitmap>();
  await Promise.all(
    [...usedImages].map(async (index) => {
      const image = model.images[index]!;
      const blob = new Blob([image.bytes as Uint8Array<ArrayBuffer>], { type: image.mimeType });
      bitmaps.set(index, await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }));
    }),
  ).catch((error: unknown) => {
    for (const bitmap of bitmaps.values()) bitmap.close();
    throw error;
  });
  signal?.throwIfAborted();

  // Base colour images are sRGB with a full mip chain.
  const imageTextures = new Map<number, number>();
  for (const [index, bitmap] of bitmaps) {
    const slot = backend.registerImage(bitmap);
    imageTextures.set(
      index,
      world.addImageTexture(slot, bitmap.width, bitmap.height, protocol.TextureFormat.Rgba8UnormSrgb, protocol.TextureFlags.GenerateMips),
    );
  }

  const samplers = new Map<string, number>();
  const samplerFor = (s: ModelSampler): number => {
    const key = `${s.magFilter}/${s.minFilter}/${s.mipmapFilter}/${s.addressU}/${s.addressV}`;
    let handle = samplers.get(key);
    if (handle === undefined) {
      handle = world.addSampler(FILTER[s.magFilter], FILTER[s.minFilter], FILTER[s.mipmapFilter], ADDRESS[s.addressU], ADDRESS[s.addressV]);
      samplers.set(key, handle);
    }
    return handle;
  };

  const materials = model.materials.map((m) => {
    const texture = m.baseColorTexture ? model.textures[m.baseColorTexture.texture]! : null;
    return world.addMaterial({
      baseColor: m.baseColor,
      uvTransform: m.baseColorTexture?.uvTransform,
      alphaMode: ALPHA[m.alphaMode],
      alphaCutoff: m.alphaCutoff,
      doubleSided: m.doubleSided,
      depthWrite: m.depthWrite,
      baseColorTexture: texture ? imageTextures.get(texture.image) : 0,
      sampler: texture ? samplerFor(texture.sampler) : 0,
      renderQueueOffset: m.renderQueueOffset,
    });
  });

  const parents = new Int32Array(model.nodes.length);
  const trs = new Float32Array(model.nodes.length * 10);
  model.nodes.forEach((node, i) => {
    parents[i] = node.parent;
    trs.set(node.trs, i * 10);
  });
  const avatar = world.createAvatar(parents, trs);
  const skins = model.skins.map((skin) => world.addSkin(avatar, skin.joints, skin.inverseBind));

  for (const prim of model.primitives) {
    world.addPrimitive(avatar, {
      node: prim.node,
      skin: prim.skin >= 0 ? skins[prim.skin]! : 0,
      material: prim.material >= 0 ? materials[prim.material]! : 0,
      positions: prim.positions,
      normals: prim.normals,
      uvs: prim.uvs,
      joints: prim.joints,
      weights: prim.weights,
      indices: prim.indices,
    });
  }
  return avatar;
}
