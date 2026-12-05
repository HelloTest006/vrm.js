import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  decompose,
  isGlb,
  loadModel,
  parseGlb,
  readAccessor,
  readAccessorFloat,
  readMaterial,
  readSpringBone,
  type Gltf,
} from './index.ts';

/** Packs a glTF document and binary chunk into a GLB. */
function makeGlb(json: object, bin: Uint8Array): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPadded = (jsonBytes.length + 3) & ~3;
  const binPadded = (bin.length + 3) & ~3;
  const total = 12 + 8 + jsonPadded + 8 + binPadded;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonPadded, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonPadded);
  view.setUint32(20 + jsonPadded, binPadded, true);
  view.setUint32(24 + jsonPadded, 0x004e4942, true);
  out.set(bin, 28 + jsonPadded);
  return out;
}

/** Builds a binary blob from typed arrays, 4-byte aligned, returning each part's offset. */
function pack(parts: ArrayBufferView[]): { bin: Uint8Array; offsets: number[] } {
  const offsets: number[] = [];
  let size = 0;
  for (const part of parts) {
    offsets.push(size);
    size = (size + part.byteLength + 3) & ~3;
  }
  const bin = new Uint8Array(size);
  parts.forEach((part, i) => bin.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), offsets[i]));
  return { bin, offsets };
}

describe('accessors', () => {
  // Interleaved: position (3 floats) + uv as normalized u16 (2) + 2 padding bytes = 18 -> stride 20.
  const vertexCount = 3;
  const interleaved = new ArrayBuffer(20 * vertexCount);
  const v = new DataView(interleaved);
  for (let i = 0; i < vertexCount; i++) {
    v.setFloat32(i * 20 + 0, i, true);
    v.setFloat32(i * 20 + 4, i * 10, true);
    v.setFloat32(i * 20 + 8, i * 100, true);
    v.setUint16(i * 20 + 12, i * 32767, true);
    v.setUint16(i * 20 + 14, 65535, true);
  }
  const sparseIndices = new Uint8Array([2]);
  const sparseValues = new Float32Array([7, 8, 9]);
  const { bin, offsets } = pack([new Uint8Array(interleaved), sparseIndices, sparseValues]);
  const gltf: Gltf = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: offsets[0], byteLength: interleaved.byteLength, byteStride: 20 },
      { buffer: 0, byteOffset: offsets[1], byteLength: 1 },
      { buffer: 0, byteOffset: offsets[2], byteLength: 12 },
    ],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 0, byteOffset: 12, componentType: 5123, normalized: true, count: 3, type: 'VEC2' },
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        sparse: { count: 1, indices: { bufferView: 1, componentType: 5121 }, values: { bufferView: 2 } },
      },
      // Sparse without a base view: zeros plus substitutions.
      { componentType: 5126, count: 3, type: 'VEC3', sparse: { count: 1, indices: { bufferView: 1, componentType: 5121 }, values: { bufferView: 2 } } },
    ],
  };
  const buffers = () => bin;

  it('reads strided floats', () => {
    expect(Array.from(readAccessor(gltf, buffers, 0).array)).toEqual([0, 0, 0, 1, 10, 100, 2, 20, 200]);
  });

  it('normalizes integer components', () => {
    const uv = readAccessorFloat(gltf, buffers, 1);
    expect(uv[0]).toBe(0);
    expect(uv[1]).toBe(1);
    expect(uv[2]).toBeCloseTo(32767 / 65535, 6);
  });

  it('applies sparse substitution, with and without a base view', () => {
    expect(Array.from(readAccessor(gltf, buffers, 2).array)).toEqual([0, 0, 0, 1, 10, 100, 7, 8, 9]);
    expect(Array.from(readAccessor(gltf, buffers, 3).array)).toEqual([0, 0, 0, 0, 0, 0, 7, 8, 9]);
  });

  it('rejects reads past the end of a buffer view', () => {
    const broken: Gltf = { ...gltf, accessors: [{ bufferView: 1, componentType: 5126, count: 4, type: 'VEC3' }] };
    expect(() => readAccessor(broken, buffers, 0)).toThrow(/past the end/);
  });
});

describe('matrix decomposition', () => {
  it('recovers translation, rotation and scale', () => {
    // 90 degrees about Y, scale (2, 3, 4), translation (1, 2, 3).
    const c = Math.cos(Math.PI / 2);
    const s = Math.sin(Math.PI / 2);
    const m = [c * 2, 0, -s * 2, 0, 0, 3, 0, 0, s * 4, 0, c * 4, 0, 1, 2, 3, 1];
    const out = new Float32Array(10);
    decompose(m, out);
    expect(Array.from(out.slice(0, 3))).toEqual([1, 2, 3]);
    expect(out[4]).toBeCloseTo(Math.SQRT1_2, 5); // y
    expect(out[6]).toBeCloseTo(Math.SQRT1_2, 5); // w
    expect(out[7]).toBeCloseTo(2, 5);
    expect(out[8]).toBeCloseTo(3, 5);
    expect(out[9]).toBeCloseTo(4, 5);
  });
});

describe('spring bones', () => {
  it('reads springs, colliders and extended colliders with schema defaults', () => {
    const gltf: Gltf = {
      asset: { version: '2.0' },
      nodes: [{}, {}, {}, {}],
      extensions: {
        VRMC_springBone: {
          specVersion: '1.0',
          colliders: [
            { node: 0, shape: { sphere: { offset: [0, 1, 0], radius: 0.1 } } },
            {
              node: 1,
              shape: { sphere: { radius: 0.2 } },
              extensions: {
                VRMC_springBone_extended_collider: { specVersion: '1.0', shape: { plane: { offset: [0, 0, 0], normal: [0, 1, 0] } } },
              },
            },
            { node: 9, shape: { sphere: {} } }, // missing node
            { node: 2, shape: { capsule: { radius: 0.05, tail: [0, 0.3, 0] } } },
          ],
          colliderGroups: [{ name: 'body', colliders: [0, 1, 2, 3] }],
          springs: [
            { name: 'hair', joints: [{ node: 1, stiffness: 2 }, { node: 2 }, { node: 3 }], colliderGroups: [0, 5], center: 0 },
            { name: 'short', joints: [{ node: 3 }] },
          ],
        },
      },
    };
    const warnings: string[] = [];
    const info = readSpringBone(gltf, warnings)!;
    expect(info.colliders.map((c) => c.shape)).toEqual(['sphere', 'plane', 'capsule']);
    expect(info.colliders[1]!.tail).toEqual([0, 1, 0]); // plane normal
    expect(info.colliderGroups[0]!.colliders).toEqual([0, 1, 2]); // re-indexed after the dropped collider
    expect(info.springs).toHaveLength(1);
    const hair = info.springs[0]!;
    expect(hair.center).toBe(0);
    expect(hair.colliderGroups).toEqual([0]);
    expect(hair.joints[0]).toEqual({ node: 1, hitRadius: 0, stiffness: 2, gravityPower: 0, gravityDir: [0, -1, 0], dragForce: 0.5 });
    expect(warnings).toHaveLength(4); // missing node, group ref, missing group, short spring
  });
});

describe('materials', () => {
  it('reads MToon with schema defaults, three-vrm render order and texture transforms', () => {
    const warnings: string[] = [];
    const m = readMaterial(
      {
        name: 'skin',
        pbrMetallicRoughness: { baseColorFactor: [1, 0.5, 0.5, 1], baseColorTexture: { index: 0 } },
        normalTexture: { index: 1, scale: 0.5 },
        emissiveFactor: [1, 0, 0],
        alphaMode: 'BLEND',
        extensions: {
          KHR_materials_emissive_strength: { emissiveStrength: 2 },
          VRMC_materials_mtoon: {
            specVersion: '1.0',
            shadeColorFactor: [0.5, 0.4, 0.3],
            shadingShiftTexture: { index: 1, scale: 0.25 },
            matcapTexture: { index: 0, extensions: { KHR_texture_transform: { offset: [0.5, 0], scale: [2, 2] } } },
            outlineWidthMode: 'screenCoordinates',
            outlineWidthFactor: 0.01,
            renderQueueOffsetNumber: 3,
            uvAnimationRotationSpeedFactor: 1.5,
          },
        },
      },
      2,
      warnings,
    );
    expect(warnings).toEqual([]);
    expect(m.shading).toBe('mtoon');
    expect(m.emissive).toEqual([1, 0, 0]);
    expect(m.emissiveStrength).toBe(2);
    expect(m.normalTexture).toMatchObject({ texture: 1, scale: 0.5 });
    // Blended without transparentWithZWrite: three-vrm's render order 19 + offset.
    expect(m.renderQueueOffset).toBe(22);
    expect(m.depthWrite).toBe(false);
    const t = m.mtoon!;
    expect(t.shadeColor).toEqual([0.5, 0.4, 0.3]);
    expect(t.shadingToony).toBe(0.9);
    expect(t.giEqualization).toBe(0.9);
    expect(t.rimFresnelPower).toBe(5);
    expect(t.rimLightingMix).toBe(1);
    expect(t.matcapColor).toEqual([1, 1, 1]);
    expect(t.shadingShiftTexture).toMatchObject({ texture: 1, scale: 0.25 });
    expect(t.matcapTexture!.uvTransform).toEqual([2, 0, 0.5, -0, 2, 0]);
    expect(t.outlineWidthMode).toBe('screenCoordinates');
    expect(t.uvAnimation).toEqual([0, 0, 1.5]);
  });

  it('classifies unlit and standard materials and reports bad references', () => {
    const warnings: string[] = [];
    const unlit = readMaterial({ extensions: { KHR_materials_unlit: {} }, normalTexture: { index: 0 } }, 1, warnings);
    expect(unlit.shading).toBe('unlit');
    expect(unlit.normalTexture).toBeNull();
    const standard = readMaterial({ pbrMetallicRoughness: { metallicFactor: 0.2, baseColorTexture: { index: 4 } } }, 1, warnings);
    expect(standard).toMatchObject({ shading: 'standard', metallic: 0.2, roughness: 1, renderQueueOffset: 0, baseColorTexture: null });
    const future = readMaterial({ name: 'f', extensions: { VRMC_materials_mtoon: { specVersion: '2.0' } } }, 1, warnings);
    expect(future.shading).toBe('standard');
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('missing texture 4');
    expect(warnings[1]).toContain('specVersion "2.0"');
  });
});

describe('loadModel', () => {
  function triangleGlb(extra: Partial<Gltf> = {}, nodeExtra: object = {}): Uint8Array {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const indices = new Uint8Array([0, 1, 2]);
    const { bin, offsets } = pack([positions, indices]);
    return makeGlb(
      {
        asset: { version: '2.0' },
        buffers: [{ byteLength: bin.length }],
        bufferViews: [
          { buffer: 0, byteOffset: offsets[0], byteLength: 36 },
          { buffer: 0, byteOffset: offsets[1], byteLength: 3 },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
          { bufferView: 1, componentType: 5121, count: 3, type: 'SCALAR' },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
        materials: [
          {
            alphaMode: 'MASK',
            alphaCutoff: 0.25,
            doubleSided: true,
            pbrMetallicRoughness: {
              baseColorFactor: [1, 0.5, 0.25, 1],
              baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { offset: [0.5, 0], scale: [2, 2] } } },
            },
          },
        ],
        textures: [{ source: 0, sampler: 0 }],
        samplers: [{ magFilter: 9728, minFilter: 9984, wrapS: 33071 }],
        images: [{ uri: 'data:image/png;base64,AAAA' }],
        nodes: [{ children: [1], matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1] }, { mesh: 0, ...nodeExtra }],
        ...extra,
      },
      bin,
    );
  }

  it('loads a plain glTF triangle', () => {
    const glb = triangleGlb();
    expect(isGlb(glb)).toBe(true);
    expect(parseGlb(glb).json.asset.version).toBe('2.0');

    const model = loadModel(glb);
    expect(model.vrm).toBeNull();
    expect(model.nodes.map((n) => n.parent)).toEqual([-1, 0]);
    expect(Array.from(model.nodes[0]!.trs)).toEqual([5, 6, 7, 0, 0, 0, 1, 1, 1, 1]);
    expect(model.primitives).toHaveLength(1);
    const prim = model.primitives[0]!;
    expect(prim.node).toBe(1);
    expect(prim.skin).toBe(-1);
    expect(prim.indices).toBeInstanceOf(Uint16Array); // u8 indices are widened
    expect(Array.from(prim.indices!)).toEqual([0, 1, 2]);

    const material = model.materials[0]!;
    expect(material.alphaMode).toBe('MASK');
    expect(material.alphaCutoff).toBe(0.25);
    expect(material.baseColorTexture!.uvTransform).toEqual([2, 0, 0.5, -0, 2, 0]);
    expect(model.textures[0]!.sampler).toEqual({
      magFilter: 'nearest',
      minFilter: 'nearest',
      mipmapFilter: 'nearest',
      addressU: 'clamp-to-edge',
      addressV: 'repeat',
    });
    expect(model.images[0]!.mimeType).toBe('image/png');
    expect(model.images[0]!.bytes.length).toBe(3);
  });

  it('rejects VRM 0.x and unsupported required extensions with clear errors', () => {
    expect(() => loadModel(triangleGlb({ extensions: { VRM: {} } }))).toThrow(/VRM 0\.x/);
    expect(() => loadModel(triangleGlb({ extensionsRequired: ['KHR_draco_mesh_compression'] }))).toThrow(/KHR_draco_mesh_compression/);
    expect(() => loadModel(triangleGlb({ extensions: { VRMC_vrm: { specVersion: '1.0', humanoid: { humanBones: {} } } } }))).toThrow(
      /missing required bones/,
    );
  });

  it('rejects malformed hierarchies', () => {
    expect(() => loadModel(triangleGlb({ nodes: [{ children: [1] }, { children: [0], mesh: 0 }] }))).toThrow(/cycle/);
    expect(() => loadModel(triangleGlb({ nodes: [{ children: [1] }, { mesh: 0 }, { children: [1] }] }))).toThrow(/more than one parent/);
    expect(() => loadModel(triangleGlb({ nodes: [{ children: [9] }, { mesh: 0 }] }))).toThrow(/invalid child/);
  });

  it('reads morph targets (sparse) and default weights, and VRM expressions', () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const sparseIndex = new Uint8Array([2]);
    const sparseValue = new Float32Array([0, 0, 0.5]);
    const { bin, offsets } = pack([positions, sparseIndex, sparseValue]);
    const humanBones = Object.fromEntries(
      ['hips', 'spine', 'head', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
        'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperArm', 'rightLowerArm', 'rightHand'].map((name, i) => [
        name,
        { node: i + 1 },
      ]),
    );
    const glb = makeGlb(
      {
        asset: { version: '2.0' },
        buffers: [{ byteLength: bin.length }],
        bufferViews: [
          { buffer: 0, byteOffset: offsets[0], byteLength: 36 },
          { buffer: 0, byteOffset: offsets[1], byteLength: 1 },
          { buffer: 0, byteOffset: offsets[2], byteLength: 12 },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
          {
            componentType: 5126,
            count: 3,
            type: 'VEC3',
            sparse: { count: 1, indices: { bufferView: 1, componentType: 5121 }, values: { bufferView: 2 } },
          },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }] }], weights: [0.25] }],
        materials: [{}],
        nodes: [{ mesh: 0 }, ...Array.from({ length: 15 }, () => ({}))],
        extensions: {
          VRMC_vrm: {
            specVersion: '1.0',
            humanoid: { humanBones },
            expressions: {
              preset: {
                blink: { isBinary: true, morphTargetBinds: [{ node: 0, index: 0, weight: 1 }, { node: 3, index: 0, weight: 1 }] },
                happy: {
                  overrideBlink: 'block',
                  materialColorBinds: [{ material: 0, type: 'color', targetValue: [1, 0, 0, 1] }],
                  textureTransformBinds: [{ material: 0, scale: [2, 2] }],
                },
              },
              custom: { wink: { overrideMouth: 'blend' } },
            },
          },
        },
      },
      bin,
    );
    const model = loadModel(glb);
    const prim = model.primitives[0]!;
    expect(prim.morphTargetCount).toBe(1);
    expect(Array.from(prim.morphPositions!)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0.5]);
    expect(prim.morphNormals).toBeNull();
    expect(model.nodes[0]!.morphTargetCount).toBe(1);
    expect(Array.from(model.nodes[0]!.morphWeights!)).toEqual([0.25]);

    const expressions = model.vrm!.expressions;
    expect(expressions.map((e) => [e.name, e.group, e.preset])).toEqual([
      ['blink', 'blink', true],
      ['happy', 'other', true],
      ['wink', 'other', false],
    ]);
    expect(expressions[0]!.isBinary).toBe(true);
    expect(expressions[0]!.morphBinds).toEqual([{ node: 0, index: 0, weight: 1 }]); // node 3 has no mesh
    expect(model.warnings).toHaveLength(1);
    expect(expressions[1]!.overrideBlink).toBe('block');
    expect(expressions[1]!.colorBinds[0]!.value).toEqual([1, 0, 0, 1]);
    expect(expressions[1]!.textureTransformBinds[0]).toEqual({ material: 0, scale: [2, 2], offset: [0, 0] });
    expect(expressions[2]!.overrideMouth).toBe('blend');
  });

  const models = ['VRM1_Constraint_Twist_Sample.vrm', 'Seed-san.vrm'];
  for (const file of models) {
    const path = new URL(`../../../bench/public/models/${file}`, import.meta.url);
    it.skipIf(!existsSync(path))(`loads ${file}`, () => {
      const model = loadModel(readFileSync(path));
      expect(model.vrm?.specVersion).toBe('1.0');
      expect(model.vrm?.humanBones.hips).toBeTypeOf('number');
      expect(model.primitives.length).toBeGreaterThan(0);
      for (const prim of model.primitives) {
        expect(prim.skin).toBeGreaterThanOrEqual(0);
        expect(prim.joints!.length).toBe((prim.positions.length / 3) * 4);
      }
      expect(model.warnings).toEqual([]);
      const names = model.vrm!.expressions.map((e) => e.name);
      expect(names).toContain('blink');
      expect(names).toContain('aa');
      expect(model.primitives.some((p) => p.morphTargetCount > 0)).toBe(true);
      expect(model.springBone?.springs.length).toBeGreaterThan(0);
      expect(model.springBone?.colliders.length).toBeGreaterThan(0);
    });
  }
});
