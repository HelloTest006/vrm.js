// Post-processing: full-view passes over the finished picture. One shader,
// four passes (VARIANT):
//   1  the bright parts of the scene, at half size (the start of the bloom)
//   2  halves the bloom again
//   3  doubles it, laid over the level above by the blend (alpha: the radius)
//   4  the picture itself: scene + bloom, colour adjustments, vignette, grain
// Colours are as the scene pass wrote them: sRGB encoded and multiplied by
// alpha (the canvas may be see-through), and they stay that way.

override VARIANT: u32 = 0u;

struct Post {
  bloom: vec4f,     // strength, threshold, radius (0-1)
  vignette: vec4f,  // amount, radius where it starts (0-1, 1 = the corners)
  color: vec4f,     // brightness, contrast, saturation, grain
  tint: vec4f,      // rgb: multiplied in, w: time in seconds
};

@group(0) @binding(0) var<uniform> post: Post;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var sourceSampler: sampler;
@group(0) @binding(3) var glow: texture_2d<f32>;

struct PostOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs(@builtin(vertex_index) index: u32) -> PostOut {
  let corner = vec2f(f32((index << 1u) & 2u), f32(index & 2u)) * 2.0 - 1.0;
  var out: PostOut;
  out.position = vec4f(corner, 0.0, 1.0);
  out.uv = vec2f(corner.x * 0.5 + 0.5, 0.5 - corner.y * 0.5);
  return out;
}

fn tap(uv: vec2f) -> vec4f {
  return textureSampleLevel(source, sourceSampler, uv, 0.0);
}

// Halving: the centre and four diagonal neighbours (dual filtering).
fn down(uv: vec2f) -> vec4f {
  let t = 1.0 / vec2f(textureDimensions(source));
  var sum = tap(uv) * 4.0;
  sum += tap(uv + vec2f(-t.x, -t.y));
  sum += tap(uv + vec2f(t.x, -t.y));
  sum += tap(uv + vec2f(-t.x, t.y));
  sum += tap(uv + vec2f(t.x, t.y));
  return sum / 8.0;
}

// Doubling: a tent over eight neighbours.
fn up(uv: vec2f) -> vec4f {
  let t = 1.0 / vec2f(textureDimensions(source));
  var sum = tap(uv + vec2f(-2.0 * t.x, 0.0));
  sum += tap(uv + vec2f(2.0 * t.x, 0.0));
  sum += tap(uv + vec2f(0.0, -2.0 * t.y));
  sum += tap(uv + vec2f(0.0, 2.0 * t.y));
  sum += tap(uv + vec2f(-t.x, t.y)) * 2.0;
  sum += tap(uv + vec2f(t.x, t.y)) * 2.0;
  sum += tap(uv + vec2f(-t.x, -t.y)) * 2.0;
  sum += tap(uv + vec2f(t.x, -t.y)) * 2.0;
  return sum / 12.0;
}

fn hash(p: vec2f) -> f32 {
  let q = fract(vec3f(p.x, p.y, p.x) * 0.1031);
  let r = q + dot(q, vec3f(q.y, q.z, q.x) + 33.33);
  return fract((r.x + r.y) * r.z);
}

@fragment
fn fs(in: PostOut) -> @location(0) vec4f {
  if (VARIANT == 1u) {
    let c = down(in.uv).rgb;
    let brightest = max(c.r, max(c.g, c.b));
    let threshold = post.bloom.y;
    return vec4f(c * smoothstep(threshold - 0.1, threshold + 0.1, brightest), 1.0);
  }
  if (VARIANT == 2u) {
    return vec4f(down(in.uv).rgb, 1.0);
  }
  if (VARIANT == 3u) {
    return vec4f(up(in.uv).rgb, post.bloom.z);
  }

  let scene = tap(in.uv);
  var alpha = scene.a;
  var c = scene.rgb / max(alpha, 0.0001);
  c *= post.color.x;
  c = (c - 0.5) * post.color.y + 0.5;
  let grey = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  c = mix(vec3f(grey), c, post.color.z);
  c = clamp(c * post.tint.rgb, vec3f(0.0), vec3f(1.0));
  // Vignette: darker towards the corners.
  let away = length(in.uv - 0.5) * 1.41421356;
  c *= 1.0 - post.vignette.x * smoothstep(post.vignette.y, 1.2, away);
  c *= alpha;
  // Bloom: laid over as light (a screen blend); on a see-through canvas it shows as a glow.
  let light = textureSampleLevel(glow, sourceSampler, in.uv, 0.0).rgb * post.bloom.x;
  c = c + light - c * light;
  let glowAlpha = clamp(max(light.r, max(light.g, light.b)), 0.0, 1.0);
  alpha = alpha + glowAlpha - alpha * glowAlpha;
  // Film grain.
  let noise = hash(in.position.xy + fract(post.tint.w) * 311.0) - 0.5;
  c += noise * post.color.w * alpha;
  return vec4f(clamp(c, vec3f(0.0), vec3f(alpha)), alpha);
}
