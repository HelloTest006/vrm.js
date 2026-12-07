// Builds the package that goes to npm: @vrmjs/vrm, with the core, the
// renderer and the loader inside it. In the repository the packages are
// TypeScript sources that import each other; what is published is plain
// JavaScript modules, type declarations, and the .wasm files beside them.
//   node scripts/build-npm.mjs          -> build/npm/vrm (ready for `npm publish`)
// The .wasm files are found with `new URL('./file.wasm', import.meta.url)`,
// which browsers, CDNs and bundlers all follow.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

// The folder as the disk spells it: TypeScript compares paths by their case.
const root = realpathSync.native(join(dirname(fileURLToPath(import.meta.url)), '..'));
const out = join(root, 'build/npm/vrm');
const dist = join(out, 'dist');
const source = JSON.parse(readFileSync(join(root, 'packages/vrm/package.json'), 'utf8'));
const repository = 'https://github.com/HelloTest006/vrm.js';

// The files the code fetches at run time: where they are, and what the code calls them.
const assets = [
  ['packages/core/dist/vrmjs_core.wasm', '../dist/vrmjs_core.wasm'],
  ['packages/loader/vendor/draco_decoder.wasm', '../vendor/draco_decoder.wasm'],
  ['packages/loader/vendor/basis_transcoder.wasm', '../vendor/basis_transcoder.wasm'],
];
for (const [file] of assets) {
  if (!existsSync(join(root, file))) throw new Error(`${file} is missing: run \`node scripts/build-core.mjs\` first`);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// --- JavaScript ---------------------------------------------------------------
// Every module lands in dist/, flat, so './file.wasm' is right from any of them.
const seen = new Set();
const decoders = new Set();
const bundle = await rolldown({
  input: join(root, 'packages/vrm/src/index.ts'),
  platform: 'browser',
  plugins: [
    {
      name: 'vrmjs-assets',
      // The bundled decoders go in as the files they are (see THIRD-PARTY.md), beside the rest.
      resolveId(id) {
        const vendored = /\/vendor\/(\w+\.js)$/.exec(id);
        if (!vendored) return null;
        decoders.add(vendored[1]);
        return { id: `./${vendored[1]}`, external: true };
      },
      transform(code) {
        let changed = code;
        for (const [file, written] of assets) {
          const name = file.split('/').pop();
          if (!changed.includes(`'${written}'`)) continue;
          changed = changed.replaceAll(`new URL('${written}', import.meta.url)`, `new URL('./${name}', import.meta.url)`);
          seen.add(name);
        }
        return changed === code ? null : { code: changed, map: null };
      },
    },
  ],
});
await bundle.write({ dir: dist, format: 'esm', entryFileNames: 'index.js', chunkFileNames: '[name]-[hash].js', sourcemap: true });
await bundle.close();
for (const [file] of assets) {
  const name = file.split('/').pop();
  if (!seen.has(name)) throw new Error(`the code no longer refers to ${name} the way this script expects`);
  cpSync(join(root, file), join(dist, name));
}
if (decoders.size !== 3) throw new Error(`expected three bundled decoders, found ${[...decoders].join(', ') || 'none'}`);
for (const name of decoders) cpSync(join(root, 'packages/loader/vendor', name), join(dist, name));
// Nothing may still point outside the package.
for (const file of readdirSync(dist).filter((name) => name.endsWith('.js'))) {
  const code = readFileSync(join(dist, file), 'utf8');
  const stray = code.match(/new URL\(\s*['"](\.\.\/[^'"]+)['"]\s*,\s*import\.meta\.url/);
  if (stray) throw new Error(`${file} refers to ${stray[1]}, outside the package`);
  if (/^\s*(import|export)\b[^;\n]*['"]@vrmjs\//m.test(code) || /import\(\s*['"]@vrmjs\//.test(code)) throw new Error(`${file} still imports a workspace package`);
  for (const [, path] of code.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (!path.startsWith('./') || !existsSync(join(dist, path))) throw new Error(`${file} imports ${path}, which is not in the package`);
  }
}

// --- Type declarations ----------------------------------------------------------
// Emitted for the four packages as they are, then the imports between them
// ('@vrmjs/core', './x.ts') are pointed at the declaration files.
const typesTmp = join(root, 'build/npm/types-tmp');
rmSync(typesTmp, { recursive: true, force: true });
const tsconfig = join(root, 'build/npm/tsconfig.types.json');
writeFileSync(
  tsconfig,
  JSON.stringify({
    extends: '../../tsconfig.json',
    compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, outDir: './types-tmp', rootDir: '../../packages', stripInternal: true },
    include: ['../../packages/core/src', '../../packages/gpu/src', '../../packages/loader/src', '../../packages/vrm/src'],
    exclude: ['../../**/*.test.ts', '../../**/node_modules', '../../**/dist'],
  }),
);
const tsc = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', tsconfig], { stdio: 'inherit', cwd: root });
if (tsc.status !== 0) throw new Error('type declarations failed');
const types = join(dist, 'types');
const walk = (dir) => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));
for (const file of walk(typesTmp)) {
  if (!file.endsWith('.d.ts')) continue;
  // packages/<name>/src/x.d.ts -> types/<name>/x.d.ts
  const parts = relative(typesTmp, file).split(/[\\/]/);
  if (parts[1] !== 'src') continue;
  const target = join(types, parts[0], ...parts.slice(2));
  const here = dirname(target);
  const toPackage = (name, entry) => {
    const path = relative(here, join(types, name, entry)).replaceAll('\\', '/');
    return path.startsWith('.') ? path : `./${path}`;
  };
  const text = readFileSync(file, 'utf8')
    .replace(/(['"])@vrmjs\/(core|gpu|loader|vrm)\/protocol\1/g, (_, q, name) => `${q}${toPackage(name, 'protocol.js')}${q}`)
    .replace(/(['"])@vrmjs\/(core|gpu|loader|vrm)\1/g, (_, q, name) => `${q}${toPackage(name, 'index.js')}${q}`)
    .replace(/(from\s*|import\(\s*)(['"])(\.{1,2}\/[^'"]+)\.ts\2/g, '$1$2$3.js$2');
  if (/['"]@vrmjs\//.test(text) || /['"]\.{1,2}\/[^'"]*\/vendor\//.test(text)) throw new Error(`${file} declares something outside the package`);
  mkdirSync(here, { recursive: true });
  writeFileSync(target, text);
}
rmSync(typesTmp, { recursive: true, force: true });
rmSync(tsconfig);

// --- The package --------------------------------------------------------------
writeFileSync(
  join(out, 'package.json'),
  `${JSON.stringify(
    {
      name: '@vrmjs/vrm',
      version: source.version,
      description: 'A fast VRM avatar runtime for the browser: a C++ core in WebAssembly with its own WebGPU renderer and a WebGL2 fallback',
      license: 'MIT',
      type: 'module',
      main: './dist/index.js',
      module: './dist/index.js',
      types: './dist/types/vrm/index.d.ts',
      exports: { '.': { types: './dist/types/vrm/index.d.ts', default: './dist/index.js' }, './package.json': './package.json' },
      files: ['dist', 'THIRD-PARTY.md'],
      sideEffects: false,
      repository: { type: 'git', url: `git+${repository}.git` },
      homepage: `${repository}#readme`,
      bugs: `${repository}/issues`,
      keywords: ['vrm', 'vrm1', 'avatar', 'webgpu', 'webgl2', 'wasm', 'mtoon', 'vtuber', 'gltf'],
      publishConfig: { access: 'public' },
    },
    null,
    2,
  )}\n`,
);
// The README's links are to files in the repository.
const readme = readFileSync(join(root, 'README.md'), 'utf8').replace(/\]\((?!https?:|#)([^)]+)\)/g, (_, path) => `](${repository}/blob/main/${path})`);
writeFileSync(join(out, 'README.md'), readme);
cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
writeFileSync(
  join(out, 'THIRD-PARTY.md'),
  `# Third-party code in this package

The decoders for compressed glTF data are other people's work, bundled
unchanged apart from being made ES modules. Each is loaded only when a file
needs it.

| What | From | License |
| --- | --- | --- |
| meshopt decoder | [meshoptimizer](https://github.com/zeux/meshoptimizer) 1.3 | MIT, © Arseny Kapoulkine |
| Draco decoder (\`draco_decoder.wasm\` and its loader) | [Draco](https://github.com/google/draco) | Apache-2.0, © Google |
| Basis Universal transcoder (\`basis_transcoder.wasm\` and its loader) | [Basis Universal](https://github.com/BinomialLLC/basis_universal) | Apache-2.0, © Binomial LLC |

The Apache License 2.0: https://www.apache.org/licenses/LICENSE-2.0
`,
);

const size = (file) => `${(statSync(file).size / 1024).toFixed(0)} KB`;
for (const file of readdirSync(dist).filter((name) => !name.endsWith('.map') && name !== 'types')) console.log(`dist/${file}: ${size(join(dist, file))}`);
console.log(`@vrmjs/vrm@${source.version} -> ${relative(root, out)}`);
