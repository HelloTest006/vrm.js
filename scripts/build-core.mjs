// Builds the C++ core.
//   node scripts/build-core.mjs            -> WASM build into packages/core/dist
//   node scripts/build-core.mjs --native   -> native build + unit tests
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, copyFileSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { generate } from './gen-protocol.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const coreDir = join(root, 'packages/core');
const native = process.argv.includes('--native');

function run(cmd, args, env = process.env) {
  const result = spawnSync(cmd, args, { stdio: 'inherit', env });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function findEmsdk() {
  const candidates = [process.env.EMSDK, join(root, '.toolchain/emsdk')].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, 'upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake'))) return dir;
  }
  console.error(
    'Emscripten SDK not found. Install it into .toolchain/emsdk or set EMSDK:\n' +
      '  git clone https://github.com/emscripten-core/emsdk .toolchain/emsdk\n' +
      '  .toolchain/emsdk/emsdk install latest && .toolchain/emsdk/emsdk activate latest',
  );
  process.exit(1);
}

generate();

if (native) {
  const buildDir = join(root, 'build/native');
  run('cmake', ['-S', coreDir, '-B', buildDir, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Debug', '-DVRMJS_BUILD_TESTS=ON']);
  run('cmake', ['--build', buildDir]);
  run('ctest', ['--test-dir', buildDir, '--output-on-failure']);
} else {
  const emsdk = findEmsdk();
  const env = {
    ...process.env,
    EMSDK: emsdk,
    EM_CONFIG: join(emsdk, '.emscripten'),
    PATH: [join(emsdk, 'upstream/emscripten'), process.env.PATH].join(delimiter),
  };
  // Prefer the Python that emsdk bundles on Windows, if it is there.
  const pythonDir = join(emsdk, 'python');
  if (!env.EMSDK_PYTHON && existsSync(pythonDir)) {
    for (const version of readdirSync(pythonDir)) {
      const exe = join(pythonDir, version, 'python.exe');
      if (existsSync(exe)) env.EMSDK_PYTHON = exe;
    }
  }

  const buildDir = join(root, 'build/wasm');
  const toolchain = join(emsdk, 'upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake');
  run('cmake', ['-S', coreDir, '-B', buildDir, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release', `-DCMAKE_TOOLCHAIN_FILE=${toolchain}`], env);
  run('cmake', ['--build', buildDir], env);

  const out = join(coreDir, 'dist/vrmjs_core.wasm');
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(join(buildDir, 'vrmjs_core.wasm'), out);
  const bytes = readFileSync(out);
  console.log(`vrmjs_core.wasm: ${bytes.length} bytes (${gzipSync(bytes).length} gzipped)`);
}
