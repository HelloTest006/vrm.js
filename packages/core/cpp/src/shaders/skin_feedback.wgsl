// Skinning for worlds without compute shaders (WebGL2): the same work as the
// skin kernel in skinning.wgsl, done by a vertex shader whose outputs are
// captured with transform feedback (see BeginFeedbackPass in the protocol).
//
// Each draw covers one primitive instance: its source vertices are the
// vertex attributes (the draw's first vertex is the instance's first source
// vertex), `instance_index` picks its chunk record, and the
// captured outputs land in the instance's range of the skinned buffer, in
// the layout material.wgsl reads (two vec4 per vertex, as raw bits).
//
// The joint palette and the morph sums are computed on the CPU here: the
// palette arrives as three rows per joint, the morph accumulator as six
// floats per vertex (position delta, normal delta).

struct Chunk {
  source: u32,
  output: u32,
  count: u32,
  paletteBase: u32,
  accumBase: u32,
  material: u32,
  morphSlot: u32,
};

@group(0) @binding(0) var<storage, read> palette: array<vec4f>;
@group(0) @binding(1) var<storage, read> accum: array<f32>;
@group(0) @binding(2) var<storage, read> chunks: array<Chunk>;
@group(0) @binding(3) var<storage, read> morphed: array<u32>;

const NO_MORPH: u32 = 0xffffffffu;

struct SourceVertex {
  @location(0) row0: vec4f,     // position, u
  @location(1) row1: vec4f,     // normal, v
  @location(2) joints: vec4u,   // skin-local joint indices
  @location(3) weights: vec4f,
};

struct Skinned {
  @builtin(position) position: vec4f,  // unused (nothing is rasterized)
  @location(0) @interpolate(flat) a: vec4u,  // position, normal octahedral x
  @location(1) @interpolate(flat) b: vec4u,  // normal octahedral y, uv, material
};

fn octEncode(n: vec3f) -> vec2f {
  let p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  if (n.z >= 0.0) {
    return p;
  }
  return (1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
}

@vertex
fn vs(v: SourceVertex, @builtin(vertex_index) index: u32, @builtin(instance_index) c: u32) -> Skinned {
  let chunk = chunks[c];
  let lane = index - chunk.source;
  var position = v.row0.xyz;
  var normal = v.row1.xyz;
  if (chunk.accumBase != NO_MORPH && morphed[chunk.morphSlot] != 0u) {
    let slot = (chunk.accumBase + lane) * 6u;
    position += vec3f(accum[slot], accum[slot + 1u], accum[slot + 2u]);
    normal += vec3f(accum[slot + 3u], accum[slot + 4u], accum[slot + 5u]);
  }

  let j = (v.joints + chunk.paletteBase) * 3u;
  let w = v.weights;
  let r0 = palette[j.x] * w.x + palette[j.y] * w.y + palette[j.z] * w.z + palette[j.w] * w.w;
  let r1 = palette[j.x + 1u] * w.x + palette[j.y + 1u] * w.y + palette[j.z + 1u] * w.z + palette[j.w + 1u] * w.w;
  let r2 = palette[j.x + 2u] * w.x + palette[j.y + 2u] * w.y + palette[j.z + 2u] * w.z + palette[j.w + 2u] * w.w;

  let h = vec4f(position, 1.0);
  let p = vec3f(dot(r0, h), dot(r1, h), dot(r2, h));
  var n = vec3f(dot(r0.xyz, normal), dot(r1.xyz, normal), dot(r2.xyz, normal));
  let len = length(n);
  n = select(vec3f(0.0, 1.0, 0.0), n / len, len > 1e-12);
  let e = octEncode(n);

  var out: Skinned;
  out.position = vec4f(0.0, 0.0, 0.0, 1.0);
  out.a = bitcast<vec4u>(vec4f(p, e.x));
  out.b = vec4u(bitcast<u32>(e.y), bitcast<u32>(v.row0.w), bitcast<u32>(v.row1.w), chunk.material);
  return out;
}
