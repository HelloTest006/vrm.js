import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { translateWgsl, WgslError } from './glsl.ts';

const shader = (name: string): string => readFileSync(new URL(`../../../core/cpp/src/shaders/${name}.wgsl`, import.meta.url), 'utf8');

/** Wraps a snippet of module-scope WGSL with a trivial vertex and fragment stage. */
function translate(body: string, fragmentBody = 'return vec4f(1.0);'): { vertex: string; fragment: string } {
  return translateWgsl(
    `${body}
     @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i)); }
     @fragment fn fs() -> @location(0) vec4f { ${fragmentBody} }`,
    { vertex: 'vs', fragment: 'fs' },
  );
}

describe('WGSL to GLSL', () => {
  it('translates the built-in shaders', () => {
    const material = shader('material');
    const main = translateWgsl(material, { vertex: 'vs', fragment: 'fs' });
    expect(main.uniformBlocks).toEqual([{ name: 'wg_ub_frame', group: 0, binding: 0 }]);
    expect(main.storageBuffers.map((b) => b.binding).sort()).toEqual([1, 2, 3, 4]);
    // Nine material textures, the shadow map and the environment map, each paired with its sampler.
    expect(main.textures).toHaveLength(11);
    expect(main.textures.filter((t) => t.group === 2)).toMatchObject([
      { binding: 0, sampler: { group: 2, binding: 1 } },
      { binding: 2, sampler: { group: 2, binding: 3 } },
    ]);
    expect(main.usesBaseVertex && main.usesFirstInstance).toBe(true);
    expect(main.vertex).toContain('const uint VARIANT = 0u;');
    expect(translateWgsl(material, { vertex: 'vs', fragment: 'fs', constants: { VARIANT: 1 } }).vertex).toContain('const uint VARIANT = 1u;');
    // A depth-only caster has no fragment code and reads no material data.
    const caster = translateWgsl(material, { vertex: 'vsShadow', fragment: null });
    expect(caster.textures).toEqual([]);
    expect(caster.fragment).toContain('void main() {}');

    // Without compute the skinned vertex arrives as attributes; nothing is
    // pulled from the vertex storage buffer (binding 3) and no base vertex is needed.
    const input = translateWgsl(material, { vertex: 'vsInput', fragment: 'fs' });
    expect(input.attributes).toEqual([
      { name: 'wg_a0', location: 0, integer: false },
      { name: 'wg_a1', location: 1, integer: false },
      { name: 'wg_a2', location: 2, integer: true },
      { name: 'wg_a3', location: 3, integer: false },
      { name: 'wg_a4', location: 4, integer: false },
    ]);
    expect(input.storageBuffers.map((b) => b.binding).sort()).toEqual([1, 2]);
    expect(input.usesBaseVertex).toBe(false);
    expect(input.usesFirstInstance).toBe(true);
    expect(input.fragment).toBe(main.fragment);
    const casterInput = translateWgsl(material, { vertex: 'vsShadowInput', fragment: null });
    expect(casterInput.attributes).toHaveLength(3);
    expect(casterInput.storageBuffers).toEqual([]);
    // The lights are arrays in the frame uniform block.
    expect(main.fragment).toContain('vec4[16] lightPositions;');

    const skin = translateWgsl(shader('skin_feedback'), { vertex: 'vs', fragment: null, feedback: true });
    expect(skin.feedbackVaryings).toEqual(['wg_v0', 'wg_v1']);
    expect(skin.attributes).toEqual([
      { name: 'wg_a0', location: 0, integer: false },
      { name: 'wg_a1', location: 1, integer: false },
      { name: 'wg_a2', location: 2, integer: true },
      { name: 'wg_a3', location: 3, integer: false },
    ]);
  });

  it('keeps WebGPU clip space: y down, depth 0 to 1', () => {
    const { vertex } = translate('');
    expect(vertex).toContain('gl_Position.y = -gl_Position.y;');
    expect(vertex).toContain('gl_Position.z = 2.0 * gl_Position.z - gl_Position.w;');
    expect(vertex).toContain('uint(gl_VertexID + wg_baseVertex)');
  });

  it('reads storage buffers at WGSL layout offsets, loading only what is used', () => {
    const { fragment } = translate(
      `struct Item { a: f32, b: vec3f, c: vec2u, d: array<vec4f, 2>, e: mat3x3f };
       @group(0) @binding(0) var<storage, read> items: array<Item>;
       @group(0) @binding(1) var<storage, read> words: array<u32>;`,
      `let i = words[3];
       let b = items[i].b;          // offset 16
       let c = items[i].c.y;        // offset 32 + 4
       let d = items[2].d[1];       // 2 * 128 + 48 + 16 bytes
       let e = items[i].e;          // offset 80, columns 16 bytes apart
       return vec4f(b + e[0], f32(c)) + d + vec4f(items[i].a);`,
    );
    expect(fragment).toContain('uint i = wg_load_uint(wg_sb_words, 3u);');
    // Item is 128 bytes (32 words): a at 0, b at 16, c at 32, d at 48, e at 80.
    expect(fragment).toContain('wg_load_vec3(wg_sb_items, i * 32u + 4u)');
    expect(fragment).toContain('wg_load_uint(wg_sb_items, i * 32u + 8u + 1u)');
    expect(fragment).toContain('wg_load_vec4(wg_sb_items, 80u)');
    expect(fragment).toContain('wg_load_mat3(wg_sb_items, i * 32u + 20u)');
    expect(fragment).toContain('return mat3(wg_load_vec3(b, w + 0u), wg_load_vec3(b, w + 4u), wg_load_vec3(b, w + 8u));');
    // No whole-struct load was needed.
    expect(fragment).not.toContain('wg_load_Item');
  });

  it('settles abstract numbers and folds constants', () => {
    const { fragment } = translate(
      'const N = 4; const HALF = 0.5; const BIG: u32 = 0xffffffffu; override FLAG: u32 = 0u;',
      `var x: f32 = 1;
       var u = 2u + N;
       let v = vec3f(1, HALF, N);
       let s = select(1, 2, FLAG == 0u);
       let big = BIG >> 1;
       x += f32(u) * 2 + f32(s) + f32(big);
       return vec4f(v * x, 1);`,
    );
    expect(fragment).toContain('float x = 1.0;');
    expect(fragment).toContain('uint u = (2u + 4u);');
    expect(fragment).toContain('vec3 v = vec3(1.0, 0.5, 4.0);');
    expect(fragment).toContain('int s = 2;');  // the override folds the select
    expect(fragment).toContain('(BIG >> 1u)');
    expect(fragment).toContain('* 2.0)');
  });

  it('maps builtins that differ between the languages', () => {
    const { fragment } = translate(
      'var<private> counter: i32 = 0;',
      `let a = vec3f(1.0, -2.0, 3.0);
       let m = select(vec3f(0.0), a, a > vec3f(0.0));
       let n = select(vec3u(0u), vec3u(1u), a > vec3f(0.0));
       let bits = bitcast<u32>(a.x) + bitcast<vec3u>(a).y;
       let r = a % vec3f(2.0);
       let d = dpdx(a.x) + inverseSqrt(a.z) + fract(a.y) + atan2(a.x, a.y);
       counter++;
       return vec4f(m + r + vec3f(n), d + f32(bits) + f32(counter));`,
    );
    expect(fragment).toContain('mix(vec3(0.0), a, greaterThan(a, vec3(0.0)))');
    expect(fragment).toContain('wg_select_uvec3(uvec3(0u), uvec3(1u), greaterThan(a, vec3(0.0)))');
    expect(fragment).toContain('floatBitsToUint(a.x)');
    expect(fragment).toContain('wg_fmod_vec3(a, vec3(2.0))');
    expect(fragment).toContain('dFdx(a.x)');
    expect(fragment).toContain('inversesqrt(a.z)');
    expect(fragment).toContain('atan(a.x, a.y)');
    expect(fragment).toContain('int counter = 0;');
  });

  it('combines each texture with the sampler it is used with', () => {
    const p = translateWgsl(
      `@group(1) @binding(0) var t: texture_2d<f32>;
       @group(1) @binding(1) var layers: texture_2d_array<f32>;
       @group(1) @binding(2) var s: sampler;
       @group(1) @binding(3) var depth: texture_depth_2d;
       @group(1) @binding(4) var cmp: sampler_comparison;
       @vertex fn vs() -> @builtin(position) vec4f { return textureSampleLevel(t, s, vec2f(0.5), 0.0); }
       @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
         let a = textureSample(layers, s, p.xy, 2u);
         let b = textureSampleCompareLevel(depth, cmp, p.xy, 0.5);
         let c = textureLoad(t, vec2u(1u, 2u), 0);
         return a * b + c;
       }`,
      { vertex: 'vs', fragment: 'fs' },
    );
    expect(p.vertex).toContain('textureLod(wg_t_s, vec2(0.5), 0.0)');
    expect(p.fragment).toContain('texture(wg_layers_s, vec3(p.xy, float(2u)))');
    expect(p.fragment).toContain('textureLod(wg_depth_cmp, vec3(p.xy, 0.5), 0.0)');
    expect(p.fragment).toContain('texelFetch(wg_t, ivec2(uvec2(1u, 2u)), int(0))');
    expect(p.fragment).toContain('uniform highp sampler2DShadow wg_depth_cmp;');
    expect(p.textures).toEqual([
      { name: 'wg_t_s', group: 1, binding: 0, sampler: { group: 1, binding: 2 } },
      { name: 'wg_layers_s', group: 1, binding: 1, sampler: { group: 1, binding: 2 } },
      { name: 'wg_depth_cmp', group: 1, binding: 3, sampler: { group: 1, binding: 4 } },
      { name: 'wg_t', group: 1, binding: 0, sampler: null },
    ]);
  });

  it('passes varyings by location and renames GLSL keywords', () => {
    const p = translateWgsl(
      `struct Out { @builtin(position) position: vec4f, @location(1) uv: vec2f, @location(0) @interpolate(flat) id: u32 };
       fn input(sample: f32) -> f32 { var out = sample; out *= 2.0; return out; }
       @vertex fn vs(@location(0) position: vec3f, @location(2) joints: vec4u) -> Out {
         var out: Out;
         out.position = vec4f(position, input(1.0));
         out.id = joints.x;
         return out;
       }
       @fragment fn fs(in: Out, @builtin(front_facing) front: bool) -> @location(0) vec4f {
         if (!front) { discard; }
         return vec4f(in.uv, f32(in.id), in.position.x);
       }`,
      { vertex: 'vs', fragment: 'fs' },
    );
    expect(p.vertex).toContain('layout(location = 2) in uvec4 wg_a2;');
    expect(p.vertex).toContain('flat out uint wg_v0;');
    expect(p.vertex).toContain('float input_(float sample_)');
    expect(p.vertex).toContain('float out_ = sample_;');
    expect(p.fragment).toContain('flat in uint wg_v0;');
    expect(p.fragment).toContain('wg_in0.position = gl_FragCoord;');
    expect(p.fragment).toContain('fs(wg_in0, gl_FrontFacing)');
    // Unused functions and globals are left out of a stage.
    expect(p.fragment).not.toContain('input_');
  });

  it('reports type errors with the WGSL line', () => {
    const bad = (body: string): WgslError => {
      try {
        translate('', body);
      } catch (error) {
        if (error instanceof WgslError) return error;
        throw error;
      }
      throw new Error('expected a WgslError');
    };
    expect(bad('return vec3f(1.0);').message).toMatch(/expected vec4<f32> but got vec3<f32>/);
    expect(bad('\n\nlet x: u32 = 1.5;\nreturn vec4f(0.0);').line).toBe(5);
    expect(bad('return vec4f(missing);').message).toMatch(/unknown name 'missing'/);
    expect(bad('let x = 1.0; x = 2.0; return vec4f(x);').message).toMatch(/cannot assign to 'x'/);
    expect(bad('return nope(1.0);').message).toMatch(/unknown function 'nope'/);
  });

  it('rejects what WebGL2 cannot do', () => {
    const fails = (source: string, pattern: RegExp): void => {
      expect(() => translate(source)).toThrow(pattern);
    };
    fails('@group(0) @binding(0) var<storage, read_write> out: array<f32>;', /writable storage buffer/);
    fails('@group(0) @binding(0) var<storage, read> a: array<atomic<i32>>;', /atomics are not supported/);
    expect(() => translateWgsl('@compute @workgroup_size(1) fn main() {}', { vertex: 'main', fragment: null })).toThrow(/no @vertex function/);
    expect(() => translate('fn a() -> f32 { return b(); } fn b() -> f32 { return a(); }', 'return vec4f(a());')).toThrow(/recursion/);
  });
});
