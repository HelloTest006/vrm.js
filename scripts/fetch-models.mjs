// Downloads the public sample models the benchmark uses into
// bench/public/models (git-ignored). Both are VRM 1.0 samples published by
// their authors for testing; see each repository for licence terms.
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'bench/public/models');

const MODELS = [
  {
    file: 'VRM1_Constraint_Twist_Sample.vrm',
    url: 'https://raw.githubusercontent.com/pixiv/three-vrm/dev/packages/three-vrm/examples/models/VRM1_Constraint_Twist_Sample.vrm',
  },
  {
    file: 'Seed-san.vrm',
    url: 'https://raw.githubusercontent.com/vrm-c/vrm-specification/master/samples/Seed-san/vrm/Seed-san.vrm',
  },
  {
    // VRMC_vrm_animation sample from three-vrm-animation's examples.
    file: 'test.vrma',
    url: 'https://raw.githubusercontent.com/pixiv/three-vrm/dev/packages/three-vrm-animation/examples/models/test.vrma',
  },
];

mkdirSync(outDir, { recursive: true });
for (const { file, url } of MODELS) {
  const path = join(outDir, file);
  if (existsSync(path) && statSync(path).size > 0) {
    console.log(`have  ${file}`);
    continue;
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  // .vrm and .vrma are binary glTF; refuse anything else (an HTML error page, say).
  if (bytes.readUInt32LE(0) !== 0x46546c67) throw new Error(`${url}: not a GLB file`);
  writeFileSync(path, bytes);
  console.log(`saved ${file} (${(bytes.length / 1e6).toFixed(1)} MB)`);
}
