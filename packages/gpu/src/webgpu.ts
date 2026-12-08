import { protocol } from '@vrmjs/core';
import type { FloatImage, GpuBackend } from './backend.ts';
import { MipGenerator, mipLevelCount } from './mipmaps.ts';

const {
  Op,
  BufferUsage,
  VertexFormat,
  Topology,
  CullMode,
  PipelineFlags,
  PassFlags,
  IndexFormat,
  ResourceKind,
  Target,
  ShaderStage,
  BindingType,
  BindingKind,
  TextureFormat,
  TextureFlags,
  FilterMode,
  AddressMode,
  CompareFunction,
} = protocol;

const DEPTH_FORMAT: GPUTextureFormat = 'depth24plus';
const SHADOW_FORMAT: GPUTextureFormat = 'depth32float';

const VERTEX_FORMATS: Record<number, GPUVertexFormat> = {
  [VertexFormat.Float32x2]: 'float32x2',
  [VertexFormat.Float32x3]: 'float32x3',
  [VertexFormat.Float32x4]: 'float32x4',
  [VertexFormat.Unorm8x4]: 'unorm8x4',
  [VertexFormat.Uint16x4]: 'uint16x4',
  [VertexFormat.Unorm16x4]: 'unorm16x4',
  [VertexFormat.Uint32]: 'uint32',
};

const TOPOLOGIES: Record<number, GPUPrimitiveTopology> = {
  [Topology.TriangleList]: 'triangle-list',
  [Topology.TriangleStrip]: 'triangle-strip',
  [Topology.LineList]: 'line-list',
};

const CULL_MODES: Record<number, GPUCullMode> = {
  [CullMode.None]: 'none',
  [CullMode.Back]: 'back',
  [CullMode.Front]: 'front',
};

const TEXTURE_FORMATS: Record<number, GPUTextureFormat> = {
  [TextureFormat.Rgba8Unorm]: 'rgba8unorm',
  [TextureFormat.Rgba8UnormSrgb]: 'rgba8unorm-srgb',
};

const FILTERS: Record<number, GPUFilterMode> = {
  [FilterMode.Nearest]: 'nearest',
  [FilterMode.Linear]: 'linear',
};

const ADDRESS_MODES: Record<number, GPUAddressMode> = {
  [AddressMode.Repeat]: 'repeat',
  [AddressMode.ClampToEdge]: 'clamp-to-edge',
  [AddressMode.MirrorRepeat]: 'mirror-repeat',
};

const ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
};

function lookup<T>(table: Record<number, T>, value: number, what: string): T {
  const result = table[value];
  if (result === undefined) throw new Error(`VRM.js: unknown ${what} ${value} in command stream`);
  return result;
}

function bindingLayout(binding: number, visibility: number, type: number): GPUBindGroupLayoutEntry {
  let stages = 0;
  if (visibility & ShaderStage.Vertex) stages |= GPUShaderStage.VERTEX;
  if (visibility & ShaderStage.Fragment) stages |= GPUShaderStage.FRAGMENT;
  if (visibility & ShaderStage.Compute) stages |= GPUShaderStage.COMPUTE;
  const entry: GPUBindGroupLayoutEntry = { binding, visibility: stages };
  switch (type) {
    case BindingType.UniformBuffer:
      entry.buffer = { type: 'uniform' };
      break;
    case BindingType.ReadOnlyStorageBuffer:
      entry.buffer = { type: 'read-only-storage' };
      break;
    case BindingType.StorageBuffer:
      entry.buffer = { type: 'storage' };
      break;
    case BindingType.Texture2D:
      entry.texture = { sampleType: 'float' };
      break;
    case BindingType.Texture2DArray:
      entry.texture = { sampleType: 'float', viewDimension: '2d-array' };
      break;
    case BindingType.FilteringSampler:
      entry.sampler = { type: 'filtering' };
      break;
    case BindingType.DepthTexture2D:
      entry.texture = { sampleType: 'depth' };
      break;
    case BindingType.ComparisonSampler:
      entry.sampler = { type: 'comparison' };
      break;
    default:
      throw new Error(`VRM.js: unknown binding type ${type} in command stream`);
  }
  return entry;
}

export interface WebGPUBackendOptions {
  powerPreference?: GPUPowerPreference;
  /**
   * Time every pass on the GPU with timestamp queries (when the adapter has
   * 'timestamp-query'); results land in `gpuTimings` a few frames later.
   */
  gpuTiming?: boolean;
  /** Smooths edges with 4x multisampling. Off by default here; `Engine` turns it on. */
  antialias?: boolean;
}

/** GPU time of the last timed frame, per kind of pass, in milliseconds. */
export interface GpuTimings {
  compute: number;  // joint palette, morphs, skinning
  shadow: number;   // shadow map
  main: number;     // the visible pass
  /** Every timed pass in stream order: [kind, milliseconds] (kind 0 compute, 1 shadow, 2 main). */
  passes: Array<[number, number]>;
}

const TIMED_PASSES = 8;

export class WebGPUBackend implements GpuBackend {
  readonly kind = 'webgpu';
  readonly device: GPUDevice;
  readonly adapterInfo: GPUAdapterInfo;

  readonly #canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly #context: GPUCanvasContext;
  readonly #format: GPUTextureFormat;
  readonly #mips: MipGenerator;
  #depth: GPUTexture | null = null;
  /** Samples per pixel of the main pass: 4 with antialiasing, else 1. */
  readonly #samples: number;
  #multisampled: GPUTexture | null = null;

  readonly #buffers = new Map<number, GPUBuffer>();
  readonly #shaders = new Map<number, GPUShaderModule>();
  readonly #bindGroupLayouts = new Map<number, GPUBindGroupLayout>();
  readonly #pipelineLayouts = new Map<number, GPUPipelineLayout>();
  readonly #pipelines = new Map<number, GPURenderPipeline>();
  readonly #computePipelines = new Map<number, GPUComputePipeline>();
  readonly #bindGroups = new Map<number, GPUBindGroup>();
  readonly #textures = new Map<number, { texture: GPUTexture; view: GPUTextureView }>();
  readonly #samplers = new Map<number, GPUSampler>();
  readonly #images = new Map<number, ImageBitmap | FloatImage>();
  #nextImageSlot = 1;
  readonly #decoder = new TextDecoder();
  // GPU pass timing (opt-in).
  readonly #querySet: GPUQuerySet | null = null;
  readonly #resolveBuffer: GPUBuffer | null = null;
  readonly #readbacks: GPUBuffer[] = [];  // idle, ready to map
  /** Per-pass GPU time of the most recent frame whose timestamps came back, or null. */
  gpuTimings: GpuTimings | null = null;

  private constructor(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    context: GPUCanvasContext,
    device: GPUDevice,
    adapterInfo: GPUAdapterInfo,
    timing = false,
    antialias = false,
  ) {
    this.#samples = antialias ? 4 : 1;
    if (timing) {
      this.#querySet = device.createQuerySet({ type: 'timestamp', count: TIMED_PASSES * 2 });
      this.#resolveBuffer = device.createBuffer({
        size: TIMED_PASSES * 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
    }
    this.#canvas = canvas;
    this.#context = context;
    this.device = device;
    this.adapterInfo = adapterInfo;
    this.#format = navigator.gpu.getPreferredCanvasFormat();
    this.#mips = new MipGenerator(device);
    // COPY_SRC: the canvas can be read back (readPixels).
    context.configure({ device, format: this.#format, alphaMode: 'premultiplied', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    device.addEventListener('uncapturederror', (event) => {
      console.error('VRM.js WebGPU error:', event.error.message);
    });
  }

  static isSupported(): boolean {
    return typeof navigator !== 'undefined' && !!navigator.gpu;
  }

  static async create(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    options: WebGPUBackendOptions = {},
  ): Promise<WebGPUBackend> {
    if (!WebGPUBackend.isSupported()) throw new Error('VRM.js: WebGPU is not available in this browser');
    const adapter = await navigator.gpu.requestAdapter({
      powerPreference: options.powerPreference ?? 'high-performance',
    });
    if (!adapter) throw new Error('VRM.js: no WebGPU adapter found');
    const timing = options.gpuTiming === true && adapter.features.has('timestamp-query');
    const device = await adapter.requestDevice(timing ? { requiredFeatures: ['timestamp-query'] } : undefined);
    const context = canvas.getContext('webgpu') as GPUCanvasContext | null;
    if (!context) throw new Error('VRM.js: could not get a WebGPU canvas context');
    return new WebGPUBackend(canvas, context, device, adapter.info, timing, options.antialias === true);
  }

  resize(width: number, height: number): void {
    width = Math.max(1, Math.min(width, this.device.limits.maxTextureDimension2D));
    height = Math.max(1, Math.min(height, this.device.limits.maxTextureDimension2D));
    if (this.#canvas.width !== width) this.#canvas.width = width;
    if (this.#canvas.height !== height) this.#canvas.height = height;
  }

  registerImage(image: ImageBitmap | FloatImage): number {
    const slot = this.#nextImageSlot++;
    this.#images.set(slot, image);
    return slot;
  }

  execute(memory: ArrayBuffer, byteOffset: number, wordCount: number): void {
    const u32 = new Uint32Array(memory, byteOffset, wordCount);
    const f32 = new Float32Array(memory, byteOffset, wordCount);
    const device = this.device;
    let encoder: GPUCommandEncoder | null = null;
    let pass: GPURenderPassEncoder | null = null;
    let compute: GPUComputePassEncoder | null = null;
    // Queue operations (buffer and texture uploads) take effect when they are
    // issued, while encoded commands take effect when submitted. To keep the
    // stream's order, any encoded work is submitted before the next queue
    // operation. Buffer and texture destruction waits until the end, since
    // encoded commands may still reference them.
    const flush = (): void => {
      if (pass || compute) throw new Error('VRM.js: queue operation inside a pass');
      if (encoder) device.queue.submit([encoder.finish()]);
      encoder = null;
    };
    const encode = (): GPUCommandEncoder => (encoder ??= device.createCommandEncoder());
    const doomed: Array<GPUBuffer | GPUTexture> = [];
    // Pass timing: which kind each timed pass is (0 compute, 1 shadow, 2 main).
    const timed: number[] = [];
    const timestamps = (kind: number): GPURenderPassTimestampWrites | undefined => {
      if (!this.#querySet || timed.length >= TIMED_PASSES) return undefined;
      const k = timed.push(kind) - 1;
      return { querySet: this.#querySet, beginningOfPassWriteIndex: k * 2, endOfPassWriteIndex: k * 2 + 1 };
    };

    for (let i = 0; i < wordCount; ) {
      const header = u32[i]!;
      const op = header & 0xffff;
      const total = header >>> 16;
      const p = i + 1; // first payload word
      if (total === 0 || i + total > wordCount) throw new Error(`VRM.js: malformed command stream at word ${i}`);

      switch (op) {
        case Op.CreateBuffer: {
          const usage = u32[p + 1]!;
          const size = u32[p + 2]!;
          const dataPtr = u32[p + 3]!;
          let gpuUsage = GPUBufferUsage.COPY_DST;
          if (usage & BufferUsage.Vertex) gpuUsage |= GPUBufferUsage.VERTEX;
          if (usage & BufferUsage.Index) gpuUsage |= GPUBufferUsage.INDEX;
          if (usage & BufferUsage.Uniform) gpuUsage |= GPUBufferUsage.UNIFORM;
          if (usage & BufferUsage.Storage) gpuUsage |= GPUBufferUsage.STORAGE;
          if (usage & BufferUsage.CopySrc) gpuUsage |= GPUBufferUsage.COPY_SRC;
          const buffer = device.createBuffer({ size, usage: gpuUsage });
          if (dataPtr !== 0) {
            flush();
            device.queue.writeBuffer(buffer, 0, memory, dataPtr, size);
          }
          this.#buffers.set(u32[p]!, buffer);
          break;
        }
        case Op.WriteBuffer: {
          const buffer = this.#get(this.#buffers, u32[p]!, 'buffer');
          flush();
          device.queue.writeBuffer(buffer, u32[p + 1]!, memory, u32[p + 2]!, u32[p + 3]!);
          break;
        }
        case Op.CreateShader: {
          const code = this.#decoder.decode(new Uint8Array(memory, u32[p + 1]!, u32[p + 2]!));
          const module = device.createShaderModule({ code });
          this.#shaders.set(u32[p]!, module);
          // Custom shader hooks are user code: surface their compile errors,
          // with line numbers relative to the hooks (after the //#user marker).
          const userLine = code.split('\n').indexOf('//#user') + 1;
          void module.getCompilationInfo().then((info) => {
            for (const m of info.messages) {
              if (m.type !== 'error') continue;
              const where = userLine > 0 && m.lineNum > userLine ? `hook line ${m.lineNum - userLine}` : `line ${m.lineNum}`;
              console.error(`VRM.js: shader error at ${where}:${m.linePos}: ${m.message}`);
            }
          });
          break;
        }
        case Op.CreateBindGroupLayout: {
          const entries: GPUBindGroupLayoutEntry[] = [];
          for (let e = 0; e < u32[p + 1]!; e++) {
            const q = p + 2 + e * 3;
            entries.push(bindingLayout(u32[q]!, u32[q + 1]!, u32[q + 2]!));
          }
          this.#bindGroupLayouts.set(u32[p]!, device.createBindGroupLayout({ entries }));
          break;
        }
        case Op.CreatePipelineLayout: {
          const bindGroupLayouts: GPUBindGroupLayout[] = [];
          for (let l = 0; l < u32[p + 1]!; l++) {
            bindGroupLayouts.push(this.#get(this.#bindGroupLayouts, u32[p + 2 + l]!, 'bind group layout'));
          }
          this.#pipelineLayouts.set(u32[p]!, device.createPipelineLayout({ bindGroupLayouts }));
          break;
        }
        case Op.CreatePipeline: {
          const module = this.#get(this.#shaders, u32[p + 1]!, 'shader');
          const layout = this.#get(this.#pipelineLayouts, u32[p + 2]!, 'pipeline layout');
          const flags = u32[p + 5]!;
          const variant = u32[p + 6]!;
          const constants = variant ? { VARIANT: variant } : undefined;
          const buffers: GPUVertexBufferLayout[] = [
            { arrayStride: u32[p + 7]!, attributes: [] },
            { arrayStride: u32[p + 8]!, attributes: [] },
          ];
          for (let a = 0; a < u32[p + 9]!; a++) {
            const q = p + 10 + a * 4;
            const slot = buffers[u32[q]!];
            if (!slot) throw new Error(`VRM.js: vertex buffer slot ${u32[q]} out of range`);
            (slot.attributes as GPUVertexAttribute[]).push({
              shaderLocation: u32[q + 1]!,
              format: lookup(VERTEX_FORMATS, u32[q + 2]!, 'vertex format'),
              offset: u32[q + 3]!,
            });
          }
          while (buffers.length > 0 && [...buffers[buffers.length - 1]!.attributes].length === 0) buffers.pop();
          const shadow = (flags & PipelineFlags.ShadowCaster) !== 0;
          const plain = (flags & PipelineFlags.Plain) !== 0;
          let fragment: GPUFragmentState | undefined;
          if (!shadow) {
            fragment = {
              module,
              entryPoint: 'fs',
              constants,
              targets: [{ format: this.#format, blend: flags & PipelineFlags.AlphaBlend ? ALPHA_BLEND : undefined }],
            };
          } else if (flags & PipelineFlags.ShadowAlphaTest) {
            fragment = { module, entryPoint: 'fsShadow', constants, targets: [] };
          }
          const pipeline = device.createRenderPipeline({
            layout,
            vertex: { module, entryPoint: (shadow ? 'vsShadow' : 'vs') + (flags & PipelineFlags.VertexInput ? 'Input' : ''), buffers, constants },
            fragment,
            primitive: {
              topology: lookup(TOPOLOGIES, u32[p + 3]!, 'topology'),
              cullMode: lookup(CULL_MODES, u32[p + 4]!, 'cull mode'),
              frontFace: 'ccw',
            },
            multisample: { count: shadow || plain ? 1 : this.#samples },
            depthStencil: plain
              ? undefined
              : {
                  format: shadow ? SHADOW_FORMAT : DEPTH_FORMAT,
                  depthWriteEnabled: (flags & PipelineFlags.DepthWrite) !== 0,
                  depthCompare: flags & PipelineFlags.DepthTest ? 'less' : 'always',
                },
          });
          this.#pipelines.set(u32[p]!, pipeline);
          break;
        }
        case Op.CreateComputePipeline: {
          const module = this.#get(this.#shaders, u32[p + 1]!, 'shader');
          const layout = this.#get(this.#pipelineLayouts, u32[p + 2]!, 'pipeline layout');
          const entryPoint = this.#decoder.decode(new Uint8Array(memory, u32[p + 3]!, u32[p + 4]!));
          this.#computePipelines.set(u32[p]!, device.createComputePipeline({ layout, compute: { module, entryPoint } }));
          break;
        }
        case Op.CreateBindGroup: {
          const layout = this.#get(this.#bindGroupLayouts, u32[p + 1]!, 'bind group layout');
          const entries: GPUBindGroupEntry[] = [];
          for (let e = 0; e < u32[p + 2]!; e++) {
            const q = p + 3 + e * 5;
            const binding = u32[q]!;
            const id = u32[q + 2]!;
            switch (u32[q + 1]!) {
              case BindingKind.Buffer:
                entries.push({
                  binding,
                  resource: { buffer: this.#get(this.#buffers, id, 'buffer'), offset: u32[q + 3]!, size: u32[q + 4]! },
                });
                break;
              case BindingKind.Texture:
                entries.push({ binding, resource: this.#get(this.#textures, id, 'texture').view });
                break;
              case BindingKind.Sampler:
                entries.push({ binding, resource: this.#get(this.#samplers, id, 'sampler') });
                break;
              default:
                throw new Error(`VRM.js: unknown binding kind ${u32[q + 1]} in command stream`);
            }
          }
          this.#bindGroups.set(u32[p]!, device.createBindGroup({ layout, entries }));
          break;
        }
        case Op.CreateTexture: {
          flush();
          this.#createTexture(memory, u32[p]!, u32[p + 1]!, u32[p + 2]!, u32[p + 3]!, u32[p + 4]!, u32[p + 5]!, u32[p + 6]!);
          break;
        }
        case Op.CreateSampler: {
          this.#samplers.set(
            u32[p]!,
            device.createSampler({
              magFilter: lookup(FILTERS, u32[p + 1]!, 'filter'),
              minFilter: lookup(FILTERS, u32[p + 2]!, 'filter'),
              mipmapFilter: lookup(FILTERS, u32[p + 3]!, 'filter'),
              addressModeU: lookup(ADDRESS_MODES, u32[p + 4]!, 'address mode'),
              addressModeV: lookup(ADDRESS_MODES, u32[p + 5]!, 'address mode'),
              compare: u32[p + 6]! === CompareFunction.LessEqual ? 'less-equal' : undefined,
            }),
          );
          break;
        }
        case Op.BeginPass: {
          const flags = u32[p + 1]!;
          if (pass || compute) throw new Error('VRM.js: nested pass in command stream');
          const target = u32[p]! !== Target.Surface ? this.#get(this.#textures, u32[p]!, 'render target') : null;
          if (flags & PassFlags.Plain) {
            // Colour only, one sample: a post-processing pass into a texture or onto the canvas.
            pass = encode().beginRenderPass({
              colorAttachments: [
                {
                  view: target ? target.view : this.#context.getCurrentTexture().createView(),
                  clearValue: { r: f32[p + 2]!, g: f32[p + 3]!, b: f32[p + 4]!, a: f32[p + 5]! },
                  loadOp: flags & PassFlags.ClearColor ? 'clear' : 'load',
                  storeOp: 'store',
                },
              ],
            });
            break;
          }
          if (target && target.texture.format === SHADOW_FORMAT) {
            // Depth-only pass into a depth texture (a shadow map).
            pass = encode().beginRenderPass({
              colorAttachments: [],
              timestampWrites: timestamps(1),
              depthStencilAttachment: {
                view: target.view,
                depthClearValue: f32[p + 6]!,
                depthLoadOp: flags & PassFlags.ClearDepth ? 'clear' : 'load',
                depthStoreOp: 'store',
              },
            });
            break;
          }
          // With antialiasing the pass draws into a multisampled texture that resolves into the canvas
          // (or, with post-processing, into the texture that stands in for it).
          const surface = target ? target.view : this.#context.getCurrentTexture().createView();
          const multisampled = this.#samples > 1 ? this.#multisampledView() : null;
          pass = encode().beginRenderPass({
            timestampWrites: timestamps(2),
            colorAttachments: [
              {
                view: multisampled ?? surface,
                resolveTarget: multisampled ? surface : undefined,
                clearValue: { r: f32[p + 2]!, g: f32[p + 3]!, b: f32[p + 4]!, a: f32[p + 5]! },
                loadOp: flags & PassFlags.ClearColor ? 'clear' : 'load',
                storeOp: multisampled ? 'discard' : 'store',
              },
            ],
            depthStencilAttachment: {
              view: this.#depthView(),
              depthClearValue: f32[p + 6]!,
              depthLoadOp: flags & PassFlags.ClearDepth ? 'clear' : 'load',
              depthStoreOp: 'store',
            },
          });
          break;
        }
        case Op.SetPipeline:
          if (compute) compute.setPipeline(this.#get(this.#computePipelines, u32[p]!, 'compute pipeline'));
          else pass!.setPipeline(this.#get(this.#pipelines, u32[p]!, 'pipeline'));
          break;
        case Op.SetBindGroup:
          (compute ?? pass)!.setBindGroup(u32[p]!, this.#get(this.#bindGroups, u32[p + 1]!, 'bind group'));
          break;
        case Op.SetVertexBuffer:
          pass!.setVertexBuffer(u32[p]!, this.#get(this.#buffers, u32[p + 1]!, 'buffer'), u32[p + 2]!);
          break;
        case Op.SetIndexBuffer:
          pass!.setIndexBuffer(
            this.#get(this.#buffers, u32[p]!, 'buffer'),
            u32[p + 1]! === IndexFormat.Uint32 ? 'uint32' : 'uint16',
            u32[p + 2]!,
          );
          break;
        case Op.Draw:
          pass!.draw(u32[p]!, u32[p + 1]!, u32[p + 2]!, u32[p + 3]!);
          break;
        case Op.DrawIndexed:
          pass!.drawIndexed(u32[p]!, u32[p + 1]!, u32[p + 2]!, u32[p + 3]! | 0, u32[p + 4]!);
          break;
        case Op.EndPass:
          pass!.end();
          pass = null;
          break;
        case Op.BeginComputePass:
          if (pass || compute) throw new Error('VRM.js: nested pass in command stream');
          compute = encode().beginComputePass({ timestampWrites: timestamps(0) });
          break;
        case Op.Dispatch:
          compute!.dispatchWorkgroups(u32[p]!, u32[p + 1]!, u32[p + 2]!);
          break;
        case Op.EndComputePass:
          compute!.end();
          compute = null;
          break;
        case Op.ClearBuffer:
          if (pass || compute) throw new Error('VRM.js: ClearBuffer inside a pass');
          encode().clearBuffer(this.#get(this.#buffers, u32[p]!, 'buffer'), u32[p + 1]!, u32[p + 2]!);
          break;
        case Op.CreateTextureArray: {
          const texture = device.createTexture({
            size: [u32[p + 1]!, u32[p + 2]!, u32[p + 3]!],
            format: lookup(TEXTURE_FORMATS, u32[p + 4]!, 'texture format'),
            mipLevelCount: u32[p + 5]!,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          });
          this.#textures.set(u32[p]!, { texture, view: texture.createView({ dimension: '2d-array' }) });
          break;
        }
        case Op.CopyTextureToLayer: {
          if (pass || compute) throw new Error('VRM.js: CopyTextureToLayer inside a pass');
          const src = this.#get(this.#textures, u32[p]!, 'texture').texture;
          const dst = this.#get(this.#textures, u32[p + 1]!, 'texture array').texture;
          const layer = u32[p + 2]!;
          const levels = Math.min(src.mipLevelCount, dst.mipLevelCount);
          for (let level = 0; level < levels; level++) {
            encode().copyTextureToTexture(
              { texture: src, mipLevel: level },
              { texture: dst, mipLevel: level, origin: [0, 0, layer] },
              [Math.max(1, src.width >> level), Math.max(1, src.height >> level), 1],
            );
          }
          break;
        }
        case Op.CopyBuffer:
          if (pass || compute) throw new Error('VRM.js: CopyBuffer inside a pass');
          encode().copyBufferToBuffer(
            this.#get(this.#buffers, u32[p]!, 'buffer'),
            u32[p + 1]!,
            this.#get(this.#buffers, u32[p + 2]!, 'buffer'),
            u32[p + 3]!,
            u32[p + 4]!,
          );
          break;
        case Op.Destroy:
          this.#destroy(u32[p]!, u32[p + 1]!, doomed);
          break;
        default:
          throw new Error(`VRM.js: unknown opcode ${op} at word ${i}`);
      }
      i += total;
    }

    if (pass || compute) throw new Error('VRM.js: command stream ended inside a pass');
    if (timed.length) this.#resolveTimings(encode(), timed);
    flush();
    for (const resource of doomed) resource.destroy();
  }

  // Copies this frame's timestamps out and reads them back asynchronously.
  // Frames are skipped while every readback buffer is still in flight.
  #resolveTimings(encoder: GPUCommandEncoder, kinds: number[]): void {
    const readback =
      this.#readbacks.pop() ??
      (this.#inFlight < 4
        ? this.device.createBuffer({ size: TIMED_PASSES * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
        : null);
    if (!readback) return;
    ++this.#inFlight;
    encoder.resolveQuerySet(this.#querySet!, 0, kinds.length * 2, this.#resolveBuffer!, 0);
    encoder.copyBufferToBuffer(this.#resolveBuffer!, 0, readback, 0, kinds.length * 16);
    queueMicrotask(() => {
      readback.mapAsync(GPUMapMode.READ).then(
        () => {
          const t = new BigInt64Array(readback.getMappedRange(), 0, kinds.length * 2);
          const out: GpuTimings = { compute: 0, shadow: 0, main: 0, passes: [] };
          const keys = ['compute', 'shadow', 'main'] as const;
          kinds.forEach((kind, k) => {
            const ms = Math.max(0, Number(t[k * 2 + 1]! - t[k * 2]!)) / 1e6;
            out[keys[kind]!] += ms;
            out.passes.push([kind, ms]);
          });
          readback.unmap();
          this.gpuTimings = out;
          this.#readbacks.push(readback);
          --this.#inFlight;
        },
        () => {
          --this.#inFlight;  // device lost or destroyed
        },
      );
    });
  }
  #inFlight = 0;

  compiled(): Promise<void> {
    return Promise.resolve();
  }

  async readPixels(x: number, y: number, width: number, height: number): Promise<Uint8Array> {
    const out = new Uint8Array(width * height * 4);
    const canvas = this.#canvas;
    // The part of the rectangle that is on the canvas; the rest stays zero.
    const x0 = Math.max(0, x), y0 = Math.max(0, y);
    const x1 = Math.min(canvas.width, x + width), y1 = Math.min(canvas.height, y + height);
    if (x1 <= x0 || y1 <= y0) return out;
    const w = x1 - x0, h = y1 - y0;
    const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
    const buffer = this.device.createBuffer({ size: bytesPerRow * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = this.device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: this.#context.getCurrentTexture(), origin: [x0, y0] }, { buffer, bytesPerRow }, [w, h]);
    this.device.queue.submit([encoder.finish()]);
    try {
      await buffer.mapAsync(GPUMapMode.READ);
      const data = new Uint8Array(buffer.getMappedRange());
      const bgra = this.#format === 'bgra8unorm';
      for (let row = 0; row < h; row++) {
        const from = row * bytesPerRow;
        const to = ((y0 - y + row) * width + (x0 - x)) * 4;
        for (let i = 0; i < w * 4; i += 4) {
          out[to + i] = data[from + i + (bgra ? 2 : 0)]!;
          out[to + i + 1] = data[from + i + 1]!;
          out[to + i + 2] = data[from + i + (bgra ? 0 : 2)]!;
          out[to + i + 3] = data[from + i + 3]!;
        }
      }
      buffer.unmap();
    } finally {
      buffer.destroy();
    }
    return out;
  }

  finish(): Promise<void> {
    return this.device.queue.onSubmittedWorkDone();
  }

  destroy(): void {
    for (const buffer of this.#buffers.values()) buffer.destroy();
    for (const { texture } of this.#textures.values()) texture.destroy();
    for (const image of this.#images.values()) if (image instanceof ImageBitmap) image.close();
    this.#buffers.clear();
    this.#textures.clear();
    this.#images.clear();
    this.#shaders.clear();
    this.#bindGroupLayouts.clear();
    this.#pipelineLayouts.clear();
    this.#pipelines.clear();
    this.#computePipelines.clear();
    this.#bindGroups.clear();
    this.#samplers.clear();
    this.#depth?.destroy();
    this.#depth = null;
    this.#multisampled?.destroy();
    this.#multisampled = null;
    this.#context.unconfigure();
    this.device.destroy();
  }

  #createTexture(
    memory: ArrayBuffer,
    id: number,
    slot: number,
    dataPtr: number,
    width: number,
    height: number,
    formatCode: number,
    flags: number,
  ): void {
    if (formatCode === TextureFormat.Depth32Float) {
      // A render target (shadow map): no contents to upload.
      const texture = this.device.createTexture({
        size: [width, height],
        format: SHADOW_FORMAT,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.#textures.set(id, { texture, view: texture.createView() });
      return;
    }
    if (formatCode === TextureFormat.Surface) {
      // A colour render target in the canvas's own format (post-processing).
      const texture = this.device.createTexture({
        size: [width, height],
        format: this.#format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.#textures.set(id, { texture, view: texture.createView() });
      return;
    }
    if (formatCode === TextureFormat.Rgba16Float) {
      // An environment map: the host's pixels, every mip level as it is.
      const image = this.#images.get(slot);
      if (!image || image instanceof ImageBitmap) throw new Error(`VRM.js: command stream references image slot ${slot}, which holds no float image`);
      this.#images.delete(slot);
      const texture = this.device.createTexture({
        size: [width, height],
        format: 'rgba16float',
        mipLevelCount: image.levels.length,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      image.levels.forEach((level, mipLevel) => {
        const w = Math.max(1, width >> mipLevel);
        const h = Math.max(1, height >> mipLevel);
        this.device.queue.writeTexture({ texture, mipLevel }, level, { bytesPerRow: w * 8 }, [w, h]);
      });
      this.#textures.set(id, { texture, view: texture.createView() });
      return;
    }
    const format = lookup(TEXTURE_FORMATS, formatCode, 'texture format');
    const mips = (flags & TextureFlags.GenerateMips) !== 0 && Math.max(width, height) > 1;
    const texture = this.device.createTexture({
      size: [width, height],
      format,
      mipLevelCount: mips ? mipLevelCount(width, height) : 1,
      // COPY_SRC: the core packs textures into arrays (CopyTextureToLayer).
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });

    if (slot !== 0) {
      const image = this.#images.get(slot);
      if (!(image instanceof ImageBitmap)) throw new Error(`VRM.js: command stream references unknown image slot ${slot}`);
      this.#images.delete(slot);
      this.device.queue.copyExternalImageToTexture({ source: image }, { texture, premultipliedAlpha: false }, [
        width,
        height,
      ]);
      image.close();
    } else {
      this.device.queue.writeTexture({ texture }, memory, { offset: dataPtr, bytesPerRow: width * 4 }, [width, height]);
    }

    if (mips) {
      // Submitted on its own so the chain is ready before any frame samples it.
      const encoder = this.device.createCommandEncoder();
      this.#mips.generate(encoder, texture);
      this.device.queue.submit([encoder.finish()]);
    }
    this.#textures.set(id, { texture, view: texture.createView() });
  }

  #destroy(kind: number, id: number, doomed: Array<GPUBuffer | GPUTexture>): void {
    switch (kind) {
      case ResourceKind.Buffer: {
        const buffer = this.#buffers.get(id);
        if (buffer) doomed.push(buffer);
        this.#buffers.delete(id);
        break;
      }
      case ResourceKind.Texture: {
        const entry = this.#textures.get(id);
        if (entry) doomed.push(entry.texture);
        this.#textures.delete(id);
        break;
      }
      case ResourceKind.ComputePipeline:
        this.#computePipelines.delete(id);
        break;
      case ResourceKind.Shader:
        this.#shaders.delete(id);
        break;
      case ResourceKind.Pipeline:
        this.#pipelines.delete(id);
        break;
      case ResourceKind.BindGroup:
        this.#bindGroups.delete(id);
        break;
      case ResourceKind.Sampler:
        this.#samplers.delete(id);
        break;
      case ResourceKind.BindGroupLayout:
        this.#bindGroupLayouts.delete(id);
        break;
      case ResourceKind.PipelineLayout:
        this.#pipelineLayouts.delete(id);
        break;
      default:
        throw new Error(`VRM.js: unknown resource kind ${kind} in command stream`);
    }
  }

  #get<T>(map: Map<number, T>, id: number, what: string): T {
    const resource = map.get(id);
    if (resource === undefined) throw new Error(`VRM.js: command stream references unknown ${what} ${id}`);
    return resource;
  }

  #depthView(): GPUTextureView {
    const { width, height } = this.#canvas;
    if (!this.#depth || this.#depth.width !== width || this.#depth.height !== height) {
      this.#depth?.destroy();
      this.#depth = this.device.createTexture({
        size: [width, height],
        format: DEPTH_FORMAT,
        sampleCount: this.#samples,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
    }
    return this.#depth.createView();
  }

  #multisampledView(): GPUTextureView {
    const { width, height } = this.#canvas;
    if (!this.#multisampled || this.#multisampled.width !== width || this.#multisampled.height !== height) {
      this.#multisampled?.destroy();
      this.#multisampled = this.device.createTexture({
        size: [width, height],
        format: this.#format,
        sampleCount: this.#samples,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
    }
    return this.#multisampled.createView();
  }
}
