// Joint palette: palette[s] = world[s] x inverseBind[s] for every palette
// slot, on the GPU, stored as its top three rows (the product is affine). The CPU uploads only the joints' world matrices; the
// inverse bind matrices stay resident. Both are affine (glTF requires it
// of inverse binds; avatar transforms must be affine too), so only their top
// three rows are stored: worlds as four packed columns (12 floats, cheap to
// write on the CPU), inverse binds as three rows. Unskinned primitives have a
// slot with an identity inverse bind.

struct Params {
  chunkCount: u32,
  entryTotal: u32,
  activeCount: u32,
  paletteCount: u32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> palette: array<vec4f>;  // 3 rows per slot
@group(0) @binding(2) var<storage, read> worlds: array<f32>;          // 4 columns x 3 per slot
@group(0) @binding(3) var<storage, read> inverseBinds: array<vec4f>;  // 3 rows per slot

// Invocations per row of a 2D dispatch (65535 workgroups of 64).
const ROW: u32 = 4194240u;

@compute @workgroup_size(64)
fn computePalette(@builtin(global_invocation_id) id: vec3u) {
  let s = id.x + id.y * ROW;
  if (s >= params.paletteCount) {
    return;
  }
  let o = s * 12u;
  let c0 = vec3f(worlds[o], worlds[o + 1u], worlds[o + 2u]);
  let c1 = vec3f(worlds[o + 3u], worlds[o + 4u], worlds[o + 5u]);
  let c2 = vec3f(worlds[o + 6u], worlds[o + 7u], worlds[o + 8u]);
  let c3 = vec3f(worlds[o + 9u], worlds[o + 10u], worlds[o + 11u]);
  let b0 = inverseBinds[s * 3u];
  let b1 = inverseBinds[s * 3u + 1u];
  let b2 = inverseBinds[s * 3u + 2u];
  // Column j of world x inverseBind: world's columns weighted by the inverse
  // bind's column j (whose implicit fourth row 0 0 0 1 adds the translation
  // to column 3 only).
  let m0 = c0 * b0.x + c1 * b1.x + c2 * b2.x;
  let m1 = c0 * b0.y + c1 * b1.y + c2 * b2.y;
  let m2 = c0 * b0.z + c1 * b1.z + c2 * b2.z;
  let m3 = c0 * b0.w + c1 * b1.w + c2 * b2.w + c3;
  palette[s * 3u] = vec4f(m0.x, m1.x, m2.x, m3.x);
  palette[s * 3u + 1u] = vec4f(m0.y, m1.y, m2.y, m3.y);
  palette[s * 3u + 2u] = vec4f(m0.z, m1.z, m2.z, m3.z);
}
