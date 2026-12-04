import { protocol } from '@vrmjs/core';
import type { GpuBackend } from './backend.ts';

const { Op, BufferUsage, VertexFormat, Topology, CullMode, PipelineFlags, PassFlags, IndexFormat, ResourceKind, Target } =
  protocol;

const DEPTH_FORMAT: GPUTextureFormat = 'depth24plus';

const VERTEX_FORMATS: Record<number, GPUVertexFormat> = {
  [VertexFormat.Float32x2]: 'float32x2',
  [VertexFormat.Float32x3]: 'float32x3',
  [VertexFormat.Float32x4]: 'float32x4',
  [VertexFormat.Unorm8x4]: 'unorm8x4',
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

const ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
};

function lookup<T>(table: Record<number, T>, value: number, what: string): T {
  const result = table[value];
  if (result === undefined) throw new Error(`VRM.js: unknown ${what} ${value} in command stream`);
  return result;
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
  #depth: GPUTexture | null = null;

  readonly #buffers = new Map<number, GPUBuffer>();
  readonly #shaders = new Map<number, GPUShaderModule>();
  readonly #pipelines = new Map<number, GPURenderPipeline>();
  readonly #bindGroups = new Map<number, GPUBindGroup>();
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

  execute(memory: ArrayBuffer, byteOffset: number, wordCount: number): void {
    const u32 = new Uint32Array(memory, byteOffset, wordCount);
    const f32 = new Float32Array(memory, byteOffset, wordCount);
    const device = this.device;
    let encoder: GPUCommandEncoder | null = null;
    let pass: GPURenderPassEncoder | null = null;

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
          // WebGPU write sizes must be multiples of 4 bytes.
          const buffer = device.createBuffer({ size: (size + 3) & ~3, usage: gpuUsage });
          if (dataPtr !== 0) device.queue.writeBuffer(buffer, 0, new Uint8Array(memory, dataPtr, size));
          this.#buffers.set(u32[p]!, buffer);
          break;
        }
        case Op.WriteBuffer: {
          const buffer = this.#get(this.#buffers, u32[p]!, 'buffer');
          device.queue.writeBuffer(buffer, u32[p + 1]!, new Uint8Array(memory, u32[p + 2]!, u32[p + 3]!));
          break;
        }
        case Op.CreateShader: {
          const code = this.#decoder.decode(new Uint8Array(memory, u32[p + 1]!, u32[p + 2]!));
          this.#shaders.set(u32[p]!, device.createShaderModule({ code }));
          break;
        }
        case Op.CreatePipeline: {
          const module = this.#get(this.#shaders, u32[p + 1]!, 'shader');
          const flags = u32[p + 4]!;
          const attrCount = u32[p + 6]!;
          const attributes: GPUVertexAttribute[] = [];
          for (let a = 0; a < attrCount; a++) {
            const q = p + 7 + a * 3;
            attributes.push({
              shaderLocation: u32[q]!,
              format: lookup(VERTEX_FORMATS, u32[q + 1]!, 'vertex format'),
              offset: u32[q + 2]!,
            });
          }
          // Layouts are derived from the shader for now. M1 moves to explicit
          // layouts so bind groups can be shared between pipelines.
          const pipeline = device.createRenderPipeline({
            layout: 'auto',
            vertex: { module, entryPoint: 'vs', buffers: [{ arrayStride: u32[p + 5]!, attributes }] },
            fragment: {
              module,
              entryPoint: 'fs',
              targets: [{ format: this.#format, blend: flags & PipelineFlags.AlphaBlend ? ALPHA_BLEND : undefined }],
            },
            primitive: {
              topology: lookup(TOPOLOGIES, u32[p + 2]!, 'topology'),
              cullMode: lookup(CULL_MODES, u32[p + 3]!, 'cull mode'),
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
        case Op.CreateBindGroup: {
          const pipeline = this.#get(this.#pipelines, u32[p + 1]!, 'pipeline');
          const entryCount = u32[p + 3]!;
          const entries: GPUBindGroupEntry[] = [];
          for (let e = 0; e < entryCount; e++) {
            const q = p + 4 + e * 4;
            entries.push({
              binding: u32[q]!,
              resource: { buffer: this.#get(this.#buffers, u32[q + 1]!, 'buffer'), offset: u32[q + 2]!, size: u32[q + 3]! },
            });
          }
          this.#bindGroups.set(
            u32[p]!,
            device.createBindGroup({ layout: pipeline.getBindGroupLayout(u32[p + 2]!), entries }),
          );
          break;
        }
        case Op.BeginPass: {
          if (u32[p]! !== Target.Surface) throw new Error(`VRM.js: unknown render target ${u32[p]}`);
          const flags = u32[p + 1]!;
          encoder ??= device.createCommandEncoder();
          pass = encoder.beginRenderPass({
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
          pass!.setPipeline(this.#get(this.#pipelines, u32[p]!, 'pipeline'));
          break;
        case Op.SetBindGroup:
          pass!.setBindGroup(u32[p]!, this.#get(this.#bindGroups, u32[p + 1]!, 'bind group'));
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
        case Op.Destroy: {
          const id = u32[p + 1]!;
          switch (u32[p]!) {
            case ResourceKind.Buffer:
              this.#buffers.get(id)?.destroy();
              this.#buffers.delete(id);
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
          }
          break;
        }
        default:
          throw new Error(`VRM.js: unknown opcode ${op} at word ${i}`);
      }
      i += total;
    }

    if (pass) throw new Error('VRM.js: command stream ended inside a render pass');
    if (encoder) device.queue.submit([encoder.finish()]);
  }

  destroy(): void {
    for (const buffer of this.#buffers.values()) buffer.destroy();
    this.#buffers.clear();
    this.#shaders.clear();
    this.#pipelines.clear();
    this.#bindGroups.clear();
    this.#depth?.destroy();
    this.#depth = null;
    this.#context.unconfigure();
    this.device.destroy();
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
