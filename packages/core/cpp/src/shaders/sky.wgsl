// The environment drawn as the backdrop: one triangle over the whole view,
// behind everything (no depth test or write, drawn first).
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
  envParams: vec4f,       // intensity, the map's last mip level, rotation (turns), mode
  background: vec4f,      // brightness, blur (0-1), 1 when there is a map, aspect ratio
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

fn linearToSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}

@fragment
fn fs(in: SkyOut) -> @location(0) vec4f {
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
  return vec4f(linearToSrgb(clamp(color, vec3f(0.0), vec3f(1.0))), 1.0);
}
