// Unlit material: base colour texture x factor, with glTF alpha modes.
// Vertices arrive already skinned and morphed (see skinning.wgsl), in world space.

struct Frame {
  viewProj: mat4x4f,
};

struct Draw {
  material: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

struct Material {
  baseColor: vec4f,
  uvRow0: vec4f,
  uvRow1: vec4f,
  alphaCutoff: f32,
  alphaMode: u32,
  _pad0: u32,
  _pad1: u32,
};

const ALPHA_OPAQUE: u32 = 0u;
const ALPHA_MASK: u32 = 1u;

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> draws: array<Draw>;
@group(0) @binding(2) var<storage, read> materials: array<Material>;

@group(1) @binding(0) var baseColorTexture: texture_2d<f32>;
@group(1) @binding(1) var baseColorSampler: sampler;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) material: u32,
};

@vertex
fn vs(
  @location(0) position: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
  @builtin(instance_index) drawIndex: u32,
) -> VertexOut {
  let materialIndex = draws[drawIndex].material;
  let material = materials[materialIndex];
  let uvh = vec3f(uv, 1.0);

  var out: VertexOut;
  out.position = frame.viewProj * vec4f(position, 1.0);
  out.uv = vec2f(dot(material.uvRow0.xyz, uvh), dot(material.uvRow1.xyz, uvh));
  out.material = materialIndex;
  return out;
}

fn linearToSrgb(c: vec3f) -> vec3f {
  let low = c * 12.92;
  let high = 1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055;
  return select(high, low, c <= vec3f(0.0031308));
}

@fragment
fn fs(in: VertexOut) -> @location(0) vec4f {
  let material = materials[in.material];
  var color = textureSample(baseColorTexture, baseColorSampler, in.uv) * material.baseColor;
  if (material.alphaMode == ALPHA_MASK) {
    if (color.a < material.alphaCutoff) {
      discard;
    }
    color.a = 1.0;
  } else if (material.alphaMode == ALPHA_OPAQUE) {
    color.a = 1.0;
  }
  return vec4f(linearToSrgb(clamp(color.rgb, vec3f(0.0), vec3f(1.0))), color.a);
}
