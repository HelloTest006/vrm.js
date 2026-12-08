// Tests the packages as someone who installs them gets them: packs
// build/npm/vrm and build/npm/react, installs the tarballs into an empty
// project outside this repository, and there checks the types, a Vite build,
// the Vite dev server, a page with no bundler at all (an import map, as from
// a CDN), builds with esbuild and webpack, and the React wrapper in both and
// in a Next.js application, in a real browser.
//   node scripts/build-npm.mjs && node scripts/test-npm.mjs [--keep] [--skip-next]
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser, watchErrors } from './lib/browser.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = join(root, 'build/npm/vrm');
if (!existsSync(join(pkg, 'package.json'))) throw new Error('build the package first: node scripts/build-npm.mjs');
const keep = process.argv.includes('--keep');
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${String(detail).trim().split('\n').slice(0, 12).join('\n      ')}`}`);
};
const run = (command, args, cwd) => spawnSync(command, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });

// --- Pack and install -----------------------------------------------------------
for (const old of readdirSync(pkg).filter((name) => name.endsWith('.tgz'))) rmSync(join(pkg, old));
const packed = run('npm', ['pack', '--json'], pkg);
const [{ filename, files, unpackedSize }] = JSON.parse(packed.stdout);
const tarball = join(pkg, filename);
console.log(`${filename}: ${files.length} files, ${(statSync(tarball).size / 1024).toFixed(0)} KB packed, ${(unpackedSize / 1024).toFixed(0)} KB unpacked`);
check('the tarball holds the code, the types and the .wasm files, and no sources or tests', ['dist/index.js', 'dist/types/vrm/index.d.ts', 'dist/vrmjs_core.wasm', 'dist/draco_decoder.wasm', 'dist/basis_transcoder.wasm', 'README.md', 'LICENSE', 'THIRD-PARTY.md'].every((path) => files.some((file) => file.path === path)) && !files.some((file) => /\.test\.|(^|\/)src\/|\.ts$/.test(file.path) && !file.path.endsWith('.d.ts')));

const reactPkg = join(root, 'build/npm/react');
for (const old of readdirSync(reactPkg).filter((name) => name.endsWith('.tgz'))) rmSync(join(reactPkg, old));
const [reactPacked] = JSON.parse(run('npm', ['pack', '--json'], reactPkg).stdout);
const reactTarball = join(reactPkg, reactPacked.filename);
console.log(`${reactPacked.filename}: ${reactPacked.files.length} files, ${(statSync(reactTarball).size / 1024).toFixed(0)} KB packed`);
check('the React tarball holds the code and the types, and nothing of the library', ['dist/index.js', 'dist/index.d.ts', 'README.md', 'LICENSE'].every((path) => reactPacked.files.some((file) => file.path === path)) && !reactPacked.files.some((file) => /\.wasm$|\.ts$/.test(file.path) && !file.path.endsWith('.d.ts')));

const project = mkdtempSync(join(tmpdir(), 'vrmjs-npm-'));
console.log(`project: ${project}`);
const nextProject = process.argv.includes('--skip-next') ? null : mkdtempSync(join(tmpdir(), 'vrmjs-next-'));
let failed = true;
const children = [];
try {
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'vrmjs-npm-test', private: true, type: 'module' }));
  const install = run('npm', ['install', '--no-audit', '--no-fund', `"${tarball}"`, `"${reactTarball}"`, 'vite@8.4.1', 'typescript@7.0.2', 'react@19.3.1', 'react-dom@19.3.1', '@types/react@19', 'esbuild@0.28.2', 'webpack@5.113.0', 'webpack-cli@7.3.3'], project);
  check('npm install', install.status === 0, install.stderr);
  const reactInstalled = JSON.parse(readFileSync(join(project, 'node_modules/@vrmjs/react/package.json'), 'utf8'));
  check('the React wrapper asks for the library and React as peers, and brings nothing', Object.keys(reactInstalled.dependencies ?? {}).length === 0 && Object.keys(reactInstalled.peerDependencies ?? {}).sort().join() === '@vrmjs/vrm,react');
  const installed = join(project, 'node_modules/@vrmjs/vrm');
  check('the package brings no dependencies of its own', Object.keys(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).dependencies ?? {}).length === 0);

  // --- The project --------------------------------------------------------------
  mkdirSync(join(project, 'public'));
  mkdirSync(join(project, 'src'));
  const models = join(root, 'bench/public/models');
  cpSync(join(models, 'Seed-san.vrm'), join(project, 'public/Seed-san.vrm'));
  const samples = ['duck-draco', 'ktx', 'meshopt'].filter((name) => existsSync(join(models, 'samples', name)));
  for (const name of samples) cpSync(join(models, 'samples', name), join(project, 'public', name), { recursive: true });
  if (samples.length < 3) console.log('(compressed samples are missing: run `pnpm smoke:rooms` once to fetch them; the decoders go untested)');

  // What a page does with the library; the same file for every way of loading it.
  writeFileSync(
    join(project, 'src/main.js'),
    `import { Engine, VRM, Scenery } from '@vrmjs/vrm';
const out = { steps: [] };
try {
  const canvas = document.querySelector('canvas');
  const backend = new URLSearchParams(location.search).get('backend');
  const engine = await Engine.create(canvas, backend ? { backend } : {});
  out.backend = engine.backend.kind;
  engine.camera = { position: [0, 1.3, 3.2], target: [0, 1, 0], fov: 30, near: 0.05, far: 100 };
  const scratch = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true });
  const drawn = async () => {
    engine.renderFrame(1 / 60);
    scratch.clearRect(0, 0, canvas.width, canvas.height);
    scratch.drawImage(canvas, 0, 0);
    const p = scratch.getImageData(0, 0, canvas.width, canvas.height).data;
    await engine.backend.finish();
    let count = 0;
    for (let i = 0; i < p.length; i += 4) if (Math.abs(p[i] - p[0]) + Math.abs(p[i + 1] - p[1]) + Math.abs(p[i + 2] - p[2]) > 24) count++;
    return count;
  };
  out.empty = await drawn();
  const vrm = await VRM.load('/Seed-san.vrm', { engine });
  out.expressions = vrm.expressions.names.length;
  out.avatar = await drawn();
  const layer = vrm.motion.layer({ name: 'test' });
  layer.setEuler('head', 0, 0.5, 0);
  await drawn();
  out.head = vrm.motion.getRotation('head')[1];
  vrm.visible = false;
  for (const [name, url] of ${JSON.stringify(samples.map((name) => [name, { 'duck-draco': '/duck-draco/Duck.gltf', ktx: '/ktx/AnisotropyBarnLamp.gltf', meshopt: '/meshopt/BrainStem.gltf' }[name]]))}) {
    const scenery = await Scenery.load(url, { engine });
    if (name === 'ktx') engine.camera = { position: [0.25, 0.2, 0.55], target: [0, 0.1, 0], fov: 30, near: 0.01, far: 100 };
    out[name] = await drawn();
    out[name + 'Warnings'] = scenery.model.warnings.filter((w) => /could not|failed|ktx|draco|meshopt/i.test(w));
    scenery.dispose();
    engine.camera = { position: [0.5, 1.6, 5], target: [0, 0.9, 0], fov: 30, near: 0.05, far: 100 };
  }
} catch (error) {
  out.error = String(error?.stack ?? error);
}
window.result = out;
`,
  );
  // The React wrapper, under StrictMode, without JSX so every bundler takes it as it is.
  writeFileSync(
    join(project, 'src/react.js'),
    `import { StrictMode, createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { VRMCanvas, useEngine, useFrame, useVRM } from '@vrmjs/react';
function Probe() {
  const engine = useEngine();
  const vrm = useVRM();
  useFrame(() => {
    window.frameCount = (window.frameCount ?? 0) + 1;
  });
  return h('p', { id: 'status' }, engine ? (vrm ? 'loaded' : 'engine') : 'starting');
}
function App() {
  const [shown, setShown] = useState(true);
  const backend = new URLSearchParams(location.search).get('backend');
  return h('div', null,
    h('button', { id: 'toggle', onClick: () => setShown(!shown) }, 'toggle'),
    shown && h(VRMCanvas, {
      src: '/Seed-san.vrm',
      options: backend ? { backend } : undefined,
      style: { width: 480, height: 480 },
      camera: { position: [0, 1.3, 3.2], target: [0, 1, 0] },
      onCreated: () => (window.created = (window.created ?? 0) + 1),
      onLoad: (vrm, engine) => (window.loaded = { vrm, engine, count: (window.loaded?.count ?? 0) + 1 }),
      onError: (error) => (window.failed = String(error?.stack ?? error)),
    }, h(Probe)),
  );
}
createRoot(document.querySelector('#root')).render(h(StrictMode, null, h(App)));
`,
  );
  const page = (script, head = '') => `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">${head}<canvas width="480" height="480"></canvas>${script}`;
  writeFileSync(join(project, 'index.html'), page('<script type="module" src="/src/main.js"></script>'));
  // No bundler: the browser finds the package by an import map, as it would on a CDN.
  writeFileSync(join(project, 'plain.html'), page('<script type="module" src="/src/main.js"></script>', '<script type="importmap">{"imports":{"@vrmjs/vrm":"/node_modules/@vrmjs/vrm/dist/index.js"}}</script>'));

  // --- Types ----------------------------------------------------------------------
  writeFileSync(
    join(project, 'src/types.ts'),
    `import { Engine, VRM, Scene, Stage, StageControl, OBS, Remote, VRMAnimation, type MotionLayer, type EngineOptions, type StageState } from '@vrmjs/vrm';
export async function demo(canvas: HTMLCanvasElement): Promise<number> {
  const options: EngineOptions = { backend: 'webgl2' };
  const engine = await Engine.create(canvas, options);
  const vrm = await VRM.load('/a.vrm', { engine });
  const layer: MotionLayer = vrm.motion.layer({ mode: 'add', smoothing: 0.1, follow: 'linear' });
  layer.setRotation('head', 0, 0, 0, 1);
  // @ts-expect-error not a humanoid bone
  layer.setRotation('nose', 0, 0, 0, 1);
  const clip = await VRMAnimation.load('/a.vrma', { engine });
  vrm.play(clip, { loop: true }).fadeTo(0.5, 0.2);
  const stage = await Stage.create(canvas, { model: '/a.vrm' });
  const state: Partial<StageState> = { framing: 'bust' };
  await stage.set(state);
  const kind: 'webgpu' | 'webgl2' = engine.backend.kind;
  void [Scene, StageControl, OBS, Remote, kind];
  return vrm.expressions.names.length;
}
`,
  );
  writeFileSync(
    join(project, 'src/react-types.tsx'),
    `import { useEffect } from 'react';
import { VRMCanvas, useEngine, useFrame, useVRM, type VRMCanvasProps } from '@vrmjs/react';
import type { Engine, VRM } from '@vrmjs/vrm';
function Inside(): null {
  const engine: Engine | null = useEngine();
  const vrm: VRM | null = useVRM();
  useFrame((dt: number, e: Engine, v: VRM | null) => void [dt, e, v]);
  useEffect(() => void [engine, vrm], [engine, vrm]);
  return null;
}
const props: VRMCanvasProps = { src: '/a.vrm', options: { backend: 'webgl2' }, loadOptions: { unlit: true }, background: [0, 0, 0, 0], camera: { fov: 30 }, paused: false };
export const app = (
  <VRMCanvas {...props} onLoad={(vrm, engine) => void [vrm.expressions.names, engine.backend.kind]} onError={(error: unknown) => void error} className="avatar">
    <Inside />
  </VRMCanvas>
);
// @ts-expect-error the engine is not a load option here
export const wrong = <VRMCanvas loadOptions={{ engine: null }} />;
`,
  );
  const tsconfig = (extra) => JSON.stringify({ compilerOptions: { target: 'es2022', lib: ['es2022', 'dom', 'dom.iterable'], strict: true, noEmit: true, skipLibCheck: false, types: [], jsx: 'react-jsx', ...extra }, files: ['src/types.ts', 'src/react-types.tsx'] });
  const tscPath = join(project, 'node_modules/typescript/bin/tsc');
  for (const [name, extra] of [['bundler', { module: 'preserve', moduleResolution: 'bundler' }], ['nodenext', { module: 'nodenext', moduleResolution: 'nodenext' }]]) {
    writeFileSync(join(project, `tsconfig.${name}.json`), tsconfig(extra));
    const tsc = spawnSync(process.execPath, [tscPath, '-p', `tsconfig.${name}.json`], { cwd: project, encoding: 'utf8' });
    check(`types: a strict project compiles against the package (${name} resolution, library checks on)`, tsc.status === 0, tsc.stdout + tsc.stderr);
  }

  // --- In a browser -----------------------------------------------------------------
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.gltf': 'model/gltf+json', '.png': 'image/png' };
  const serve = async (dir, fallback) => {
    const server = createServer((request, response) => {
      const name = decodeURIComponent(new URL(request.url, 'http://x').pathname);
      // As Vite does, files in public/ are served from the top.
      const path = fallback && !existsSync(join(dir, name)) ? normalize(join(fallback, name)) : normalize(join(dir, name));
      const file = path.startsWith(dir) && existsSync(path) && statSync(path).isDirectory() ? join(path, 'index.html') : path;
      if (!(file.startsWith(dir) || (fallback && file.startsWith(fallback))) || !existsSync(file)) return response.writeHead(404).end();
      response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
  };
  const vite = join(project, 'node_modules/vite/bin/vite.js');
  const build = spawnSync(process.execPath, [vite, 'build'], { cwd: project, encoding: 'utf8' });
  check('vite build', build.status === 0, build.stdout + build.stderr);
  const builtWasm = existsSync(join(project, 'dist/assets')) ? readdirSync(join(project, 'dist/assets')).filter((name) => name.endsWith('.wasm')) : [];
  check('the build carries the .wasm files along', builtWasm.length === 3, builtWasm.join(', '));

  const { browser } = await launchBrowser({});
  const visit = async (label, url) => {
    const tab = await browser.newPage({ viewport: { width: 600, height: 600 }, deviceScaleFactor: 1 });
    const errors = watchErrors(tab);
    try {
      await tab.goto(url);
      await tab.waitForFunction(() => window.result, null, { timeout: 180_000 });
      const r = await tab.evaluate(() => window.result);
      const decoded = samples.every((name) => r[name] > 500 && r[`${name}Warnings`]?.length === 0);
      const ok = !r.error && r.empty === 0 && r.avatar > 5000 && r.expressions > 5 && Math.abs(r.head - Math.sin(0.25)) < 1e-3 && decoded && errors.length === 0;
      check(`${label}: avatar, motion layer${samples.length ? ', Draco, KTX2 and meshopt files' : ''} (${r.backend ?? '?'})`, ok, r.error ?? `${JSON.stringify(r)} ${errors.join(' | ')}`);
    } catch (error) {
      check(label, false, `${error.message}\n${errors.join('\n')}`);
    } finally {
      await tab.close();
    }
  };
  try {
    const built = await serve(join(project, 'dist'));
    await visit('built with Vite', `${built.url}/`);
    await visit('built with Vite, WebGL2', `${built.url}/?backend=webgl2`);
    await built.close();

    const plain = await serve(project, join(project, 'public'));
    await visit('no bundler (import map)', `${plain.url}/plain.html`);
    await plain.close();

    const dev = spawn(process.execPath, [vite, '--port', '5197', '--strictPort', '--host', '127.0.0.1'], { cwd: project });
    children.push(dev);
    let log = '';
    dev.stdout.on('data', (d) => (log += d));
    dev.stderr.on('data', (d) => (log += d));
    const up = await new Promise((resolve) => {
      const started = Date.now();
      const poll = () => fetch('http://127.0.0.1:5197/').then(() => resolve(true), () => (Date.now() - started > 30_000 ? resolve(false) : setTimeout(poll, 300)));
      poll();
    });
    if (up) await visit('Vite dev server', 'http://127.0.0.1:5197/');
    else check('Vite dev server', false, log);

    // The React wrapper on a page: one engine under StrictMode, the avatar
    // drawn, the hooks alive, and unmounting and mounting again.
    const visitReact = async (label, url) => {
      const tab = await browser.newPage({ viewport: { width: 600, height: 700 }, deviceScaleFactor: 1 });
      const errors = watchErrors(tab);
      try {
        await tab.goto(url);
        await tab.waitForFunction(() => window.loaded || window.failed, null, { timeout: 180_000 });
        const r = await tab.evaluate(async () => {
          if (window.failed) return { error: window.failed };
          const wait = (test) =>
            new Promise((resolve, reject) => {
              const started = performance.now();
              const poll = () => (test() ? resolve() : performance.now() - started > 60_000 ? reject(new Error('timed out')) : setTimeout(poll, 50));
              poll();
            });
          try {
            await wait(() => window.frameCount > 2 && document.querySelector('#status').textContent === 'loaded');
            const { vrm, engine } = window.loaded;
            const canvas = document.querySelector('canvas');
            const scratch = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true });
            engine.renderFrame(1 / 60);
            scratch.drawImage(canvas, 0, 0);
            const p = scratch.getImageData(0, 0, canvas.width, canvas.height).data;
            let drawn = 0;
            for (let i = 0; i < p.length; i += 4) if (Math.abs(p[i] - p[0]) + Math.abs(p[i + 1] - p[1]) + Math.abs(p[i + 2] - p[2]) > 24) drawn++;
            const out = { backend: engine.backend.kind, created: window.created, expressions: vrm.expressions.names.length, drawn, size: [canvas.width, canvas.height] };
            document.querySelector('#toggle').click();
            await wait(() => !document.querySelector('canvas'));
            out.framesAtUnmount = window.frameCount;
            await new Promise((resolve) => setTimeout(resolve, 300));
            out.framesAfter = window.frameCount;
            document.querySelector('#toggle').click();
            await wait(() => window.loaded.count === 2 && document.querySelector('#status').textContent === 'loaded');
            out.createdAgain = window.created;
            return out;
          } catch (error) {
            return { error: String(error?.stack ?? error), failed: window.failed, created: window.created, frames: window.frameCount };
          }
        });
        const ok = !r.error && r.created === 1 && r.expressions > 5 && r.drawn > 5000 && r.size[0] === 480 && r.framesAfter === r.framesAtUnmount && r.createdAgain === 2 && errors.length === 0;
        check(`${label}: one engine under StrictMode, avatar drawn, hooks, unmount and mount again (${r.backend ?? '?'})`, ok, `${JSON.stringify(r)} ${errors.join(' | ')}`);
      } catch (error) {
        check(label, false, `${error.message}\n${errors.join('\n')}`);
      } finally {
        await tab.close();
      }
    };
    const reactPage = (script) => `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><div id="root"></div>${script}`;

    // --- esbuild --------------------------------------------------------------------
    // esbuild leaves `new URL('./x.wasm', import.meta.url)` as it is, so the
    // .wasm files are copied beside its output, as the guide says to.
    const esbuild = spawnSync(process.execPath, [join(project, 'node_modules/esbuild/bin/esbuild'), 'src/main.js', 'src/react.js', '--bundle', '--format=esm', '--splitting', '--minify', '--outdir=dist-esbuild'], { cwd: project, encoding: 'utf8' });
    check('esbuild build', esbuild.status === 0, esbuild.stdout + esbuild.stderr);
    if (esbuild.status === 0) {
      for (const name of readdirSync(join(installed, 'dist')).filter((file) => file.endsWith('.wasm'))) cpSync(join(installed, 'dist', name), join(project, 'dist-esbuild', name));
      writeFileSync(join(project, 'dist-esbuild/index.html'), page('<script type="module" src="./main.js"></script>'));
      writeFileSync(join(project, 'dist-esbuild/react.html'), reactPage('<script type="module" src="./react.js"></script>'));
      const served = await serve(join(project, 'dist-esbuild'), join(project, 'public'));
      await visit('built with esbuild', `${served.url}/`);
      await visitReact('React, built with esbuild', `${served.url}/react.html`);
      await served.close();
    }

    // --- webpack --------------------------------------------------------------------
    // No loaders and no configuration beyond the entries: the library as a
    // production build, the React page as a development one (StrictMode
    // mounts twice only there).
    writeFileSync(
      join(project, 'webpack.config.js'),
      `import { fileURLToPath } from 'node:url';
const out = (name) => ({ path: fileURLToPath(new URL('./dist-webpack/' + name, import.meta.url)), clean: true });
export default [
  { name: 'main', mode: 'production', entry: { main: './src/main.js' }, output: out('main'), performance: { hints: false } },
  { name: 'react', mode: 'development', devtool: false, entry: { react: './src/react.js' }, output: out('react') },
];
`,
    );
    const webpack = spawnSync(process.execPath, [join(project, 'node_modules/webpack-cli/bin/cli.js')], { cwd: project, encoding: 'utf8' });
    const webpackLog = webpack.stdout + webpack.stderr;
    check('webpack build, without loaders or configuration for the library', webpack.status === 0 && !/WARNING in|ERROR in/.test(webpackLog), webpackLog);
    if (webpack.status === 0) {
      const emitted = readdirSync(join(project, 'dist-webpack/main')).filter((name) => name.endsWith('.wasm'));
      check('webpack carries the .wasm files along', emitted.length === 3, emitted.join(', '));
      writeFileSync(join(project, 'dist-webpack/main/index.html'), page('<script src="./main.js"></script>'));
      writeFileSync(join(project, 'dist-webpack/react/index.html'), reactPage('<script src="./react.js"></script>'));
      const main = await serve(join(project, 'dist-webpack/main'), join(project, 'public'));
      await visit('built with webpack', `${main.url}/`);
      await main.close();
      const react = await serve(join(project, 'dist-webpack/react'), join(project, 'public'));
      await visitReact('React, built with webpack', `${react.url}/`);
      await visitReact('React, built with webpack, WebGL2', `${react.url}/?backend=webgl2`);
      await react.close();
    }

    // --- Next.js --------------------------------------------------------------------
    // An application of its own (app router): the wrapper in a client
    // component, rendered on the server as an empty canvas, alive in the browser.
    if (nextProject) {
      console.log(`Next.js project: ${nextProject}`);
      writeFileSync(join(nextProject, 'package.json'), JSON.stringify({ name: 'vrmjs-next-test', private: true }));
      const nextInstall = run('npm', ['install', '--no-audit', '--no-fund', `"${tarball}"`, `"${reactTarball}"`, 'react@19.3.1', 'react-dom@19.3.1', 'next@16.5.1'], nextProject);
      check('Next.js: npm install', nextInstall.status === 0, nextInstall.stderr);
      mkdirSync(join(nextProject, 'app'));
      mkdirSync(join(nextProject, 'public'));
      cpSync(join(models, 'Seed-san.vrm'), join(nextProject, 'public/Seed-san.vrm'));
      writeFileSync(join(nextProject, 'next.config.mjs'), `// The root is named so that a lockfile further up the disk is not taken for the project's.\nexport default { reactStrictMode: true, devIndicators: false, turbopack: { root: import.meta.dirname }, outputFileTracingRoot: import.meta.dirname };\n`);
      writeFileSync(
        join(nextProject, 'app/layout.js'),
        `export const metadata = { title: 'VRM.js in Next.js' };
export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
      );
      writeFileSync(
        join(nextProject, 'app/avatar.js'),
        `'use client';
import { useState } from 'react';
import { VRMCanvas, useEngine, useFrame, useVRM } from '@vrmjs/react';

function Probe() {
  const engine = useEngine();
  const vrm = useVRM();
  useFrame(() => {
    window.frameCount = (window.frameCount ?? 0) + 1;
  });
  return <p id="status">{engine ? (vrm ? 'loaded' : 'engine') : 'starting'}</p>;
}

export default function Avatar() {
  const [shown, setShown] = useState(true);
  return (
    <div>
      <button id="toggle" onClick={() => setShown(!shown)}>toggle</button>
      {shown && (
        <VRMCanvas
          src="/Seed-san.vrm"
          style={{ width: 480, height: 480 }}
          camera={{ position: [0, 1.3, 3.2], target: [0, 1, 0] }}
          onCreated={() => (window.created = (window.created ?? 0) + 1)}
          onLoad={(vrm, engine) => (window.loaded = { vrm, engine, count: (window.loaded?.count ?? 0) + 1 })}
          onError={(error) => (window.failed = String(error?.stack ?? error))}
        >
          <Probe />
        </VRMCanvas>
      )}
    </div>
  );
}
`,
      );
      writeFileSync(join(nextProject, 'app/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>'); // or the browser's request for an icon is an error in the console
      writeFileSync(join(nextProject, 'app/page.js'), `import Avatar from './avatar';\nexport default function Page() {\n  return <Avatar />;\n}\n`);
      const next = join(nextProject, 'node_modules/next/dist/bin/next');
      const env = { ...process.env, NEXT_TELEMETRY_DISABLED: '1' };
      const freePort = () =>
        new Promise((resolve) => {
          const probe = createServer().listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
          });
        });
      for (const [bundler, flags] of [['Turbopack', []], ['webpack', ['--webpack']]]) {
        rmSync(join(nextProject, '.next'), { recursive: true, force: true });
        const nextBuild = spawnSync(process.execPath, [next, 'build', ...flags], { cwd: nextProject, encoding: 'utf8', env });
        const nextLog = nextBuild.stdout + nextBuild.stderr;
        check(`Next.js (${bundler}): next build, the page rendered on the server`, nextBuild.status === 0 && !/Module not found|Failed to compile/.test(nextLog), nextLog.split('\n').slice(-40).join('\n'));
        if (nextBuild.status !== 0) continue;
        const port = await freePort();
        const started = spawn(process.execPath, [next, 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: nextProject, env });
        children.push(started);
        let startLog = '';
        started.stdout.on('data', (d) => (startLog += d));
        started.stderr.on('data', (d) => (startLog += d));
        const ready = await new Promise((resolve) => {
          const since = Date.now();
          const poll = () => fetch(`http://127.0.0.1:${port}/`).then((response) => response.text()).then(resolve, () => (Date.now() - since > 60_000 ? resolve(null) : setTimeout(poll, 300)));
          poll();
        });
        check(`Next.js (${bundler}): the server's HTML has the canvas, before any script runs`, typeof ready === 'string' && /<canvas[^>]*style="[^"]*width:\s*480px/.test(ready), ready === null ? startLog : ready.slice(0, 600));
        if (ready !== null) await visitReact(`Next.js (${bundler}), in the browser`, `http://127.0.0.1:${port}/`);
        await new Promise((resolve) => (started.exitCode !== null || started.signalCode !== null ? resolve() : (started.once('exit', resolve), started.kill())));
      }
    }
  } finally {
    await browser.close();
  }
  failed = checks.includes(false);
} finally {
  await Promise.all(children.map((child) => new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : (child.once('exit', resolve), child.kill())))));
  for (const dir of [project, nextProject]) {
    if (!dir) continue;
    if (keep || failed) console.log(`left in place: ${dir}`);
    else {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      } catch {
        console.log(`(could not remove ${dir}: something still holds it)`);
      }
    }
  }
}
process.exit(failed ? 1 : 0);
