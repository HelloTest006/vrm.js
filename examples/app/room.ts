// A demo room made in code, so the examples need no extra asset: a floor,
// three walls, a rug, a table, shelves with books, a lamp and a window, as a
// binary glTF (.glb). Any .glb works the same way:
//
//   const room = await Scenery.load(demoRoom(), { engine });

interface Part {
  material: number;
  positions: number[];
  normals: number[];
  indices: number[];
}

const MATERIALS = [
  { name: 'floor', color: [0.42, 0.3, 0.22], roughness: 0.55, clearcoat: 0.6 }, // varnished wood
  { name: 'wall', color: [0.5, 0.48, 0.45], roughness: 0.95 },
  { name: 'rug', color: [0.45, 0.12, 0.16], roughness: 1 },
  { name: 'wood', color: [0.3, 0.19, 0.12], roughness: 0.6 },
  { name: 'metal', color: [0.8, 0.78, 0.74], roughness: 0.3, metallic: 1 },
  { name: 'books', color: [0.15, 0.3, 0.5], roughness: 0.8 },
  { name: 'lampshade', color: [0.5, 0.45, 0.35], roughness: 1, emissive: [1, 0.75, 0.45], emissiveStrength: 1.2 },
  { name: 'window', color: [0.3, 0.4, 0.5], roughness: 0.1, emissive: [0.45, 0.6, 0.8], emissiveStrength: 1 },
] as const;
const [FLOOR, WALL, RUG, WOOD, METAL, BOOKS, LAMP, WINDOW] = [0, 1, 2, 3, 4, 5, 6, 7];

/** An axis-aligned box from its minimum corner and size, each face cut into `cuts` x `cuts` quads. */
function box(part: Part, min: [number, number, number], size: [number, number, number], cuts = 1): void {
  // Per face: the normal axis and its sign.
  for (let axis = 0; axis < 3; axis++) {
    for (const sign of [-1, 1]) {
      const u = (axis + 1) % 3;
      const v = (axis + 2) % 3;
      const base = part.positions.length / 3;
      for (let j = 0; j <= cuts; j++) {
        for (let i = 0; i <= cuts; i++) {
          const p = [0, 0, 0];
          p[axis] = min[axis]! + (sign > 0 ? size[axis]! : 0);
          p[u] = min[u]! + (size[u]! * i) / cuts;
          p[v] = min[v]! + (size[v]! * j) / cuts;
          part.positions.push(p[0]!, p[1]!, p[2]!);
          const n = [0, 0, 0];
          n[axis] = sign;
          part.normals.push(n[0]!, n[1]!, n[2]!);
        }
      }
      const row = cuts + 1;
      for (let j = 0; j < cuts; j++) {
        for (let i = 0; i < cuts; i++) {
          const a = base + j * row + i;
          const quad = sign > 0 ? [a, a + 1, a + row + 1, a, a + row + 1, a + row] : [a, a + row + 1, a + 1, a, a + row, a + row + 1];
          part.indices.push(...quad);
        }
      }
    }
  }
}

/**
 * The room as a .glb file: 6 m wide, 5 m deep, 3 m high, open towards +Z
 * (where the default camera stands), its floor at y = 0 around the origin.
 * `detail` cuts every face into detail x detail quads: 1 is a light model,
 * 64 is about half a million triangles, for testing how a heavy scene runs.
 */
export function demoRoom(detail = 4): ArrayBuffer {
  const parts: Part[] = MATERIALS.map((_, material) => ({ material, positions: [], normals: [], indices: [] }));
  const add = (material: number, min: [number, number, number], size: [number, number, number], cuts = detail): void =>
    box(parts[material]!, min, size, cuts);

  add(FLOOR, [-3, -0.1, -3.5], [6, 0.1, 5]);
  add(WALL, [-3, 0, -3.6], [6, 3, 0.1]); // back
  add(WALL, [-3.1, 0, -3.5], [0.1, 3, 5]); // left
  add(WALL, [3, 0, -3.5], [0.1, 3, 5]); // right
  add(RUG, [-1.2, 0, -1.4], [2.4, 0.012, 2.2]);
  add(WINDOW, [-1.1, 1.1, -3.52], [2.2, 1.3, 0.03]);
  add(WOOD, [-1.2, 1.0, -3.54], [2.4, 0.1, 0.08]); // window sill
  // A table with four legs, to the avatar's left.
  add(WOOD, [1.2, 0.7, -1.6], [1.3, 0.05, 0.8]);
  for (const [x, z] of [[1.25, -1.55], [2.4, -1.55], [1.25, -0.9], [2.4, -0.9]] as const) add(METAL, [x, 0, z], [0.05, 0.7, 0.05]);
  // A lamp on the table.
  add(METAL, [1.75, 0.75, -1.3], [0.16, 0.02, 0.16]);
  add(METAL, [1.82, 0.77, -1.23], [0.02, 0.3, 0.02]);
  add(LAMP, [1.71, 1.05, -1.34], [0.24, 0.2, 0.24]);
  // Shelves with books against the left wall.
  for (let level = 0; level < 4; level++) {
    const y = 0.4 + level * 0.5;
    add(WOOD, [-3, y, -3.2], [0.35, 0.04, 2]);
    for (let b = 0; b < 12; b++) {
      const height = 0.22 + ((b * 7 + level * 3) % 5) * 0.03;
      add(BOOKS, [-2.95, y + 0.04, -3.15 + b * 0.16], [0.22, height, 0.12 + ((b + level) % 3) * 0.01]);
    }
  }
  add(WOOD, [-3, 0, -3.2], [0.35, 2.2, 0.04]);
  add(WOOD, [-3, 0, -1.24], [0.35, 2.2, 0.04]);

  const used = parts.filter((p) => p.indices.length > 0);
  let byteLength = 0;
  const bufferViews: object[] = [];
  const accessors: object[] = [];
  const chunks: ArrayBufferView[] = [];
  const view = (data: Float32Array | Uint32Array, target: number): number => {
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: data.byteLength, target });
    chunks.push(data);
    byteLength += data.byteLength;
    return bufferViews.length - 1;
  };
  const primitives = used.map((part) => {
    const positions = new Float32Array(part.positions);
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i++) {
      min[i % 3] = Math.min(min[i % 3]!, positions[i]!);
      max[i % 3] = Math.max(max[i % 3]!, positions[i]!);
    }
    const count = positions.length / 3;
    accessors.push({ bufferView: view(positions, 34962), componentType: 5126, count, type: 'VEC3', min, max });
    accessors.push({ bufferView: view(new Float32Array(part.normals), 34962), componentType: 5126, count, type: 'VEC3' });
    accessors.push({ bufferView: view(new Uint32Array(part.indices), 34963), componentType: 5125, count: part.indices.length, type: 'SCALAR' });
    return { attributes: { POSITION: accessors.length - 3, NORMAL: accessors.length - 2 }, indices: accessors.length - 1, material: part.material };
  });

  const json = {
    asset: { version: '2.0', generator: 'VRM.js examples' },
    extensionsUsed: ['KHR_materials_clearcoat', 'KHR_materials_emissive_strength'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'room', mesh: 0 }],
    meshes: [{ primitives }],
    materials: MATERIALS.map((m) => {
      const extensions: Record<string, object> = {};
      if ('clearcoat' in m) extensions.KHR_materials_clearcoat = { clearcoatFactor: m.clearcoat, clearcoatRoughnessFactor: 0.15 };
      if ('emissiveStrength' in m) extensions.KHR_materials_emissive_strength = { emissiveStrength: m.emissiveStrength };
      return {
        name: m.name,
        pbrMetallicRoughness: { baseColorFactor: [...m.color, 1], metallicFactor: 'metallic' in m ? m.metallic : 0, roughnessFactor: m.roughness },
        ...('emissive' in m ? { emissiveFactor: m.emissive } : {}),
        ...(Object.keys(extensions).length ? { extensions } : {}),
      };
    }),
    accessors,
    bufferViews,
    buffers: [{ byteLength }],
  };

  // GLB: a 12-byte header, then a JSON chunk (padded with spaces) and a binary chunk.
  let text = JSON.stringify(json);
  text += ' '.repeat((4 - (text.length % 4)) % 4);
  const jsonBytes = new TextEncoder().encode(text);
  const glb = new ArrayBuffer(12 + 8 + jsonBytes.length + 8 + byteLength);
  const header = new DataView(glb);
  header.setUint32(0, 0x46546c67, true); // glTF
  header.setUint32(4, 2, true);
  header.setUint32(8, glb.byteLength, true);
  header.setUint32(12, jsonBytes.length, true);
  header.setUint32(16, 0x4e4f534a, true); // JSON
  new Uint8Array(glb, 20).set(jsonBytes);
  const binStart = 20 + jsonBytes.length;
  header.setUint32(binStart, byteLength, true);
  header.setUint32(binStart + 4, 0x004e4942, true); // BIN
  let offset = binStart + 8;
  for (const chunk of chunks) {
    new Uint8Array(glb, offset).set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    offset += chunk.byteLength;
  }
  return glb;
}
