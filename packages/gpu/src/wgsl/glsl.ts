// WGSL to GLSL ES 3.00, for the WebGL2 backend.
//
// The translation keeps WebGPU's conventions so the same shader source works
// unchanged on both backends:
// - Clip space: gl_Position gets y negated and z remapped from [0, 1] to
//   [-1, 1]. The backend renders into an offscreen framebuffer upside down
//   (relative to GL) and flips when presenting, so framebuffer y, fragment
//   coordinates, derivatives and texture rows all run as in WebGPU. Flipping
//   y reverses the winding, so the backend sets gl.frontFace(gl.CW).
// - Uniform buffers become std140 uniform blocks (WGSL's uniform layout and
//   std140 agree for the types allowed there).
// - Read-only storage buffers become RGBA32UI textures, STORAGE_ROW_TEXELS
//   texels (16 bytes each) per row, holding the buffer's bytes in order.
//   Reads are rewritten into texel loads at WGSL storage layout offsets;
//   field and element accesses load only what they touch.
// - Each texture/sampler pair used together becomes one combined sampler
//   uniform; the backend binds the texture and a sampler object to its unit.
// - @builtin(vertex_index) and @builtin(instance_index) add the uniforms
//   wg_baseVertex and wg_firstInstance, which the backend sets per draw
//   (WebGL2 has no base vertex or first instance).
// - Overrides become constants with the pipeline's values.
// - Compute shaders, atomics, pointers and writable storage are rejected.

import { parseWgsl, WgslError, type Decl, type Expr, type FnDecl, type Stmt, type StructDecl, type TypeNode } from './parse.ts';

export { WgslError } from './parse.ts';

/** Texels per row of a storage buffer's texture. */
export const STORAGE_ROW_TEXELS = 1024;

export interface GlslProgram {
  vertex: string;
  fragment: string;
  /** Uniform block name for each WGSL uniform buffer. */
  uniformBlocks: Array<{ name: string; group: number; binding: number }>;
  /** usampler2D uniform name for each storage buffer. */
  storageBuffers: Array<{ name: string; group: number; binding: number }>;
  /** Combined sampler uniforms: texture binding, plus the sampler binding (null for texelFetch). */
  textures: Array<{ name: string; group: number; binding: number; sampler: { group: number; binding: number } | null }>;
  /** Vertex inputs by location. */
  attributes: Array<{ name: string; location: number; integer: boolean }>;
  /** Transform feedback varyings in location order (feedback programs only). */
  feedbackVaryings: string[];
  usesBaseVertex: boolean;
  usesFirstInstance: boolean;
}

export interface TranslateOptions {
  vertex: string;
  /** Fragment entry point; null for a fragment stage that writes nothing. */
  fragment: string | null;
  /** Override values (WGSL `override` declarations). */
  constants?: Record<string, number>;
  /** Capture the vertex outputs with transform feedback instead of rasterizing. */
  feedback?: boolean;
}

// ---------------------------------------------------------------------------
// Types

type Scalar = 'f32' | 'i32' | 'u32' | 'bool' | 'aint' | 'afloat';

type Type =
  | { k: 'scalar'; s: Scalar }
  | { k: 'vec'; n: number; s: Scalar }
  | { k: 'mat'; c: number; r: number }
  | { k: 'array'; elem: Type; n: number | null }
  | { k: 'struct'; name: string }
  | { k: 'texture'; dim: '2d' | '2d_array' | 'depth_2d' | 'depth_2d_array' | 'cube' | '3d' }
  | { k: 'sampler'; comparison: boolean }
  | { k: 'void' };

const F32: Type = { k: 'scalar', s: 'f32' };
const I32: Type = { k: 'scalar', s: 'i32' };
const U32: Type = { k: 'scalar', s: 'u32' };
const BOOL: Type = { k: 'scalar', s: 'bool' };
const VOID: Type = { k: 'void' };
const vec = (n: number, s: Scalar): Type => ({ k: 'vec', n, s });

const isAbstract = (s: Scalar): boolean => s === 'aint' || s === 'afloat';
const scalarOf = (t: Type): Scalar | null => (t.k === 'scalar' || t.k === 'vec' ? t.s : t.k === 'mat' ? 'f32' : null);

function sameType(a: Type, b: Type): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function typeName(t: Type): string {
  switch (t.k) {
    case 'scalar':
      return t.s === 'aint' ? 'abstract-int' : t.s === 'afloat' ? 'abstract-float' : t.s;
    case 'vec':
      return `vec${t.n}<${t.s}>`;
    case 'mat':
      return `mat${t.c}x${t.r}<f32>`;
    case 'array':
      return `array<${typeName(t.elem)}${t.n === null ? '' : `, ${t.n}`}>`;
    case 'struct':
      return t.name;
    case 'texture':
      return `texture_${t.dim}`;
    case 'sampler':
      return t.comparison ? 'sampler_comparison' : 'sampler';
    case 'void':
      return 'void';
  }
}

const SCALAR_GLSL: Record<string, string> = { f32: 'float', i32: 'int', u32: 'uint', bool: 'bool', aint: 'int', afloat: 'float' };
const VEC_PREFIX: Record<string, string> = { f32: '', i32: 'i', u32: 'u', bool: 'b', aint: 'i', afloat: '' };

// GLSL keywords and built-in function names a WGSL identifier must not take.
const RESERVED = new Set(
  (
    'attribute const uniform varying layout centroid flat smooth noperspective break continue do for while switch case ' +
    'default if else in out inout float int void bool true false invariant discard return mat2 mat3 mat4 mat2x2 mat2x3 ' +
    'mat2x4 mat3x2 mat3x3 mat3x4 mat4x2 mat4x3 mat4x4 vec2 vec3 vec4 ivec2 ivec3 ivec4 bvec2 bvec3 bvec4 uint uvec2 ' +
    'uvec3 uvec4 lowp mediump highp precision sampler2D sampler3D samplerCube sampler2DShadow samplerCubeShadow ' +
    'sampler2DArray sampler2DArrayShadow isampler2D isampler3D isamplerCube isampler2DArray usampler2D usampler3D ' +
    'usamplerCube usampler2DArray struct asm class union enum typedef template this goto inline noinline volatile ' +
    'public static extern external interface long short double half fixed unsigned superp input output hvec2 hvec3 ' +
    'hvec4 dvec2 dvec3 dvec4 fvec2 fvec3 fvec4 sampler3DRect filter image1D image2D image3D imageCube iimage1D ' +
    'iimage2D iimage3D iimageCube uimage1D uimage2D uimage3D uimageCube image1DArray image2DArray iimage1DArray ' +
    'iimage2DArray uimage1DArray uimage2DArray imageBuffer iimageBuffer uimageBuffer sampler1D sampler1DShadow ' +
    'sampler1DArray sampler1DArrayShadow isampler1D isampler1DArray usampler1D usampler1DArray sampler2DRect ' +
    'sampler2DRectShadow isampler2DRect usampler2DRect samplerBuffer isamplerBuffer usamplerBuffer sampler2DMS ' +
    'isampler2DMS usampler2DMS sampler2DMSArray isampler2DMSArray usampler2DMSArray sizeof cast namespace using ' +
    'resource patch sample subroutine common partition active buffer shared coherent restrict readonly writeonly ' +
    'atomic_uint main ' +
    // Built-in functions (a local of the same name would hide them).
    'radians degrees sin cos tan asin acos atan sinh cosh tanh asinh acosh atanh pow exp log exp2 log2 sqrt ' +
    'inversesqrt abs sign floor trunc round roundEven ceil fract mod min max clamp mix step smoothstep isnan isinf ' +
    'floatBitsToInt floatBitsToUint intBitsToFloat uintBitsToFloat packSnorm2x16 unpackSnorm2x16 packUnorm2x16 ' +
    'unpackUnorm2x16 packHalf2x16 unpackHalf2x16 length distance dot cross normalize faceforward reflect refract ' +
    'matrixCompMult outerProduct transpose determinant inverse lessThan lessThanEqual greaterThan greaterThanEqual ' +
    'equal notEqual any all not textureSize texture textureProj textureLod textureOffset texelFetch ' +
    'texelFetchOffset textureProjOffset textureLodOffset textureProjLod textureProjLodOffset textureGrad ' +
    'textureGradOffset textureProjGrad textureProjGradOffset dFdx dFdy fwidth'
  ).split(' '),
);

function glslIdent(name: string): string {
  if (RESERVED.has(name) || name.startsWith('gl_') || name.startsWith('wg_') || name.includes('__')) return `${name}_`;
  return name;
}

// ---------------------------------------------------------------------------
// Layout (WGSL storage address space)

interface Layout {
  align: number;
  size: number;
}

// ---------------------------------------------------------------------------
// Translation

interface Value {
  code: string;
  type: Type;
  /** Compile-time value of abstract numbers (and of other constant scalars, when known). */
  value?: number | boolean;
}

/** An access into a storage buffer that has not been loaded yet. */
interface StoragePath {
  buffer: string;   // the usampler2D uniform
  offset: string;   // word offset expression (uint)
  type: Type;
}

interface Global {
  decl: Decl;
  kind: 'uniform' | 'storage' | 'texture' | 'sampler' | 'private' | 'const' | 'override' | 'abstract';
  type: Type;
  glsl: string;
  value?: number | boolean;
  group?: number;
  binding?: number;
}

interface Local {
  type: Type;
  glsl: string;
  value?: number | boolean;  // for constants
}

interface Signature {
  params: Type[];
  ret: Type;
}

class Translator {
  readonly structs = new Map<string, StructDecl>();
  readonly aliases = new Map<string, TypeNode>();
  readonly globals = new Map<string, Global>();
  readonly fns = new Map<string, FnDecl>();
  readonly #signatures = new Map<string, Signature>();
  readonly #constants: Record<string, number>;
  readonly #layouts = new Map<string, Layout>();

  constructor(decls: Decl[], constants: Record<string, number>) {
    this.#constants = constants;
    for (const d of decls) {
      const name = d.name;
      if (this.structs.has(name) || this.aliases.has(name) || this.globals.has(name) || this.fns.has(name)) {
        throw new WgslError(`'${name}' is declared twice`, d.line);
      }
      if (d.k === 'struct') this.structs.set(name, d);
      else if (d.k === 'alias') this.aliases.set(name, d.type);
      else if (d.k === 'fn') this.fns.set(name, d);
    }
    // Globals in order: constants may refer to earlier ones.
    for (const d of decls) {
      if (d.k === 'var') this.#addVar(d);
      else if (d.k === 'const') this.#addConst(d);
    }
  }

  // ---- Declarations ------------------------------------------------------

  #addVar(d: Extract<Decl, { k: 'var' }>): void {
    const type = this.resolve(d.type);
    const attr = (n: string): number | undefined => {
      const a = d.attrs.find((x) => x.name === n);
      return a ? Number(this.constValue(a.args[0]!)) : undefined;
    };
    const group = attr('group');
    const binding = attr('binding');
    let kind: Global['kind'];
    if (d.space === 'uniform') kind = 'uniform';
    else if (d.space === 'storage') {
      if (d.access === 'read_write' || d.access === 'write') throw new WgslError(`writable storage buffer '${d.name}' is not supported in WebGL2`, d.line);
      kind = 'storage';
    } else if (d.space === 'private') kind = 'private';
    else if (d.space === 'workgroup') throw new WgslError('workgroup variables are not supported in WebGL2', d.line);
    else if (type.k === 'texture') kind = 'texture';
    else if (type.k === 'sampler') kind = 'sampler';
    else throw new WgslError(`variable '${d.name}' needs an address space`, d.line);
    if ((kind === 'uniform' || kind === 'storage' || kind === 'texture' || kind === 'sampler') && (group === undefined || binding === undefined)) {
      throw new WgslError(`resource '${d.name}' needs @group and @binding`, d.line);
    }
    const glsl = kind === 'storage' ? `wg_sb_${d.name}` : glslIdent(d.name);
    this.globals.set(d.name, { decl: d, kind, type, glsl, group, binding });
  }

  #addConst(d: Extract<Decl, { k: 'const' }>): void {
    let value: number | boolean | undefined;
    let type: Type;
    if (d.override) {
      if (!d.type) throw new WgslError(`override '${d.name}' needs a type`, d.line);
      type = this.resolve(d.type);
      const given = this.#constants[d.name];
      if (given !== undefined) value = type.k === 'scalar' && type.s === 'bool' ? given !== 0 : given;
      else if (d.init) value = this.constValue(d.init);
      else throw new WgslError(`override '${d.name}' has no value`, d.line);
      this.globals.set(d.name, { decl: d, kind: 'override', type, glsl: glslIdent(d.name), value });
      return;
    }
    if (!d.init) throw new WgslError(`const '${d.name}' needs a value`, d.line);
    const v = this.expr(d.init, new Scope(null));
    if (!d.type && v.type.k === 'scalar' && isAbstract(v.type.s)) {
      // Abstract constants are substituted where they are used.
      this.globals.set(d.name, { decl: d, kind: 'abstract', type: v.type, glsl: '', value: v.value });
      return;
    }
    type = d.type ? this.resolve(d.type) : concreteType(v.type);
    if (v.value !== undefined) value = v.value;
    this.globals.set(d.name, { decl: d, kind: 'const', type, glsl: glslIdent(d.name), value });
  }

  /** Evaluates a constant expression (attribute arguments, array sizes). */
  constValue(e: Expr): number | boolean {
    const v = this.expr(e, new Scope(null));
    if (v.value === undefined) throw new WgslError('expected a constant expression', e.line);
    return v.value;
  }

  // ---- Types --------------------------------------------------------------

  resolve(node: TypeNode): Type {
    const { name, args, line } = node;
    const alias = this.aliases.get(name);
    if (alias) return this.resolve(alias);
    if (this.structs.has(name)) return { k: 'struct', name };
    const elem = (): Scalar => {
      const a = args[0];
      if (!a || 'k' in a) throw new WgslError(`'${name}' needs a component type`, line);
      const t = this.resolve(a);
      if (t.k !== 'scalar') throw new WgslError(`'${name}' needs a scalar component type`, line);
      return t.s;
    };
    switch (name) {
      case 'f32':
      case 'i32':
      case 'u32':
      case 'bool':
        return { k: 'scalar', s: name };
      case 'f16':
        throw new WgslError('f16 is not supported', line);
      case 'array': {
        const elemNode = args[0];
        if (!elemNode || 'k' in elemNode) throw new WgslError('array needs an element type', line);
        const sizeArg = args[1];
        let n: number | null = null;
        if (sizeArg) {
          // A bare name in a template list parses as a type: look it up as a constant.
          const sizeExpr: Expr = !('k' in sizeArg) ? { k: 'ident', name: sizeArg.name, line } : sizeArg;
          n = Number(this.constValue(sizeExpr));
        }
        return { k: 'array', elem: this.resolve(elemNode), n };
      }
      case 'atomic':
        throw new WgslError('atomics are not supported in WebGL2', line);
      case 'ptr':
        throw new WgslError('pointers are not supported in WebGL2', line);
      case 'sampler':
        return { k: 'sampler', comparison: false };
      case 'sampler_comparison':
        return { k: 'sampler', comparison: true };
      case 'texture_2d':
        return { k: 'texture', dim: '2d' };
      case 'texture_2d_array':
        return { k: 'texture', dim: '2d_array' };
      case 'texture_depth_2d':
        return { k: 'texture', dim: 'depth_2d' };
      case 'texture_depth_2d_array':
        return { k: 'texture', dim: 'depth_2d_array' };
      case 'texture_cube':
        return { k: 'texture', dim: 'cube' };
      case 'texture_3d':
        return { k: 'texture', dim: '3d' };
    }
    let m = /^vec([234])([fiuh]?)$/.exec(name);
    if (m) {
      const s = m[2] ? ({ f: 'f32', i: 'i32', u: 'u32', h: 'f16' } as const)[m[2] as 'f'] : elem();
      if ((s as string) === 'f16') throw new WgslError('f16 is not supported', line);
      return vec(Number(m[1]), s);
    }
    m = /^mat([234])x([234])([fh]?)$/.exec(name);
    if (m) {
      if (m[3] === 'h' || (!m[3] && elem() !== 'f32')) throw new WgslError('only f32 matrices are supported', line);
      return { k: 'mat', c: Number(m[1]), r: Number(m[2]) };
    }
    throw new WgslError(`unknown type '${name}'`, line);
  }

  glslType(t: Type): string {
    switch (t.k) {
      case 'scalar':
        return SCALAR_GLSL[t.s]!;
      case 'vec':
        return `${VEC_PREFIX[t.s]}vec${t.n}`;
      case 'mat':
        return t.c === t.r ? `mat${t.c}` : `mat${t.c}x${t.r}`;
      case 'array':
        if (t.n === null) throw new Error('runtime-sized array outside a storage buffer');
        return `${this.glslType(t.elem)}[${t.n}]`;
      case 'struct':
        return glslIdent(t.name);
      case 'void':
        return 'void';
      default:
        throw new Error(`no GLSL type for ${typeName(t)}`);
    }
  }

  layout(t: Type): Layout {
    switch (t.k) {
      case 'scalar':
        return { align: 4, size: 4 };
      case 'vec':
        return { align: t.n === 2 ? 8 : 16, size: t.n * 4 };
      case 'mat': {
        const col = this.layout(vec(t.r, 'f32'));
        return { align: col.align, size: t.c * col.align };
      }
      case 'array': {
        const e = this.layout(t.elem);
        const stride = Math.ceil(e.size / e.align) * e.align;
        return { align: e.align, size: (t.n ?? 0) * stride };
      }
      case 'struct': {
        const cached = this.#layouts.get(t.name);
        if (cached) return cached;
        let offset = 0;
        let align = 1;
        for (const m of this.structs.get(t.name)!.members) {
          const l = this.layout(this.resolve(m.type));
          offset = Math.ceil(offset / l.align) * l.align + l.size;
          align = Math.max(align, l.align);
        }
        const result = { align, size: Math.ceil(offset / align) * align };
        this.#layouts.set(t.name, result);
        return result;
      }
      default:
        throw new Error(`${typeName(t)} has no memory layout`);
    }
  }

  stride(t: Type): number {
    const l = this.layout(t);
    return Math.ceil(l.size / l.align) * l.align;
  }

  /** Byte offset and type of a struct member. */
  member(structName: string, field: string, line: number): { offset: number; type: Type } {
    let offset = 0;
    for (const m of this.structs.get(structName)!.members) {
      const type = this.resolve(m.type);
      const l = this.layout(type);
      offset = Math.ceil(offset / l.align) * l.align;
      if (m.name === field) return { offset, type };
      offset += l.size;
    }
    throw new WgslError(`'${structName}' has no member '${field}'`, line);
  }

  signature(name: string): Signature {
    let sig = this.#signatures.get(name);
    if (!sig) {
      const fn = this.fns.get(name)!;
      sig = { params: fn.params.map((p) => this.resolve(p.type)), ret: fn.ret ? this.resolve(fn.ret) : VOID };
      this.#signatures.set(name, sig);
    }
    return sig;
  }

  // ---- Expressions --------------------------------------------------------

  /** Set while emitting a function: what it references, for reachability. */
  uses: Set<string> | null = null;
  /** Combined samplers referenced: key `${texture}|${sampler}`. */
  readonly combined = new Map<string, { name: string; texture: string; sampler: string | null; type: string }>();
  /** Helpers needed (loads, select, fmod...): name -> GLSL source. */
  readonly helpers = new Map<string, string>();
  readonly helperOrder: string[] = [];
  stage: 'vertex' | 'fragment' = 'vertex';

  #helper(name: string, make: () => string): string {
    if (!this.helpers.has(name)) {
      this.helpers.set(name, '');  // placeholder against recursion
      const src = make();
      this.helpers.set(name, src);
      this.helperOrder.push(name);
    }
    return name;
  }

  expr(e: Expr, scope: Scope): Value {
    switch (e.k) {
      case 'num':
        return this.#number(e);
      case 'bool':
        return { code: String(e.value), type: BOOL, value: e.value };
      case 'ident':
        return this.#ident(e.name, e.line, scope);
      case 'unary':
        return this.#unary(e.op, this.expr(e.arg, scope), e.line);
      case 'binary':
        return this.#binary(e.op, this.expr(e.l, scope), this.expr(e.r, scope), e.line);
      case 'call':
        return this.#call(e, scope);
      case 'member':
      case 'index': {
        const path = this.storagePath(e, scope);
        if (path) return this.load(path, e.line);
        return e.k === 'member' ? this.#member(this.expr(e.base, scope), e.name, e.line) : this.#index(e, scope);
      }
    }
  }

  #number(e: Extract<Expr, { k: 'num' }>): Value {
    if (e.suffix === 'u') return { code: `${e.value >>> 0}u`, type: U32, value: e.value >>> 0 };
    if (e.suffix === 'i') return { code: String(e.value | 0), type: I32, value: e.value | 0 };
    if (e.suffix === 'f') return { code: floatText(e.value), type: F32, value: e.value };
    if (e.suffix === 'h') throw new WgslError('f16 is not supported', e.line);
    return e.float
      ? { code: floatText(e.value), type: { k: 'scalar', s: 'afloat' }, value: e.value }
      : { code: String(e.value), type: { k: 'scalar', s: 'aint' }, value: e.value };
  }

  #ident(name: string, line: number, scope: Scope): Value {
    const local = scope.find(name);
    if (local) return { code: local.glsl, type: local.type, value: local.value };
    const g = this.globals.get(name);
    if (!g) throw new WgslError(`unknown name '${name}'`, line);
    this.uses?.add(`g:${name}`);
    switch (g.kind) {
      case 'abstract':
        return { code: formatValue(g.value!, g.type), type: g.type, value: g.value };
      case 'override':
        return { code: g.glsl, type: g.type, value: g.value };
      case 'const':
        return { code: g.glsl, type: g.type, value: g.value };
      case 'storage':
        throw new WgslError(`storage buffer '${name}' can only be read element by element in WebGL2`, line);
      case 'texture':
      case 'sampler':
        return { code: name, type: g.type };  // resolved by the texture builtins
      default:
        return { code: g.glsl, type: g.type };
    }
  }

  /** Converts a value to a concrete type, formatting abstract numbers for it. */
  convert(v: Value, to: Type, line: number): string {
    if (sameType(v.type, to)) return v.code;
    if (v.type.k === 'scalar' && isAbstract(v.type.s) && v.value !== undefined) {
      const target = to.k === 'scalar' ? to.s : null;
      if (target === 'f32') return floatText(Number(v.value));
      if (target === 'i32' && v.type.s === 'aint') return String(Number(v.value) | 0);
      if (target === 'u32' && v.type.s === 'aint') {
        if (Number(v.value) < 0) throw new WgslError('negative value for a u32', line);
        return `${Number(v.value) >>> 0}u`;
      }
    }
    if (v.type.k === 'vec' && to.k === 'vec' && v.type.n === to.n && isAbstract(v.type.s)) {
      return `${this.glslType(to)}(${v.code})`;
    }
    throw new WgslError(`expected ${typeName(to)} but got ${typeName(v.type)}`, line);
  }

  /** Concretizes an abstract value to its default type (i32 or f32). */
  concrete(v: Value): Value {
    if (v.type.k === 'scalar' && isAbstract(v.type.s)) {
      const type = v.type.s === 'aint' ? I32 : F32;
      return { code: this.convert(v, type, 0), type, value: v.value };
    }
    return v;
  }

  #unary(op: string, v: Value, line: number): Value {
    const t = v.type;
    if (op === '&' || op === '*') throw new WgslError('pointers are not supported in WebGL2', line);
    if (op === '-') {
      if (t.k === 'scalar' && isAbstract(t.s)) return { code: formatAbstract(-Number(v.value), t.s), type: t, value: -Number(v.value) };
      const value = typeof v.value === 'number' ? -v.value : undefined;
      return { code: `(-${v.code})`, type: t, value };
    }
    if (op === '!') {
      if (t.k === 'vec') return { code: `not(${v.code})`, type: t };
      return { code: `(!${v.code})`, type: t, value: typeof v.value === 'boolean' ? !v.value : undefined };
    }
    if (op === '~') {
      if (t.k === 'scalar' && t.s === 'aint') return { code: String(~Number(v.value)), type: t, value: ~Number(v.value) };
      return { code: `(~${v.code})`, type: t };
    }
    throw new WgslError(`unknown operator '${op}'`, line);
  }

  #binary(op: string, l: Value, r: Value, line: number): Value {
    const ls = scalarOf(l.type);
    const rs = scalarOf(r.type);
    // Constant folding of abstract (and other known scalar) operands.
    if (l.type.k === 'scalar' && r.type.k === 'scalar' && l.value !== undefined && r.value !== undefined) {
      const folded = fold(op, l, r);
      if (folded) {
        if (isAbstract(l.type.s) && isAbstract(r.type.s)) return folded;
        if (folded.type.k === 'scalar' && folded.type.s === 'bool') return folded;
      }
    }
    // An abstract operand takes the other operand's scalar type.
    if (ls && rs && isAbstract(ls) && !isAbstract(rs) && op !== '<<' && op !== '>>') {
      l = { code: this.convert(l, { k: 'scalar', s: rs }, line), type: l.type.k === 'scalar' ? { k: 'scalar', s: rs } : l.type };
    } else if (ls && rs && isAbstract(rs) && !isAbstract(ls)) {
      const target: Scalar = op === '<<' || op === '>>' ? 'u32' : ls;
      r = { code: this.convert(r, { k: 'scalar', s: target }, line), type: r.type.k === 'scalar' ? { k: 'scalar', s: target } : r.type };
    } else if (ls && rs && isAbstract(ls) && isAbstract(rs)) {
      l = this.concrete(l);
      r = this.concrete(r);
    }
    const lt = l.type;
    const rt = r.type;
    const L = l.code;
    const R = r.code;

    if (op === '&&' || op === '||') return { code: `(${L} ${op} ${R})`, type: BOOL };

    if (['==', '!=', '<', '>', '<=', '>='].includes(op)) {
      if (lt.k === 'vec') {
        const fn = { '==': 'equal', '!=': 'notEqual', '<': 'lessThan', '>': 'greaterThan', '<=': 'lessThanEqual', '>=': 'greaterThanEqual' }[op]!;
        return { code: `${fn}(${L}, ${R})`, type: vec(lt.n, 'bool') };
      }
      return { code: `(${L} ${op} ${R})`, type: BOOL };
    }

    if (op === '<<' || op === '>>') return { code: `(${L} ${op} ${R})`, type: lt };

    if (op === '%' && scalarOf(lt) === 'f32') {
      const t = lt.k === 'vec' ? lt : rt;
      const name = this.#helper(`wg_fmod_${this.glslType(t)}`, () => {
        const T = this.glslType(t);
        return `${T} wg_fmod_${T}(${T} a, ${T} b) { return a - b * trunc(a / b); }`;
      });
      return { code: `${name}(${lt.k === 'vec' ? L : `${this.glslType(t)}(${L})`}, ${rt.k === 'vec' ? R : `${this.glslType(t)}(${R})`})`, type: t };
    }

    if (op === '&' || op === '|' || op === '^') {
      if (scalarOf(lt) === 'bool') {
        if (lt.k === 'vec') throw new WgslError(`'${op}' on bool vectors is not supported`, line);
        return { code: op === '^' ? `(${L} != ${R})` : `(${L} ${op}${op} ${R})`, type: BOOL };
      }
      return { code: `(${L} ${op} ${R})`, type: lt.k === 'vec' ? lt : rt };
    }

    // Arithmetic.
    let type: Type;
    if (lt.k === 'mat' && rt.k === 'vec') type = vec(lt.r, 'f32');
    else if (lt.k === 'vec' && rt.k === 'mat') type = vec(rt.c, 'f32');
    else if (lt.k === 'mat' && rt.k === 'mat') type = { k: 'mat', c: rt.c, r: lt.r };
    else if (lt.k === 'mat' || lt.k === 'vec') type = lt;
    else type = rt;
    if (ls && rs && !isAbstract(scalarOf(lt)!) && scalarOf(lt) !== scalarOf(rt)) {
      throw new WgslError(`'${op}' needs matching types, got ${typeName(lt)} and ${typeName(rt)}`, line);
    }
    return { code: `(${L} ${op} ${R})`, type };
  }

  #member(base: Value, name: string, line: number): Value {
    const t = base.type;
    if (t.k === 'struct') {
      const struct = this.structs.get(t.name)!;
      const m = struct.members.find((x) => x.name === name);
      if (!m) throw new WgslError(`'${t.name}' has no member '${name}'`, line);
      return { code: `${base.code}.${glslIdent(name)}`, type: this.resolve(m.type) };
    }
    if (t.k === 'vec') {
      if (!/^([xyzw]{1,4}|[rgba]{1,4})$/.test(name)) throw new WgslError(`invalid swizzle '.${name}'`, line);
      const type = name.length === 1 ? ({ k: 'scalar', s: t.s } as Type) : vec(name.length, t.s);
      return { code: `${base.code}.${name}`, type };
    }
    throw new WgslError(`${typeName(t)} has no members`, line);
  }

  #index(e: Extract<Expr, { k: 'index' }>, scope: Scope): Value {
    const base = this.expr(e.base, scope);
    const index = this.concrete(this.expr(e.index, scope));
    const t = base.type;
    let type: Type;
    if (t.k === 'array') type = t.elem;
    else if (t.k === 'vec') type = { k: 'scalar', s: t.s };
    else if (t.k === 'mat') type = vec(t.r, 'f32');
    else throw new WgslError(`${typeName(t)} cannot be indexed`, e.line);
    const i = index.type.k === 'scalar' && index.type.s === 'u32' ? `int(${index.code})` : index.code;
    return { code: `${base.code}[${i}]`, type };
  }

  // ---- Storage buffers ----------------------------------------------------

  /** Resolves member/index chains rooted at a storage buffer into a word offset. */
  storagePath(e: Expr, scope: Scope): StoragePath | null {
    if (e.k === 'ident') {
      if (scope.find(e.name)) return null;
      const g = this.globals.get(e.name);
      if (!g || g.kind !== 'storage') return null;
      this.uses?.add(`g:${e.name}`);
      return { buffer: g.glsl, offset: '0u', type: g.type };
    }
    if (e.k === 'index') {
      const base = this.storagePath(e.base, scope);
      if (!base) return null;
      const index = this.expr(e.index, scope);
      const t = base.type;
      let elem: Type;
      let stride: number;
      if (t.k === 'array') (elem = t.elem), (stride = this.stride(t.elem));
      else if (t.k === 'vec') (elem = { k: 'scalar', s: t.s }), (stride = 4);
      else if (t.k === 'mat') (elem = vec(t.r, 'f32')), (stride = this.layout(vec(t.r, 'f32')).align);
      else throw new WgslError(`${typeName(t)} cannot be indexed`, e.line);
      const words = stride / 4;
      const i = index.type.k === 'scalar' && index.type.s === 'u32' ? index.code : `uint(${this.concrete(index).code})`;
      const term = typeof index.value === 'number' ? `${index.value * words}u` : words === 1 ? i : `${i} * ${words}u`;
      return { buffer: base.buffer, offset: addOffset(base.offset, term), type: elem };
    }
    if (e.k === 'member') {
      const base = this.storagePath(e.base, scope);
      if (!base) return null;
      const t = base.type;
      if (t.k === 'struct') {
        const m = this.member(t.name, e.name, e.line);
        return { buffer: base.buffer, offset: addOffset(base.offset, `${m.offset / 4}u`), type: m.type };
      }
      if (t.k === 'vec' && /^[xyzwrgba]$/.test(e.name)) {
        const c = 'xyzw'.indexOf(e.name) >= 0 ? 'xyzw'.indexOf(e.name) : 'rgba'.indexOf(e.name);
        return { buffer: base.buffer, offset: addOffset(base.offset, `${c}u`), type: { k: 'scalar', s: t.s } };
      }
      return null;  // a multi-component swizzle: load the vector, then swizzle
    }
    return null;
  }

  load(path: StoragePath, line: number): Value {
    if (path.type.k === 'array' && path.type.n === null) {
      throw new WgslError('a whole runtime-sized array cannot be loaded', line);
    }
    const fn = this.#loader(path.type);
    return { code: `${fn}(${path.buffer}, ${path.offset})`, type: path.type };
  }

  /** A GLSL function loading a value of type t at a word offset. */
  #loader(t: Type): string {
    const word = this.#helper('wg_word', () =>
      [
        'uvec4 wg_texel(highp usampler2D b, uint t) {',
        `  return texelFetch(b, ivec2(int(t & ${STORAGE_ROW_TEXELS - 1}u), int(t >> ${Math.log2(STORAGE_ROW_TEXELS)}u)), 0);`,
        '}',
        'uint wg_word(highp usampler2D b, uint w) {',
        '  return wg_texel(b, w >> 2u)[w & 3u];',
        '}',
      ].join('\n'),
    );
    void word;
    const T = t.k === 'array' ? `arr${t.n}_${this.glslType(t.elem).replace(/\[|\]/g, '_')}` : this.glslType(t);
    const name = `wg_load_${T.replace(/\[|\]/g, '_')}`;
    return this.#helper(name, () => {
      const R = this.glslType(t);
      const body: string[] = [];
      const bits = (s: Scalar, code: string): string => (s === 'f32' ? `uintBitsToFloat(${code})` : s === 'i32' ? `int(${code})` : code);
      switch (t.k) {
        case 'scalar':
          if (t.s === 'bool') throw new Error('bool in a storage buffer');
          body.push(`return ${bits(t.s, 'wg_word(b, w)')};`);
          break;
        case 'vec': {
          const conv = (code: string): string => (t.s === 'f32' ? `uintBitsToFloat(${code})` : t.s === 'i32' ? `ivec${t.n}(${code})` : code);
          if (t.n === 4) body.push(`return ${conv('wg_texel(b, w >> 2u)')};`);
          else if (t.n === 3) body.push(`return ${conv('wg_texel(b, w >> 2u).xyz')};`);
          else {
            body.push('uvec4 t = wg_texel(b, w >> 2u);');
            body.push(`return ${conv('(w & 2u) != 0u ? t.zw : t.xy')};`);
          }
          break;
        }
        case 'mat': {
          const col = this.#loader(vec(t.r, 'f32'));
          const stride = this.layout(vec(t.r, 'f32')).align / 4;
          const cols = Array.from({ length: t.c }, (_, c) => `${col}(b, w + ${c * stride}u)`);
          body.push(`return ${R}(${cols.join(', ')});`);
          break;
        }
        case 'array': {
          const elem = this.#loader(t.elem);
          const words = this.stride(t.elem) / 4;
          body.push(`${R} r;`);
          body.push(`for (int i = 0; i < ${t.n}; i++) r[i] = ${elem}(b, w + uint(i) * ${words}u);`);
          body.push('return r;');
          break;
        }
        case 'struct': {
          body.push(`${R} r;`);
          for (const m of this.structs.get(t.name)!.members) {
            const { offset, type } = this.member(t.name, m.name, 0);
            body.push(`r.${glslIdent(m.name)} = ${this.#loader(type)}(b, w + ${offset / 4}u);`);
          }
          body.push('return r;');
          break;
        }
        default:
          throw new Error(`cannot load ${typeName(t)}`);
      }
      return `${R} ${name}(highp usampler2D b, uint w) {\n  ${body.join('\n  ')}\n}`;
    });
  }

  // ---- Calls --------------------------------------------------------------

  #call(e: Extract<Expr, { k: 'call' }>, scope: Scope): Value {
    const name = e.callee;
    if (this.fns.has(name)) {
      if (scope.find(name)) throw new WgslError(`'${name}' is not a function here`, e.line);
      const sig = this.signature(name);
      if (e.args.length !== sig.params.length) throw new WgslError(`'${name}' takes ${sig.params.length} arguments`, e.line);
      const args = e.args.map((a, i) => this.convert(this.expr(a, scope), sig.params[i]!, a.line));
      this.uses?.add(`f:${name}`);
      return { code: `${glslIdent(name)}(${args.join(', ')})`, type: sig.ret };
    }
    if (this.structs.has(name) || this.aliases.has(name)) {
      const type = this.resolve({ name, args: [], line: e.line });
      if (type.k === 'struct') return this.#construct(type, e.args, scope, e.line);
    }
    const ctor = this.#constructorType(e);
    if (ctor) return this.#construct(ctor, e.args, scope, e.line);
    if (name === 'bitcast') return this.#bitcast(e, scope);
    return this.#builtin(name, e.args, scope, e.line);
  }

  /** The type a constructor call builds, or null if the callee is not a type. */
  #constructorType(e: Extract<Expr, { k: 'call' }>): Type | null {
    const name = e.callee;
    if (name === 'f32' || name === 'i32' || name === 'u32' || name === 'bool') return { k: 'scalar', s: name };
    if (/^vec[234][fiu]?$/.test(name) || /^mat[234]x[234]f?$/.test(name) || name === 'array') {
      if (e.template) return this.resolve({ name, args: e.template, line: e.line });
      if (/[fiu]$/.test(name)) return this.resolve({ name, args: [], line: e.line });
      // Inferred component type: marked with a null scalar, settled in #construct.
      if (name === 'array') return { k: 'array', elem: VOID, n: e.args.length };
      if (name.startsWith('mat')) return this.resolve({ name: `${name}f`, args: [], line: e.line });
      return { k: 'vec', n: Number(name[3]), s: 'aint' };  // settled from the arguments
    }
    return null;
  }

  #construct(type: Type, argExprs: Expr[], scope: Scope, line: number): Value {
    const args = argExprs.map((a) => this.expr(a, scope));
    if (type.k === 'struct') {
      const struct = this.structs.get(type.name)!;
      if (args.length === 0) return { code: this.zero(type), type };
      if (args.length !== struct.members.length) throw new WgslError(`'${type.name}' has ${struct.members.length} members`, line);
      const parts = args.map((a, i) => this.convert(a, this.resolve(struct.members[i]!.type), line));
      return { code: `${glslIdent(type.name)}(${parts.join(', ')})`, type };
    }
    if (type.k === 'scalar') {
      if (args.length === 0) return { code: this.zero(type), type };
      const a = args[0]!;
      if (a.type.k === 'scalar' && isAbstract(a.type.s) && a.value !== undefined) {
        if (type.s === 'bool') return { code: String(a.value !== 0), type, value: a.value !== 0 };
        const v = type.s === 'f32' ? Number(a.value) : type.s === 'u32' ? Number(a.value) >>> 0 : Number(a.value) | 0;
        return { code: this.convert({ ...a, value: v, type: { k: 'scalar', s: type.s === 'f32' ? 'afloat' : 'aint' } }, type, line), type, value: v };
      }
      if (sameType(a.type, type)) return a;
      return { code: `${this.glslType(type)}(${a.code})`, type };
    }
    if (type.k === 'vec') {
      if (type.s === 'aint') {
        // vecN(...) without a component type: from the first concrete argument.
        const first = args.map((a) => scalarOf(a.type)).find((s) => s && !isAbstract(s));
        const s = first ?? (args.some((a) => scalarOf(a.type) === 'afloat') ? 'f32' : 'i32');
        type = vec(type.n, s);
      }
      if (args.length === 0) return { code: this.zero(type), type };
      const s: Scalar = (type as { s: Scalar }).s;
      const parts = args.map((a) => (a.type.k === 'scalar' && isAbstract(a.type.s) ? this.convert(a, { k: 'scalar', s }, line) : a.code));
      // A whole vector of another component type converts; GLSL does too.
      return { code: `${this.glslType(type)}(${parts.join(', ')})`, type };
    }
    if (type.k === 'mat') {
      if (args.length === 0) return { code: this.zero(type), type };
      const parts = args.map((a) => (a.type.k === 'scalar' && isAbstract(a.type.s) ? this.convert(a, F32, line) : a.code));
      return { code: `${this.glslType(type)}(${parts.join(', ')})`, type };
    }
    if (type.k === 'array') {
      let elem = type.elem;
      if (elem.k === 'void') {
        if (args.length === 0) throw new WgslError('array() needs a type or arguments', line);
        elem = concreteType(args[0]!.type);
      }
      const t: Type = { k: 'array', elem, n: type.n ?? args.length };
      if (args.length === 0) return { code: this.zero(t), type: t };
      return { code: `${this.glslType(t)}(${args.map((a) => this.convert(a, elem, line)).join(', ')})`, type: t };
    }
    throw new WgslError(`cannot construct ${typeName(type)}`, line);
  }

  zero(t: Type): string {
    switch (t.k) {
      case 'scalar':
        return t.s === 'bool' ? 'false' : t.s === 'u32' ? '0u' : t.s === 'i32' ? '0' : '0.0';
      case 'vec':
      case 'mat':
        return `${this.glslType(t)}(${this.zero({ k: 'scalar', s: t.k === 'mat' ? 'f32' : t.s })})`;
      case 'array':
        return `${this.glslType(t)}(${Array.from({ length: t.n ?? 0 }, () => this.zero(t.elem)).join(', ')})`;
      case 'struct': {
        const members = this.structs.get(t.name)!.members.map((m) => this.zero(this.resolve(m.type)));
        return `${glslIdent(t.name)}(${members.join(', ')})`;
      }
      default:
        throw new Error(`no zero value for ${typeName(t)}`);
    }
  }

  #bitcast(e: Extract<Expr, { k: 'call' }>, scope: Scope): Value {
    if (!e.template || e.template.length !== 1 || 'k' in e.template[0]!) throw new WgslError('bitcast needs a type', e.line);
    const to = this.resolve(e.template[0]);
    let v = this.expr(e.args[0]!, scope);
    if (v.type.k === 'scalar' && isAbstract(v.type.s)) v = this.concrete(v);
    const from = scalarOf(v.type);
    const target = scalarOf(to);
    if (!from || !target || (v.type.k === 'vec') !== (to.k === 'vec')) throw new WgslError(`cannot bitcast ${typeName(v.type)} to ${typeName(to)}`, e.line);
    if (from === target) return { code: v.code, type: to };
    let code: string;
    if (target === 'f32') code = from === 'u32' ? `uintBitsToFloat(${v.code})` : `intBitsToFloat(${v.code})`;
    else if (from === 'f32') code = target === 'u32' ? `floatBitsToUint(${v.code})` : `floatBitsToInt(${v.code})`;
    else code = `${this.glslType(to)}(${v.code})`;
    return { code, type: to };
  }

  #builtin(name: string, argExprs: Expr[], scope: Scope, line: number): Value {
    if (name.startsWith('texture')) return this.#texture(name, argExprs, scope, line);
    let args = argExprs.map((a) => this.expr(a, scope));
    const need = (n: number): void => {
      if (args.length !== n) throw new WgslError(`'${name}' takes ${n} arguments`, line);
    };
    // Settle abstract arguments against the first concrete one.
    const unify = (list: Value[]): Value[] => {
      const concrete = list.find((a) => !(a.type.k === 'scalar' && isAbstract(a.type.s)));
      if (!concrete) {
        const anyFloat = list.some((a) => scalarOf(a.type) === 'afloat');
        return list.map((a) => (a.type.k === 'scalar' && isAbstract(a.type.s) ? { ...a, code: this.convert(a, anyFloat ? F32 : I32, line), type: anyFloat ? F32 : I32 } : a));
      }
      const s = scalarOf(concrete.type)!;
      return list.map((a) => (a.type.k === 'scalar' && isAbstract(a.type.s) ? { ...a, code: this.convert(a, { k: 'scalar', s }, line), type: { k: 'scalar', s } } : a));
    };
    const codes = (): string => args.map((a) => a.code).join(', ');
    const first = (): Type => args[0]!.type;

    // Constant folding for all-abstract math (as in `pow(2.0, 3.0)`).
    const FOLDABLE: Record<string, (...x: number[]) => number> = {
      abs: Math.abs, sqrt: Math.sqrt, sin: Math.sin, cos: Math.cos, exp2: (x) => 2 ** x, pow: (a, b) => a ** b,
      min: Math.min, max: Math.max, floor: Math.floor, ceil: Math.ceil,
    };
    if (FOLDABLE[name] && args.length > 0 && args.every((a) => a.type.k === 'scalar' && isAbstract(a.type.s) && typeof a.value === 'number')) {
      const value = FOLDABLE[name]!(...args.map((a) => a.value as number));
      const s: Scalar = args.some((a) => (a.type as { s: Scalar }).s === 'afloat') || !Number.isInteger(value) ? 'afloat' : 'aint';
      return { code: formatAbstract(value, s), type: { k: 'scalar', s }, value };
    }

    const SAME: Record<string, string> = {
      abs: 'abs', ceil: 'ceil', floor: 'floor', fract: 'fract', round: 'roundEven', trunc: 'trunc', sqrt: 'sqrt',
      inverseSqrt: 'inversesqrt', exp: 'exp', exp2: 'exp2', log: 'log', log2: 'log2', sin: 'sin', cos: 'cos', tan: 'tan',
      asin: 'asin', acos: 'acos', atan: 'atan', sinh: 'sinh', cosh: 'cosh', tanh: 'tanh', asinh: 'asinh', acosh: 'acosh',
      atanh: 'atanh', sign: 'sign', normalize: 'normalize', radians: 'radians', degrees: 'degrees', dpdx: 'dFdx',
      dpdy: 'dFdy', fwidth: 'fwidth', dpdxFine: 'dFdx', dpdyFine: 'dFdy', dpdxCoarse: 'dFdx', dpdyCoarse: 'dFdy',
      fwidthFine: 'fwidth', fwidthCoarse: 'fwidth', min: 'min', max: 'max', clamp: 'clamp', pow: 'pow', step: 'step',
      smoothstep: 'smoothstep', atan2: 'atan', reflect: 'reflect', refract: 'refract', faceForward: 'faceforward',
    };
    if (name.startsWith('dpd') || name.startsWith('fwidth')) {
      if (this.stage !== 'fragment') throw new WgslError(`'${name}' is only allowed in fragment shaders`, line);
    }
    if (name in SAME) {
      args = unify(args);
      let type = first();
      if (name === 'smoothstep' || name === 'step') type = args[args.length - 1]!.type;
      if (name === 'refract') type = first();
      // GLSL wants vector bounds for vector clamp/min/max? No: scalar bounds are allowed.
      return { code: `${SAME[name]}(${codes()})`, type };
    }
    switch (name) {
      case 'mix': {
        need(3);
        args = unify(args);
        return { code: `mix(${codes()})`, type: args[0]!.type.k === 'vec' ? args[0]!.type : args[1]!.type };
      }
      case 'saturate':
        need(1);
        args = unify(args);
        return { code: `clamp(${args[0]!.code}, 0.0, 1.0)`, type: first() };
      case 'fma':
        need(3);
        args = unify(args);
        return { code: `(${args[0]!.code} * ${args[1]!.code} + ${args[2]!.code})`, type: first() };
      case 'dot':
        need(2);
        args = unify(args);
        if (scalarOf(first()) !== 'f32') {
          // GLSL's dot is float-only.
          const t = first() as { n: number; s: Scalar };
          const terms = Array.from({ length: t.n }, (_, i) => `${args[0]!.code}[${i}] * ${args[1]!.code}[${i}]`);
          return { code: `(${terms.join(' + ')})`, type: { k: 'scalar', s: t.s } };
        }
        return { code: `dot(${codes()})`, type: F32 };
      case 'length':
      case 'distance':
      case 'determinant':
        args = unify(args);
        return { code: `${name}(${codes()})`, type: F32 };
      case 'cross':
        need(2);
        return { code: `cross(${codes()})`, type: vec(3, 'f32') };
      case 'transpose': {
        const t = first() as { c: number; r: number };
        return { code: `transpose(${codes()})`, type: { k: 'mat', c: t.r, r: t.c } };
      }
      case 'all':
      case 'any':
        need(1);
        if (first().k === 'scalar') return args[0]!;
        return { code: `${name}(${codes()})`, type: BOOL };
      case 'select': {
        need(3);
        let [f, t] = unify([args[0]!, args[1]!]) as [Value, Value];
        const c = args[2]!;
        if (c.type.k === 'scalar') {
          if (typeof c.value === 'boolean') return c.value ? t : f;
          return { code: `(${c.code} ? ${t.code} : ${f.code})`, type: f.type };
        }
        if (f.type.k !== 'vec') throw new WgslError('select with a vector condition needs vector values', line);
        if (f.type.s === 'f32') return { code: `mix(${f.code}, ${t.code}, ${c.code})`, type: f.type };
        const T = this.glslType(f.type);
        const n = f.type.n;
        const fn = this.#helper(`wg_select_${T}`, () => {
          const parts = Array.from({ length: n }, (_, i) => `c[${i}] ? t[${i}] : f[${i}]`);
          return `${T} wg_select_${T}(${T} f, ${T} t, bvec${n} c) { return ${T}(${parts.join(', ')}); }`;
        });
        void t;
        return { code: `${fn}(${f.code}, ${t.code}, ${c.code})`, type: f.type };
      }
      case 'unpack2x16unorm':
        return { code: `unpackUnorm2x16(${codes()})`, type: vec(2, 'f32') };
      case 'unpack2x16snorm':
        return { code: `unpackSnorm2x16(${codes()})`, type: vec(2, 'f32') };
      case 'unpack2x16float':
        return { code: `unpackHalf2x16(${codes()})`, type: vec(2, 'f32') };
      case 'pack2x16unorm':
        return { code: `packUnorm2x16(${codes()})`, type: U32 };
      case 'pack2x16snorm':
        return { code: `packSnorm2x16(${codes()})`, type: U32 };
      case 'pack2x16float':
        return { code: `packHalf2x16(${codes()})`, type: U32 };
      case 'unpack4x8unorm':
        return { code: `(vec4((${args[0]!.code}) >> uvec4(0u, 8u, 16u, 24u) & 255u) / 255.0)`, type: vec(4, 'f32') };
      case 'arrayLength':
      case 'atomicLoad':
      case 'atomicStore':
      case 'atomicAdd':
      case 'workgroupBarrier':
      case 'storageBarrier':
        throw new WgslError(`'${name}' is not supported in WebGL2`, line);
    }
    throw new WgslError(`unknown function '${name}'`, line);
  }

  /** texture* builtins: the texture and sampler arguments must name globals. */
  #texture(name: string, argExprs: Expr[], scope: Scope, line: number): Value {
    const global = (e: Expr | undefined, kind: 'texture' | 'sampler'): Global & { name: string } => {
      if (!e || e.k !== 'ident' || scope.find(e.name)) throw new WgslError(`'${name}' needs a ${kind} variable declared at module scope`, line);
      const g = this.globals.get(e.name);
      if (!g || g.kind !== kind) throw new WgslError(`'${e.name}' is not a ${kind}`, line);
      this.uses?.add(`g:${e.name}`);
      return { ...g, name: e.name };
    };
    const tex = global(argExprs[0], 'texture');
    const dim = (tex.type as { dim: string }).dim;
    const samplerType = dim === '2d' ? 'sampler2D' : dim === '2d_array' ? 'sampler2DArray' : dim === 'depth_2d' ? 'sampler2DShadow'
      : dim === 'depth_2d_array' ? 'sampler2DArrayShadow' : dim === 'cube' ? 'samplerCube' : 'sampler3D';
    const combine = (sampler: string | null, type: string): string => {
      const key = `${tex.name}|${sampler ?? ''}`;
      let c = this.combined.get(key);
      if (!c) {
        c = { name: sampler ? `wg_${tex.name}_${sampler}` : `wg_${tex.name}`, texture: tex.name, sampler, type };
        this.combined.set(key, c);
      }
      return c.name;
    };
    const rest = (from: number): Value[] => argExprs.slice(from).map((a) => this.expr(a, scope));
    const f = (v: Value): string => this.convert(v, F32, line);
    const layered = dim === '2d_array' || dim === 'depth_2d_array';
    // Coordinates with the array layer appended (and the depth reference for comparisons).
    const coords = (uv: Value, layer: Value | undefined, ref?: Value): string => {
      const parts = [uv.code];
      if (layered) {
        if (!layer) throw new WgslError(`'${name}' on an array texture needs a layer`, line);
        parts.push(`float(${this.concrete(layer).code})`);
      }
      if (ref) parts.push(f(ref));
      const n = (uv.type as { n: number }).n + (layered ? 1 : 0) + (ref ? 1 : 0);
      return parts.length === 1 ? parts[0]! : `vec${n}(${parts.join(', ')})`;
    };
    const depth = dim.startsWith('depth');

    switch (name) {
      case 'textureSample':
      case 'textureSampleBias':
      case 'textureSampleLevel':
      case 'textureSampleGrad': {
        const s = global(argExprs[1], 'sampler');
        if (this.stage !== 'fragment' && name !== 'textureSampleLevel') throw new WgslError(`'${name}' is only allowed in fragment shaders`, line);
        if (depth) throw new WgslError(`'${name}' on a depth texture is not supported in WebGL2`, line);
        const a = rest(2);
        const uv = a[0]!;
        const layer = layered ? a[1] : undefined;
        const extra = a.slice(layered ? 2 : 1);
        const c = combine(s.name, samplerType);
        const coord = coords(uv, layer);
        let code: string;
        if (name === 'textureSample') code = `texture(${c}, ${coord})`;
        else if (name === 'textureSampleBias') code = `texture(${c}, ${coord}, ${f(extra[0]!)})`;
        else if (name === 'textureSampleLevel') code = `textureLod(${c}, ${coord}, ${f(this.concrete(extra[0]!))})`;
        else code = `textureGrad(${c}, ${coord}, ${extra[0]!.code}, ${extra[1]!.code})`;
        return { code, type: vec(4, 'f32') };
      }
      case 'textureSampleCompare':
      case 'textureSampleCompareLevel': {
        const s = global(argExprs[1], 'sampler');
        if (!depth) throw new WgslError(`'${name}' needs a depth texture`, line);
        const a = rest(2);
        const uv = a[0]!;
        const layer = layered ? a[1] : undefined;
        const ref = a[layered ? 2 : 1]!;
        const c = combine(s.name, samplerType);
        const lod = name === 'textureSampleCompareLevel' && !layered;
        if (this.stage !== 'fragment' && !lod) throw new WgslError(`'${name}' is only allowed in fragment shaders`, line);
        return { code: lod ? `textureLod(${c}, ${coords(uv, layer, ref)}, 0.0)` : `texture(${c}, ${coords(uv, layer, ref)})`, type: F32 };
      }
      case 'textureLoad': {
        if (depth) throw new WgslError("'textureLoad' on a depth texture is not supported in WebGL2", line);
        const a = rest(1);
        const c = combine(null, samplerType);
        const xy = `ivec2(${a[0]!.code})`;
        const coord = layered ? `ivec3(${xy}, int(${this.concrete(a[1]!).code}))` : xy;
        const level = a[layered ? 2 : 1];
        return { code: `texelFetch(${c}, ${coord}, ${level ? `int(${this.concrete(level).code})` : '0'})`, type: vec(4, 'f32') };
      }
      case 'textureDimensions': {
        const a = rest(1);
        const c = combine(null, samplerType);
        const level = a[0] ? `int(${this.concrete(a[0]).code})` : '0';
        return { code: `uvec2(textureSize(${c}, ${level}).xy)`, type: vec(2, 'u32') };
      }
      case 'textureNumLayers': {
        const c = combine(null, samplerType);
        return { code: `uint(textureSize(${c}, 0).z)`, type: U32 };
      }
    }
    throw new WgslError(`'${name}' is not supported in WebGL2`, line);
  }

  // ---- Statements ---------------------------------------------------------

  statement(s: Stmt, scope: Scope, out: string[], indent: string, fn: FnDecl): void {
    switch (s.k) {
      case 'block': {
        out.push(`${indent}{`);
        const inner = new Scope(scope);
        for (const x of s.body) this.statement(x, inner, out, `${indent}  `, fn);
        out.push(`${indent}}`);
        break;
      }
      case 'decl':
        out.push(`${indent}${this.#decl(s, scope)};`);
        break;
      case 'assign':
      case 'incdec':
      case 'expr': {
        const code = this.#simple(s, scope);
        if (code) out.push(`${indent}${code};`);
        break;
      }
      case 'return': {
        if (!s.value) {
          out.push(`${indent}return;`);
          break;
        }
        const ret = this.signature(fn.name).ret;
        out.push(`${indent}return ${this.convert(this.expr(s.value, scope), ret, s.line)};`);
        break;
      }
      case 'if': {
        let cur: Stmt | null = s;
        let first = true;
        while (cur) {
          if (cur.k === 'if') {
            const cond = this.#bool(cur.cond, scope);
            out.push(`${indent}${first ? '' : '} else '}if (${cond}) {`);
            this.#body(cur.then, scope, out, indent, fn);
            cur = cur.else;
          } else {
            out.push(`${indent}} else {`);
            this.#body(cur, scope, out, indent, fn);
            cur = null;
          }
          first = false;
        }
        out.push(`${indent}}`);
        break;
      }
      case 'for': {
        const inner = new Scope(scope);
        const init = s.init ? (s.init.k === 'decl' ? this.#decl(s.init, inner) : this.#simple(s.init, inner)) : '';
        const cond = s.cond ? this.#bool(s.cond, inner) : '';
        const update = s.update ? this.#simple(s.update, inner) : '';
        out.push(`${indent}for (${init}; ${cond}; ${update}) {`);
        this.#body(s.body, inner, out, indent, fn);
        out.push(`${indent}}`);
        break;
      }
      case 'while':
        out.push(`${indent}while (${this.#bool(s.cond, scope)}) {`);
        this.#body(s.body, scope, out, indent, fn);
        out.push(`${indent}}`);
        break;
      case 'loop':
        out.push(`${indent}for (;;) {`);
        this.#body(s.body, scope, out, indent, fn);
        out.push(`${indent}}`);
        break;
      case 'break':
      case 'continue':
        out.push(`${indent}${s.k};`);
        break;
      case 'discard':
        if (this.stage !== 'fragment') throw new WgslError("'discard' is only allowed in fragment shaders", s.line);
        out.push(`${indent}discard;`);
        break;
      case 'switch': {
        const sel = this.concrete(this.expr(s.selector, scope));
        out.push(`${indent}switch (${sel.code}) {`);
        for (const c of s.cases) {
          for (const x of c.selectors) {
            if (x === 'default') out.push(`${indent}  default:`);
            else out.push(`${indent}  case ${this.convert(this.expr(x, scope), sel.type, s.line)}:`);
          }
          out.push(`${indent}  {`);
          this.#body(c.body, scope, out, `${indent}  `, fn);
          out.push(`${indent}    break;`);
          out.push(`${indent}  }`);
        }
        out.push(`${indent}}`);
        break;
      }
    }
  }

  #body(s: Stmt, scope: Scope, out: string[], indent: string, fn: FnDecl): void {
    const inner = new Scope(scope);
    if (s.k === 'block') for (const x of s.body) this.statement(x, inner, out, `${indent}  `, fn);
    else this.statement(s, inner, out, `${indent}  `, fn);
  }

  #bool(e: Expr, scope: Scope): string {
    const v = this.expr(e, scope);
    if (!(v.type.k === 'scalar' && v.type.s === 'bool')) throw new WgslError(`expected a bool condition, got ${typeName(v.type)}`, e.line);
    return v.code;
  }

  #decl(s: Extract<Stmt, { k: 'decl' }>, scope: Scope): string {
    if (scope.hasOwn(s.name)) throw new WgslError(`'${s.name}' is already declared in this scope`, s.line);
    let type: Type;
    let init: string;
    let value: number | boolean | undefined;
    if (s.init) {
      const v = this.expr(s.init, scope);
      type = s.type ? this.resolve(s.type) : concreteType(v.type);
      init = this.convert(v.type.k === 'vec' && isAbstract(v.type.s) ? { ...v, type: concreteType(v.type) } : v, type, s.line);
      if (s.kind !== 'var') value = v.value;
    } else {
      if (!s.type) throw new WgslError(`'${s.name}' needs a type or a value`, s.line);
      if (s.kind !== 'var') throw new WgslError(`'${s.name}' needs a value`, s.line);
      type = this.resolve(s.type);
      init = this.zero(type);
    }
    const glsl = scope.declare(s.name, type, s.kind === 'var' ? undefined : value);
    return `${this.glslType(type)} ${glsl} = ${init}`;
  }

  #simple(s: Stmt, scope: Scope): string {
    if (s.k === 'expr') return this.expr(s.expr, scope).code;
    if (s.k === 'incdec') {
      const lhs = this.#lvalue(s.lhs, scope);
      return `${lhs.code}${s.op}`;
    }
    if (s.k === 'assign') {
      if (!s.lhs) {
        // Phony assignment: evaluate for side effects (resources are just dropped).
        const e = s.rhs;
        if (e.k === 'ident' && this.globals.get(e.name) && !scope.find(e.name)) return '';
        return this.expr(e, scope).code;
      }
      const lhs = this.#lvalue(s.lhs, scope);
      const rhs = this.expr(s.rhs, scope);
      if (s.op === '=') return `${lhs.code} = ${this.convert(rhs, lhs.type, s.line)}`;
      const op = s.op.slice(0, -1);
      if (op === '%' && scalarOf(lhs.type) === 'f32') {
        const v = this.#binary('%', lhs, rhs, s.line);
        return `${lhs.code} = ${v.code}`;
      }
      const r = rhs.type.k === 'scalar' && isAbstract(rhs.type.s)
        ? this.convert(rhs, { k: 'scalar', s: op === '<<' || op === '>>' ? 'u32' : scalarOf(lhs.type)! }, s.line)
        : rhs.code;
      return `${lhs.code} ${s.op} ${r}`;
    }
    throw new Error(`unexpected statement ${s.k}`);
  }

  #lvalue(e: Expr, scope: Scope): Value {
    // Only locals, private globals and their parts can be assigned.
    let root = e;
    while (root.k === 'member' || root.k === 'index') root = root.base;
    if (root.k !== 'ident') throw new WgslError('cannot assign to this expression', e.line);
    const local = scope.find(root.name);
    if (local) {
      if (local.value !== undefined || scope.isConst(root.name)) throw new WgslError(`cannot assign to '${root.name}'`, e.line);
    } else {
      const g = this.globals.get(root.name);
      if (!g || g.kind !== 'private') throw new WgslError(`cannot assign to '${root.name}'`, e.line);
    }
    return this.expr(e, scope);
  }

  // ---- Functions ----------------------------------------------------------

  /** Emits a user function (not an entry point's wrapper). */
  fn(fn: FnDecl, uses: Set<string>): string {
    this.uses = uses;
    const sig = this.signature(fn.name);
    const scope = new Scope(null);
    const params = fn.params.map((p, i) => {
      const glsl = scope.declare(p.name, sig.params[i]!, undefined, true);
      return `${this.glslType(sig.params[i]!)} ${glsl}`;
    });
    const out: string[] = [`${this.glslType(sig.ret)} ${glslIdent(fn.name)}(${params.join(', ')}) {`];
    for (const s of fn.body.body) this.statement(s, scope, out, '  ', fn);
    out.push('}');
    this.uses = null;
    return out.join('\n');
  }
}

class Scope {
  readonly #vars = new Map<string, Local & { constant: boolean }>();
  readonly parent: Scope | null;
  constructor(parent: Scope | null) {
    this.parent = parent;
  }

  find(name: string): Local | undefined {
    return this.#vars.get(name) ?? this.parent?.find(name);
  }

  isConst(name: string): boolean {
    const v = this.#vars.get(name);
    if (v) return v.constant;
    return this.parent?.isConst(name) ?? false;
  }

  hasOwn(name: string): boolean {
    return this.#vars.has(name);
  }

  declare(name: string, type: Type, value: number | boolean | undefined, constant = false): string {
    const glsl = glslIdent(name);
    this.#vars.set(name, { type, glsl, value, constant: constant || value !== undefined });
    return glsl;
  }
}

// ---------------------------------------------------------------------------
// Helpers

function concreteType(t: Type): Type {
  if (t.k === 'scalar' && t.s === 'aint') return I32;
  if (t.k === 'scalar' && t.s === 'afloat') return F32;
  if (t.k === 'vec' && t.s === 'aint') return vec(t.n, 'i32');
  if (t.k === 'vec' && t.s === 'afloat') return vec(t.n, 'f32');
  return t;
}

function floatText(v: number): string {
  if (!Number.isFinite(v)) throw new Error(`non-finite constant ${v}`);
  const s = String(v);
  return /[.eE]/.test(s) ? s : `${s}.0`;
}

function formatAbstract(v: number, s: Scalar): string {
  return s === 'afloat' ? floatText(v) : String(v);
}

function formatValue(v: number | boolean, t: Type): string {
  if (typeof v === 'boolean') return String(v);
  return t.k === 'scalar' && (t.s === 'afloat' || t.s === 'f32') ? floatText(v) : t.k === 'scalar' && t.s === 'u32' ? `${v}u` : String(v);
}

function addOffset(base: string, term: string): string {
  if (base === '0u') return term;
  const a = /^(\d+)u$/.exec(base);
  const b = /^(\d+)u$/.exec(term);
  if (a && b) return `${Number(a[1]) + Number(b[1])}u`;
  if (b && b[1] === '0') return base;
  return `${base} + ${term}`;
}

function fold(op: string, l: Value, r: Value): Value | null {
  const a = l.value!;
  const b = r.value!;
  const ls = (l.type as { s: Scalar }).s;
  const rs = (r.type as { s: Scalar }).s;
  const s: Scalar = ls === 'afloat' || rs === 'afloat' ? 'afloat' : isAbstract(ls) ? rs : ls;
  const num = (v: number): Value => {
    const value = s === 'u32' ? v >>> 0 : s === 'i32' || s === 'aint' ? Math.trunc(v) | 0 : v;
    const type: Type = { k: 'scalar', s };
    return { code: formatValue(value, type), type, value };
  };
  const bool = (v: boolean): Value => ({ code: String(v), type: BOOL, value: v });
  if (typeof a === 'boolean' || typeof b === 'boolean') {
    if (op === '&&') return bool(Boolean(a) && Boolean(b));
    if (op === '||') return bool(Boolean(a) || Boolean(b));
    if (op === '==') return bool(a === b);
    if (op === '!=') return bool(a !== b);
    return null;
  }
  switch (op) {
    case '+': return num(a + b);
    case '-': return num(a - b);
    case '*': return num(a * b);
    case '/': return s === 'afloat' || s === 'f32' ? num(a / b) : b === 0 ? null : num(Math.trunc(a / b));
    case '%': return b === 0 ? null : num(a % b);
    case '<<': return num(a << b);
    case '>>': return num(s === 'u32' ? a >>> b : a >> b);
    case '&': return num(a & b);
    case '|': return num(a | b);
    case '^': return num(a ^ b);
    case '==': return bool(a === b);
    case '!=': return bool(a !== b);
    case '<': return bool(a < b);
    case '>': return bool(a > b);
    case '<=': return bool(a <= b);
    case '>=': return bool(a >= b);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Programs

interface StageIo {
  name: string;
  location: number | null;
  builtin: string | null;
  type: Type;
  flat: boolean;
}

/** Translates a vertex (and optional fragment) entry point pair into a GLSL program. */
export function translateWgsl(source: string, options: TranslateOptions): GlslProgram {
  const decls = parseWgsl(source);
  const tr = new Translator(decls, options.constants ?? {});
  const vsFn = tr.fns.get(options.vertex);
  if (!vsFn || !vsFn.attrs.some((a) => a.name === 'vertex')) throw new WgslError(`no @vertex function '${options.vertex}'`, 1);
  const fsFn = options.fragment ? tr.fns.get(options.fragment) : null;
  if (options.fragment && (!fsFn || !fsFn.attrs.some((a) => a.name === 'fragment'))) {
    throw new WgslError(`no @fragment function '${options.fragment}'`, 1);
  }

  const result: GlslProgram = {
    vertex: '',
    fragment: '',
    uniformBlocks: [],
    storageBuffers: [],
    textures: [],
    attributes: [],
    feedbackVaryings: [],
    usesBaseVertex: false,
    usesFirstInstance: false,
  };
  const attrNumber = (attrs: { name: string; args: Expr[] }[], name: string): number | null => {
    const a = attrs.find((x) => x.name === name);
    return a ? Number(tr.constValue(a.args[0]!)) : null;
  };
  const attrIdent = (attrs: { name: string; args: Expr[] }[], name: string): string | null => {
    const a = attrs.find((x) => x.name === name);
    const arg = a?.args[0];
    return arg && arg.k === 'ident' ? arg.name : null;
  };
  /** Flattens an entry point's parameter or return type into its locations and builtins. */
  const io = (type: Type, attrs: { name: string; args: Expr[] }[], name: string): StageIo[] => {
    if (type.k === 'struct') {
      return tr.structs.get(type.name)!.members.map((m) => {
        const t = tr.resolve(m.type);
        const integer = scalarOf(t) === 'u32' || scalarOf(t) === 'i32';
        return {
          name: m.name,
          location: attrNumber(m.attrs, 'location'),
          builtin: attrIdent(m.attrs, 'builtin'),
          type: t,
          flat: integer || attrIdent(m.attrs, 'interpolate') === 'flat',
        };
      });
    }
    const integer = scalarOf(type) === 'u32' || scalarOf(type) === 'i32';
    return [{ name, location: attrNumber(attrs, 'location'), builtin: attrIdent(attrs, 'builtin'), type, flat: integer || attrIdent(attrs, 'interpolate') === 'flat' }];
  };

  const stage = (entry: FnDecl, kind: 'vertex' | 'fragment', varyingsIn: StageIo[]): { code: string; outputs: StageIo[] } => {
    tr.stage = kind;
    tr.combined.clear();
    tr.helpers.clear();
    tr.helperOrder.length = 0;
    // Emit reachable functions, callees first.
    const emitted = new Map<string, string>();
    const usesOf = new Map<string, Set<string>>();
    const order: string[] = [];
    const visit = (name: string, stack: string[]): void => {
      if (emitted.has(name)) return;
      if (stack.includes(name)) throw new WgslError(`recursion through '${name}'`, tr.fns.get(name)!.line);
      const uses = new Set<string>();
      const code = tr.fn(tr.fns.get(name)!, uses);
      usesOf.set(name, uses);
      for (const u of uses) if (u.startsWith('f:')) visit(u.slice(2), [...stack, name]);
      emitted.set(name, code);
      order.push(name);
    };
    visit(entry.name, []);
    const usedGlobals = new Set<string>();
    for (const uses of usesOf.values()) for (const u of uses) if (u.startsWith('g:')) usedGlobals.add(u.slice(2));
    // Constants used by other constants' initializers are folded already.

    const lines: string[] = ['#version 300 es', 'precision highp float;', 'precision highp int;'];
    for (const s of ['sampler2DArray', 'sampler2DShadow', 'sampler2DArrayShadow', 'usampler2D', 'sampler3D']) lines.push(`precision highp ${s};`);

    // Structs used anywhere (in dependency order).
    const structOrder: string[] = [];
    const addStruct = (name: string): void => {
      if (structOrder.includes(name)) return;
      for (const m of tr.structs.get(name)!.members) {
        let t = tr.resolve(m.type);
        while (t.k === 'array') t = t.elem;
        if (t.k === 'struct') addStruct(t.name);
      }
      structOrder.push(name);
    };
    const noteType = (t: Type): void => {
      while (t.k === 'array') t = t.elem;
      if (t.k === 'struct') addStruct(t.name);
    };
    for (const name of order) {
      const sig = tr.signature(name);
      sig.params.forEach(noteType);
      noteType(sig.ret);
    }
    for (const g of usedGlobals) noteType(tr.globals.get(g)!.type);
    // Locals of struct types not otherwise seen: scan emitted code for struct names.
    for (const name of tr.structs.keys()) {
      const re = new RegExp(`\\b${glslIdent(name)}\\b`);
      if ([...emitted.values(), ...tr.helpers.values()].some((c) => re.test(c))) addStruct(name);
    }
    for (const name of structOrder) {
      const members = tr.structs.get(name)!.members.map((m) => {
        const t = tr.resolve(m.type);
        if (t.k === 'array' && t.n === null) throw new WgslError(`runtime-sized array in struct '${name}'`, 1);
        return `  ${tr.glslType(t)} ${glslIdent(m.name)};`;
      });
      lines.push(`struct ${glslIdent(name)} {`, ...members, '};');
    }

    // Globals.
    for (const [name, g] of tr.globals) {
      if (!usedGlobals.has(name)) continue;
      switch (g.kind) {
        case 'override': {
          const t = g.type as { s: Scalar };
          lines.push(`const ${tr.glslType(g.type)} ${g.glsl} = ${formatValue(g.value!, { k: 'scalar', s: t.s })};`);
          break;
        }
        case 'const': {
          const d = g.decl as Extract<Decl, { k: 'const' }>;
          const v = tr.expr(d.init!, new Scope(null));
          lines.push(`const ${tr.glslType(g.type)} ${g.glsl} = ${tr.convert(v, g.type, d.line)};`);
          break;
        }
        case 'private': {
          const d = g.decl as Extract<Decl, { k: 'var' }>;
          const init = d.init ? tr.convert(tr.expr(d.init, new Scope(null)), g.type, d.line) : tr.zero(g.type);
          lines.push(`${tr.glslType(g.type)} ${g.glsl} = ${init};`);
          break;
        }
        case 'uniform': {
          const block = `wg_ub_${name}`;
          lines.push(`layout(std140) uniform ${block} {`, `  ${tr.glslType(g.type)} ${g.glsl};`, '};');
          if (!result.uniformBlocks.some((b) => b.name === block)) result.uniformBlocks.push({ name: block, group: g.group!, binding: g.binding! });
          break;
        }
        case 'storage':
          lines.push(`uniform highp usampler2D ${g.glsl};`);
          if (!result.storageBuffers.some((b) => b.name === g.glsl)) result.storageBuffers.push({ name: g.glsl, group: g.group!, binding: g.binding! });
          break;
      }
    }
    for (const c of tr.combined.values()) {
      lines.push(`uniform highp ${c.type} ${c.name};`);
      if (!result.textures.some((t) => t.name === c.name)) {
        const t = tr.globals.get(c.texture)!;
        const s = c.sampler ? tr.globals.get(c.sampler)! : null;
        result.textures.push({ name: c.name, group: t.group!, binding: t.binding!, sampler: s ? { group: s.group!, binding: s.binding! } : null });
      }
    }

    // Entry point I/O.
    const sig = tr.signature(entry.name);
    const main: string[] = [];
    const callArgs: string[] = [];
    entry.params.forEach((p, i) => {
      const t = sig.params[i]!;
      const fields = io(t, p.attrs, p.name);
      const exprs = fields.map((f) => {
        if (f.builtin) {
          switch (f.builtin) {
            case 'vertex_index':
              result.usesBaseVertex = true;
              return 'uint(gl_VertexID + wg_baseVertex)';
            case 'instance_index':
              result.usesFirstInstance = true;
              return 'uint(gl_InstanceID + wg_firstInstance)';
            case 'position':
              return 'gl_FragCoord';
            case 'front_facing':
              return 'gl_FrontFacing';
            default:
              throw new WgslError(`@builtin(${f.builtin}) is not supported in WebGL2`, entry.line);
          }
        }
        if (f.location === null) throw new WgslError(`entry point input '${f.name}' needs @location or @builtin`, entry.line);
        if (kind === 'vertex') {
          const integer = scalarOf(f.type) === 'u32' || scalarOf(f.type) === 'i32';
          const aname = `wg_a${f.location}`;
          lines.push(`layout(location = ${f.location}) in ${tr.glslType(f.type)} ${aname};`);
          result.attributes.push({ name: aname, location: f.location, integer });
          return aname;
        }
        const v = varyingsIn.find((x) => x.location === f.location);
        if (!v) throw new WgslError(`fragment input @location(${f.location}) is not written by the vertex stage`, entry.line);
        return `wg_v${f.location}`;
      });
      if (t.k === 'struct') {
        const tmp = `wg_in${i}`;
        main.push(`  ${tr.glslType(t)} ${tmp};`);
        fields.forEach((f, j) => main.push(`  ${tmp}.${glslIdent(f.name)} = ${exprs[j]};`));
        callArgs.push(tmp);
      } else callArgs.push(exprs[0]!);
    });
    if (kind === 'fragment') {
      for (const v of varyingsIn) lines.push(`${v.flat ? 'flat ' : ''}in ${tr.glslType(v.type)} wg_v${v.location};`);
    }
    if (result.usesBaseVertex && kind === 'vertex') lines.push('uniform int wg_baseVertex;');
    if (result.usesFirstInstance && kind === 'vertex') lines.push('uniform int wg_firstInstance;');

    const outputs = sig.ret.k === 'void' ? [] : io(sig.ret, entry.retAttrs, 'wg_result');
    const call = `${glslIdent(entry.name)}(${callArgs.join(', ')})`;
    if (sig.ret.k === 'void') main.push(`  ${call};`);
    else main.push(`  ${tr.glslType(sig.ret)} wg_r = ${call};`);
    const field = (f: StageIo): string => (sig.ret.k === 'struct' ? `wg_r.${glslIdent(f.name)}` : 'wg_r');
    for (const f of outputs) {
      if (kind === 'vertex') {
        if (f.builtin === 'position') {
          main.push(`  gl_Position = ${field(f)};`);
          main.push('  gl_Position.y = -gl_Position.y;');
          main.push('  gl_Position.z = 2.0 * gl_Position.z - gl_Position.w;');
        } else if (f.builtin) throw new WgslError(`@builtin(${f.builtin}) output is not supported in WebGL2`, entry.line);
        else {
          lines.push(`${f.flat ? 'flat ' : ''}out ${tr.glslType(f.type)} wg_v${f.location};`);
          main.push(`  wg_v${f.location} = ${field(f)};`);
        }
      } else if (f.builtin === 'frag_depth') main.push(`  gl_FragDepth = ${field(f)};`);
      else if (f.builtin) throw new WgslError(`@builtin(${f.builtin}) output is not supported in WebGL2`, entry.line);
      else {
        if (f.location !== 0) throw new WgslError('only @location(0) fragment outputs are supported', entry.line);
        lines.push(`layout(location = 0) out ${tr.glslType(f.type)} wg_o0;`);
        main.push(`  wg_o0 = ${field(f)};`);
      }
    }

    for (const h of tr.helperOrder) lines.push(tr.helpers.get(h)!);
    for (const name of order) lines.push(emitted.get(name)!);
    lines.push('void main() {', ...main, '}');
    return { code: lines.join('\n') + '\n', outputs };
  };

  const vs = stage(vsFn, 'vertex', []);
  result.vertex = vs.code;
  const varyings = vs.outputs.filter((o) => o.location !== null).sort((a, b) => a.location! - b.location!);
  if (options.feedback) {
    for (const v of varyings) {
      if (v.type.k === 'scalar' || v.type.k === 'vec') {
        if (!v.flat && scalarOf(v.type) !== 'f32') throw new WgslError('integer feedback outputs must be flat', vsFn.line);
      }
    }
    result.feedbackVaryings = varyings.map((v) => `wg_v${v.location}`);
  }
  if (fsFn && !options.feedback) {
    result.fragment = stage(fsFn, 'fragment', varyings).code;
  } else {
    result.fragment = '#version 300 es\nprecision highp float;\nvoid main() {}\n';
  }
  return result;
}
