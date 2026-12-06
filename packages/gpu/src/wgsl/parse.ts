// A parser for the subset of WGSL that VRM.js shaders (and custom shader
// hooks) use: structs, module-scope constants, overrides and resources,
// functions with the usual statements, and the full expression grammar. It
// produces a plain AST for the GLSL translator (glsl.ts).

export class WgslError extends Error {
  readonly line: number;
  constructor(message: string, line: number) {
    super(`${message} (WGSL line ${line})`);
    this.line = line;
  }
}

// ---------------------------------------------------------------------------
// AST

export interface TypeNode {
  name: string;
  /** Template arguments: types, or expressions (array sizes). */
  args: Array<TypeNode | Expr>;
  line: number;
}

export interface Attribute {
  name: string;
  args: Expr[];
}

export type Expr =
  | { k: 'num'; text: string; value: number; float: boolean; suffix: string; line: number }
  | { k: 'bool'; value: boolean; line: number }
  | { k: 'ident'; name: string; line: number }
  | { k: 'call'; callee: string; template: Array<TypeNode | Expr> | null; args: Expr[]; line: number }
  | { k: 'member'; base: Expr; name: string; line: number }
  | { k: 'index'; base: Expr; index: Expr; line: number }
  | { k: 'unary'; op: string; arg: Expr; line: number }
  | { k: 'binary'; op: string; l: Expr; r: Expr; line: number };

export type Stmt =
  | { k: 'block'; body: Stmt[]; line: number }
  | { k: 'decl'; kind: 'let' | 'var' | 'const'; name: string; type: TypeNode | null; init: Expr | null; line: number }
  | { k: 'assign'; op: string; lhs: Expr | null; rhs: Expr; line: number }
  | { k: 'incdec'; op: '++' | '--'; lhs: Expr; line: number }
  | { k: 'expr'; expr: Expr; line: number }
  | { k: 'return'; value: Expr | null; line: number }
  | { k: 'if'; cond: Expr; then: Stmt; else: Stmt | null; line: number }
  | { k: 'for'; init: Stmt | null; cond: Expr | null; update: Stmt | null; body: Stmt; line: number }
  | { k: 'while'; cond: Expr; body: Stmt; line: number }
  | { k: 'loop'; body: Stmt; line: number }
  | { k: 'break'; line: number }
  | { k: 'continue'; line: number }
  | { k: 'discard'; line: number }
  | { k: 'switch'; selector: Expr; cases: Array<{ selectors: Array<Expr | 'default'>; body: Stmt }>; line: number };

export interface StructDecl {
  k: 'struct';
  name: string;
  members: Array<{ name: string; type: TypeNode; attrs: Attribute[] }>;
  line: number;
}

export interface VarDecl {
  k: 'var';
  name: string;
  /** 'uniform', 'storage', 'private', 'workgroup', or null for textures and samplers. */
  space: string | null;
  access: string | null;
  type: TypeNode;
  init: Expr | null;
  attrs: Attribute[];
  line: number;
}

export interface ConstDecl {
  k: 'const';
  override: boolean;
  name: string;
  type: TypeNode | null;
  init: Expr | null;
  line: number;
}

export interface FnDecl {
  k: 'fn';
  name: string;
  params: Array<{ name: string; type: TypeNode; attrs: Attribute[] }>;
  ret: TypeNode | null;
  retAttrs: Attribute[];
  body: Stmt & { k: 'block' };
  attrs: Attribute[];
  line: number;
}

export interface AliasDecl {
  k: 'alias';
  name: string;
  type: TypeNode;
  line: number;
}

export type Decl = StructDecl | VarDecl | ConstDecl | FnDecl | AliasDecl;

// ---------------------------------------------------------------------------
// Lexer

interface Token {
  kind: 'ident' | 'num' | 'punct' | 'eof';
  text: string;
  line: number;
}

const PUNCT = [
  '<<=', '>>=', '->', '&&', '||', '==', '!=', '<=', '>=', '<<', '>>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
  '++', '--',
];

const NUMBER = /^(?:0[xX][0-9a-fA-F]+[iu]?|(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?[fh]?|\d+[eE][+-]?\d+[fh]?|\d+[iufh]?)/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*/;

function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (c === '\n') {
      line++;
      i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      // Block comments nest in WGSL.
      let depth = 0;
      do {
        if (source[i] === '/' && source[i + 1] === '*') depth++, (i += 2);
        else if (source[i] === '*' && source[i + 1] === '/') depth--, (i += 2);
        else {
          if (source[i] === '\n') line++;
          i++;
        }
      } while (depth > 0 && i < source.length);
      continue;
    }
    const rest = source.slice(i, i + 64);
    const num = /^[0-9.]/.test(c) ? NUMBER.exec(rest) : null;
    if (num && num[0] !== '.') {
      tokens.push({ kind: 'num', text: num[0], line });
      i += num[0].length;
      continue;
    }
    const ident = IDENT.exec(rest);
    if (ident) {
      tokens.push({ kind: 'ident', text: ident[0], line });
      i += ident[0].length;
      continue;
    }
    const punct = PUNCT.find((p) => source.startsWith(p, i)) ?? c;
    tokens.push({ kind: 'punct', text: punct, line });
    i += punct.length;
  }
  tokens.push({ kind: 'eof', text: '', line });
  return tokens;
}

// ---------------------------------------------------------------------------
// Parser

/** Identifiers that take a template list when followed by '<' in an expression. */
const TEMPLATED = new Set(['vec2', 'vec3', 'vec4', 'array', 'bitcast', 'atomic', 'ptr']);
for (const c of [2, 3, 4]) for (const r of [2, 3, 4]) TEMPLATED.add(`mat${c}x${r}`);

const BINARY_LEVELS: string[][] = [
  ['||'],
  ['&&'],
  ['|'],
  ['^'],
  ['&'],
  ['==', '!='],
  ['<', '>', '<=', '>='],
  ['<<', '>>'],
  ['+', '-'],
  ['*', '/', '%'],
];

class Parser {
  #t: Token[];
  #i = 0;

  constructor(source: string) {
    this.#t = lex(source);
  }

  get #peek(): Token {
    return this.#t[this.#i]!;
  }

  #next(): Token {
    return this.#t[this.#i++]!;
  }

  #is(text: string): boolean {
    const t = this.#peek;
    return t.kind !== 'eof' && t.text === text;
  }

  #accept(text: string): boolean {
    if (!this.#is(text)) return false;
    this.#i++;
    return true;
  }

  #expect(text: string): Token {
    // '>>' closes two template lists.
    if (text === '>' && this.#peek.text === '>>') {
      const t = this.#peek;
      this.#t[this.#i] = { ...t, text: '>' };
      return t;
    }
    if (text === '>' && this.#peek.text === '>=') {
      const t = this.#peek;
      this.#t[this.#i] = { ...t, text: '=' };
      return t;
    }
    if (!this.#is(text)) this.#fail(`expected '${text}' but found '${this.#peek.text || 'end of input'}'`);
    return this.#next();
  }

  #ident(): string {
    const t = this.#peek;
    if (t.kind !== 'ident') this.#fail(`expected a name but found '${t.text || 'end of input'}'`);
    this.#i++;
    return t.text;
  }

  #fail(message: string): never {
    throw new WgslError(message, this.#peek.line);
  }

  module(): Decl[] {
    const decls: Decl[] = [];
    while (this.#peek.kind !== 'eof') {
      if (this.#accept(';')) continue;
      const attrs = this.#attributes();
      const t = this.#peek;
      if (t.text === 'enable' || t.text === 'requires' || t.text === 'diagnostic') {
        while (!this.#accept(';')) this.#next();
        continue;
      }
      if (t.text === 'struct') decls.push(this.#struct());
      else if (t.text === 'fn') decls.push(this.#fn(attrs));
      else if (t.text === 'var') decls.push(this.#globalVar(attrs));
      else if (t.text === 'const' || t.text === 'override') decls.push(this.#const());
      else if (t.text === 'alias') {
        this.#next();
        const name = this.#ident();
        this.#expect('=');
        const type = this.#type();
        this.#expect(';');
        decls.push({ k: 'alias', name, type, line: t.line });
      } else this.#fail(`unexpected '${t.text}' at module scope`);
    }
    return decls;
  }

  #attributes(): Attribute[] {
    const attrs: Attribute[] = [];
    while (this.#accept('@')) {
      const name = this.#ident();
      const args: Expr[] = [];
      if (this.#accept('(')) {
        while (!this.#accept(')')) {
          args.push(this.#expr());
          if (!this.#is(')')) this.#expect(',');
        }
      }
      attrs.push({ name, args });
    }
    return attrs;
  }

  #struct(): StructDecl {
    const line = this.#next().line;
    const name = this.#ident();
    this.#expect('{');
    const members: StructDecl['members'] = [];
    while (!this.#accept('}')) {
      const attrs = this.#attributes();
      const member = this.#ident();
      this.#expect(':');
      members.push({ name: member, type: this.#type(), attrs });
      if (!this.#is('}')) this.#expect(',');
    }
    return { k: 'struct', name, members, line };
  }

  #globalVar(attrs: Attribute[]): VarDecl {
    const line = this.#next().line;
    let space: string | null = null;
    let access: string | null = null;
    if (this.#accept('<')) {
      space = this.#ident();
      if (this.#accept(',')) access = this.#ident();
      this.#expect('>');
    }
    const name = this.#ident();
    this.#expect(':');
    const type = this.#type();
    const init = this.#accept('=') ? this.#expr() : null;
    this.#expect(';');
    return { k: 'var', name, space, access, type, init, attrs, line };
  }

  #const(): ConstDecl {
    const t = this.#next();
    const name = this.#ident();
    const type = this.#accept(':') ? this.#type() : null;
    const init = this.#accept('=') ? this.#expr() : null;
    this.#expect(';');
    return { k: 'const', override: t.text === 'override', name, type, init, line: t.line };
  }

  #fn(attrs: Attribute[]): FnDecl {
    const line = this.#next().line;
    const name = this.#ident();
    this.#expect('(');
    const params: FnDecl['params'] = [];
    while (!this.#accept(')')) {
      const pattrs = this.#attributes();
      const pname = this.#ident();
      this.#expect(':');
      params.push({ name: pname, type: this.#type(), attrs: pattrs });
      if (!this.#is(')')) this.#expect(',');
    }
    let ret: TypeNode | null = null;
    let retAttrs: Attribute[] = [];
    if (this.#accept('->')) {
      retAttrs = this.#attributes();
      ret = this.#type();
    }
    const body = this.#block();
    return { k: 'fn', name, params, ret, retAttrs, body, attrs, line };
  }

  #type(): TypeNode {
    const line = this.#peek.line;
    const name = this.#ident();
    const args: TypeNode['args'] = [];
    if (this.#accept('<')) {
      while (true) {
        args.push(this.#templateArg());
        if (!this.#accept(',')) break;
        if (this.#is('>') || this.#is('>>')) break;  // trailing comma
      }
      this.#expect('>');
    }
    return { name, args, line };
  }

  #templateArg(): TypeNode | Expr {
    const t = this.#peek;
    if (t.kind === 'ident' && !this.#t[this.#i + 1]!.text.match(/^[-+*/%(]$/)) {
      // A type, or a named constant used as an array size.
      return this.#type();
    }
    return this.#shift();
  }

  #block(): Stmt & { k: 'block' } {
    const line = this.#expect('{').line;
    const body: Stmt[] = [];
    while (!this.#accept('}')) {
      if (this.#peek.kind === 'eof') this.#fail('unterminated block');
      if (this.#accept(';')) continue;
      body.push(this.#statement());
    }
    return { k: 'block', body, line };
  }

  #statement(): Stmt {
    this.#attributes();  // statement attributes (e.g. @diagnostic) are ignored
    const t = this.#peek;
    const line = t.line;
    if (t.text === '{') return this.#block();
    if (t.kind === 'ident') {
      switch (t.text) {
        case 'let':
        case 'var':
        case 'const': {
          const s = this.#decl();
          this.#expect(';');
          return s;
        }
        case 'return': {
          this.#next();
          const value = this.#is(';') ? null : this.#expr();
          this.#expect(';');
          return { k: 'return', value, line };
        }
        case 'if':
          return this.#if();
        case 'for': {
          this.#next();
          this.#expect('(');
          const init = this.#is(';') ? null : this.#simpleStatement();
          this.#expect(';');
          const cond = this.#is(';') ? null : this.#expr();
          this.#expect(';');
          const update = this.#is(')') ? null : this.#simpleStatement();
          this.#expect(')');
          return { k: 'for', init, cond, update, body: this.#block(), line };
        }
        case 'while': {
          this.#next();
          const cond = this.#expr();
          return { k: 'while', cond, body: this.#block(), line };
        }
        case 'loop': {
          this.#next();
          const body = this.#block();
          if (body.body.some((s) => s.k === 'expr' && s.expr.k === 'ident' && s.expr.name === 'continuing')) {
            this.#fail("'continuing' blocks are not supported");
          }
          return { k: 'loop', body, line };
        }
        case 'break':
          this.#next();
          if (this.#is('if')) this.#fail("'break if' is not supported");
          this.#expect(';');
          return { k: 'break', line };
        case 'continue':
          this.#next();
          this.#expect(';');
          return { k: 'continue', line };
        case 'discard':
          this.#next();
          this.#expect(';');
          return { k: 'discard', line };
        case 'continuing':
          this.#fail("'continuing' blocks are not supported");
        // falls through (unreachable)
        case 'switch':
          return this.#switch();
      }
    }
    const s = this.#simpleStatement();
    this.#expect(';');
    return s;
  }

  #decl(): Stmt {
    const t = this.#next();
    const kind = t.text as 'let' | 'var' | 'const';
    if (kind === 'var' && this.#is('<')) {
      this.#next();
      this.#ident();
      this.#expect('>');
    }
    const name = this.#ident();
    const type = this.#accept(':') ? this.#type() : null;
    const init = this.#accept('=') ? this.#expr() : null;
    return { k: 'decl', kind, name, type, init, line: t.line };
  }

  /** Declarations, assignments, increments and calls: what may appear in a for header. */
  #simpleStatement(): Stmt {
    const t = this.#peek;
    if (t.text === 'let' || t.text === 'var' || t.text === 'const') return this.#decl();
    if (t.text === '_' && this.#t[this.#i + 1]!.text === '=') {
      this.#next();
      this.#next();
      return { k: 'assign', op: '=', lhs: null, rhs: this.#expr(), line: t.line };
    }
    const lhs = this.#unary();
    const op = this.#peek.text;
    if (op === '++' || op === '--') {
      this.#next();
      return { k: 'incdec', op, lhs, line: t.line };
    }
    if (['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='].includes(op)) {
      this.#next();
      return { k: 'assign', op, lhs, rhs: this.#expr(), line: t.line };
    }
    if (lhs.k !== 'call') this.#fail('expected an assignment or a function call');
    return { k: 'expr', expr: lhs, line: t.line };
  }

  #if(): Stmt {
    const line = this.#next().line;
    const cond = this.#expr();
    const then = this.#block();
    let otherwise: Stmt | null = null;
    if (this.#accept('else')) otherwise = this.#is('if') ? this.#if() : this.#block();
    return { k: 'if', cond, then, else: otherwise, line };
  }

  #switch(): Stmt {
    const line = this.#next().line;
    const selector = this.#expr();
    this.#expect('{');
    const cases: Array<{ selectors: Array<Expr | 'default'>; body: Stmt }> = [];
    while (!this.#accept('}')) {
      const selectors: Array<Expr | 'default'> = [];
      if (this.#accept('default')) selectors.push('default');
      else {
        this.#expect('case');
        while (true) {
          if (this.#accept('default')) selectors.push('default');
          else selectors.push(this.#expr());
          if (!this.#accept(',')) break;
          if (this.#is(':') || this.#is('{')) break;
        }
      }
      this.#accept(':');
      cases.push({ selectors, body: this.#block() });
    }
    return { k: 'switch', selector, cases, line };
  }

  #expr(): Expr {
    return this.#binary(0);
  }

  #binary(level: number): Expr {
    if (level === BINARY_LEVELS.length) return this.#unary();
    let l = this.#binary(level + 1);
    const ops = BINARY_LEVELS[level]!;
    while (this.#peek.kind === 'punct' && ops.includes(this.#peek.text)) {
      const t = this.#next();
      const r = this.#binary(level + 1);
      l = { k: 'binary', op: t.text, l, r, line: t.line };
    }
    return l;
  }

  /** A shift expression: what an array size template argument may be. */
  #shift(): Expr {
    return this.#binary(7);
  }

  #unary(): Expr {
    const t = this.#peek;
    if (t.kind === 'punct' && ['-', '!', '~', '&', '*'].includes(t.text)) {
      this.#next();
      return { k: 'unary', op: t.text, arg: this.#unary(), line: t.line };
    }
    return this.#postfix(this.#primary());
  }

  #primary(): Expr {
    const t = this.#next();
    if (t.kind === 'num') return number(t);
    if (t.kind === 'ident') {
      if (t.text === 'true' || t.text === 'false') return { k: 'bool', value: t.text === 'true', line: t.line };
      let template: Array<TypeNode | Expr> | null = null;
      if (TEMPLATED.has(t.text) && this.#is('<')) {
        this.#next();
        template = [];
        while (true) {
          template.push(this.#templateArg());
          if (!this.#accept(',')) break;
        }
        this.#expect('>');
      }
      if (this.#accept('(')) {
        const args: Expr[] = [];
        while (!this.#accept(')')) {
          args.push(this.#expr());
          if (!this.#is(')')) this.#expect(',');
        }
        return { k: 'call', callee: t.text, template, args, line: t.line };
      }
      if (template) throw new WgslError(`'${t.text}<...>' must be called`, t.line);
      return { k: 'ident', name: t.text, line: t.line };
    }
    if (t.text === '(') {
      const e = this.#expr();
      this.#expect(')');
      return e;
    }
    throw new WgslError(`unexpected '${t.text || 'end of input'}' in an expression`, t.line);
  }

  #postfix(e: Expr): Expr {
    while (true) {
      const t = this.#peek;
      if (t.text === '.' && t.kind === 'punct') {
        this.#next();
        e = { k: 'member', base: e, name: this.#ident(), line: t.line };
      } else if (t.text === '[' && t.kind === 'punct') {
        this.#next();
        const index = this.#expr();
        this.#expect(']');
        e = { k: 'index', base: e, index, line: t.line };
      } else return e;
    }
  }
}

function number(t: Token): Expr {
  let text = t.text;
  let suffix = '';
  const hex = /^0[xX]/.test(text);
  const last = text[text.length - 1]!;
  if (hex ? last === 'i' || last === 'u' : /[iufh]/.test(last)) {
    suffix = last;
    text = text.slice(0, -1);
  }
  const float = suffix === 'f' || suffix === 'h' || (!hex && /[.eE]/.test(text));
  const value = hex ? parseInt(text, 16) : Number(text);
  return { k: 'num', text, value, float, suffix, line: t.line };
}

export function parseWgsl(source: string): Decl[] {
  return new Parser(source).module();
}
