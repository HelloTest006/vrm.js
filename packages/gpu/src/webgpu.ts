import { protocol } from '@vrmjs/core';
import type { GpuBackend } from './backend.ts';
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
} = protocol;

const DEPTH_FORMAT: GPUTextureFormat = 'depth24plus';

const VERTEX_FORMATS: Record<number, GPUVertexFormat> = {
  [VertexFormat.Float32x2]: 'float32x2',
  [VertexFormat.Float32x3]: 'float32x3',
  [VertexFormat.Float32x4]: 'float32x4',
  [VertexFormat.Unorm8x4]: 'unorm8x4',
  [VertexFormat.Uint16x4]: 'uint16x4',
  [VertexFormat.Unorm16x4]: 'unorm16x4',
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
    case BindingType.FilteringSampler:
      entry.sampler = { type: 'filtering' };
      break;
    default:
      throw new Error(`VRM.js: unknown binding type ${type} in command stream`);
  }
  return entry;
}

export interface WebGPUBackendOptions {
  powerPreference?: GPUPowerPreference;
}

export class WebGPUBackend implements GpuBackend {
  readonly kind = 'webgpu';
  readonly device: GPUDevice;
  readonly adapterInfo: GPUAdapterInfo;

  readonly #canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly #context: GPUCanvasContext;
  readonly #format: GPUTextureFormat;
  readonly #mips: MipGenerator;
  #depth: GPUTexture | null = null;

  readonly #buffers = new Map<number, GPUBuffer>();
  readonly #shaders = new Map<number, GPUShaderModule>();
  readonly #bindGroupLayouts = new Map<number, GPUBindGroupLayout>();
  readonly #pipelineLayouts = new Map<number, GPUPipelineLayout>();
  readonly #pipelines = new Map<number, GPURenderPipeline>();
  readonly #computePipelines = new Map<number, GPUComputePipeline>();
  readonly #bindGroups = new Map<number, GPUBindGroup>();
  readonly #textures = new Map<number, { texture: GPUTexture; view: GPUTextureView }>();
  readonly #samplers = new Map<number, GPUSampler>();
  readonly #images = new Map<number, ImageBitmap>();
  #nextImageSlot = 1;
  readonly #decoder = new TextDecoder();

  private constructor(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    context: GPUCanvasContext,
    device: GPUDevice,
    adapterInfo: GPUAdapterInfo,
  ) {
    this.#canvas = canvas;
    this.#context = context;
    this.device = device;
    this.adapterInfo = adapterInfo;
    this.#format = navigator.gpu.getPreferredCanvasFormat();
    this.#mips = new MipGenerator(device);
    context.configure({ device, format: this.#format, alphaMode: 'premultiplied' });
    device.addEventListener('uncapturederror', (event) => {
      console.error('VRM.js WebGPU error:', event.error.message);
    });
  }

  static isSupported(): boolean {
    return typeof navigator !== 'undefined' && 'gpu' in navigator;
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
    const device = await adapter.requestDevice();
    const context = canvas.getContext('webgpu') as GPUCanvasContext | null;
    if (!context) throw new Error('VRM.js: could not get a WebGPU canvas context');
    return new WebGPUBackend(canvas, context, device, adapter.info);
  }

  resize(width: number, height: number): void {
    width = Math.max(1, Math.min(width, this.device.limits.maxTextureDimension2D));
    height = Math.max(1, Math.min(height, this.device.limits.maxTextureDimension2D));
    if (this.#canvas.width !== width) this.#canvas.width = width;
    if (this.#canvas.height !== height) this.#canvas.height = height;
  }

  registerImage(image: ImageBitmap): number {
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
          const pipeline = device.createRenderPipeline({
            layout,
            vertex: { module, entryPoint: 'vs', buffers, constants },
            fragment: {
              module,
              entryPoint: 'fs',
              constants,
              targets: [{ format: this.#format, blend: flags & PipelineFlags.AlphaBlend ? ALPHA_BLEND : undefined }],
            },
            primitive: {
              topology: lookup(TOPOLOGIES, u32[p + 3]!, 'topology'),
              cullMode: lookup(CULL_MODES, u32[p + 4]!, 'cull mode'),
              frontFace: 'ccw',
            },
            depthStencil: {
              format: DEPTH_FORMAT,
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
            }),
          );
          break;
        }
        case Op.BeginPass: {
          if (u32[p]! !== Target.Surface) throw new Error(`VRM.js: unknown render target ${u32[p]}`);
          const flags = u32[p + 1]!;
          if (pass || compute) throw new Error('VRM.js: nested pass in command stream');
          pass = encode().beginRenderPass({
            colorAttachments: [
              {
                view: this.#context.getCurrentTexture().createView(),
                clearValue: { r: f32[p + 2]!, g: f32[p + 3]!, b: f32[p + 4]!, a: f32[p + 5]! },
                loadOp: flags & PassFlags.ClearColor ? 'clear' : 'load',
                storeOp: 'store',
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
          compute = encode().beginComputePass();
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
    flush();
    for (const resource of doomed) resource.destroy();
  }

  destroy(): void {
    for (const buffer of this.#buffers.values()) buffer.destroy();
    for (const { texture } of this.#textures.values()) texture.destroy();
    for (const image of this.#images.values()) image.close();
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
    const format = lookup(TEXTURE_FORMATS, formatCode, 'texture format');
    const mips = (flags & TextureFlags.GenerateMips) !== 0 && Math.max(width, height) > 1;
    const texture = this.device.createTexture({
      size: [width, height],
      format,
      mipLevelCount: mips ? mipLevelCount(width, height) : 1,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });

    if (slot !== 0) {
      const image = this.#images.get(slot);
      if (!image) throw new Error(`VRM.js: command stream references unknown image slot ${slot}`);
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
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
    }
    return this.#depth.createView();
  }
}
