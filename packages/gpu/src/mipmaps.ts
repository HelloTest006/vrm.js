// Generates a texture's mip chain on the GPU by repeatedly downsampling each
// level into the next with a linear filter.

const SHADER = /* wgsl */ `
struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  // One triangle that covers the whole target.
  let p = array(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0))[index];
  var out: VertexOut;
  out.position = vec4f(p, 0.0, 1.0);
  out.uv = p * vec2f(0.5, -0.5) + vec2f(0.5);
  return out;
}

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var sourceSampler: sampler;

@fragment
fn fs(in: VertexOut) -> @location(0) vec4f {
  return textureSampleLevel(source, sourceSampler, in.uv, 0.0);
}
`;

export function mipLevelCount(width: number, height: number): number {
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

export class MipGenerator {
  readonly #device: GPUDevice;
  readonly #module: GPUShaderModule;
  readonly #sampler: GPUSampler;
  readonly #pipelines = new Map<GPUTextureFormat, GPURenderPipeline>();

  constructor(device: GPUDevice) {
    this.#device = device;
    this.#module = device.createShaderModule({ code: SHADER, label: 'vrmjs mip generator' });
    this.#sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
  }

  /** Records the downsampling passes for every level after the first into `encoder`. */
  generate(encoder: GPUCommandEncoder, texture: GPUTexture): void {
    let pipeline = this.#pipelines.get(texture.format);
    if (!pipeline) {
      pipeline = this.#device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: this.#module, entryPoint: 'vs' },
        fragment: { module: this.#module, entryPoint: 'fs', targets: [{ format: texture.format }] },
        primitive: { topology: 'triangle-list' },
      });
      this.#pipelines.set(texture.format, pipeline);
    }
    const layout = pipeline.getBindGroupLayout(0);
    for (let level = 1; level < texture.mipLevelCount; level++) {
      const bindGroup = this.#device.createBindGroup({
        layout,
        entries: [
          { binding: 0, resource: texture.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }) },
          { binding: 1, resource: this.#sampler },
        ],
      });
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: texture.createView({ baseMipLevel: level, mipLevelCount: 1 }),
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
    }
  }
}
