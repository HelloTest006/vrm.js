// Writes a test model for environment reflections: two metal spheres side by
// side at head height (radius 0.35 at x = -0.5 and x = 0.5, y = 1.4), the
// left one polished (roughness 0.05), the right one rough (0.6).
//   node scripts/gen-sphere-test.mjs <out.glb>
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const RINGS = 24, SEGMENTS = 48, RADIUS = 0.35;
const normals = [];
for (let i = 0; i <= RINGS; i++) {
  const lat = (i / RINGS - 0.5) * Math.PI;
  for (let j = 0; j <= SEGMENTS; j++) {
    const lon = (j / SEGMENTS) * 2 * Math.PI;
    normals.push(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon));
  }
}
const indices = [];
for (let i = 0; i < RINGS; i++) {
  for (let j = 0; j < SEGMENTS; j++) {
    const a = i * (SEGMENTS + 1) + j, b = a + 1, c = a + SEGMENTS + 1, d = c + 1;
    indices.push(a, c, b, b, c, d);
  }
}
const parts = [];
const views = [];
const add = (buffer, target) => {
  const byteOffset = parts.reduce((n, p) => n + p.length, 0);
  parts.push(Buffer.concat([buffer, Buffer.alloc((4 - (buffer.length % 4)) % 4)]));
  views.push({ buffer: 0, byteOffset, byteLength: buffer.length, target });
  return views.length - 1;
};
const normalView = add(Buffer.from(new Float32Array(normals).buffer), 34962);
const indexView = add(Buffer.from(new Uint16Array(indices).buffer), 34963);
const count = normals.length / 3;
const accessors = [
  { bufferView: normalView, componentType: 5126, count, type: 'VEC3' },
  { bufferView: indexView, componentType: 5123, count: indices.length, type: 'SCALAR' },
];
const meshes = [];
for (const [material, x] of [-0.5, 0.5].entries()) {
  const positions = normals.map((v, k) => v * RADIUS + (k % 3 === 0 ? x : k % 3 === 1 ? 1.4 : 0));
  accessors.push({
    bufferView: add(Buffer.from(new Float32Array(positions).buffer), 34962), componentType: 5126, count, type: 'VEC3',
    min: [x - RADIUS, 1.4 - RADIUS, -RADIUS], max: [x + RADIUS, 1.4 + RADIUS, RADIUS],
  });
  meshes.push({ primitives: [{ attributes: { POSITION: accessors.length - 1, NORMAL: 0 }, indices: 1, material }] });
}
const gltf = {
  asset: { version: '2.0' },
  scene: 0,
  scenes: [{ nodes: [0, 1] }],
  nodes: [{ mesh: 0 }, { mesh: 1 }],
  meshes,
  accessors,
  bufferViews: views,
  buffers: [{ byteLength: parts.reduce((n, p) => n + p.length, 0) }],
  materials: [0.05, 0.6].map((roughnessFactor) => ({ doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 1, roughnessFactor } })),
};
let json = Buffer.from(JSON.stringify(gltf));
json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
const bin = Buffer.concat(parts);
const words = (...values) => Buffer.from(new Uint32Array(values).buffer);
const out = process.argv[2];
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, Buffer.concat([words(0x46546c67, 2, 28 + json.length + bin.length), words(json.length, 0x4e4f534a), json, words(bin.length, 0x004e4942), bin]));
console.log(`${out}: ${28 + json.length + bin.length} bytes`);
