struct Frame {
  transform: mat4x4f,
};

@group(0) @binding(0) var<uniform> frame: Frame;

struct VSOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec3f,
};

@vertex
fn vs(@location(0) position: vec2f, @location(1) color: vec3f) -> VSOut {
  var out: VSOut;
  out.position = frame.transform * vec4f(position, 0.0, 1.0);
  out.color = color;
  return out;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4f {
  return vec4f(in.color, 1.0);
}
