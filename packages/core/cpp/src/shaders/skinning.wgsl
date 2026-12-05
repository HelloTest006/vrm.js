// Per-frame vertex processing for every avatar in the world.
//
//  morph: applies the active morph targets. Each invocation handles one
//         sparse entry of one active target and adds weight x delta into a
//         per-vertex accumulator. Deltas are added as fixed-point integers
//         with atomics, so any number of targets can touch the same vertex
//         in a single dispatch without racing.
//  skin:  for every vertex, adds the morph accumulator (if the vertex has
//         one) to the rest position and normal, applies the 4-joint linear
//         blend skin, and writes the result to the buffer the render pass
//         reads as its vertex input.

struct Params {
  vertexCount: u32,
  entryTotal: u32,
  activeCount: u32,
  _pad: u32,
};

struct ActiveTarget {
  entryStart: u32,
  entryCount: u32,
  prefix: u32,   // first global entry index of this target in this dispatch
  weight: f32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> palette: array<mat4x4f>;
// 14 words per vertex: position xyz, normal xyz, 4 joint indices,
// 4 unorm16 weights packed in 2 words, morph slot, padding.
@group(0) @binding(2) var<storage, read> source: array<u32>;
@group(0) @binding(3) var<storage, read_write> accum: array<atomic<i32>>;
// 6 floats per vertex: position xyz, normal xyz.
@group(0) @binding(4) var<storage, read_write> skinned: array<f32>;
// 7 words per entry: morph slot (u32), position delta xyz, normal delta xyz.
@group(0) @binding(5) var<storage, read> entries: array<u32>;
@group(0) @binding(6) var<storage, read> activeTargets: array<ActiveTarget>;

const SOURCE_STRIDE: u32 = 14u;
const NO_MORPH: u32 = 0xffffffffu;
const MORPH_SCALE: f32 = 1048576.0;  // 2^20: ~1 micrometre resolution
// Invocations per row of a 2D dispatch (65535 workgroups of 64).
const ROW: u32 = 4194240u;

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
  let slot = entries[e] * 6u;
  for (var c = 0u; c < 6u; c++) {
    let delta = bitcast<f32>(entries[e + 1u + c]) * morphTarget.weight;
    atomicAdd(&accum[slot + c], i32(round(delta * MORPH_SCALE)));
  }
}

fn readVec3(base: u32) -> vec3f {
  return vec3f(bitcast<f32>(source[base]), bitcast<f32>(source[base + 1u]), bitcast<f32>(source[base + 2u]));
}

fn readAccum(base: u32) -> vec3f {
  return vec3f(
    f32(atomicLoad(&accum[base])),
    f32(atomicLoad(&accum[base + 1u])),
    f32(atomicLoad(&accum[base + 2u])),
  ) / MORPH_SCALE;
}

@compute @workgroup_size(64)
fn skin(@builtin(global_invocation_id) id: vec3u) {
  let v = id.x + id.y * ROW;
  if (v >= params.vertexCount) {
    return;
  }
  let s = v * SOURCE_STRIDE;
  var position = readVec3(s);
  var normal = readVec3(s + 3u);
  let slot = source[s + 12u];
  if (slot != NO_MORPH) {
    position += readAccum(slot * 6u);
    normal += readAccum(slot * 6u + 3u);
  }

  let joints = vec4u(source[s + 6u], source[s + 7u], source[s + 8u], source[s + 9u]);
  let w01 = unpack2x16unorm(source[s + 10u]);
  let w23 = unpack2x16unorm(source[s + 11u]);
  let m = palette[joints.x] * w01.x + palette[joints.y] * w01.y + palette[joints.z] * w23.x + palette[joints.w] * w23.y;

  let p = m * vec4f(position, 1.0);
  var n = (m * vec4f(normal, 0.0)).xyz;
  let len = length(n);
  n = select(vec3f(0.0, 1.0, 0.0), n / len, len > 1e-12);

  let o = v * 6u;
  skinned[o] = p.x;
  skinned[o + 1u] = p.y;
  skinned[o + 2u] = p.z;
  skinned[o + 3u] = n.x;
  skinned[o + 4u] = n.y;
  skinned[o + 5u] = n.z;
}
