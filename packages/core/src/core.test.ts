import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  SpringLod,
  ACTION_FLOATS,
  ActionState,
  Channel,
  ConstraintType,
  FirstPerson,
  Interpolation,
  LookAtState,
  LookAtType,
  View,
  AlphaMode,
  ColliderShape,
  Core,
  ExpressionGroup,
  ExpressionOverride,
  HUMAN_BONE_COUNT,
  OutlineMode,
  Shading,
  TextureSlot,
  POSE_FLOATS,
  SPRING_PARAM_FLOATS,
  SpringParam,
} from './index.ts';
import { COMMANDS, CullMode, Op, PipelineFlags } from './protocol.ts';

const wasm = readFileSync(new URL('../dist/vrmjs_core.wasm', import.meta.url));

interface Decoded {
  op: number;
  at: number;
}

/** Walks a command stream, checking every command against the protocol layouts. */
function decode(words: Uint32Array): Decoded[] {
  const out: Decoded[] = [];
  let i = 0;
  while (i < words.length) {
    const op = words[i]! & 0xffff;
    const total = words[i]! >>> 16;
    const layout = COMMANDS[op];
    expect(layout, `unknown opcode ${op} at word ${i}`).toBeDefined();
    const payload = total - 1;
    if (layout!.repeat) {
      const count = words[i + layout!.fields.length]!; // the count is the last fixed field
      expect(payload, `${layout!.name} payload`).toBe(layout!.fields.length + count * layout!.repeat.length);
    } else {
      expect(payload, `${layout!.name} payload`).toBe(layout!.fields.length);
    }
    out.push({ op, at: i });
    i += total;
  }
  expect(i).toBe(words.length);
  return out;
}

const count = (cmds: Decoded[], op: number): number => cmds.filter((c) => c.op === op).length;

const IDENTITY_TRS = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];

describe('core wasm', () => {
  it('imports nothing beyond what the loader provides', () => {
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(wasm));
    expect(imports.map((i) => `${i.module}.${i.name}`)).toEqual(['env.emscripten_notify_memory_growth']);
  });

  it('emits shared resources once, then a steady-state empty frame', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();

    world.frame(1 / 60, 800, 600);
    const first = decode(world.commands());
    expect(count(first, Op.CreateShader)).toBe(4); // material, sky, skinning, palette
    expect(count(first, Op.CreatePipelineLayout)).toBe(5); // main, shadow caster, sky, compute, palette
    expect(count(first, Op.CreateComputePipeline)).toBe(3); // morph, skin, palette
    expect(count(first, Op.BeginPass)).toBe(1);

    world.frame(1 / 60, 800, 600);
    const second = decode(world.commands()).map((c) => c.op);
    // Only the frame and compute uniforms; palette, draw and material data are empty or unchanged.
    expect(second).toEqual([Op.WriteBuffer, Op.WriteBuffer, Op.BeginPass, Op.EndPass]);
    world.destroy();
  });

  it('points shader source into core memory', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    world.frame(0, 400, 400);
    const words = world.commands();
    const shader = decode(words).find((c) => c.op === Op.CreateShader)!;
    const bytes = new Uint8Array(core.memory.buffer, words[shader.at + 2]!, words[shader.at + 3]!);
    const src = new TextDecoder().decode(bytes);
    expect(src).toContain('fn vs(');
    expect(src).toContain('fn fs(');
    world.destroy();
  });

  it('composes custom shaders and draws MToon outlines as a pipeline variant', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    const texture = world.addPixelTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, 1, 0);
    const material = world.addMaterial({
      baseColor: [1, 1, 1, 1],
      alphaMode: AlphaMode.Opaque,
      doubleSided: false,
      shading: Shading.MToon,
      textures: { [TextureSlot.Matcap]: { texture } },
      mtoon: { outlineMode: OutlineMode.World, outlineWidth: 0.002, shadeColor: [0.5, 0.5, 0.5] },
    });
    const hooks = 'fn rimHook(s: Surface, rim: vec3f) -> vec3f { return vec3f(0.0); }';
    const shader = world.createShader(hooks);
    world.setMaterialShader(material, shader);
    world.setMaterialUser(material, [1, 2, 3, 4]);
    world.setLight([0, -1, 0], [2, 2, 2]);
    world.setAmbient([0.1, 0.1, 0.1]);
    const avatar = world.createAvatar(new Int32Array([-1]), new Float32Array(IDENTITY_TRS));
    world.addPrimitive(avatar, { node: 0, skin: 0, material, positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) });
    world.frame(0, 400, 400);

    const words = world.commands();
    const cmds = decode(words);
    const sources = cmds
      .filter((c) => c.op === Op.CreateShader)
      .map((c) => new TextDecoder().decode(new Uint8Array(core.memory.buffer, words[c.at + 2]!, words[c.at + 3]!)));
    expect(sources).toHaveLength(5); // material, sky, skinning, palette, custom
    const custom = sources[4]!;
    expect(custom.endsWith(hooks)).toBe(true);
    expect(custom.match(/fn rimHook\(/g)).toHaveLength(1);
    expect(custom).toContain('fn shadingHook(');
    // Surface and outline pipelines, first for the built-in shader (made by
    // addMaterial), then for the custom one; outlines are variant 1 with
    // front faces culled.
    const created = cmds.filter((c) => c.op === Op.CreatePipeline);
    const isCaster = (c: { at: number }) => (words[c.at + 6]! & PipelineFlags.ShadowCaster) !== 0;
    // (The sky pipeline is the one without a depth test.)
    const pipelines = created.filter((c) => !isCaster(c) && (words[c.at + 6]! & PipelineFlags.DepthTest) !== 0);
    expect(pipelines.map((c) => words[c.at + 7])).toEqual([0, 1, 0, 1]);
    const outline = pipelines[3]!;
    expect(words[outline.at + 5]).toBe(CullMode.Front);
    const shaderIds = cmds.filter((c) => c.op === Op.CreateShader).map((c) => words[c.at + 1]);
    expect(words[outline.at + 2]).toBe(shaderIds[4]);
    // Shadow casters: the default material writes back faces; an outlined
    // MToon material writes both sides (as three.js with its outline group).
    const casters = created.filter(isCaster);
    expect(casters.map((c) => words[c.at + 5])).toEqual([CullMode.Front, CullMode.None, CullMode.None]);
    expect(words[casters[2]!.at + 2]).toBe(shaderIds[4]);
    expect(count(cmds, Op.DrawIndexed)).toBe(2);
    expect(() => world.createShader('x'.repeat(2 << 20))).toThrow();
    world.destroy();
  });

  it('renders a shadow map before the main pass when enabled', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    const avatar = world.createAvatar(new Int32Array([-1]), new Float32Array(IDENTITY_TRS));
    world.addPrimitive(avatar, { node: 0, skin: 0, material: 0, positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) });
    const passTargets = () => {
      const words = world.commands();
      return decode(words).filter((c) => c.op === Op.BeginPass).map((c) => words[c.at + 1]);
    };
    world.frame(0, 100, 100);
    expect(passTargets()).toEqual([0]);
    expect(world.shadowMatrix()).toBeNull();

    world.setShadow({ enabled: true, mapSize: 256 });
    world.frame(0, 100, 100);
    const targets = passTargets();
    expect(targets).toHaveLength(2);
    expect(targets[0]).not.toBe(0); // the shadow map texture
    expect(targets[1]).toBe(0);
    expect(world.shadowMatrix()).toHaveLength(16);

    world.setAvatarShadow(avatar, false, true);
    world.frame(0, 100, 100);
    expect(passTargets()).toEqual([0]);
    expect(() => world.setShadow({ enabled: true, bias: Number.NaN })).toThrow();
    expect(() =>
      world.setShadow({ enabled: true, camera: { target: [0, 1, 0], distance: 2, left: 1, right: 1, bottom: -1, top: 1, near: 0, far: 3 } }),
    ).toThrow();
    world.destroy();
  });

  it('pins and reports spring LOD levels, and validates the LOD rule', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    const avatar = world.createAvatar(new Int32Array([-1]), new Float32Array(IDENTITY_TRS));
    world.frame(0, 100, 100);
    expect(world.avatarSpringLod(avatar)).toBe(SpringLod.Full);
    world.setSpringLod({ enabled: true });
    expect(() => world.setSpringLod({ enabled: true, thresholds: [0.01, 0.1, 0.2] })).toThrow();
    expect(() => world.setSpringLod({ enabled: true, thresholds: [0.3, 0.1, Number.NaN] })).toThrow();
    world.destroy();
  });

  it('draws a skinned primitive and survives memory growth', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    const avatar = world.createAvatar(new Int32Array([-1, 0]), new Float32Array([...IDENTITY_TRS, ...IDENTITY_TRS]));
    const skin = world.addSkin(avatar, new Uint32Array([0, 1]), null);
    const material = world.addMaterial({
      baseColor: [1, 0.5, 0.25, 1],
      alphaMode: AlphaMode.Mask,
      alphaCutoff: 0.3,
      doubleSided: true,
    });
    expect(material).toBe(1);

    // Large enough to force the core's memory to grow during the copy.
    const vertexCount = 200_000;
    const before = core.memory.buffer.byteLength;
    const positions = new Float32Array(vertexCount * 3).map((_, i) => i % 7);
    const joints = new Uint16Array(vertexCount * 4);
    const weights = new Float32Array(vertexCount * 4);
    for (let v = 0; v < vertexCount; v++) {
      joints[v * 4] = v & 1;
      weights[v * 4] = 1;
    }
    const indices = new Uint32Array([0, 1, 2, 2, 1, vertexCount - 1]);
    world.addPrimitive(avatar, { node: 0, skin, material, positions, joints, weights, indices });
    expect(core.memory.buffer.byteLength).toBeGreaterThan(before);

    world.frame(1 / 60, 800, 600);
    const words = world.commands();
    const cmds = decode(words);
    const draw = cmds.find((c) => c.op === Op.DrawIndexed)!;
    expect(words[draw.at + 1]).toBe(6); // index count
    expect(words[draw.at + 5]).toBe(0); // first instance = draw slot 0

    // The skinning source upload holds 48-byte vertices: (position, u),
    // (normal, v), (joints, weights).
    const S = 48;
    const vertexUpload = cmds.filter((c) => c.op === Op.WriteBuffer).find((c) => words[c.at + 4] === vertexCount * S)!;
    expect(vertexUpload).toBeDefined();
    const vertices = new DataView(core.memory.buffer, words[vertexUpload.at + 3]!, vertexCount * S);
    expect(vertices.getFloat32(S * 1 + 0, true)).toBe(3); // vertex 1 position.x = (3 % 7)
    expect(vertices.getUint16(S * 1 + 32, true)).toBe(1); // vertex 1 joint 0 (skin-local, u16)
    expect(vertices.getUint16(S * 1 + 40, true)).toBe(65535); // weight 1.0
    expect(count(cmds, Op.Dispatch)).toBe(2); // palette + skin

    world.destroy();
  });

  it('exposes pose, node and expression views', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    const avatar = world.createAvatar(new Int32Array([-1, 0]), new Float32Array([...IDENTITY_TRS, ...IDENTITY_TRS]));
    const bones = new Int32Array(HUMAN_BONE_COUNT).fill(-1);
    bones[0] = 1;
    world.setHumanoid(avatar, bones);
    const pose = world.pose(avatar);
    expect(pose.length).toBe(POSE_FLOATS);
    pose[HUMAN_BONE_COUNT * 4 + 1] = 2; // hips up 2
    world.frame(0, 10, 10);
    expect(world.nodeTrs(avatar)[10 + 1]).toBeCloseTo(2);

    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const morphPositions = new Float32Array(9);
    morphPositions[4] = 1;
    world.addPrimitive(avatar, { node: 0, skin: 0, material: 0, positions, morphTargetCount: 1, morphPositions });
    world.addExpression(avatar, {
      group: ExpressionGroup.Other,
      isBinary: false,
      overrideBlink: ExpressionOverride.None,
      overrideLookAt: ExpressionOverride.None,
      overrideMouth: ExpressionOverride.None,
      morphBinds: [{ node: 0, index: 0, weight: 1 }],
      colorBinds: [],
      uvBinds: [],
    });
    const weights = world.expressionWeights(avatar);
    expect(weights.length).toBe(1);
    weights[0] = 1;
    world.frame(0, 10, 10);
    const cmds = decode(world.commands());
    expect(count(cmds, Op.Dispatch)).toBe(3); // palette, morph, skin
    expect(count(cmds, Op.ClearBuffer)).toBe(1);

    world.destroyAvatar(avatar);
    expect(() => world.pose(avatar)).toThrow();
    world.frame(0, 10, 10);
    expect(count(decode(world.commands()), Op.DrawIndexed)).toBe(0);
    world.destroy();
  });

  it('simulates spring bones with live parameters', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    // root -> joint (y = 1) -> tail one unit along +X.
    const trs = new Float32Array([...IDENTITY_TRS, ...IDENTITY_TRS, ...IDENTITY_TRS]);
    trs[10 + 1] = 1;
    trs[20 + 0] = 1;
    const avatar = world.createAvatar(new Int32Array([-1, 0, 1]), trs);
    const collider = world.addSpringCollider(avatar, { node: 0, shape: ColliderShape.Sphere, offset: [0, -5, 0], radius: 0.1 });
    expect(collider).toBe(1);
    const joint = { hitRadius: 0, stiffness: 0, gravityPower: 2, gravityDir: [0, -1, 0] as const, dragForce: 1 };
    world.addSpring(avatar, { joints: [{ node: 1, ...joint }, { node: 2, ...joint }], colliders: [collider], center: -1 });
    expect(() => world.addSpring(avatar, { joints: [{ node: 1, ...joint }], colliders: [], center: -1 })).toThrow(/spring/);

    const params = world.springParams(avatar);
    expect(params.length).toBe(SPRING_PARAM_FLOATS);
    expect(params[SpringParam.GravityPower]).toBe(2);

    for (let f = 0; f < 300; f++) world.frame(1 / 60, 10, 10);
    const q = world.nodeTrs(avatar).subarray(13, 17);
    // Hanging straight down: a -90 degree turn about Z.
    expect(Math.abs(q[2]!)).toBeCloseTo(Math.SQRT1_2, 2);

    // Zero gravity and full stiffness bring it back up after a reset.
    world.springParams(avatar)[SpringParam.GravityPower] = 0;
    world.resetSprings(avatar);
    world.frame(1 / 60, 10, 10);
    expect(world.nodeTrs(avatar)[15]).toBeCloseTo(0, 5);
    world.destroy();
  });

  it('takes lights, attachments and spring physics options', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    world.setLights([
      { type: 'directional', direction: [0, -1, 0], color: [1, 1, 1] },
      { type: 'point', direction: [0, 0, 0], position: [1, 2, 3], color: [5, 4, 3], distance: 8 },
    ]);
    expect(() => world.setLights([])).toThrow(/1 to 16 lights/);
    world.setLights([
      { type: 'directional', direction: [0, -1, 0], color: [1, 1, 1] },
      { type: 'spot', direction: [0, -1, 0], position: [0, 3, 0], color: [9, 9, 9], innerCone: 0.3, outerCone: 0.6 },
    ]);
    world.setFog({ color: [0.5, 0.6, 0.7], near: 2, far: 30 });
    world.setFog({ color: [0.5, 0.6, 0.7], density: 0.05 });
    world.setFog(null);
    world.setToneMapping(3);
    // A primitive with a second UV set and vertex colours, and a material that samples with it.
    const painted = world.createAvatar(new Int32Array([-1]), new Float32Array([0, 0, 0, 0, 0, 0, 1, 1, 1, 1]));
    const material = world.addMaterial({ baseColor: [1, 1, 1, 1], alphaMode: 0, doubleSided: false, shading: 2, texCoord: 1, lightmapIntensity: 2 });
    expect(
      world.addPrimitive(painted, {
        node: 0,
        skin: 0,
        material,
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        uvs1: new Float32Array([0, 0, 1, 0, 0, 1]),
        colors: new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]),
      }),
    ).toBeGreaterThan(0);
    world.frame(0, 64, 64);
    expect(world.frameStats.drawCalls).toBe(1);
    expect(() => world.setLights([{ type: 'directional', direction: [0, 0, 0], color: [1, 1, 1] }])).toThrow(/lights/);
    world.setHemisphere([0.5, 0.6, 1], [0.3, 0.2, 0.1]);
    world.setExposure(1.5);
    world.setSpringTurbulence(0.5, 1, 2);

    const body = world.createAvatar(new Int32Array([-1, 0]), new Float32Array([...IDENTITY_TRS, ...IDENTITY_TRS]));
    const hat = world.createAvatar(new Int32Array([-1]), new Float32Array(IDENTITY_TRS));
    const offset = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0.1, 0, 1];
    world.attachAvatar(hat, body, 1, offset);
    expect(() => world.attachAvatar(hat, body, 2, offset)).toThrow(/attachment/);
    expect(() => world.attachAvatar(body, hat, 0, offset)).toThrow(/attachment/);
    world.setSpringFlags(body, 3);
    world.frame(1 / 60, 10, 10);
    world.detachAvatar(hat);
    world.destroyAvatar(body);
    world.frame(1 / 60, 10, 10);
    world.destroy();
  });

  it('takes an environment and physical material factors', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    world.setEnvironment({ sky: [0.5, 0.7, 1], ground: [0.2, 0.2, 0.2], intensity: 1, rotation: 0.5 });
    expect(() => world.setEnvironment({ intensity: -1 })).toThrow(/environment/);
    expect(() => world.setEnvironment({ intensity: 1, texture: 99 })).toThrow(/environment/);

    // An equirectangular map: its own texture, which materials may not use.
    const map = world.addPixelTexture(new Uint8Array(8 * 4 * 4).fill(128), 8, 4, 1, 0);
    world.setEnvironment({ intensity: 1, texture: map });
    const standard = { baseColor: [1, 1, 1, 1] as const, alphaMode: AlphaMode.Opaque, doubleSided: false, shading: Shading.Standard };
    expect(() => world.addMaterial({ ...standard, textures: { [TextureSlot.Emissive]: { texture: map } } })).toThrow(/material/);
    world.addMaterial({ ...standard, ior: 1.8, specular: { factor: 0.5, color: [1, 0.5, 0.5] }, clearcoat: { factor: 1, roughness: 0.1 } });
    expect(() => world.addMaterial({ ...standard, ior: -1 })).toThrow(/material/);
    expect(() => world.addMaterial({ ...standard, clearcoat: { factor: -1 } })).toThrow(/material/);
    world.frame(1 / 60, 10, 10);
    // Removing the map turns the environment back into the gradient.
    world.removeTexture(map);
    world.frame(1 / 60, 10, 10);
    world.destroy();
  });

  it('runs constraints, look-at and animation clips through zero-copy views', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    // 0 hips (y = 1), 1 head, 2 left eye, 3 right eye, 4 follows the hips' rotation.
    const trs = new Float32Array(Array.from({ length: 5 }, () => IDENTITY_TRS).flat());
    trs[1] = 1;
    trs[11] = 0.5;
    const avatar = world.createAvatar(new Int32Array([-1, 0, 1, 1, -1]), trs);
    const bones = new Int32Array(HUMAN_BONE_COUNT).fill(-1);
    bones.set([0, -1, -1, -1, -1, 1, 2, 3]); // hips, head (5), leftEye (6), rightEye (7)
    world.setHumanoid(avatar, bones);
    world.addConstraint(avatar, { type: ConstraintType.Rotation, source: 0, destination: 4, axis: 0, weight: 1 });
    expect(Array.from(world.constraintWeights(avatar))).toEqual([1]);
    const map = { inputMaxValue: 90, outputScale: 10 };
    world.setLookAt(avatar, {
      type: LookAtType.Bone,
      offsetFromHeadBone: [0, 0, 0],
      horizontalInner: map,
      horizontalOuter: map,
      verticalDown: map,
      verticalUp: map,
    });
    const look = world.lookAtState(avatar);
    look[LookAtState.Yaw] = 90;
    world.frame(0, 10, 10);
    // 10 degrees about Y on the left eye.
    expect(world.nodeTrs(avatar)[20 + 4]).toBeCloseTo(Math.sin((5 * Math.PI) / 180), 5);
    expect(world.lookAtState(avatar)[LookAtState.AppliedYaw]).toBe(90);

    // Hips: 90 degrees about Y at t = 1; the constrained node follows.
    const s = Math.SQRT1_2;
    const clip = world.addClip({
      tracks: [
        {
          channel: Channel.Bone,
          interpolation: Interpolation.Linear,
          times: new Float32Array([0, 1]),
          values: new Float32Array([0, 0, 0, 1, 0, s, 0, s]),
        },
      ],
      restHipsY: 0,
      expressionCount: 0,
    });
    expect(world.clipDuration(clip)).toBe(1);
    const action = world.addAction(avatar, clip);
    const actions = world.actions(avatar);
    expect(actions.length).toBe(ACTION_FLOATS);
    actions[(action - 1) * ACTION_FLOATS + ActionState.Speed] = 0;
    actions[(action - 1) * ACTION_FLOATS + ActionState.Time] = 1;
    actions[(action - 1) * ACTION_FLOATS + ActionState.Loop] = 0; // a loop would wrap t = 1 back to 0
    world.frame(0.5, 10, 10);
    const after = world.nodeTrs(avatar);
    expect(after[4]).toBeCloseTo(s, 5); // hips rotation y
    expect(after[44]).toBeCloseTo(s, 5); // node 4 rotation y, via the constraint
    expect(() => world.addClip({ tracks: [], restHipsY: Number.NaN, expressionCount: 0 })).toThrow(/clip/);
    world.destroy();
  });

  it('draws headless primitives in the first-person view', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    const avatar = world.createAvatar(new Int32Array([-1, 0]), new Float32Array([...IDENTITY_TRS, ...IDENTITY_TRS]));
    const bones = new Int32Array(HUMAN_BONE_COUNT).fill(-1);
    bones[0] = 0;
    bones[5] = 1;
    world.setHumanoid(avatar, bones);
    const skin = world.addSkin(avatar, new Uint32Array([0, 1]), null);
    world.addPrimitive(avatar, {
      node: 0,
      skin,
      material: 0,
      positions: new Float32Array(12),
      joints: new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0]),
      weights: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
      indices: new Uint16Array([0, 1, 2, 1, 3, 2]),
      firstPerson: FirstPerson.Auto,
    });
    const drawCounts = (): number[] => {
      const words = world.commands();
      return decode(words)
        .filter((c) => c.op === Op.DrawIndexed)
        .map((c) => words[c.at + 1]!);
    };
    world.frame(0, 10, 10);
    expect(drawCounts()).toEqual([6]);
    world.setView(avatar, View.FirstPerson);
    world.frame(0, 10, 10);
    expect(drawCounts()).toEqual([3]);
    world.destroy();
  });

  it('rejects invalid input with an error instead of corrupting state', async () => {
    const core = await Core.create({ wasm });
    const world = core.createWorld();
    expect(() => world.createAvatar(new Int32Array([1, 0]), new Float32Array([...IDENTITY_TRS, ...IDENTITY_TRS]))).toThrow(
      /invalid node hierarchy/,
    );
    const avatar = world.createAvatar(new Int32Array([-1]), new Float32Array(IDENTITY_TRS));
    expect(() =>
      world.addPrimitive(avatar, {
        node: 0,
        skin: 0,
        material: 0,
        positions: new Float32Array(9),
        indices: new Uint16Array([0, 1, 5]),
      }),
    ).toThrow(/rejected primitive/);
    world.destroy();
  });
});
