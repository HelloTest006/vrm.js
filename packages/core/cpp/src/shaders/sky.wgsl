// The backdrop: the environment, or a flat image laid over the view. One
// triangle over the whole view, behind everything (no depth test or write,
// drawn first).
// The start of material.wgsl's Frame; keep the two in step.

const PI: f32 = 3.141592653589793;

struct Frame {
  viewProj: mat4x4f,
  view: mat4x4f,
  cameraPosition: vec4f,
  lightDirection: vec4f,  // w: projection[1][1]
  lightColor: vec4f,
  ambient: vec4f,
  lightViewProj: mat4x4f,
  shadow: vec4f,
  shadowInfo: vec4f,
  sky: vec4f,             // w: exposure
  ground: vec4f,
  envSky: vec4f,
  envHorizon: vec4f,
  envGround: vec4f,
  envParams: vec4f,       // intensity, the map's last mip level, rotation (turns), mode (3: a high dynamic range map)
  background: vec4f,      // brightness, blur (0-1), 1 when there is a map (2: a high dynamic range one), aspect ratio
  backdrop: vec4f,        // 1 when an image is the backdrop (bound in place of the map), fit (0 cover, 1 contain, 2 fill), its aspect ratio
};

@group(0) @binding(0) var<uniform> frame: Frame;
@group(1) @binding(2) var envTexture: texture_2d<f32>;
@group(1) @binding(3) var envSampler: sampler;

struct SkyOut {
  @builtin(position) position: vec4f,
  @location(0) ndc: vec2f,
};

@vertex
fn vs(@builtin(vertex_index) index: u32) -> SkyOut {
  let corner = vec2f(f32((index << 1u) & 2u), f32(index & 2u)) * 2.0 - 1.0;
  var out: SkyOut;
  out.position = vec4f(corner, 1.0, 1.0);
  out.ndc = corner;
  return out;
}

// As material.wgsl; keep the two in step.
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

fn linearToSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}

@fragment
fn fs(in: SkyOut) -> @location(0) vec4f {
  if (frame.backdrop.x > 0.5) {
    // How much wider the view is than the image: cover crops the side that
    // overflows, contain leaves the other one empty.
    let r = frame.background.w / max(frame.backdrop.z, 0.000001);
    var scale = vec2f(1.0);
    if (frame.backdrop.y < 0.5) {
      scale = vec2f(min(r, 1.0), min(1.0 / r, 1.0));
    } else if (frame.backdrop.y < 1.5) {
      scale = vec2f(max(r, 1.0), max(1.0 / r, 1.0));
    }
    let uv = (vec2f(in.ndc.x, -in.ndc.y) * 0.5) * scale + 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
      discard;
    }
    let texel = textureSampleLevel(envTexture, envSampler, uv, 0.0);
    return vec4f(linearToSrgb(texel.rgb) * texel.a, texel.a);
  }
  // The view ray of this pixel, turned into world space.
  let p11 = frame.lightDirection.w;
  let ray = normalize(vec3f(in.ndc.x * frame.background.w / p11, in.ndc.y / p11, -1.0));
  let d = vec3f(dot(frame.view[0].xyz, ray), dot(frame.view[1].xyz, ray), dot(frame.view[2].xyz, ray));
  let blur = frame.background.y;
  var color: vec3f;
  if (frame.background.z > 0.5) {
    let u = atan2(d.z, d.x) / (2.0 * PI) + 0.5 + frame.envParams.z;
    let v = 0.5 - asin(clamp(d.y, -1.0, 1.0)) / PI;
    let last = frame.envParams.y;
    color = textureSampleLevel(envTexture, envSampler, vec2f(u, v), blur * max(last - 2.0, 0.0)).rgb;
  } else {
    let soft = mix(0.04, 1.0, blur);
    let up = smoothstep(-soft, soft, d.y);
    let body = mix(frame.envGround.rgb, frame.envSky.rgb, up);
    let band = 1.0 - smoothstep(0.0, mix(0.2, 1.0, blur), abs(d.y));
    color = mix(body, frame.envHorizon.rgb, band * (1.0 - 0.5 * blur));
  }
  color *= frame.background.x * frame.sky.w;
  if (frame.background.z > 1.5) {
    // A high dynamic range map holds light far above 1: bring it into range as the scene is.
    return vec4f(linearToSrgb(toneMap(color)), 1.0);
  }
  return vec4f(linearToSrgb(clamp(color, vec3f(0.0), vec3f(1.0))), 1.0);
}
