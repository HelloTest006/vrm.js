// Per-frame vertex processing for every avatar in the world.
//
// Geometry is shared: avatars loaded from the same model read the same
// source vertices and morph entries, and each writes its own output range.
//
//  morph: applies the active morph targets. Each invocation handles one
//         sparse entry of one active target and adds weight x delta into the
//         avatar's per-vertex accumulator. Deltas are added as fixed-point
//         integers with atomics, so any number of targets can touch the same
//         vertex in a single dispatch without racing.
//  skin:  one workgroup per chunk of up to 64 vertices of one primitive
//         instance. Adds the morph accumulator (if the instance has one) to
//         the rest position and normal, applies the 4-joint linear blend skin
//         with the instance's joint palette, and writes position, normal,
//         UV and material to the buffer the render pass reads. The material
//         travels with the vertex so that one draw can cover primitives with
//         different materials (merged draws).

struct Params {
  chunkCount: u32,
  entryTotal: u32,
  activeCount: u32,
  _pad: u32,
};

struct ActiveTarget {
  entryStart: u32,
  entryCount: u32,
  prefix: u32,     // first global entry index of this target in this dispatch
  weight: f32,
  accumBase: u32,  // the instance's first accumulator slot
};

struct Chunk {
  source: u32,       // first source vertex
  output: u32,       // first output vertex
  count: u32,        // 1..64
  paletteBase: u32,  // palette index of the instance's joint 0
  accumBase: u32,    // first accumulator slot, or NO_MORPH
  material: u32,
  morphSlot: u32,    // into `morphed`
};

@group(0) @binding(0) var<uniform> params: Params;
// Joint matrices as their top three rows (affine), 3 per joint.
@group(0) @binding(1) var<storage, read> palette: array<vec4f>;
// 3 rows per vertex: (position xyz, u), (normal xyz, v), (4 skin-local
// joint indices as u16 pairs, 4 unorm16 weights in 2 words).
@group(0) @binding(2) var<storage, read> source: array<vec4u>;
@group(0) @binding(3) var<storage, read_write> accum: array<atomic<i32>>;
// 2 rows per vertex: (position xyz, normal octahedral x), (normal
// octahedral y, uv, material index).
@group(0) @binding(4) var<storage, read_write> skinned: array<vec4f>;
// 7 words per entry: vertex index within the primitive, position delta xyz,
// normal delta xyz.
@group(0) @binding(5) var<storage, read> entries: array<u32>;
@group(0) @binding(6) var<storage, read> activeTargets: array<ActiveTarget>;
@group(0) @binding(7) var<storage, read> chunks: array<Chunk>;
// Per morphing instance: 1 when a target is active this frame. Otherwise its
// accumulator is zero and the skin kernel skips the atomic reads.
@group(0) @binding(8) var<storage, read> morphed: array<u32>;

const NO_MORPH: u32 = 0xffffffffu;
const MORPH_SCALE: f32 = 1048576.0;  // 2^20: ~1 micrometre resolution
// Invocations per row of the morph kernel's 2D dispatch (65535 workgroups of 64).
const ROW: u32 = 4194240u;
// Workgroups per row of the skin kernel's 2D dispatch.
const CHUNK_ROW: u32 = 65535u;

@compute @workgroup_size(64)
fn morph(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x + id.y * ROW;
  if (i >= params.entryTotal) {
    return;
  }
  // Find the active target this entry belongs to: the last one whose
  // prefix is <= i.
  var lo = 0u;
  var hi = params.activeCount - 1u;
  while (lo < hi) {
    let mid = (lo + hi + 1u) / 2u;
    if (activeTargets[mid].prefix <= i) {
      lo = mid;
    } else {
      hi = mid - 1u;
    }
  }
  let morphTarget = activeTargets[lo];
  let e = (morphTarget.entryStart + (i - morphTarget.prefix)) * 7u;
  let slot = (morphTarget.accumBase + entries[e]) * 6u;
  for (var c = 0u; c < 6u; c++) {
    let delta = bitcast<f32>(entries[e + 1u + c]) * morphTarget.weight;
    atomicAdd(&accum[slot + c], i32(round(delta * MORPH_SCALE)));
  }
}

fn readAccum(base: u32) -> vec3f {
  return vec3f(
    f32(atomicLoad(&accum[base])),
    f32(atomicLoad(&accum[base + 1u])),
    f32(atomicLoad(&accum[base + 2u])),
  ) / MORPH_SCALE;
}

// Unit vector to the octahedron's unfolded square [-1, 1]^2. Kept in f32,
// so the round trip is exact to ~1e-7 (material.wgsl decodes).
fn octEncode(n: vec3f) -> vec2f {
  let p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  if (n.z >= 0.0) {
    return p;
  }
  return (1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
}

@compute @workgroup_size(64)
fn skin(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let c = group.x + group.y * CHUNK_ROW;
  if (c >= params.chunkCount) {
    return;
  }
  let chunk = chunks[c];
  if (lane >= chunk.count) {
    return;
  }
  let s = (chunk.source + lane) * 3u;
  let row0 = bitcast<vec4f>(source[s]);
  let row1 = bitcast<vec4f>(source[s + 1u]);
  let skinData = source[s + 2u];
  var position = row0.xyz;
  var normal = row1.xyz;
  if (chunk.accumBase != NO_MORPH && morphed[chunk.morphSlot] != 0u) {
    let slot = (chunk.accumBase + lane) * 6u;
    position += readAccum(slot);
    normal += readAccum(slot + 3u);
  }

  let j01 = skinData.x;
  let j23 = skinData.y;
  let joints = vec4u(j01 & 0xffffu, j01 >> 16u, j23 & 0xffffu, j23 >> 16u) + chunk.paletteBase;
  let w01 = unpack2x16unorm(skinData.z);
  let w23 = unpack2x16unorm(skinData.w);
  let j = joints * 3u;
  let r0 = palette[j.x] * w01.x + palette[j.y] * w01.y + palette[j.z] * w23.x + palette[j.w] * w23.y;
  let r1 = palette[j.x + 1u] * w01.x + palette[j.y + 1u] * w01.y + palette[j.z + 1u] * w23.x + palette[j.w + 1u] * w23.y;
  let r2 = palette[j.x + 2u] * w01.x + palette[j.y + 2u] * w01.y + palette[j.z + 2u] * w23.x + palette[j.w + 2u] * w23.y;

  let h = vec4f(position, 1.0);
  let p = vec3f(dot(r0, h), dot(r1, h), dot(r2, h));
  var n = vec3f(dot(r0.xyz, normal), dot(r1.xyz, normal), dot(r2.xyz, normal));
  let len = length(n);
  n = select(vec3f(0.0, 1.0, 0.0), n / len, len > 1e-12);

  // Two 16-byte stores per vertex.
  let o = (chunk.output + lane) * 2u;
  let e = octEncode(n);
  skinned[o] = vec4f(p, e.x);
  skinned[o + 1u] = vec4f(e.y, row0.w, row1.w, bitcast<f32>(chunk.material));
}
