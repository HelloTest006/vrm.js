import { protocol } from '@vrmjs/core';
import type { FloatImage, GpuBackend } from './backend.ts';
import { STORAGE_ROW_TEXELS, translateWgsl, WgslError, type GlslProgram } from './wgsl/glsl.ts';

// The WebGL2 backend. It executes the same command stream as the WebGPU
// backend, for worlds created without compute (`createWorld({ compute:
// false })`): those skin with feedback passes instead of compute passes.
//
// How WebGPU's model maps onto WebGL2:
// - Shaders arrive as WGSL and are translated to GLSL ES 3.00 when a pipeline
//   first needs them (wgsl/glsl.ts, which also documents the conventions).
// - Shaders read storage buffers as RGBA32UI textures. A buffer that is only
//   ever storage lives in memory and its changed rows are uploaded to the
//   texture when a draw is about to read it. A buffer with another use too is
//   a GL buffer, copied to its texture through PIXEL_UNPACK_BUFFER.
// - Feedback passes are transform feedback with rasterization off.
// - Programs are compiled and linked when their pipeline is created, but
//   nothing asks for the result until a pass first uses them: the browser
//   builds the programs of a model in parallel in the meantime, instead of
//   one after another.
// - The frame renders into an offscreen framebuffer with y flipped (so that
//   framebuffer and texture coordinates run as in WebGPU) and is flipped
//   back when it is copied to the canvas.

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
  BindingKind,
  TextureFormat,
  TextureFlags,
  FilterMode,
  AddressMode,
  CompareFunction,
} = protocol;

const ROW_BYTES = STORAGE_ROW_TEXELS * 16;

interface Buffer {
  /** Null for storage-only buffers, which are kept in `data` instead. */
  gl: WebGLBuffer | null;
  /** Contents of a storage-only buffer, padded to whole texture rows. */
  data: Uint32Array | null;
  size: number;
  index: boolean;
  /** The texture shaders read the buffer from, made when one first does. */
  texture: WebGLTexture | null;
  rows: number;
  /** Byte range changed since the mirror was last refreshed. */
  dirtyLo: number;
  dirtyHi: number;
  /** Vertex arrays that read this buffer, by attribute layout and offset (see prepare). */
  vertexArrays: Map<number, VertexArray> | null;
}

/** A GL vertex array object and the index buffer bound in it. */
interface VertexArray {
  gl: WebGLVertexArrayObject;
  index: Buffer | null;
  /** The buffer and offset of slot 1 it was set up with, when the layout has one. */
  second?: Buffer;
  secondOffset?: number;
}

interface Texture {
  gl: WebGLTexture;
  target: number;
  width: number;
  height: number;
  levels: number;
  depth: boolean;
  framebuffer: WebGLFramebuffer | null;  // render targets
}

interface Program {
  gl: WebGLProgram;
  blocks: Array<{ group: number; binding: number; point: number }>;
  storage: Array<{ group: number; binding: number; unit: number }>;
  textures: Array<{ group: number; binding: number; unit: number; sampler: { group: number; binding: number } | null }>;
  baseVertex: WebGLUniformLocation | null;
  firstInstance: WebGLUniformLocation | null;
  // The uniforms' current values (they are set per draw, only when they change).
  baseVertexValue: number;
  firstInstanceValue: number;
  /** Compiling: what is needed to finish the program when it is first used (see #link). */
  pending: { vertex: WebGLShader; fragment: WebGLShader; glsl: GlslProgram } | null;
  /** It did not link; its draws are skipped. */
  failed: boolean;
}

interface Pipeline {
  shader: number;
  program: Program | null;  // null: failed to compile (its draws are skipped)
  topology: number;
  cull: number;
  flags: number;
  strides: [number, number];
  /** Identifies the strides and attributes; -1 when there are none. */
  layout: number;
  /** Some attribute reads vertex buffer slot 1. */
  twoSlots: boolean;
  attributes: Array<{ slot: number; location: number; format: number; offset: number }>;
}

interface FrameTarget {
  framebuffer: WebGLFramebuffer;
  color: WebGLRenderbuffer;
  depth: WebGLRenderbuffer;
  width: number;
  height: number;
  /** With antialiasing: where the multisampled frame is resolved before it is copied to the canvas. */
  resolve: { framebuffer: WebGLFramebuffer; color: WebGLRenderbuffer } | null;
}

type BindGroup = Map<number, { kind: number; id: number; offset: number; size: number }>;

export interface WebGL2BackendOptions {
  powerPreference?: WebGLPowerPreference;
  /** Keep the canvas contents after presenting (for reading it back later). Off by default. */
  preserveDrawingBuffer?: boolean;
  /** Smooths edges with 4x multisampling. Off by default here; `Engine` turns it on. */
  antialias?: boolean;
}

export class WebGL2Backend implements GpuBackend {
  readonly kind = 'webgl2';
  readonly gl: WebGL2RenderingContext;
  /** Not available on WebGL2. */
  readonly gpuTimings = null;

  readonly #canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly #buffers = new Map<number, Buffer>();
  readonly #shaders = new Map<number, string>();
  readonly #badShaders = new Set<number>();
  readonly #pipelines = new Map<number, Pipeline>();
  readonly #programs = new Map<string, Program | null>();
  readonly #bindGroups = new Map<number, BindGroup>();
  readonly #textures = new Map<number, Texture>();
  readonly #samplers = new Map<number, WebGLSampler>();
  readonly #images = new Map<number, ImageBitmap | FloatImage>();
  #nextImageSlot = 1;
  readonly #decoder = new TextDecoder();
  /** The vertex array for everything that has no cached one. */
  readonly #defaultVertexArray: VertexArray;
  #vertexArray: VertexArray;
  readonly #layouts = new Map<string, number>();
  readonly #copyFramebuffer: WebGLFramebuffer;
  readonly #maxTextureSize: number;
  readonly #scratchUnit: number;
  #activeUnit = 0;
  readonly #units = new Map<string, number>();
  readonly #unitTextures: Array<WebGLTexture | undefined> = [];
  readonly #unitSamplers: Array<WebGLSampler | null | undefined> = [];
  /** Bit per enabled vertex attribute array. */
  #enabledAttributes = 0;

  // The offscreen frame.
  #frame: FrameTarget | null = null;

  /** Samples per pixel of the frame: 0 without antialiasing. */
  readonly #samples: number;

  private constructor(canvas: HTMLCanvasElement | OffscreenCanvas, gl: WebGL2RenderingContext, antialias = false) {
    this.#canvas = canvas;
    this.gl = gl;
    this.#samples = antialias ? Math.min(4, gl.getParameter(gl.MAX_SAMPLES) as number) : 0;
    this.#vertexArray = this.#defaultVertexArray = { gl: gl.createVertexArray()!, index: null };
    gl.bindVertexArray(this.#vertexArray.gl);
    this.#copyFramebuffer = gl.createFramebuffer()!;
    this.#maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    this.#scratchUnit = (gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) as number) - 1;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    // Clip-space y is negated (see wgsl/glsl.ts), which reverses the winding.
    gl.frontFace(gl.CW);
    gl.enable(gl.DEPTH_TEST);
  }

  static isSupported(): boolean {
    return typeof WebGL2RenderingContext !== 'undefined';
  }

  static async create(canvas: HTMLCanvasElement | OffscreenCanvas, options: WebGL2BackendOptions = {}): Promise<WebGL2Backend> {
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: options.powerPreference ?? 'high-performance',
      preserveDrawingBuffer: options.preserveDrawingBuffer === true,
    }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error('VRM.js: WebGL2 is not available in this browser');
    return new WebGL2Backend(canvas, gl, options.antialias === true);
  }

  resize(width: number, height: number): void {
    width = Math.max(1, Math.min(width, this.#maxTextureSize));
    height = Math.max(1, Math.min(height, this.#maxTextureSize));
    if (this.#canvas.width !== width) this.#canvas.width = width;
    if (this.#canvas.height !== height) this.#canvas.height = height;
  }

  registerImage(image: ImageBitmap | FloatImage): number {
    const slot = this.#nextImageSlot++;
    this.#images.set(slot, image);
    return slot;
  }

  execute(memory: ArrayBuffer, byteOffset: number, wordCount: number): void {
    const gl = this.gl;
    const u32 = new Uint32Array(memory, byteOffset, wordCount);
    const f32 = new Float32Array(memory, byteOffset, wordCount);

    // Pass state.
    let pass: 'none' | 'surface' | 'scene' | 'color' | 'depth' | 'feedback' = 'none';
    let sceneTarget: Texture | null = null;
    let pipeline: Pipeline | null = null;
    const groups: Array<BindGroup | undefined> = [];
    const vertexBuffers: Array<{ buffer: Buffer; offset: number } | undefined> = [];
    let indexBuffer: Buffer | null = null;
    let indexType: number = gl.UNSIGNED_INT;
    let indexOffset = 0;
    let bindingsDirty = true;
    let vertexDirty = true;
    let feedback: { buffer: Buffer; offset: number; size: number; active: boolean } | null = null;

    const resetPass = (): void => {
      pipeline = null;
      groups.length = 0;
      vertexBuffers.length = 0;
      indexBuffer = null;
      bindingsDirty = vertexDirty = true;
      this.#useVertexArray(this.#defaultVertexArray);
      // No attribute array stays enabled into the next pass (its buffer may be gone by then).
      for (let a = 0; this.#enabledAttributes >> a; a++) {
        if ((this.#enabledAttributes >> a) & 1) gl.disableVertexAttribArray(a);
      }
      this.#enabledAttributes = 0;
    };

    /** Makes the pipeline's program and resources current. False: nothing to draw with. */
    const prepare = (): Program | null => {
      const program = pipeline?.program;
      if (!pipeline || !program || program.failed) return null;
      if (bindingsDirty) {
        for (const b of program.blocks) {
          const entry = groups[b.group]?.get(b.binding);
          if (!entry) throw new Error(`VRM.js: no buffer bound at group ${b.group} binding ${b.binding}`);
          gl.bindBufferRange(gl.UNIFORM_BUFFER, b.point, glBuffer(this.#get(this.#buffers, entry.id, 'buffer')), entry.offset, entry.size);
        }
        for (const t of program.textures) {
          const entry = groups[t.group]?.get(t.binding);
          if (!entry) throw new Error(`VRM.js: no texture bound at group ${t.group} binding ${t.binding}`);
          const texture = this.#get(this.#textures, entry.id, 'texture');
          const s = t.sampler ? groups[t.sampler.group]?.get(t.sampler.binding) : undefined;
          this.#bindUnit(t.unit, texture.target, texture.gl, s ? this.#get(this.#samplers, s.id, 'sampler') : null);
        }
        bindingsDirty = false;
      }
      // Storage mirrors are refreshed before every draw: a feedback pass or a
      // write may have changed them since the bindings were applied.
      for (const s of program.storage) {
        const entry = groups[s.group]?.get(s.binding);
        if (!entry) throw new Error(`VRM.js: no buffer bound at group ${s.group} binding ${s.binding}`);
        if (entry.offset !== 0) throw new Error('VRM.js: storage buffer bindings must start at offset 0 on WebGL2');
        const buffer = this.#get(this.#buffers, entry.id, 'buffer');
        this.#bindUnit(s.unit, gl.TEXTURE_2D, this.#syncStorage(buffer), null);
      }
      const first = vertexBuffers[0];
      if (!vertexDirty) {
        // Nothing to do.
      } else if (pipeline.layout >= 0 && first) {
        // A vertex array per (layout, offset) is set up once and then costs
        // a single bind per draw. WebGL2 has no base vertex, so draws differ
        // in offset rather than sharing one array. A second buffer (slot 1)
        // is part of the array: it is set up again if that one changed.
        const second = pipeline.twoSlots ? vertexBuffers[1] : undefined;
        if (pipeline.twoSlots && !second) throw new Error('VRM.js: no vertex buffer in slot 1');
        const arrays = (first.buffer.vertexArrays ??= new Map());
        const key = pipeline.layout * 2 ** 32 + first.offset;
        let array = arrays.get(key);
        if (array && array.second === second?.buffer && array.secondOffset === second?.offset) this.#useVertexArray(array);
        else {
          if (!array) arrays.set(key, (array = { gl: gl.createVertexArray()!, index: null }));
          array.second = second?.buffer;
          array.secondOffset = second?.offset;
          this.#useVertexArray(array);
          for (const a of pipeline.attributes) {
            const vb = a.slot === 1 ? second! : first;
            gl.bindBuffer(gl.ARRAY_BUFFER, glBuffer(vb.buffer));
            gl.enableVertexAttribArray(a.location);
            attributePointer(gl, a.location, a.format, pipeline.strides[a.slot as 0 | 1], vb.offset + a.offset);
          }
          gl.bindBuffer(gl.ARRAY_BUFFER, null);
        }
      } else if (pipeline.attributes.length > 0) {
        this.#useVertexArray(this.#defaultVertexArray);
        let bound: Buffer | null = null;
        for (const a of pipeline.attributes) {
          const vb = vertexBuffers[a.slot];
          if (!vb) throw new Error(`VRM.js: no vertex buffer in slot ${a.slot}`);
          if (bound !== vb.buffer) gl.bindBuffer(gl.ARRAY_BUFFER, glBuffer((bound = vb.buffer)));
          const stride = pipeline.strides[a.slot as 0 | 1];
          const offset = vb.offset + a.offset;
          if (!((this.#enabledAttributes >> a.location) & 1)) {
            gl.enableVertexAttribArray(a.location);
            this.#enabledAttributes |= 1 << a.location;
          }
          attributePointer(gl, a.location, a.format, stride, offset);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
      } else {
        this.#useVertexArray(this.#defaultVertexArray);
      }
      vertexDirty = false;
      if (feedback && !feedback.active) {
        gl.bindBufferRange(gl.TRANSFORM_FEEDBACK_BUFFER, 0, glBuffer(feedback.buffer), feedback.offset, feedback.size);
        gl.beginTransformFeedback(gl.POINTS);
        feedback.active = true;
      }
      return program;
    };

    const mode = (topology: number): number => {
      switch (topology) {
        case Topology.TriangleList:
          return gl.TRIANGLES;
        case Topology.TriangleStrip:
          return gl.TRIANGLE_STRIP;
        case Topology.LineList:
          return gl.LINES;
        case Topology.PointList:
          return gl.POINTS;
        default:
          throw new Error(`VRM.js: unknown topology ${topology} in command stream`);
      }
    };

    for (let i = 0; i < wordCount; ) {
      const header = u32[i]!;
      const op = header & 0xffff;
      const total = header >>> 16;
      const p = i + 1;
      if (total === 0 || i + total > wordCount) throw new Error(`VRM.js: malformed command stream at word ${i}`);

      switch (op) {
        case Op.CreateBuffer: {
          const usage = u32[p + 1]!;
          const size = u32[p + 2]!;
          const dataPtr = u32[p + 3]!;
          const index = (usage & BufferUsage.Index) !== 0;
          // Storage buffers are padded to whole texture rows.
          const allocated = usage & BufferUsage.Storage ? Math.ceil(size / ROW_BYTES) * ROW_BYTES : size;
          const created: Buffer = { gl: null, data: null, size, index, texture: null, rows: allocated / ROW_BYTES, dirtyLo: 0, dirtyHi: size, vertexArrays: null };
          if (usage & (BufferUsage.Vertex | BufferUsage.Index | BufferUsage.Uniform)) {
            created.gl = gl.createBuffer()!;
            const target = this.#bindForUpload(created);
            gl.bufferData(target, allocated, usage & BufferUsage.Uniform ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
            if (dataPtr !== 0) gl.bufferSubData(target, 0, new Uint8Array(memory, dataPtr, size));
          } else {
            created.data = new Uint32Array(allocated / 4);
            if (dataPtr !== 0) bytes(created.data).set(new Uint8Array(memory, dataPtr, size));
          }
          this.#buffers.set(u32[p]!, created);
          break;
        }
        case Op.WriteBuffer: {
          const buffer = this.#get(this.#buffers, u32[p]!, 'buffer');
          const offset = u32[p + 1]!;
          const size = u32[p + 3]!;
          if (offset + size > buffer.size) throw new Error('VRM.js: WriteBuffer past the end of a buffer');
          const source = new Uint8Array(memory, u32[p + 2]!, size);
          if (buffer.data) bytes(buffer.data).set(source, offset);
          else gl.bufferSubData(this.#bindForUpload(buffer), offset, source);
          touch(buffer, offset, size);
          break;
        }
        case Op.ClearBuffer: {
          const buffer = this.#get(this.#buffers, u32[p]!, 'buffer');
          if (u32[p + 1]! + u32[p + 2]! > buffer.size) throw new Error('VRM.js: ClearBuffer past the end of a buffer');
          if (buffer.data) bytes(buffer.data).fill(0, u32[p + 1]!, u32[p + 1]! + u32[p + 2]!);
          else gl.bufferSubData(this.#bindForUpload(buffer), u32[p + 1]!, new Uint8Array(u32[p + 2]!));
          touch(buffer, u32[p + 1]!, u32[p + 2]!);
          break;
        }
        case Op.CopyBuffer: {
          const src = this.#get(this.#buffers, u32[p]!, 'buffer');
          const dst = this.#get(this.#buffers, u32[p + 2]!, 'buffer');
          const from = u32[p + 1]!;
          const to = u32[p + 3]!;
          const size = u32[p + 4]!;
          if (from + size > src.size || to + size > dst.size) throw new Error('VRM.js: CopyBuffer past the end of a buffer');
          if (src.data && dst.data) bytes(dst.data).set(bytes(src.data).subarray(from, from + size), to);
          else if (src.data) {
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, dst.gl);
            gl.bufferSubData(gl.COPY_WRITE_BUFFER, to, bytes(src.data), from, size);
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
          } else if (dst.data) {
            gl.bindBuffer(gl.COPY_READ_BUFFER, src.gl);
            gl.getBufferSubData(gl.COPY_READ_BUFFER, from, bytes(dst.data), to, size);
            gl.bindBuffer(gl.COPY_READ_BUFFER, null);
          } else {
            gl.bindBuffer(gl.COPY_READ_BUFFER, src.gl);
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, dst.gl);
            gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, from, to, size);
            gl.bindBuffer(gl.COPY_READ_BUFFER, null);
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
          }
          touch(dst, to, size);
          break;
        }
        case Op.CreateShader: {
          const code = this.#decoder.decode(new Uint8Array(memory, u32[p + 1]!, u32[p + 2]!));
          this.#shaders.set(u32[p]!, code);
          // Custom shader hooks are user code: check them now, so a mistake is
          // reported when the shader is created (programs are built later, per
          // pipeline). Pipelines of a shader that fails draw nothing.
          if (code.includes('\n//#user\n')) {
            try {
              translateWgsl(code, { vertex: 'vs', fragment: 'fs' });
            } catch (error) {
              if (!(error instanceof WgslError)) throw error;
              this.#reportShaderError(code, error);
              this.#badShaders.add(u32[p]!);
            }
          }
          break;
        }
        case Op.CreateBindGroupLayout:
        case Op.CreatePipelineLayout:
          break;  // GL programs carry their own layout
        case Op.CreatePipeline: {
          const flags = u32[p + 5]!;
          const attributes: Pipeline['attributes'] = [];
          for (let a = 0; a < u32[p + 9]!; a++) {
            const q = p + 10 + a * 4;
            attributes.push({ slot: u32[q]!, location: u32[q + 1]!, format: u32[q + 2]!, offset: u32[q + 3]! });
          }
          const shader = u32[p + 1]!;
          let layout = -1;
          if (attributes.length > 0 && attributes.every((a) => a.slot <= 1)) {
            const key = `${u32[p + 7]}/${u32[p + 8]}/${attributes.map((a) => `${a.slot},${a.location},${a.format},${a.offset}`).join('/')}`;
            layout = this.#layouts.get(key) ?? this.#layouts.size;
            this.#layouts.set(key, layout);
          }
          this.#pipelines.set(u32[p]!, {
            shader,
            program: this.#program(shader, flags, u32[p + 6]!),
            topology: u32[p + 3]!,
            cull: u32[p + 4]!,
            flags,
            strides: [u32[p + 7]!, u32[p + 8]!],
            layout,
            twoSlots: attributes.some((a) => a.slot === 1),
            attributes,
          });
          break;
        }
        case Op.CreateComputePipeline:
        case Op.BeginComputePass:
        case Op.Dispatch:
        case Op.EndComputePass:
          throw new Error('VRM.js: WebGL2 has no compute shaders; create the world with { compute: false }');
        case Op.CreateBindGroup: {
          const group: BindGroup = new Map();
          for (let e = 0; e < u32[p + 2]!; e++) {
            const q = p + 3 + e * 5;
            group.set(u32[q]!, { kind: u32[q + 1]!, id: u32[q + 2]!, offset: u32[q + 3]!, size: u32[q + 4]! });
            if (u32[q + 1]! < BindingKind.Buffer || u32[q + 1]! > BindingKind.Sampler) {
              throw new Error(`VRM.js: unknown binding kind ${u32[q + 1]} in command stream`);
            }
          }
          this.#bindGroups.set(u32[p]!, group);
          break;
        }
        case Op.CreateTexture:
          this.#createTexture(memory, u32[p]!, u32[p + 1]!, u32[p + 2]!, u32[p + 3]!, u32[p + 4]!, u32[p + 5]!, u32[p + 6]!);
          break;
        case Op.CreateTextureArray: {
          const texture = gl.createTexture()!;
          this.#bindScratch(gl.TEXTURE_2D_ARRAY, texture);
          gl.texStorage3D(gl.TEXTURE_2D_ARRAY, u32[p + 5]!, this.#format(u32[p + 4]!), u32[p + 1]!, u32[p + 2]!, u32[p + 3]!);
          this.#textures.set(u32[p]!, {
            gl: texture, target: gl.TEXTURE_2D_ARRAY, width: u32[p + 1]!, height: u32[p + 2]!, levels: u32[p + 5]!, depth: false, framebuffer: null,
          });
          bindingsDirty = true;
          break;
        }
        case Op.CopyTextureToLayer: {
          const src = this.#get(this.#textures, u32[p]!, 'texture');
          const dst = this.#get(this.#textures, u32[p + 1]!, 'texture array');
          const levels = Math.min(src.levels, dst.levels);
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.#copyFramebuffer);
          this.#bindScratch(gl.TEXTURE_2D_ARRAY, dst.gl);
          for (let level = 0; level < levels; level++) {
            gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, src.gl, level);
            gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, level, 0, 0, u32[p + 2]!, 0, 0, Math.max(1, src.width >> level), Math.max(1, src.height >> level));
          }
          gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
          bindingsDirty = true;
          break;
        }
        case Op.CreateSampler: {
          const sampler = gl.createSampler()!;
          const linear = (v: number): boolean => {
            if (v !== FilterMode.Nearest && v !== FilterMode.Linear) throw new Error(`VRM.js: unknown filter ${v} in command stream`);
            return v === FilterMode.Linear;
          };
          const min = linear(u32[p + 2]!);
          const mip = linear(u32[p + 3]!);
          gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, linear(u32[p + 1]!) ? gl.LINEAR : gl.NEAREST);
          gl.samplerParameteri(
            sampler,
            gl.TEXTURE_MIN_FILTER,
            min ? (mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR_MIPMAP_NEAREST) : mip ? gl.NEAREST_MIPMAP_LINEAR : gl.NEAREST_MIPMAP_NEAREST,
          );
          gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, this.#wrap(u32[p + 4]!));
          gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, this.#wrap(u32[p + 5]!));
          if (u32[p + 6]! === CompareFunction.LessEqual) {
            gl.samplerParameteri(sampler, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
            gl.samplerParameteri(sampler, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
          }
          this.#samplers.set(u32[p]!, sampler);
          break;
        }
        case Op.BeginPass: {
          if (pass !== 'none') throw new Error('VRM.js: nested pass in command stream');
          const flags = u32[p + 1]!;
          resetPass();
          let mask = 0;
          const target = u32[p]! !== Target.Surface ? this.#get(this.#textures, u32[p]!, 'render target') : null;
          if (target && !target.depth && flags & PassFlags.Plain) {
            // Colour only: a post-processing pass into a texture.
            pass = 'color';
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.#colorTarget(target));
            gl.viewport(0, 0, target.width, target.height);
            if (flags & PassFlags.ClearColor) {
              gl.colorMask(true, true, true, true);
              gl.clearColor(f32[p + 2]!, f32[p + 3]!, f32[p + 4]!, f32[p + 5]!);
              mask |= gl.COLOR_BUFFER_BIT;
            }
          } else if (!target || !target.depth) {
            // The frame: onto the canvas when the pass ends, or (with
            // post-processing) into the texture that stands in for it.
            pass = target ? 'scene' : 'surface';
            sceneTarget = target;
            const frame = this.#frameTarget();
            gl.bindFramebuffer(gl.FRAMEBUFFER, frame.framebuffer);
            gl.viewport(0, 0, frame.width, frame.height);
            if (flags & PassFlags.ClearColor) {
              gl.colorMask(true, true, true, true);
              gl.clearColor(f32[p + 2]!, f32[p + 3]!, f32[p + 4]!, f32[p + 5]!);
              mask |= gl.COLOR_BUFFER_BIT;
            }
          } else {
            pass = 'depth';
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.#depthTarget(target));
            gl.viewport(0, 0, target.width, target.height);
          }
          if (flags & PassFlags.ClearDepth) {
            gl.depthMask(true);
            gl.clearDepth(f32[p + 6]!);
            mask |= gl.DEPTH_BUFFER_BIT;
          }
          if (mask) gl.clear(mask);
          break;
        }
        case Op.EndPass:
          if (pass === 'surface') this.#present();
          else if (pass === 'scene') {
            // Resolves the (multisampled) frame into the texture, as it is.
            const frame = this.#frame!;
            gl.colorMask(true, true, true, true);
            const into = this.#colorTarget(sceneTarget!);  // (making it binds it, for reading too)
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, frame.framebuffer);
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, into);
            gl.blitFramebuffer(0, 0, frame.width, frame.height, 0, 0, frame.width, frame.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
            sceneTarget = null;
          }
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          pass = 'none';
          break;
        case Op.BeginFeedbackPass: {
          if (pass !== 'none') throw new Error('VRM.js: nested pass in command stream');
          pass = 'feedback';
          resetPass();
          feedback = { buffer: this.#get(this.#buffers, u32[p]!, 'buffer'), offset: u32[p + 1]!, size: u32[p + 2]!, active: false };
          gl.enable(gl.RASTERIZER_DISCARD);
          break;
        }
        case Op.EndFeedbackPass: {
          if (pass !== 'feedback' || !feedback) throw new Error('VRM.js: EndFeedbackPass outside a feedback pass');
          if (feedback.active) gl.endTransformFeedback();
          gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
          gl.disable(gl.RASTERIZER_DISCARD);
          touch(feedback.buffer, feedback.offset, feedback.size);
          feedback = null;
          pass = 'none';
          break;
        }
        case Op.SetPipeline: {
          if (feedback?.active) throw new Error('VRM.js: one pipeline per feedback pass');
          pipeline = this.#get(this.#pipelines, u32[p]!, 'pipeline');
          bindingsDirty = vertexDirty = true;
          if (!pipeline.program || !this.#link(pipeline.program)) break;
          gl.useProgram(pipeline.program.gl);
          const flags = pipeline.flags;
          if (pipeline.cull === CullMode.None) gl.disable(gl.CULL_FACE);
          else {
            gl.enable(gl.CULL_FACE);
            gl.cullFace(pipeline.cull === CullMode.Front ? gl.FRONT : gl.BACK);
          }
          gl.depthFunc(flags & PipelineFlags.DepthTest ? gl.LESS : gl.ALWAYS);
          gl.depthMask((flags & PipelineFlags.DepthWrite) !== 0);
          if (flags & PipelineFlags.AlphaBlend) {
            gl.enable(gl.BLEND);
            gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          } else gl.disable(gl.BLEND);
          break;
        }
        case Op.SetBindGroup:
          groups[u32[p]!] = this.#get(this.#bindGroups, u32[p + 1]!, 'bind group');
          bindingsDirty = true;
          break;
        case Op.SetVertexBuffer:
          vertexBuffers[u32[p]!] = { buffer: this.#get(this.#buffers, u32[p + 1]!, 'buffer'), offset: u32[p + 2]! };
          vertexDirty = true;
          break;
        case Op.SetIndexBuffer:
          indexBuffer = this.#get(this.#buffers, u32[p]!, 'buffer');
          indexType = u32[p + 1]! === IndexFormat.Uint32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
          indexOffset = u32[p + 2]!;
          break;
        case Op.Draw: {
          const program = prepare();
          if (!program) break;
          drawUniforms(gl, program, 0, u32[p + 3]!);
          gl.drawArraysInstanced(mode(pipeline!.topology), u32[p + 2]!, u32[p]!, u32[p + 1]!);
          break;
        }
        case Op.DrawIndexed: {
          const program = prepare();
          if (!program) break;
          if (!indexBuffer) throw new Error('VRM.js: DrawIndexed without an index buffer');
          this.#bindIndex(indexBuffer);
          drawUniforms(gl, program, u32[p + 3]! | 0, u32[p + 4]!);
          const bytes = indexType === gl.UNSIGNED_INT ? 4 : 2;
          gl.drawElementsInstanced(mode(pipeline!.topology), u32[p]!, indexType, indexOffset + u32[p + 2]! * bytes, u32[p + 1]!);
          break;
        }
        case Op.Destroy:
          this.#destroy(u32[p]!, u32[p + 1]!);
          break;
        default:
          throw new Error(`VRM.js: unknown opcode ${op} at word ${i}`);
      }
      i += total;
    }
    if (pass !== 'none') throw new Error('VRM.js: command stream ended inside a pass');
  }

  compiled(): Promise<void> {
    const gl = this.gl;
    // The extension only reports progress; without it, programs finish on first use.
    const extension = gl.getExtension('KHR_parallel_shader_compile');
    if (!extension) return Promise.resolve();
    const deadline = performance.now() + 30_000;
    return new Promise((resolve) => {
      const poll = (): void => {
        if (!gl.isContextLost() && performance.now() < deadline) {
          for (const program of this.#programs.values()) {
            if (program?.pending && !gl.getProgramParameter(program.gl, extension.COMPLETION_STATUS_KHR)) {
              setTimeout(poll, 4);
              return;
            }
          }
        }
        resolve();
      };
      poll();
    });
  }

  readPixels(x: number, y: number, width: number, height: number): Promise<Uint8Array> {
    const gl = this.gl;
    const out = new Uint8Array(width * height * 4);
    const canvas = this.#canvas;
    const x0 = Math.max(0, x), y0 = Math.max(0, y);
    const x1 = Math.min(canvas.width, x + width), y1 = Math.min(canvas.height, y + height);
    if (x1 > x0 && y1 > y0) {
      const w = x1 - x0, h = y1 - y0;
      const data = new Uint8Array(w * h * 4);
      // The canvas's own buffer: bottom row first.
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.readPixels(x0, canvas.height - y1, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
      for (let row = 0; row < h; row++) {
        out.set(data.subarray((h - 1 - row) * w * 4, (h - row) * w * 4), ((y0 - y + row) * width + (x0 - x)) * 4);
      }
    }
    return Promise.resolve(out);
  }

  finish(): Promise<void> {
    this.gl.finish();
    return Promise.resolve();
  }

  destroy(): void {
    const gl = this.gl;
    for (const b of this.#buffers.values()) {
      this.#deleteVertexArrays(b);
      if (b.gl) gl.deleteBuffer(b.gl);
      if (b.texture) gl.deleteTexture(b.texture);
    }
    for (const t of this.#textures.values()) {
      gl.deleteTexture(t.gl);
      if (t.framebuffer) gl.deleteFramebuffer(t.framebuffer);
    }
    for (const s of this.#samplers.values()) gl.deleteSampler(s);
    for (const pr of this.#programs.values()) if (pr) this.#deleteProgram(pr);
    for (const image of this.#images.values()) if (image instanceof ImageBitmap) image.close();
    if (this.#frame) {
      gl.deleteFramebuffer(this.#frame.framebuffer);
      gl.deleteRenderbuffer(this.#frame.color);
      gl.deleteRenderbuffer(this.#frame.depth);
      this.#frame = null;
    }
    gl.deleteFramebuffer(this.#copyFramebuffer);
    gl.deleteVertexArray(this.#defaultVertexArray.gl);
    this.#buffers.clear();
    this.#textures.clear();
    this.#samplers.clear();
    this.#programs.clear();
    this.#pipelines.clear();
    this.#bindGroups.clear();
    this.#shaders.clear();
    this.#images.clear();
  }

  // ---- Vertex arrays ------------------------------------------------------

  #useVertexArray(array: VertexArray): void {
    if (this.#vertexArray === array) return;
    this.#vertexArray = array;
    this.gl.bindVertexArray(array.gl);
  }

  /** The index buffer binding belongs to the current vertex array. */
  #bindIndex(buffer: Buffer): void {
    if (this.#vertexArray.index === buffer) return;
    this.#vertexArray.index = buffer;
    this.gl.bindBuffer(this.gl.ELEMENT_ARRAY_BUFFER, glBuffer(buffer));
  }

  /** Binds a GL buffer for writing and returns the target it is bound to. */
  #bindForUpload(buffer: Buffer): number {
    const gl = this.gl;
    if (buffer.index) {
      this.#bindIndex(buffer);
      return gl.ELEMENT_ARRAY_BUFFER;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer.gl);
    return gl.ARRAY_BUFFER;
  }

  #deleteVertexArrays(buffer: Buffer): void {
    if (this.#vertexArray.index === buffer) this.#vertexArray.index = null;  // GL unbinds a deleted buffer here
    if (!buffer.vertexArrays) return;
    for (const array of buffer.vertexArrays.values()) {
      if (this.#vertexArray === array) this.#useVertexArray(this.#defaultVertexArray);
      this.gl.deleteVertexArray(array.gl);
    }
    buffer.vertexArrays = null;
  }

  // ---- Storage mirrors ----------------------------------------------------

  /** Brings the buffer's mirror texture up to date and returns it. */
  #syncStorage(buffer: Buffer): WebGLTexture {
    const gl = this.gl;
    if (!buffer.texture) {
      if (buffer.rows === 0 || buffer.rows > this.#maxTextureSize) {
        throw new Error(`VRM.js: a ${buffer.size}-byte buffer cannot be read by shaders on this WebGL2 device`);
      }
      buffer.texture = gl.createTexture()!;
      this.#bindScratch(gl.TEXTURE_2D, buffer.texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, STORAGE_ROW_TEXELS, buffer.rows);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      buffer.dirtyLo = 0;
      buffer.dirtyHi = buffer.size;
    }
    if (buffer.dirtyHi <= buffer.dirtyLo) return buffer.texture;
    this.#bindScratch(gl.TEXTURE_2D, buffer.texture);
    const row0 = Math.floor(buffer.dirtyLo / ROW_BYTES);
    const row1 = Math.ceil(buffer.dirtyHi / ROW_BYTES);
    if (buffer.data) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row0, STORAGE_ROW_TEXELS, row1 - row0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, buffer.data, row0 * (ROW_BYTES / 4));
    } else {
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer.gl);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row0, STORAGE_ROW_TEXELS, row1 - row0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, row0 * ROW_BYTES);
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    }
    buffer.dirtyLo = buffer.size;
    buffer.dirtyHi = 0;
    return buffer.texture;
  }

  // Texture units are tracked, so that draws rebind only what changed. The
  // last unit is kept for uploads and other work on a texture.
  #bindUnit(unit: number, target: number, texture: WebGLTexture, sampler: WebGLSampler | null): void {
    const gl = this.gl;
    if (this.#unitTextures[unit] !== texture) {
      this.#unitTextures[unit] = texture;
      if (this.#activeUnit !== unit) gl.activeTexture(gl.TEXTURE0 + (this.#activeUnit = unit));
      gl.bindTexture(target, texture);
    }
    if (this.#unitSamplers[unit] !== sampler) {
      this.#unitSamplers[unit] = sampler;
      gl.bindSampler(unit, sampler);
    }
  }

  // Each sampler uniform name keeps one texture unit in every program, so
  // switching programs rebinds only the textures that really differ.
  #unitFor(key: string): number {
    let unit = this.#units.get(key);
    if (unit === undefined) {
      unit = this.#units.size;
      if (unit >= this.#scratchUnit) throw new Error('VRM.js: out of texture units');
      this.#units.set(key, unit);
    }
    return unit;
  }

  #bindScratch(target: number, texture: WebGLTexture): void {
    const gl = this.gl;
    if (this.#activeUnit !== this.#scratchUnit) gl.activeTexture(gl.TEXTURE0 + (this.#activeUnit = this.#scratchUnit));
    gl.bindTexture(target, texture);
  }

  // ---- Programs -----------------------------------------------------------

  #program(shader: number, flags: number, variant: number): Program | null {
    const feedback = (flags & PipelineFlags.Feedback) !== 0;
    const shadow = (flags & PipelineFlags.ShadowCaster) !== 0;
    const vertex = (shadow ? 'vsShadow' : 'vs') + (flags & PipelineFlags.VertexInput ? 'Input' : '');
    const fragment = feedback ? null : shadow ? (flags & PipelineFlags.ShadowAlphaTest ? 'fsShadow' : null) : 'fs';
    const key = `${shader}/${vertex}/${fragment}/${variant}/${feedback}`;
    const cached = this.#programs.get(key);
    if (cached !== undefined) return cached;
    if (this.#badShaders.has(shader)) return null;
    const program = this.#build(this.#get(this.#shaders, shader, 'shader'), vertex, fragment, variant, feedback);
    this.#programs.set(key, program);
    return program;
  }

  // Line numbers are relative to the user's hooks (after the //#user marker).
  #reportShaderError(source: string, error: WgslError): void {
    const userLine = source.split('\n').indexOf('//#user') + 1;
    const where = userLine > 0 && error.line > userLine ? `hook line ${error.line - userLine}` : `line ${error.line}`;
    console.error(`VRM.js: shader error at ${where}: ${error.message.replace(/ \(WGSL line \d+\)$/, '')}`);
  }

  #build(source: string, vertex: string, fragment: string | null, variant: number, feedback: boolean): Program | null {
    const gl = this.gl;
    let glsl: GlslProgram;
    try {
      glsl = translateWgsl(source, { vertex, fragment, constants: variant ? { VARIANT: variant } : undefined, feedback });
    } catch (error) {
      if (!(error instanceof WgslError)) throw error;
      this.#reportShaderError(source, error);
      return null;
    }
    const compile = (type: number, code: string): WebGLShader => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, code);
      gl.compileShader(s);
      return s;
    };
    const vs = compile(gl.VERTEX_SHADER, glsl.vertex);
    const fs = compile(gl.FRAGMENT_SHADER, glsl.fragment);
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    if (feedback) gl.transformFeedbackVaryings(program, glsl.feedbackVaryings, gl.INTERLEAVED_ATTRIBS);
    gl.linkProgram(program);
    // Asking whether it linked would wait for the compiler: #link does, on first use.
    return {
      gl: program,
      blocks: [],
      storage: [],
      textures: [],
      baseVertex: null,
      firstInstance: null,
      baseVertexValue: 0,
      firstInstanceValue: 0,
      pending: { vertex: vs, fragment: fs, glsl },
      failed: false,
    };
  }

  /** Finishes a program on its first use: waits for the link and looks up its bindings. False: it failed. */
  #link(result: Program): boolean {
    const pending = result.pending;
    if (!pending) return !result.failed;
    result.pending = null;
    const gl = this.gl;
    const program = result.gl;
    const { vertex: vs, fragment: fs, glsl } = pending;
    const ok = gl.getProgramParameter(program, gl.LINK_STATUS) as boolean;
    if (!ok) {
      const log = [gl.getShaderInfoLog(vs), gl.getShaderInfoLog(fs), gl.getProgramInfoLog(program)].filter(Boolean).join('\n');
      console.error(`VRM.js: shader error (translated GLSL): ${log}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!ok) {
      result.failed = true;
      return false;
    }
    gl.useProgram(program);
    result.baseVertex = gl.getUniformLocation(program, 'wg_baseVertex');
    result.firstInstance = gl.getUniformLocation(program, 'wg_firstInstance');
    glsl.uniformBlocks.forEach((b, point) => {
      const index = gl.getUniformBlockIndex(program, b.name);
      if (index === gl.INVALID_INDEX) return;  // optimized out
      gl.uniformBlockBinding(program, index, point);
      result.blocks.push({ group: b.group, binding: b.binding, point });
    });
    for (const s of glsl.storageBuffers) {
      const location = gl.getUniformLocation(program, s.name);
      if (!location) continue;
      const unit = this.#unitFor(s.name);
      gl.uniform1i(location, unit);
      result.storage.push({ group: s.group, binding: s.binding, unit });
    }
    for (const t of glsl.textures) {
      const location = gl.getUniformLocation(program, t.name);
      if (!location) continue;
      const unit = this.#unitFor(t.name);
      gl.uniform1i(location, unit);
      result.textures.push({ group: t.group, binding: t.binding, unit, sampler: t.sampler });
    }
    return true;
  }

  #deleteProgram(program: Program): void {
    const gl = this.gl;
    if (program.pending) {
      gl.deleteShader(program.pending.vertex);
      gl.deleteShader(program.pending.fragment);
      program.pending = null;
    }
    gl.deleteProgram(program.gl);
  }

  // ---- Textures and targets -----------------------------------------------

  #format(code: number): number {
    const gl = this.gl;
    if (code === TextureFormat.Rgba8Unorm) return gl.RGBA8;
    if (code === TextureFormat.Rgba8UnormSrgb) return gl.SRGB8_ALPHA8;
    throw new Error(`VRM.js: unknown texture format ${code} in command stream`);
  }

  #wrap(code: number): number {
    const gl = this.gl;
    if (code === AddressMode.Repeat) return gl.REPEAT;
    if (code === AddressMode.ClampToEdge) return gl.CLAMP_TO_EDGE;
    if (code === AddressMode.MirrorRepeat) return gl.MIRRORED_REPEAT;
    throw new Error(`VRM.js: unknown address mode ${code} in command stream`);
  }

  #createTexture(memory: ArrayBuffer, id: number, slot: number, dataPtr: number, width: number, height: number, formatCode: number, flags: number): void {
    const gl = this.gl;
    const texture = gl.createTexture()!;
    this.#bindScratch(gl.TEXTURE_2D, texture);
    if (formatCode === TextureFormat.Depth32Float) {
      // A render target (shadow map): no contents to upload.
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT32F, width, height);
      this.#textures.set(id, { gl: texture, target: gl.TEXTURE_2D, width, height, levels: 1, depth: true, framebuffer: null });
      return;
    }
    if (formatCode === TextureFormat.Surface) {
      // A colour render target (post-processing).
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
      this.#textures.set(id, { gl: texture, target: gl.TEXTURE_2D, width, height, levels: 1, depth: false, framebuffer: null });
      return;
    }
    if (formatCode === TextureFormat.Rgba16Float) {
      // An environment map: the host's pixels, every mip level as it is.
      const image = this.#images.get(slot);
      if (!image || image instanceof ImageBitmap) throw new Error(`VRM.js: command stream references image slot ${slot}, which holds no float image`);
      this.#images.delete(slot);
      gl.texStorage2D(gl.TEXTURE_2D, image.levels.length, gl.RGBA16F, width, height);
      image.levels.forEach((level, mip) => {
        gl.texSubImage2D(gl.TEXTURE_2D, mip, 0, 0, Math.max(1, width >> mip), Math.max(1, height >> mip), gl.RGBA, gl.HALF_FLOAT, level);
      });
      this.#textures.set(id, { gl: texture, target: gl.TEXTURE_2D, width, height, levels: image.levels.length, depth: false, framebuffer: null });
      return;
    }
    const mips = (flags & TextureFlags.GenerateMips) !== 0 && Math.max(width, height) > 1;
    const levels = mips ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;
    gl.texStorage2D(gl.TEXTURE_2D, levels, this.#format(formatCode), width, height);
    if (slot !== 0) {
      const image = this.#images.get(slot);
      if (!(image instanceof ImageBitmap)) throw new Error(`VRM.js: command stream references unknown image slot ${slot}`);
      this.#images.delete(slot);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
      image.close();
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(memory, dataPtr, width * height * 4));
    }
    if (mips) gl.generateMipmap(gl.TEXTURE_2D);
    this.#textures.set(id, { gl: texture, target: gl.TEXTURE_2D, width, height, levels, depth: false, framebuffer: null });
  }

  #colorTarget(texture: Texture): WebGLFramebuffer {
    const gl = this.gl;
    if (texture.depth) throw new Error('VRM.js: render target is not a colour texture');
    if (!texture.framebuffer) {
      texture.framebuffer = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, texture.framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture.gl, 0);
    }
    return texture.framebuffer;
  }

  #depthTarget(texture: Texture): WebGLFramebuffer {
    const gl = this.gl;
    if (!texture.depth) throw new Error('VRM.js: render target is not a depth texture');
    if (!texture.framebuffer) {
      texture.framebuffer = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, texture.framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, texture.gl, 0);
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
    }
    return texture.framebuffer;
  }

  #frameTarget(): FrameTarget {
    const gl = this.gl;
    const { width, height } = this.#canvas;
    let frame = this.#frame;
    if (!frame) {
      frame = this.#frame = {
        framebuffer: gl.createFramebuffer()!,
        color: gl.createRenderbuffer()!,
        depth: gl.createRenderbuffer()!,
        width: 0,
        height: 0,
        resolve: this.#samples > 1 ? { framebuffer: gl.createFramebuffer()!, color: gl.createRenderbuffer()! } : null,
      };
    }
    if (frame.width !== width || frame.height !== height) {
      frame.width = width;
      frame.height = height;
      const samples = frame.resolve ? this.#samples : 0;
      gl.bindRenderbuffer(gl.RENDERBUFFER, frame.color);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, width, height);
      gl.bindRenderbuffer(gl.RENDERBUFFER, frame.depth);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, width, height);
      if (frame.resolve) {
        gl.bindRenderbuffer(gl.RENDERBUFFER, frame.resolve.color);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, width, height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, frame.resolve.framebuffer);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, frame.resolve.color);
      }
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, frame.framebuffer);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, frame.color);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, frame.depth);
    }
    return frame;
  }

  /** Copies the frame to the canvas, flipped back upright. */
  #present(): void {
    const gl = this.gl;
    const frame = this.#frame!;
    gl.colorMask(true, true, true, true);
    let source = frame.framebuffer;
    if (frame.resolve) {
      // A multisampled frame resolves one to one first (it cannot be flipped in the same copy).
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, frame.framebuffer);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, frame.resolve.framebuffer);
      gl.blitFramebuffer(0, 0, frame.width, frame.height, 0, 0, frame.width, frame.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      source = frame.resolve.framebuffer;
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, frame.width, frame.height, 0, frame.height, frame.width, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  #destroy(kind: number, id: number): void {
    const gl = this.gl;
    switch (kind) {
      case ResourceKind.Buffer: {
        const buffer = this.#buffers.get(id);
        if (buffer) {
          this.#deleteVertexArrays(buffer);
          if (buffer.gl) gl.deleteBuffer(buffer.gl);
          if (buffer.texture) gl.deleteTexture(buffer.texture);
        }
        this.#buffers.delete(id);
        break;
      }
      case ResourceKind.Texture: {
        const texture = this.#textures.get(id);
        if (texture) {
          gl.deleteTexture(texture.gl);
          if (texture.framebuffer) gl.deleteFramebuffer(texture.framebuffer);
        }
        this.#textures.delete(id);
        break;
      }
      case ResourceKind.Shader: {
        this.#shaders.delete(id);
        this.#badShaders.delete(id);
        for (const [key, program] of this.#programs) {
          if (!key.startsWith(`${id}/`)) continue;
          if (program) this.#deleteProgram(program);
          this.#programs.delete(key);
        }
        break;
      }
      case ResourceKind.Pipeline:
        this.#pipelines.delete(id);
        break;
      case ResourceKind.BindGroup:
        this.#bindGroups.delete(id);
        break;
      case ResourceKind.Sampler: {
        const sampler = this.#samplers.get(id);
        if (sampler) gl.deleteSampler(sampler);
        this.#samplers.delete(id);
        break;
      }
      case ResourceKind.ComputePipeline:
      case ResourceKind.BindGroupLayout:
      case ResourceKind.PipelineLayout:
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
}

function drawUniforms(gl: WebGL2RenderingContext, program: Program, baseVertex: number, firstInstance: number): void {
  if (program.baseVertex && program.baseVertexValue !== baseVertex) {
    gl.uniform1i(program.baseVertex, (program.baseVertexValue = baseVertex));
  }
  if (program.firstInstance && program.firstInstanceValue !== firstInstance) {
    gl.uniform1i(program.firstInstance, (program.firstInstanceValue = firstInstance));
  }
}

function attributePointer(gl: WebGL2RenderingContext, location: number, format: number, stride: number, offset: number): void {
  switch (format) {
    case VertexFormat.Float32x2:
      gl.vertexAttribPointer(location, 2, gl.FLOAT, false, stride, offset);
      break;
    case VertexFormat.Float32x3:
      gl.vertexAttribPointer(location, 3, gl.FLOAT, false, stride, offset);
      break;
    case VertexFormat.Float32x4:
      gl.vertexAttribPointer(location, 4, gl.FLOAT, false, stride, offset);
      break;
    case VertexFormat.Unorm8x4:
      gl.vertexAttribPointer(location, 4, gl.UNSIGNED_BYTE, true, stride, offset);
      break;
    case VertexFormat.Uint16x4:
      gl.vertexAttribIPointer(location, 4, gl.UNSIGNED_SHORT, stride, offset);
      break;
    case VertexFormat.Unorm16x4:
      gl.vertexAttribPointer(location, 4, gl.UNSIGNED_SHORT, true, stride, offset);
      break;
    case VertexFormat.Uint32:
      gl.vertexAttribIPointer(location, 1, gl.UNSIGNED_INT, stride, offset);
      break;
    default:
      throw new Error(`VRM.js: unknown vertex format ${format} in command stream`);
  }
}

function bytes(data: Uint32Array): Uint8Array {
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function glBuffer(buffer: Buffer): WebGLBuffer {
  if (!buffer.gl) throw new Error('VRM.js: a storage-only buffer is used as a vertex, index, uniform or feedback buffer');
  return buffer.gl;
}

function touch(buffer: Buffer, offset: number, size: number): void {
  buffer.dirtyLo = Math.min(buffer.dirtyLo, offset);
  buffer.dirtyHi = Math.max(buffer.dirtyHi, offset + size);
}
