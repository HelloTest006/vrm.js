// Writes a test model for the clearcoat and specular textures: two upright
// panels side by side at head height, facing +Z.
//   left:  black, clearcoat 1 whose texture has the coat on its left half only
//   right: grey non-metal, specular texture: left half no reflection (alpha 0), right half tinted red
//   node scripts/gen-material-test.mjs <out.glb> [--flat]   (--flat: the same panels without the textures)
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { deflateSync } from 'node:zlib';

function crc32(bytes) {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function png(width, height, pixel) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set(pixel(x / width, y / height), y * (width * 4 + 1) + 1 + x * 4);
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const coat = png(8, 8, (u) => (u < 0.5 ? [255, 26, 0, 255] : [0, 26, 0, 255]));
const specular = png(8, 8, (u) => (u < 0.5 ? [255, 255, 255, 0] : [255, 0, 0, 255]));

const panel = (x) => ({
  positions: [x - 0.4, 1.0, 0, x + 0.4, 1.0, 0, x + 0.4, 1.8, 0, x - 0.4, 1.8, 0],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  uvs: [0, 1, 1, 1, 1, 0, 0, 0],
});
const parts = [];
const views = [];
const add = (buffer, target) => {
  const offset = parts.reduce((n, p) => n + p.length, 0);
  const padded = Buffer.concat([buffer, Buffer.alloc((4 - (buffer.length % 4)) % 4)]);
  parts.push(padded);
  views.push({ buffer: 0, byteOffset: offset, byteLength: buffer.length, ...(target ? { target } : {}) });
  return views.length - 1;
};
const f32 = (values) => Buffer.from(new Float32Array(values).buffer);
const accessors = [];
const meshes = [];
for (const [i, x] of [-0.5, 0.5].entries()) {
  const p = panel(x);
  const base = accessors.length;
  accessors.push(
    { bufferView: add(f32(p.positions), 34962), componentType: 5126, count: 4, type: 'VEC3', min: [x - 0.4, 1.0, 0], max: [x + 0.4, 1.8, 0] },
    { bufferView: add(f32(p.normals), 34962), componentType: 5126, count: 4, type: 'VEC3' },
    { bufferView: add(f32(p.uvs), 34962), componentType: 5126, count: 4, type: 'VEC2' },
    { bufferView: add(Buffer.from(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), 34963), componentType: 5123, count: 6, type: 'SCALAR' },
  );
  meshes.push({ primitives: [{ attributes: { POSITION: base, NORMAL: base + 1, TEXCOORD_0: base + 2 }, indices: base + 3, material: i }] });
}
const images = [{ bufferView: add(coat), mimeType: 'image/png' }, { bufferView: add(specular), mimeType: 'image/png' }];
const flat = process.argv.includes('--flat'); // the same panels with the textures left out
const gltf = {
  asset: { version: '2.0' },
  extensionsUsed: ['KHR_materials_clearcoat', 'KHR_materials_specular'],
  scene: 0,
  scenes: [{ nodes: [0, 1] }],
  nodes: [{ mesh: 0 }, { mesh: 1 }],
  meshes,
  accessors,
  bufferViews: views,
  buffers: [{ byteLength: parts.reduce((n, p) => n + p.length, 0) }],
  images,
  samplers: [{ magFilter: 9728, minFilter: 9728 }],
  textures: [{ source: 0, sampler: 0 }, { source: 1, sampler: 0 }],
  materials: [
    {
      pbrMetallicRoughness: { baseColorFactor: [0.02, 0.02, 0.02, 1], metallicFactor: 0, roughnessFactor: 1 },
      extensions: {
        KHR_materials_clearcoat: {
          clearcoatFactor: 1,
          clearcoatRoughnessFactor: 1,
          ...(flat ? {} : { clearcoatTexture: { index: 0 }, clearcoatRoughnessTexture: { index: 0 } }),
        },
      },
    },
    {
      pbrMetallicRoughness: { baseColorFactor: [0.02, 0.02, 0.02, 1], metallicFactor: 0, roughnessFactor: 0.2 },
      extensions: { KHR_materials_specular: { specularFactor: 1, ...(flat ? {} : { specularTexture: { index: 1 }, specularColorTexture: { index: 1 } }) } },
    },
  ],
};
let json = Buffer.from(JSON.stringify(gltf));
json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
const bin = Buffer.concat(parts);
const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + json.length + 8 + bin.length, 8);
const chunkHead = (length, type) => {
  const h = Buffer.alloc(8);
  h.writeUInt32LE(length, 0);
  h.writeUInt32LE(type, 4);
  return h;
};
const out = process.argv[2];
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, Buffer.concat([header, chunkHead(json.length, 0x4e4f534a), json, chunkHead(bin.length, 0x004e4942), bin]));
console.log(`${out}: ${12 + 16 + json.length + bin.length} bytes`);
