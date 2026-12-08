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
//
// vsShadow / fsShadow render the light's shadow map (depth only); fs reads
// it as three.js PCFShadowMap does.

override VARIANT: u32 = 0u;

const PI: f32 = 3.141592653589793;

struct Frame {
  viewProj: mat4x4f,
  view: mat4x4f,
  cameraPosition: vec4f,  // xyz, w: time in seconds
  lightDirection: vec4f,  // key light. xyz: unit vector towards it (its shadow's direction), w: projection[1][1]
  lightColor: vec4f,      // key light. rgb: colour x intensity
  ambient: vec4f,         // rgb: colour x intensity
  lightViewProj: mat4x4f, // the shadow map's view-projection
  shadow: vec4f,          // bias, normal bias, radius (texels), intensity
  shadowInfo: vec4f,      // map size, enabled (0/1), framebuffer height, tone mapping (TONE_*)
  sky: vec4f,             // hemisphere light, facing up. rgb: colour x intensity, w: exposure
  ground: vec4f,          // hemisphere light, facing down. rgb: colour x intensity, w: light count
  // Environment lighting (image based lighting for standard materials).
  envSky: vec4f,          // gradient: colour x intensity facing up
  envHorizon: vec4f,      // ... at the horizon
  envGround: vec4f,       // ... facing down
  envParams: vec4f,       // intensity, the map's last mip level, rotation (turns), mode: 0 off, 1 gradient, 2 map, 3 prefiltered map with envSH
  background: vec4f,      // the environment as backdrop (sky.wgsl): brightness, blur, has map, aspect ratio
  backdrop: vec4f,        // an image as backdrop (sky.wgsl): 1 when there is one, fit, its aspect ratio
  fog: vec4f,             // rgb: sRGB colour, w: density (exponential fog)
  fogParams: vec4f,       // near, far (linear fog), mode: 0 none, 1 linear, 2 exponential squared
  // Every light, the key light first (see lightAt).
  lightPositions: array<vec4f, 16>,   // w = 0, directional: unit vector towards the light; w = 1 point, 2 spot: position
  lightColors: array<vec4f, 16>,      // rgb: colour x intensity, w: cutoff distance (0: none)
  lightParams: array<vec4f, 16>,      // decay exponent, cos(outer cone), cos(inner cone)
  lightDirections: array<vec4f, 16>,  // spot lights: unit vector from what they shine at towards them
  // Diffuse light of a prefiltered environment map (envParams.w = 3): see environmentDiffuse.
  envSH: array<vec4f, 9>,
};

struct Draw {
  material: u32,          // of the first primitive (each vertex names its own)
  receiveShadow: u32,
  vertexBase: u32,  // first vertex of the instance in `vertices`
  extras: u32,      // 1 when `extras` holds its second UV set and colours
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
  specular: vec4f,        // KHR_materials_specular: colour rgb, w: factor
  coat: vec4f,            // index of refraction, clearcoat, clearcoat roughness, lightmap intensity
  flags: vec4u,           // alpha mode, shading model, outline mode, FLAG_* bits
  uv: array<vec4f, 18>,   // two rows of a 2x3 UV transform per texture slot
  user: array<vec4f, 4>,  // free for custom shaders
  layers: array<vec4u, 3>, // per texture slot: its layer in the slot's texture array
};

const ALPHA_OPAQUE: u32 = 0u;
const ALPHA_MASK: u32 = 1u;

const SHADING_UNLIT: u32 = 0u;
const SHADING_MTOON: u32 = 1u;
const SHADING_STANDARD: u32 = 2u;

const OUTLINE_SCREEN: u32 = 2u;

// flags.w: bit n set when texture slot n is bound; then these.
const FLAG_DOUBLE_SIDED: u32 = 0x10000u;
// ... and from bit 20, bit n set when slot n is sampled with the second UV set.
const FLAG_UV1_SHIFT: u32 = 20u;

const SLOT_BASE: u32 = 0u;
const SLOT_SHADE: u32 = 1u;
const SLOT_SHADING_SHIFT: u32 = 2u;
const SLOT_NORMAL: u32 = 3u;
const SLOT_RIM: u32 = 4u;
const SLOT_MATCAP: u32 = 5u;
const SLOT_EMISSIVE: u32 = 6u;
const SLOT_OUTLINE_WIDTH: u32 = 7u;
const SLOT_UV_MASK: u32 = 8u;
// SHADING_STANDARD reuses two MToon-only slots.
const SLOT_METALLIC_ROUGHNESS: u32 = 1u;
const SLOT_OCCLUSION: u32 = 2u;
const SLOT_LIGHTMAP: u32 = 4u;
const SLOT_CLEARCOAT: u32 = 5u;   // red: clearcoat, green: its roughness (FLAG_COAT_*)
const SLOT_SPECULAR: u32 = 8u;    // rgb: specular colour, alpha: its strength (FLAG_SPECULAR_*)
// Which channels of those two textures hold something.
const FLAG_COAT: u32 = 0x200u;
const FLAG_COAT_ROUGHNESS: u32 = 0x400u;
const FLAG_SPECULAR_COLOR: u32 = 0x800u;
const FLAG_SPECULAR_STRENGTH: u32 = 0x1000u;

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> draws: array<Draw>;
@group(0) @binding(2) var<storage, read> materials: array<Material>;
// Skinned vertices (see skinning.wgsl), 2 rows each: (position, normal
// octahedral x), (normal octahedral y, uv, material).
@group(0) @binding(3) var<storage, read> vertices: array<vec4f>;
// What skinning leaves alone, per vertex and indexed like `vertices`: the
// second UV set (xy; x >= 1e29: none) and the colour (zw: RGBA as 4 x unorm16).
@group(0) @binding(4) var<storage, read> extras: array<vec4f>;

@group(1) @binding(0) var baseTexture: texture_2d_array<f32>;
@group(1) @binding(1) var shadeTexture: texture_2d_array<f32>;
@group(1) @binding(2) var shadingShiftTexture: texture_2d_array<f32>;
@group(1) @binding(3) var normalTexture: texture_2d_array<f32>;
@group(1) @binding(4) var rimTexture: texture_2d_array<f32>;
@group(1) @binding(5) var matcapTexture: texture_2d_array<f32>;
@group(1) @binding(6) var emissiveTexture: texture_2d_array<f32>;
@group(1) @binding(7) var outlineWidthTexture: texture_2d_array<f32>;
@group(1) @binding(8) var uvMaskTexture: texture_2d_array<f32>;
@group(1) @binding(9) var baseSampler: sampler;
@group(1) @binding(10) var shadeSampler: sampler;
@group(1) @binding(11) var shadingShiftSampler: sampler;
@group(1) @binding(12) var normalSampler: sampler;
@group(1) @binding(13) var rimSampler: sampler;
@group(1) @binding(14) var matcapSampler: sampler;
@group(1) @binding(15) var emissiveSampler: sampler;
@group(1) @binding(16) var outlineWidthSampler: sampler;
@group(1) @binding(17) var uvMaskSampler: sampler;

@group(2) @binding(0) var shadowMap: texture_depth_2d;
@group(2) @binding(1) var shadowSampler: sampler_comparison;
// Equirectangular environment map (a white texel when there is none).
@group(2) @binding(2) var envTexture: texture_2d<f32>;
@group(2) @binding(3) var envSampler: sampler;

// ---------------------------------------------------------------------------
// Types passed to hooks

// A vertex in world space, before projection (and before the outline offset).
struct VertexData {
  position: vec3f,
  normal: vec3f,
  uv: vec2f,
  material: u32,
  uv1: vec2f,    // the second UV set (the first when the mesh has none)
  color: vec4f,  // vertex colour, linear (white when the mesh has none)
};

// What the fragment stage knows about the surface point.
struct Surface {
  uv: vec2f,         // after UV animation
  position: vec3f,   // world space
  normal: vec3f,     // world space, unit, after normal mapping
  viewDir: vec3f,    // world space, unit, towards the camera
  material: u32,
  outline: bool,
  shadow: f32,       // 1 = lit, 0 = fully in the light's shadow
  uv1: vec2f,        // the second UV set
  color: vec4f,      // vertex colour, linear
};

// ---------------------------------------------------------------------------
// Helpers (usable from hooks)

fn hasTexture(m: Material, slot: u32) -> bool {
  return (m.flags.w & (1u << slot)) != 0u;
}

// Textures are layers of texture arrays (equal-sized textures share one).
fn slotLayer(m: Material, slot: u32) -> u32 {
  return m.layers[slot / 4u][slot % 4u];
}

fn slotUv(m: Material, slot: u32, uv: vec2f) -> vec2f {
  let h = vec3f(uv, 1.0);
  return vec2f(dot(m.uv[slot * 2u].xyz, h), dot(m.uv[slot * 2u + 1u].xyz, h));
}

// The same, from whichever UV set the slot is sampled with.
fn slotUvOf(m: Material, slot: u32, uv: vec2f, uv1: vec2f) -> vec2f {
  return slotUv(m, slot, select(uv, uv1, (m.flags.w & (1u << (FLAG_UV1_SHIFT + slot))) != 0u));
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

fn octDecode(e: vec2f) -> vec3f {
  var n = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}

// Vertices are pulled from storage: the index buffer holds indices within
// the draw's vertex range (one primitive, or a merged group of an avatar's
// primitives), and the draw record says where the instance's range starts.
// Each vertex names its material.
fn fetchVertex(drawIndex: u32, vertexIndex: u32) -> VertexData {
  let index = draws[drawIndex].vertexBase + vertexIndex;
  let a = vertices[index * 2u];
  let b = vertices[index * 2u + 1u];
  var uv1 = b.yz;
  var color = vec4f(1.0);
  if (draws[drawIndex].extras != 0u) {
    let e = extras[index];
    let rg = bitcast<u32>(e.z);
    let ba = bitcast<u32>(e.w);
    color = vec4f(f32(rg & 0xffffu), f32(rg >> 16u), f32(ba & 0xffffu), f32(ba >> 16u)) / 65535.0;
    if (e.x < 1e29) {
      uv1 = e.xy;
    }
  }
  return VertexData(a.xyz, octDecode(vec2f(a.w, b.x)), b.yz, bitcast<u32>(b.w), uv1, color);
}

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) worldPosition: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
  @location(3) @interpolate(flat) material: u32,
  @location(4) shadowCoord: vec4f,
  @location(5) @interpolate(flat) receiveShadow: u32,
  @location(6) uv1: vec2f,
  @location(7) color: vec4f,
};

fn vertexStage(fetched: VertexData, drawIndex: u32) -> VertexOut {
  let v = vertexHook(fetched);
  let materialIndex = v.material;

  var out: VertexOut;
  out.worldPosition = v.position;
  out.normal = v.normal;
  out.uv = v.uv;
  out.uv1 = v.uv1;
  out.color = v.color;
  out.material = materialIndex;
  out.receiveShadow = draws[drawIndex].receiveShadow;
  // three.js shadowmap_vertex: the unoffset world position, pushed along
  // the (side-flipped) world normal by the normal bias.
  let shadowNormal = select(1.0, -1.0, VARIANT == 1u) * normalize(v.normal);
  out.shadowCoord = frame.lightViewProj * vec4f(v.position + shadowNormal * frame.shadow.y, 1.0);
  if (VARIANT == 1u) {
    let m = materials[materialIndex];
    // three-vrm: width x unit normal x width texture (green), in world units,
    // or scaled by view depth over the projection's y scale in screen mode.
    var offset = m.misc.x * normalize(v.normal);
    let widthUv = slotUvOf(m, SLOT_OUTLINE_WIDTH, v.uv, v.uv1);
    offset *= textureSampleLevel(outlineWidthTexture, outlineWidthSampler, widthUv, slotLayer(m, SLOT_OUTLINE_WIDTH), 0.0).g;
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

@vertex
fn vs(@builtin(vertex_index) vertexIndex: u32, @builtin(instance_index) drawIndex: u32) -> VertexOut {
  return vertexStage(fetchVertex(drawIndex, vertexIndex), drawIndex);
}

// Pipelines with VertexInput (backends without storage-buffer vertex
// pulling): the skinned vertex arrives as attributes, in the same layout.
fn inputVertex(a: vec4f, b: vec3f, material: u32) -> VertexData {
  return VertexData(a.xyz, octDecode(vec2f(a.w, b.x)), b.yz, material, b.yz, vec4f(1.0));
}

// The extras arrive as two more attributes (meaningful only when the draw says so).
@vertex
fn vsInput(@location(0) a: vec4f, @location(1) b: vec3f, @location(2) material: u32,
           @location(3) uv1: vec2f, @location(4) color: vec4f,
           @builtin(instance_index) drawIndex: u32) -> VertexOut {
  var v = inputVertex(a, b, material);
  if (draws[drawIndex].extras != 0u) {
    v.color = color;
    if (uv1.x < 1e29) {
      v.uv1 = uv1;
    }
  }
  return vertexStage(v, drawIndex);
}

// ---------------------------------------------------------------------------
// Shadow map

struct ShadowOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) material: u32,
};

fn shadowStage(fetched: VertexData) -> ShadowOut {
  let v = vertexHook(fetched);
  var out: ShadowOut;
  out.position = frame.lightViewProj * vec4f(v.position, 1.0);
  out.uv = v.uv;
  out.material = v.material;
  return out;
}

@vertex
fn vsShadow(@builtin(vertex_index) vertexIndex: u32, @builtin(instance_index) drawIndex: u32) -> ShadowOut {
  return shadowStage(fetchVertex(drawIndex, vertexIndex));
}

@vertex
fn vsShadowInput(@location(0) a: vec4f, @location(1) b: vec3f, @location(2) material: u32) -> ShadowOut {
  return shadowStage(inputVertex(a, b, material));
}

// Masked casters only (MeshDepthMaterial: the base texture's alpha against
// the cutoff, no colour factor or UV animation).
@fragment
fn fsShadow(in: ShadowOut) {
  let m = materials[in.material];
  let alpha = textureSample(baseTexture, baseSampler, slotUv(m, SLOT_BASE, in.uv), slotLayer(m, SLOT_BASE)).a;
  if (alpha < m.misc.y) {
    discard;
  }
}

// A light as seen from a surface point.
struct LightSample {
  direction: vec3f,  // unit, towards the light
  color: vec3f,      // colour x intensity, after distance falloff
};

fn lightCount() -> u32 {
  return u32(frame.ground.w);
}

// Light `index` (0 is the key light) at a world position. Point and spot
// lights fall off as three.js's do (getDistanceAttenuation, getSpotAttenuation).
fn lightAt(index: u32, position: vec3f) -> LightSample {
  let p = frame.lightPositions[index];
  let color = frame.lightColors[index];
  if (p.w == 0.0) {
    return LightSample(p.xyz, color.rgb);
  }
  let toLight = p.xyz - position;
  let distance = length(toLight);
  var falloff = 1.0 / max(pow(distance, frame.lightParams[index].x), 0.01);
  if (color.w > 0.0) {
    let q = distance / color.w;
    let window = clamp(1.0 - q * q * q * q, 0.0, 1.0);
    falloff *= window * window;
  }
  let direction = toLight / max(distance, 1e-6);
  if (p.w > 1.5) {
    let cone = frame.lightParams[index];
    falloff *= smoothstep(cone.y, cone.z, dot(direction, frame.lightDirections[index].xyz));
  }
  return LightSample(direction, color.rgb * falloff);
}

// Light arriving from all around: the ambient light plus the hemisphere
// light (three.js getHemisphereLightIrradiance, pointing up).
fn ambientAt(n: vec3f) -> vec3f {
  return frame.ambient.rgb + mix(frame.ground.rgb, frame.sky.rgb, 0.5 * n.y + 0.5);
}

fn interleavedGradientNoise(position: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(position, vec2f(0.06711056, 0.00583715))));
}

fn vogelDiskSample(index: i32, count: i32, phi: f32) -> vec2f {
  let goldenAngle = 2.399963229728653;
  let r = sqrt((f32(index) + 0.5) / f32(count));
  let theta = f32(index) * goldenAngle + phi;
  return vec2f(cos(theta), sin(theta)) * r;
}

// three.js getShadow (PCFShadowMap, r187): five filtered comparisons on a
// Vogel disk, rotated per pixel by interleaved gradient noise. GL's window
// and texture y run up where WebGPU's run down; both are flipped so the
// same pixels pick the same taps.
fn shadowAt(coord: vec4f, fragCoord: vec2f) -> f32 {
  var c = coord.xyz / coord.w;
  c = vec3f(c.x * 0.5 + 0.5, 0.5 - c.y * 0.5, c.z + frame.shadow.x);
  let inFrustum = all(c.xy >= vec2f(0.0)) && all(c.xy <= vec2f(1.0)) && c.z <= 1.0;
  let radius = frame.shadow.z / frame.shadowInfo.x * vec2f(1.0, -1.0);
  let phi = interleavedGradientNoise(vec2f(fragCoord.x, frame.shadowInfo.z - fragCoord.y)) * 2.0 * PI;
  var sum = 0.0;
  for (var i = 0; i < 5; i++) {
    sum += textureSampleCompareLevel(shadowMap, shadowSampler, c.xy + vogelDiskSample(i, 5, phi) * radius, c.z);
  }
  let shadow = select(1.0, sum * 0.2, inFrustum);
  return mix(1.0, shadow, frame.shadow.w);
}

// ---------------------------------------------------------------------------
// Tone mapping (three.js's operators, after the exposure)

const TONE_NONE: u32 = 0u;
const TONE_REINHARD: u32 = 1u;
const TONE_CINEON: u32 = 2u;
const TONE_ACES: u32 = 3u;
const TONE_AGX: u32 = 4u;
const TONE_NEUTRAL: u32 = 5u;

fn acesFit(v: vec3f) -> vec3f {
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}

fn agxContrast(x: vec3f) -> vec3f {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}

// Linear colour (already multiplied by the exposure) to displayable linear colour in 0-1.
fn toneMap(color: vec3f) -> vec3f {
  let mode = u32(frame.shadowInfo.w);
  if (mode == TONE_REINHARD) {
    return clamp(color / (vec3f(1.0) + color), vec3f(0.0), vec3f(1.0));
  }
  if (mode == TONE_CINEON) {
    let c = max(vec3f(0.0), color - 0.004);
    return pow((c * (6.2 * c + 0.5)) / (c * (6.2 * c + 1.7) + 0.06), vec3f(2.2));
  }
  if (mode == TONE_ACES) {
    let toAces = mat3x3f(vec3f(0.59719, 0.07600, 0.02840), vec3f(0.35458, 0.90834, 0.13383), vec3f(0.04823, 0.01566, 0.83777));
    let fromAces = mat3x3f(vec3f(1.60475, -0.10208, -0.00327), vec3f(-0.53108, 1.10813, -0.07276), vec3f(-0.07367, -0.00605, 1.07602));
    return clamp(fromAces * acesFit(toAces * (color / 0.6)), vec3f(0.0), vec3f(1.0));
  }
  if (mode == TONE_AGX) {
    let toRec2020 = mat3x3f(vec3f(0.6274, 0.0691, 0.0164), vec3f(0.3293, 0.9195, 0.0880), vec3f(0.0433, 0.0113, 0.8956));
    let fromRec2020 = mat3x3f(vec3f(1.6605, -0.1246, -0.0182), vec3f(-0.5876, 1.1329, -0.1006), vec3f(-0.0728, -0.0083, 1.1187));
    let inset = mat3x3f(vec3f(0.856627153315983, 0.137318972929847, 0.11189821299995),
                        vec3f(0.0951212405381588, 0.761241990602591, 0.0767994186031903),
                        vec3f(0.0482516061458583, 0.101439036467562, 0.811302368396859));
    let outset = mat3x3f(vec3f(1.1271005818144368, -0.1413297634984383, -0.14132976349843826),
                         vec3f(-0.11060664309660323, 1.157823702216272, -0.11060664309660294),
                         vec3f(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
    let minEv = -12.47393;
    let maxEv = 4.026069;
    var c = inset * (toRec2020 * color);
    c = clamp((log2(max(c, vec3f(1e-10))) - minEv) / (maxEv - minEv), vec3f(0.0), vec3f(1.0));
    c = outset * agxContrast(c);
    c = fromRec2020 * pow(max(vec3f(0.0), c), vec3f(2.2));
    return clamp(c, vec3f(0.0), vec3f(1.0));
  }
  if (mode == TONE_NEUTRAL) {
    let startCompression = 0.8 - 0.04;
    let desaturation = 0.15;
    let x = min(color.r, min(color.g, color.b));
    let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
    var c = color - offset;
    let peak = max(c.r, max(c.g, c.b));
    if (peak < startCompression) {
      return clamp(c, vec3f(0.0), vec3f(1.0));
    }
    let d = 1.0 - startCompression;
    let newPeak = 1.0 - d * d / (peak + d - startCompression);
    c *= newPeak / peak;
    let g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
    return clamp(mix(c, vec3f(newPeak), g), vec3f(0.0), vec3f(1.0));
  }
  return clamp(color, vec3f(0.0), vec3f(1.0));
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

fn hasEnvironment() -> bool {
  return frame.envParams.w != 0.0;
}

// Radiance arriving from direction `d`, blurred for a surface of the given
// roughness. A map is an equirectangular image whose mip chain stands in
// for a prefiltered one: the level is the one whose texels span the GGX
// lobe. The gradient blends ground, horizon and sky, wider when rougher.
fn environmentRadiance(d: vec3f, roughness: f32) -> vec3f {
  if (frame.envParams.w > 1.5) {
    let u = atan2(d.z, d.x) / (2.0 * PI) + 0.5 + frame.envParams.z;
    let v = 0.5 - asin(clamp(d.y, -1.0, 1.0)) / PI;
    let last = frame.envParams.y;
    let alpha = roughness * roughness;
    let lod = clamp(last + log2(max(alpha, 1e-4) * 0.318), 0.0, max(last - 2.0, 0.0));
    return textureSampleLevel(envTexture, envSampler, vec2f(u, v), lod).rgb * frame.envParams.x;
  }
  let soft = mix(0.04, 1.0, roughness);
  let up = smoothstep(-soft, soft, d.y);
  let body = mix(frame.envGround.rgb, frame.envSky.rgb, up);
  let band = 1.0 - smoothstep(0.0, mix(0.2, 1.0, roughness), abs(d.y));
  return mix(body, frame.envHorizon.rgb, band * (1.0 - 0.5 * roughness)) * frame.envParams.x;
}

// Cosine-weighted average radiance around `n`: what a Lambert surface of
// albedo 1 reflects.
fn environmentDiffuse(n: vec3f) -> vec3f {
  if (frame.envParams.w > 2.5) {
    // Spherical harmonics, in the map's own space (it may be turned).
    let turn = frame.envParams.z * 2.0 * PI;
    let c = cos(turn);
    let s = sin(turn);
    let x = n.x * c - n.z * s;
    let y = n.y;
    let z = n.x * s + n.z * c;
    let light = frame.envSH[0].rgb + frame.envSH[1].rgb * y + frame.envSH[2].rgb * z + frame.envSH[3].rgb * x
      + frame.envSH[4].rgb * (x * y) + frame.envSH[5].rgb * (y * z) + frame.envSH[6].rgb * (3.0 * z * z - 1.0)
      + frame.envSH[7].rgb * (x * z) + frame.envSH[8].rgb * (x * x - y * y);
    return max(light, vec3f(0.0)) * frame.envParams.x;
  }
  return environmentRadiance(n, 1.0);
}

// Split-sum environment BRDF (scale and bias for F0), Karis' analytic fit
// to the lookup table three.js samples.
fn dfgApprox(roughness: f32, dotNV: f32) -> vec2f {
  let c0 = vec4f(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4f(1.0, 0.0425, 1.04, -0.04);
  let r = roughness * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * dotNV)) * r.x + r.y;
  return vec2f(-1.04, 1.04) * a004 + r.zw;
}

struct Scattering {
  single: vec3f,
  multi: vec3f,
};

// three.js computeMultiscattering (Fdez-Aguera): the energy of the single
// scattering lobe and of the bounces between microfacets it leaves out.
fn multiscattering(fab: vec2f, f0: vec3f, f90: f32) -> Scattering {
  let fssEss = f0 * fab.x + f90 * fab.y;
  let ess = fab.x + fab.y;
  let ems = 1.0 - ess;
  let favg = f0 + (1.0 - f0) * 0.047619;
  let fms = fssEss * favg / (1.0 - ems * favg);
  return Scattering(fssEss, fms * ems);
}

// GGX visibility x distribution (three.js V_GGX_SmithCorrelated * D_GGX).
fn ggx(alpha: f32, dotNL: f32, dotNV: f32, dotNH: f32) -> f32 {
  let a2 = alpha * alpha;
  let gv = dotNL * sqrt(a2 + (1.0 - a2) * dotNV * dotNV);
  let gl = dotNV * sqrt(a2 + (1.0 - a2) * dotNL * dotNL);
  let visibility = 0.5 / max(gv + gl, 1e-6);
  let denom = dotNH * dotNH * (a2 - 1.0) + 1.0;
  return visibility * a2 / (PI * denom * denom);
}

// glTF metallic-roughness as three.js MeshPhysicalMaterial (r187), with
// KHR_materials_ior, _specular and _clearcoat: GGX specular with multiple
// scattering compensation and Lambert diffuse for each light (the first
// one shadowed); the ambient and hemisphere light as indirect diffuse; the
// environment as indirect diffuse and specular. The occlusion texture
// darkens everything indirect.
// `mr` is the metallicRoughness texel (green roughness, blue metallic),
// `occlusion` the occlusion texel's red, `coatNormal` the surface normal
// without the normal map (which the clearcoat layer does not follow),
// `emissive` is added under the clearcoat.
// `lightmap` is baked light (zero without one): it lights the diffuse layer
// like light from all around, on top of the lights.
// `coatTexel` and `specularTexel` are the texels of the clearcoat and
// specular textures (flags say which of their channels count).
fn shadeStandard(m: Material, base: vec3f, position: vec3f, n: vec3f, v: vec3f, geometryRoughness: f32, shadow: f32,
                 mr: vec3f, occlusion: f32, coatNormal: vec3f, emissive: vec3f, lightmap: vec3f,
                 coatTexel: vec3f, specularTexel: vec4f) -> vec3f {
  let hasMr = hasTexture(m, SLOT_METALLIC_ROUGHNESS);
  let metallic = m.misc.z * select(1.0, mr.b, hasMr);
  let roughness = clamp(max(m.misc.w * select(1.0, mr.g, hasMr), 0.045) + geometryRoughness, 0.045, 1.0);
  let diffuse = base * (1.0 - metallic);
  let ior = m.coat.x;
  let specularColor = m.specular.rgb * select(vec3f(1.0), specularTexel.rgb, (m.flags.w & FLAG_SPECULAR_COLOR) != 0u);
  let specularStrength = m.specular.w * select(1.0, specularTexel.a, (m.flags.w & FLAG_SPECULAR_STRENGTH) != 0u);
  let dielectricF0 = min(vec3f(pow((ior - 1.0) / (ior + 1.0), 2.0)) * specularColor, vec3f(1.0)) * specularStrength;
  let f0 = mix(dielectricF0, base, metallic);
  let f90 = mix(specularStrength, 1.0, metallic);
  let dotNV = clamp(dot(n, v), 0.0, 1.0);
  let alpha = roughness * roughness;
  let fab = dfgApprox(roughness, dotNV);
  // Energy lost to multiple scattering, given back tinted by F0 (Turquin).
  let compensation = 1.0 + f0 * (1.0 / max(fab.x + fab.y, 1e-3) - 1.0);

  let coat = m.coat.y * select(1.0, coatTexel.r, (m.flags.w & FLAG_COAT) != 0u);
  let coatOwnRoughness = m.coat.z * select(1.0, coatTexel.g, (m.flags.w & FLAG_COAT_ROUGHNESS) != 0u);
  let coatRoughness = min(max(coatOwnRoughness, 0.045) + geometryRoughness, 1.0);
  let coatAlpha = coatRoughness * coatRoughness;
  let dotNVcoat = clamp(dot(coatNormal, v), 0.0, 1.0);
  var coatSpecular = vec3f(0.0);

  var direct = vec3f(0.0);
  for (var i = 0u; i < lightCount(); i++) {
    let light = lightAt(i, position);
    let l = light.direction;
    let h = normalize(l + v);
    let dotNL = clamp(dot(n, l), 0.0, 1.0);
    let dotNH = clamp(dot(n, h), 0.0, 1.0);
    let dotVH = clamp(dot(v, h), 0.0, 1.0);
    let lightColor = light.color * select(1.0, shadow, i == 0u);
    let irradiance = dotNL * lightColor;
    let specular = fresnelSchlick(f0, f90, dotVH) * ggx(alpha, dotNL, dotNV, dotNH) * compensation;
    // What the specular interface reflects never reaches the diffuse layer.
    let reflected = fresnelSchlick(dielectricF0, f90, dotVH);
    direct += irradiance * (specular + diffuse / PI * (1.0 - reflected));
    if (coat > 0.0) {
      let dotNLcoat = clamp(dot(coatNormal, l), 0.0, 1.0);
      let dotNHcoat = clamp(dot(coatNormal, h), 0.0, 1.0);
      coatSpecular += dotNLcoat * lightColor * fresnelSchlick(vec3f(0.04), 1.0, dotVH)
          * ggx(coatAlpha, dotNLcoat, dotNVcoat, dotNHcoat);
    }
  }

  let ao = select(1.0, (occlusion - 1.0) * m.shading.w + 1.0, hasTexture(m, SLOT_OCCLUSION));
  let dielectric = multiscattering(fab, dielectricF0, f90);
  let dielectricTotal = dielectric.single + dielectric.multi;
  var indirect = (ambientAt(n) / PI + lightmap) * diffuse * (1.0 - dielectricTotal);
  var indirectSpecular = vec3f(0.0);
  if (hasEnvironment()) {
    let metal = multiscattering(fab, base, f90);
    let single = mix(dielectric.single, metal.single, metallic);
    let multi = mix(dielectric.multi, metal.multi, metallic);
    let r2 = roughness * roughness;
    let reflection = normalize(mix(reflect(-v, n), n, r2 * r2));
    let irradiance = environmentDiffuse(n);
    indirect += diffuse * (1.0 - dielectricTotal) * irradiance;
    indirectSpecular = environmentRadiance(reflection, roughness) * single + multi * irradiance;
    if (coat > 0.0) {
      let coatFab = dfgApprox(coatRoughness, dotNVcoat);
      let coatR2 = coatRoughness * coatRoughness;
      let coatReflection = normalize(mix(reflect(-v, coatNormal), coatNormal, coatR2 * coatR2));
      coatSpecular += environmentRadiance(coatReflection, coatRoughness) * (0.04 * coatFab.x + coatFab.y)
          * clamp(pow(dotNVcoat + ao, exp2(-16.0 * coatRoughness - 1.0)) - 1.0 + ao, 0.0, 1.0);
    }
    // three.js computeSpecularOcclusion.
    indirectSpecular *= clamp(pow(dotNV + ao, exp2(-16.0 * roughness - 1.0)) - 1.0 + ao, 0.0, 1.0);
  }
  var color = direct + indirect * ao + indirectSpecular + emissive;
  if (coat > 0.0) {
    let coatFresnel = fresnelSchlick(vec3f(0.04), 1.0, dotNVcoat);
    color = color * (1.0 - coat * coatFresnel) + coatSpecular * coat;
  }
  return color;
}

@fragment
fn fs(in: VertexOut, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4f {
  let m = materials[in.material];
  let outline = VARIANT == 1u;
  let t = time();

  // UV animation (masked by the mask texture's blue channel).
  var uv = in.uv;
  var mask = 1.0;
  // (Standard materials keep their specular texture in this slot, and do not animate.)
  let maskTexel = textureSample(uvMaskTexture, uvMaskSampler, slotUvOf(m, SLOT_UV_MASK, uv, in.uv1), slotLayer(m, SLOT_UV_MASK));
  if (hasTexture(m, SLOT_UV_MASK)) {
    mask = maskTexel.b;
  }
  let phase = m.uvAnimation.z * t * mask;
  let c = cos(phase);
  let s = sin(phase);
  uv = mat2x2f(c, -s, s, c) * (uv - 0.5) + 0.5;
  uv += m.uvAnimation.xy * t * mask;

  // Every texture is sampled up front, in uniform control flow (WGSL
  // requires that for implicit-derivative sampling); flags pick what is used.
  let uv1 = in.uv1;
  let baseSample = textureSample(baseTexture, baseSampler, slotUvOf(m, SLOT_BASE, uv, uv1), slotLayer(m, SLOT_BASE));
  // Standard materials read metallicRoughness and occlusion from these two.
  let shadeSample = textureSample(shadeTexture, shadeSampler, slotUvOf(m, SLOT_SHADE, uv, uv1), slotLayer(m, SLOT_SHADE)).rgb;
  let shiftSample = textureSample(shadingShiftTexture, shadingShiftSampler, slotUvOf(m, SLOT_SHADING_SHIFT, uv, uv1), slotLayer(m, SLOT_SHADING_SHIFT)).r;
  let normalUv = slotUvOf(m, SLOT_NORMAL, uv, uv1);
  let normalSample = textureSample(normalTexture, normalSampler, normalUv, slotLayer(m, SLOT_NORMAL)).xyz;
  // ... and the lightmap from this one.
  let rimSample = textureSample(rimTexture, rimSampler, slotUvOf(m, SLOT_RIM, uv, uv1), slotLayer(m, SLOT_RIM)).rgb;
  let emissiveSample = textureSample(emissiveTexture, emissiveSampler, slotUvOf(m, SLOT_EMISSIVE, uv, uv1), slotLayer(m, SLOT_EMISSIVE)).rgb;

  // Normal. Double-sided surfaces face the viewer; the outline keeps the
  // outward normal (three-vrm flips it twice).
  let geometric = normalize(in.normal);
  var n = geometric;
  let doubleSided = (m.flags.w & FLAG_DOUBLE_SIDED) != 0u && !outline;
  let faceDirection = select(-1.0, 1.0, frontFacing || !doubleSided);
  n *= faceDirection;
  let surfaceNormal = n;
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
  // (Standard materials keep their clearcoat texture in this slot, read with the mesh's coordinates.)
  let matcapUv = select(slotUv(m, SLOT_MATCAP, sphereUv), slotUvOf(m, SLOT_CLEARCOAT, uv, uv1), m.flags.y == SHADING_STANDARD);
  let matcapSample = textureSample(matcapTexture, matcapSampler, matcapUv, slotLayer(m, SLOT_MATCAP)).rgb;

  var shadow = 1.0;
  if (frame.shadowInfo.y != 0.0 && in.receiveShadow != 0u) {
    shadow = shadowAt(in.shadowCoord, in.position.xy);
  }
  let surface = Surface(uv, in.worldPosition, n, viewDir, in.material, outline, shadow, uv1, in.color);

  // Vertex colours tint standard and unlit materials (glTF COLOR_0); MToon does not read them.
  let model = m.flags.y;
  var tint = vec4f(1.0);
  if (model != SHADING_MTOON) {
    tint = in.color;
  }
  var base = baseColorHook(surface, m.baseColor * baseSample * tint);
  if (m.flags.x == ALPHA_MASK && base.a < m.misc.y) {
    discard;
  }
  if (m.flags.x != 2u) {
    base.a = 1.0;
  }

  var color: vec3f;
  if (model == SHADING_MTOON) {
    let shadeColor = m.shadeColor.rgb * shadeSample;
    let shiftScale = select(0.0, m.shading.w, hasTexture(m, SLOT_SHADING_SHIFT));
    let shift = m.shadeColor.w + shiftSample * shiftScale;
    // Each light is toon shaded on its own and added up (the key light
    // with its shadow), as three-vrm does.
    // The environment lights toon surfaces as diffuse light only, evened
    // out over the sphere by the material's GI equalization.
    var ambient = ambientAt(n);
    if (hasEnvironment()) {
      let uniformGi = 0.5 * (environmentDiffuse(vec3f(0.0, 1.0, 0.0)) + environmentDiffuse(vec3f(0.0, -1.0, 0.0)));
      ambient += mix(environmentDiffuse(n), uniformGi, m.uvAnimation.w) * PI;
    }
    var lightSum = ambient;
    color = ambient * base.rgb / PI;
    for (var i = 0u; i < lightCount(); i++) {
      let light = lightAt(i, in.worldPosition);
      let dotNL = clamp(dot(n, light.direction), -1.0, 1.0);
      let shading = shadingHook(surface, dotNL, shift, m.shading.x) * select(1.0, shadow, i == 0u);
      color += light.color * mix(shadeColor, base.rgb, shading) / PI;
      lightSum += light.color;
    }

    // Rim: lit by the lights' sum (three.js puts it in directSpecular).
    let rimLight = lightSum / PI;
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
    let lightmap = select(vec3f(0.0), rimSample * m.coat.w, hasTexture(m, SLOT_LIGHTMAP));
    color = shadeStandard(m, base.rgb, in.worldPosition, n, viewDir, geometryRoughness, shadow, shadeSample, shiftSample,
                          surfaceNormal, emissiveHook(surface, m.emissive.rgb * m.emissive.w * emissiveSample), lightmap,
                          matcapSample, maskTexel);
  } else {
    color = base.rgb;
  }

  let result = finalHook(surface, vec4f(color, base.a));
  var encoded = linearToSrgb(toneMap(result.rgb * frame.sky.w));
  // Fog, as three.js applies it: on the encoded colour, towards a colour given like the clear colour.
  if (frame.fogParams.z != 0.0) {
    let depth = -(frame.view * vec4f(in.worldPosition, 1.0)).z;
    var amount = smoothstep(frame.fogParams.x, frame.fogParams.y, depth);
    if (frame.fogParams.z > 1.5) {
      amount = 1.0 - exp(-frame.fog.w * frame.fog.w * depth * depth);
    }
    encoded = mix(encoded, frame.fog.rgb, amount);
  }
  return vec4f(encoded, result.a);
}
