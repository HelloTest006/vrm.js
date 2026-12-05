// The material shader: unlit, MToon (VRMC_materials_mtoon 1.0) and a basic
// metallic-roughness model, chosen per material at run time.
//
// MToon follows three-vrm's MToonMaterial (three.js r187) term for term, so
// the same scene and lights give the same image. Vertices arrive already
// skinned and morphed, in world space (see skinning.wgsl), so lighting runs
// in world space; the one view-space term (matcap) rotates into view space.
//
// Custom shaders replace hook functions. Each hook sits between a
// "//#hook <name>" line and the next "//#end" line; when user code defines a
// function with the same name, the default is dropped and the user code is
// appended to the module. Hooks may read `frame`, `materials[s.material]`
// (including the four `user` vectors) and the helpers below.
//
// VARIANT 1 renders the MToon outline: the same vertices pushed out along
// their normals, front faces culled.

override VARIANT: u32 = 0u;

const PI: f32 = 3.141592653589793;

struct Frame {
  viewProj: mat4x4f,
  view: mat4x4f,
  cameraPosition: vec4f,  // xyz, w: time in seconds
  lightDirection: vec4f,  // xyz: unit vector towards the light, w: projection[1][1]
  lightColor: vec4f,      // rgb: colour x intensity
  ambient: vec4f,         // rgb: colour x intensity
};

struct Draw {
  material: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

struct Material {
  baseColor: vec4f,       // linear rgba
  shadeColor: vec4f,      // rgb, w: shading shift
  rimColor: vec4f,        // parametric rim rgb, w: rim lighting mix
  matcapColor: vec4f,     // rgb, w: rim fresnel power
  emissive: vec4f,        // rgb, w: emissive strength
  outlineColor: vec4f,    // rgb, w: outline lighting mix
  shading: vec4f,         // toony, rim lift, normal scale, shading shift texture scale
  misc: vec4f,            // outline width, alpha cutoff, metallic, roughness
  uvAnimation: vec4f,     // scroll x, scroll y, rotation (per second), w: GI equalization
  flags: vec4u,           // alpha mode, shading model, outline mode, FLAG_* bits
  uv: array<vec4f, 18>,   // two rows of a 2x3 UV transform per texture slot
  user: array<vec4f, 4>,  // free for custom shaders
};

const ALPHA_OPAQUE: u32 = 0u;
const ALPHA_MASK: u32 = 1u;

const SHADING_UNLIT: u32 = 0u;
const SHADING_MTOON: u32 = 1u;
const SHADING_STANDARD: u32 = 2u;

const OUTLINE_SCREEN: u32 = 2u;

// flags.w: bit n set when texture slot n is bound; then these.
const FLAG_DOUBLE_SIDED: u32 = 0x10000u;

const SLOT_BASE: u32 = 0u;
const SLOT_SHADE: u32 = 1u;
const SLOT_SHADING_SHIFT: u32 = 2u;
const SLOT_NORMAL: u32 = 3u;
const SLOT_RIM: u32 = 4u;
const SLOT_MATCAP: u32 = 5u;
const SLOT_EMISSIVE: u32 = 6u;
const SLOT_OUTLINE_WIDTH: u32 = 7u;
const SLOT_UV_MASK: u32 = 8u;

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> draws: array<Draw>;
@group(0) @binding(2) var<storage, read> materials: array<Material>;

@group(1) @binding(0) var baseTexture: texture_2d<f32>;
@group(1) @binding(1) var shadeTexture: texture_2d<f32>;
@group(1) @binding(2) var shadingShiftTexture: texture_2d<f32>;
@group(1) @binding(3) var normalTexture: texture_2d<f32>;
@group(1) @binding(4) var rimTexture: texture_2d<f32>;
@group(1) @binding(5) var matcapTexture: texture_2d<f32>;
@group(1) @binding(6) var emissiveTexture: texture_2d<f32>;
@group(1) @binding(7) var outlineWidthTexture: texture_2d<f32>;
@group(1) @binding(8) var uvMaskTexture: texture_2d<f32>;
@group(1) @binding(9) var baseSampler: sampler;
@group(1) @binding(10) var shadeSampler: sampler;
@group(1) @binding(11) var shadingShiftSampler: sampler;
@group(1) @binding(12) var normalSampler: sampler;
@group(1) @binding(13) var rimSampler: sampler;
@group(1) @binding(14) var matcapSampler: sampler;
@group(1) @binding(15) var emissiveSampler: sampler;
@group(1) @binding(16) var outlineWidthSampler: sampler;
@group(1) @binding(17) var uvMaskSampler: sampler;

// ---------------------------------------------------------------------------
// Types passed to hooks

// A vertex in world space, before projection (and before the outline offset).
struct VertexData {
  position: vec3f,
  normal: vec3f,
  uv: vec2f,
  material: u32,
};

// What the fragment stage knows about the surface point.
struct Surface {
  uv: vec2f,         // after UV animation
  position: vec3f,   // world space
  normal: vec3f,     // world space, unit, after normal mapping
  viewDir: vec3f,    // world space, unit, towards the camera
  material: u32,
  outline: bool,
};

// ---------------------------------------------------------------------------
// Helpers (usable from hooks)

fn hasTexture(m: Material, slot: u32) -> bool {
  return (m.flags.w & (1u << slot)) != 0u;
}

fn slotUv(m: Material, slot: u32, uv: vec2f) -> vec2f {
  let h = vec3f(uv, 1.0);
  return vec2f(dot(m.uv[slot * 2u].xyz, h), dot(m.uv[slot * 2u + 1u].xyz, h));
}

fn time() -> f32 {
  return frame.cameraPosition.w;
}

fn userParam(s: Surface, index: u32) -> vec4f {
  return materials[s.material].user[index];
}

fn linearstep(a: f32, b: f32, t: f32) -> f32 {
  return clamp((t - a) / (b - a), 0.0, 1.0);
}

fn linearToSrgb(c: vec3f) -> vec3f {
  let low = c * 12.92;
  let high = 1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055;
  return select(high, low, c <= vec3f(0.0031308));
}

// ---------------------------------------------------------------------------
// Hooks

//#hook vertexHook
// Displace or bend the vertex (world space).
fn vertexHook(v: VertexData) -> VertexData {
  return v;
}
//#end

//#hook baseColorHook
// The lit colour and opacity, after the base texture, before the alpha test.
fn baseColorHook(s: Surface, color: vec4f) -> vec4f {
  return color;
}
//#end

//#hook shadingHook
// MToon's toon ramp: how lit a point is (0 = shade colour, 1 = lit colour).
fn shadingHook(s: Surface, dotNL: f32, shift: f32, toony: f32) -> f32 {
  return linearstep(-1.0 + toony, 1.0 - toony, dotNL + shift);
}
//#end

//#hook rimHook
// Parametric rim plus matcap, before the rim lighting mix.
fn rimHook(s: Surface, rim: vec3f) -> vec3f {
  return rim;
}
//#end

//#hook emissiveHook
fn emissiveHook(s: Surface, emissive: vec3f) -> vec3f {
  return emissive;
}
//#end

//#hook outlineHook
// The outline colour, given the lit surface colour.
fn outlineHook(s: Surface, lit: vec3f) -> vec3f {
  let m = materials[s.material];
  return m.outlineColor.rgb * mix(vec3f(1.0), lit, m.outlineColor.w);
}
//#end

//#hook finalHook
// Linear colour and alpha, before output encoding.
fn finalHook(s: Surface, color: vec4f) -> vec4f {
  return color;
}
//#end

// ---------------------------------------------------------------------------
// Vertex stage

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) worldPosition: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
  @location(3) @interpolate(flat) material: u32,
};

@vertex
fn vs(
  @location(0) position: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
  @builtin(instance_index) drawIndex: u32,
) -> VertexOut {
  let materialIndex = draws[drawIndex].material;
  let v = vertexHook(VertexData(position, normal, uv, materialIndex));

  var out: VertexOut;
  out.worldPosition = v.position;
  out.normal = v.normal;
  out.uv = v.uv;
  out.material = materialIndex;
  if (VARIANT == 1u) {
    let m = materials[materialIndex];
    // three-vrm: width x unit normal x width texture (green), in world units,
    // or scaled by view depth over the projection's y scale in screen mode.
    var offset = m.misc.x * normalize(v.normal);
    let widthUv = slotUv(m, SLOT_OUTLINE_WIDTH, v.uv);
    offset *= textureSampleLevel(outlineWidthTexture, outlineWidthSampler, widthUv, 0.0).g;
    if (m.flags.z == OUTLINE_SCREEN) {
      let viewZ = -(frame.view * vec4f(v.position, 1.0)).z;
      offset *= viewZ / frame.lightDirection.w;
    }
    out.position = frame.viewProj * vec4f(v.position + offset, 1.0);
    // Push the outline back a little so the surface wins ties (three-vrm
    // adds 1e-6 w in GL's [-1, 1] depth range; half that in [0, 1]).
    out.position.z += 5e-7 * out.position.w;
  } else {
    out.position = frame.viewProj * vec4f(v.position, 1.0);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fragment stage

// three.js getTangentFrame: a tangent frame from screen-space derivatives.
// WebGPU's framebuffer y runs down where GL's runs up, so dpdy is negated.
fn tangentFrame(position: vec3f, n: vec3f, uv: vec2f) -> mat3x3f {
  let q0 = dpdx(position);
  let q1 = -dpdy(position);
  let st0 = dpdx(uv);
  let st1 = -dpdy(uv);
  let q1perp = cross(q1, n);
  let q0perp = cross(n, q0);
  let t = q1perp * st0.x + q0perp * st1.x;
  let b = q1perp * st0.y + q0perp * st1.y;
  let det = max(dot(t, t), dot(b, b));
  let scale = select(inverseSqrt(det), 0.0, det == 0.0);
  return mat3x3f(t * scale, b * scale, n);
}

fn fresnelSchlick(f0: vec3f, f90: f32, dotVH: f32) -> vec3f {
  let fresnel = exp2((-5.55473 * dotVH - 6.98316) * dotVH);
  return f0 * (1.0 - fresnel) + f90 * fresnel;
}

// A metallic-roughness model for plain glTF materials: GGX specular and
// Lambert diffuse for the directional light, Lambert for the ambient light.
fn shadeStandard(m: Material, base: vec3f, n: vec3f, v: vec3f, geometryRoughness: f32) -> vec3f {
  let metallic = m.misc.z;
  let roughness = clamp(max(m.misc.w, 0.045) + geometryRoughness, 0.045, 1.0);
  let diffuse = base * (1.0 - metallic);
  let f0 = mix(vec3f(0.04), base, metallic);
  let l = frame.lightDirection.xyz;
  let h = normalize(l + v);
  let dotNL = clamp(dot(n, l), 0.0, 1.0);
  let dotNV = clamp(dot(n, v), 0.0, 1.0);
  let dotNH = clamp(dot(n, h), 0.0, 1.0);
  let dotVH = clamp(dot(v, h), 0.0, 1.0);
  let alpha = roughness * roughness;
  let a2 = alpha * alpha;
  let f = fresnelSchlick(f0, 1.0, dotVH);
  let gv = dotNL * sqrt(a2 + (1.0 - a2) * dotNV * dotNV);
  let gl = dotNV * sqrt(a2 + (1.0 - a2) * dotNL * dotNL);
  let visibility = 0.5 / max(gv + gl, 1e-6);
  let denom = dotNH * dotNH * (a2 - 1.0) + 1.0;
  let distribution = a2 / (PI * denom * denom);
  let irradiance = dotNL * frame.lightColor.rgb;
  let direct = irradiance * (f * (visibility * distribution) + diffuse / PI * (1.0 - f));
  return direct + frame.ambient.rgb * diffuse / PI;
}

@fragment
fn fs(in: VertexOut, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4f {
  let m = materials[in.material];
  let outline = VARIANT == 1u;
  let t = time();

  // UV animation (masked by the mask texture's blue channel).
  var uv = in.uv;
  var mask = 1.0;
  let maskSample = textureSample(uvMaskTexture, uvMaskSampler, slotUv(m, SLOT_UV_MASK, uv)).b;
  if (hasTexture(m, SLOT_UV_MASK)) {
    mask = maskSample;
  }
  let phase = m.uvAnimation.z * t * mask;
  let c = cos(phase);
  let s = sin(phase);
  uv = mat2x2f(c, -s, s, c) * (uv - 0.5) + 0.5;
  uv += m.uvAnimation.xy * t * mask;

  // Every texture is sampled up front, in uniform control flow (WGSL
  // requires that for implicit-derivative sampling); flags pick what is used.
  let baseSample = textureSample(baseTexture, baseSampler, slotUv(m, SLOT_BASE, uv));
  let shadeSample = textureSample(shadeTexture, shadeSampler, slotUv(m, SLOT_SHADE, uv)).rgb;
  let shiftSample = textureSample(shadingShiftTexture, shadingShiftSampler, slotUv(m, SLOT_SHADING_SHIFT, uv)).r;
  let normalUv = slotUv(m, SLOT_NORMAL, uv);
  let normalSample = textureSample(normalTexture, normalSampler, normalUv).xyz;
  let rimSample = textureSample(rimTexture, rimSampler, slotUv(m, SLOT_RIM, uv)).rgb;
  let emissiveSample = textureSample(emissiveTexture, emissiveSampler, slotUv(m, SLOT_EMISSIVE, uv)).rgb;

  // Normal. Double-sided surfaces face the viewer; the outline keeps the
  // outward normal (three-vrm flips it twice).
  let geometric = normalize(in.normal);
  var n = geometric;
  let doubleSided = (m.flags.w & FLAG_DOUBLE_SIDED) != 0u && !outline;
  let faceDirection = select(-1.0, 1.0, frontFacing || !doubleSided);
  n *= faceDirection;
  // Derivative-based tangent frame. As in three.js, a model without
  // tangents gets the normal map's y scale negated (GLTFLoader), and the
  // outline builds its frame around the inward normal.
  var tbn = tangentFrame(in.worldPosition, select(n, -n, outline), normalUv);
  tbn[0] *= faceDirection;
  tbn[1] *= faceDirection;
  let dxy = max(abs(dpdx(n)), abs(dpdy(n)));
  let geometryRoughness = max(max(dxy.x, dxy.y), dxy.z);
  if (hasTexture(m, SLOT_NORMAL)) {
    var mapN = normalSample * 2.0 - 1.0;
    mapN = vec3f(mapN.xy * vec2f(m.shading.z, -m.shading.z), mapN.z);
    n = normalize(tbn * mapN);
  }

  let viewDir = normalize(frame.cameraPosition.xyz - in.worldPosition);
  let viewNormal = (frame.view * vec4f(n, 0.0)).xyz;
  let viewView = (frame.view * vec4f(viewDir, 0.0)).xyz;
  // Matcap: the view-space normal against a frame built around the view direction.
  let mx = normalize(vec3f(viewView.z, 0.0, -viewView.x));
  let my = cross(viewView, mx);
  let sphereUv = 0.5 + 0.5 * vec2f(dot(mx, viewNormal), -dot(my, viewNormal));
  let matcapSample = textureSample(matcapTexture, matcapSampler, slotUv(m, SLOT_MATCAP, sphereUv)).rgb;

  let surface = Surface(uv, in.worldPosition, n, viewDir, in.material, outline);

  var base = baseColorHook(surface, m.baseColor * baseSample);
  if (m.flags.x == ALPHA_MASK && base.a < m.misc.y) {
    discard;
  }
  if (m.flags.x != 2u) {
    base.a = 1.0;
  }

  var color: vec3f;
  let model = m.flags.y;
  if (model == SHADING_MTOON) {
    let shadeColor = m.shadeColor.rgb * shadeSample;
    let shiftScale = select(0.0, m.shading.w, hasTexture(m, SLOT_SHADING_SHIFT));
    let shift = m.shadeColor.w + shiftSample * shiftScale;
    let l = frame.lightDirection.xyz;
    let dotNL = clamp(dot(n, l), -1.0, 1.0);
    let shading = shadingHook(surface, dotNL, shift, m.shading.x);
    let lightColor = frame.lightColor.rgb;
    let ambient = frame.ambient.rgb;
    color = lightColor * mix(shadeColor, base.rgb, shading) / PI + ambient * base.rgb / PI;

    // Rim: lit by the lights' sum (three.js puts it in directSpecular).
    let rimLight = (lightColor + ambient) / PI;
    let rimMix = mix(vec3f(1.0), rimLight, m.rimColor.w);
    var rim = m.rimColor.rgb * pow(clamp(1.0 - dot(viewDir, n) + m.shading.y, 0.0, 1.0), m.matcapColor.w);
    if (hasTexture(m, SLOT_MATCAP)) {
      rim += m.matcapColor.rgb * matcapSample;
    }
    rim *= rimSample;
    color += rimMix * rimHook(surface, rim);
    color += emissiveHook(surface, m.emissive.rgb * m.emissive.w * emissiveSample);
    if (outline) {
      color = outlineHook(surface, color);
    }
  } else if (model == SHADING_STANDARD) {
    color = shadeStandard(m, base.rgb, n, viewDir, geometryRoughness);
    color += emissiveHook(surface, m.emissive.rgb * m.emissive.w * emissiveSample);
  } else {
    color = base.rgb;
  }

  let result = finalHook(surface, vec4f(color, base.a));
  return vec4f(linearToSrgb(clamp(result.rgb, vec3f(0.0), vec3f(1.0))), result.a);
}
