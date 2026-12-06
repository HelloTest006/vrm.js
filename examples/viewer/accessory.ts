// A demo accessory made in code, so the viewer needs no extra asset: a party
// hat as a binary glTF (.glb). Any .glb or .vrm works the same way:
//
//   const hat = await VRM.load(partyHat(), { engine });
//   avatar.attach(hat, { bone: 'head', position: [0, 0.2, 0] });

/** A cone with its base on the ground plane (y = 0), opening downwards, as a .glb file. */
export function partyHat(radius = 0.075, height = 0.2, segments = 32): ArrayBuffer {
  // Each side face has its own apex vertex, so the normals stay smooth
  // around the cone and sharp at the tip.
  const vertexCount = (segments + 1) * 2;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const indices = new Uint16Array(segments * 3);
  const slope = Math.hypot(radius, height);
  for (let i = 0; i <= segments; i++) {
    const angle = (i / segments) * Math.PI * 2;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const base = i * 2;
    positions.set([radius * c, 0, radius * s, 0, height, 0], base * 3);
    const normal = [(c * height) / slope, radius / slope, (s * height) / slope];
    normals.set([...normal, ...normal], base * 3);
    if (i < segments) indices.set([base, base + 1, base + 2], i * 3);
  }

  const indexBytes = Math.ceil(indices.byteLength / 4) * 4;
  const bin = new Uint8Array(positions.byteLength + normals.byteLength + indexBytes);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(normals.buffer), positions.byteLength);
  bin.set(new Uint8Array(indices.buffer), positions.byteLength * 2);
  const json = {
    asset: { version: '2.0', generator: 'VRM.js viewer' },
    extensionsUsed: ['KHR_materials_clearcoat'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'party hat', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [
      {
        name: 'paper',
        doubleSided: true,
        pbrMetallicRoughness: { baseColorFactor: [0.95, 0.25, 0.4, 1], metallicFactor: 0, roughnessFactor: 0.55 },
        // Glossy card: a clear lacquer layer over the paper.
        extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatRoughnessFactor: 0.08 } },
      },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: vertexCount, type: 'VEC3', min: [-radius, 0, -radius], max: [radius, height, radius] },
      { bufferView: 1, componentType: 5126, count: vertexCount, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: indices.length, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength, target: 34962 },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: normals.byteLength, target: 34962 },
      { buffer: 0, byteOffset: positions.byteLength * 2, byteLength: indices.byteLength, target: 34963 },
    ],
    buffers: [{ byteLength: bin.byteLength }],
  };

  // GLB: a 12-byte header, then a JSON chunk (padded with spaces) and a binary chunk.
  let text = JSON.stringify(json);
  text += ' '.repeat((4 - (text.length % 4)) % 4);
  const jsonBytes = new TextEncoder().encode(text);
  const total = 12 + 8 + jsonBytes.byteLength + 8 + bin.byteLength;
  const out = new ArrayBuffer(total);
  const view = new DataView(out);
  const bytes = new Uint8Array(out);
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonBytes.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  bytes.set(jsonBytes, 20);
  const binStart = 20 + jsonBytes.byteLength;
  view.setUint32(binStart, bin.byteLength, true);
  view.setUint32(binStart + 4, 0x004e4942, true); // 'BIN'
  bytes.set(bin, binStart + 8);
  return out;
}
