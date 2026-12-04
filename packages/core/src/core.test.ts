import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Core } from './index.ts';
import { COMMANDS, Op } from './protocol.ts';

const wasm = readFileSync(new URL('../dist/vrmjs_core.wasm', import.meta.url));

/** Walks a command stream, checking it against the protocol layouts. */
function decode(words: Uint32Array): number[] {
  const ops: number[] = [];
  let i = 0;
  while (i < words.length) {
    const op = words[i]! & 0xffff;
    const total = words[i]! >>> 16;
    const layout = COMMANDS[op];
    expect(layout, `unknown opcode ${op} at word ${i}`).toBeDefined();
    const payload = total - 1;
    if (layout!.repeat) {
      const extra = payload - layout!.fields.length;
      expect(extra).toBeGreaterThanOrEqual(0);
      expect(extra % layout!.repeat.length).toBe(0);
    } else {
      expect(payload, `${layout!.name} payload`).toBe(layout!.fields.length);
    }
    ops.push(op);
    i += total;
  }
  expect(i).toBe(words.length);
  return ops;
}

describe('core wasm', () => {
  it('imports nothing beyond what the loader provides', () => {
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(wasm));
    expect(imports.map((i) => `${i.module}.${i.name}`)).toEqual(['env.emscripten_notify_memory_growth']);
  });

  it('emits resource creation once, then a steady-state frame', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();

    world.frame(1 / 60, 800, 600);
    const first = decode(world.commands());
    expect(first.filter((op) => op === Op.CreateBuffer)).toHaveLength(2);
    expect(first.filter((op) => op === Op.CreatePipeline)).toHaveLength(1);
    expect(first.filter((op) => op === Op.Draw)).toHaveLength(1);

    world.frame(1 / 60, 800, 600);
    const second = decode(world.commands());
    expect(second).toEqual([Op.WriteBuffer, Op.BeginPass, Op.SetPipeline, Op.SetBindGroup, Op.SetVertexBuffer, Op.Draw, Op.EndPass]);

    world.destroy();
  });

  it('points shader source and uniform data into core memory', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    world.frame(0, 400, 400);
    const words = world.commands();
    const bytes = new Uint8Array(core.memory.buffer);

    let sawShader = false;
    let sawUniform = false;
    for (let i = 0; i < words.length; i += words[i]! >>> 16) {
      const op = words[i]! & 0xffff;
      if (op === Op.CreateShader) {
        const src = new TextDecoder().decode(bytes.subarray(words[i + 2]!, words[i + 2]! + words[i + 3]!));
        expect(src).toContain('@vertex');
        expect(src).toContain('@fragment');
        sawShader = true;
      } else if (op === Op.WriteBuffer) {
        // dt = 0 on a square surface: the transform is the identity matrix.
        const m = new Float32Array(core.memory.buffer, words[i + 3]!, 16);
        // (`+ 0` folds the -0 that -sin(0) produces into 0.)
        expect(Array.from(m, (x) => x + 0)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        sawUniform = true;
      }
    }
    expect(sawShader && sawUniform).toBe(true);
    world.destroy();
  });
});
