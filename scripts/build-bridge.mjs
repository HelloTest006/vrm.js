// Builds the VMC bridge as a small program for each system, from
// packages/vmc-bridge/bridge.c, with zig's C compiler (which builds for all
// of them from any one). The Node version (bridge.mjs) needs no build.
//   node scripts/build-bridge.mjs [--only windows-x64]
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'packages/vmc-bridge/bridge.c');
const out = join(root, 'packages/vmc-bridge/dist');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const targets = [
  ['windows-x64', 'x86_64-windows-gnu', '.exe', ['-lws2_32']],
  ['windows-arm64', 'aarch64-windows-gnu', '.exe', ['-lws2_32']],
  ['linux-x64', 'x86_64-linux-musl', '', []],
  ['linux-arm64', 'aarch64-linux-musl', '', []],
  ['macos-x64', 'x86_64-macos', '', []],
  ['macos-arm64', 'aarch64-macos', '', []],
];
mkdirSync(out, { recursive: true });
let failed = false;
for (const [name, target, extension, libraries] of targets) {
  if (only && only !== name) continue;
  const file = join(out, `vmc-bridge-${name}${extension}`);
  const result = spawnSync('zig', ['cc', '-target', target, '-Os', '-s', '-std=c99', '-Wall', '-Wextra', source, '-o', file, ...libraries], { stdio: 'inherit' });
  if (result.status !== 0) {
    console.log(`FAILED ${name}`);
    failed = true;
  } else {
    console.log(`${name}: ${Math.round(statSync(file).size / 1024)} KB`);
  }
}
process.exit(failed ? 1 : 0);
