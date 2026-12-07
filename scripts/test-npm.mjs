// Tests the package as someone who installs it gets it: packs build/npm/vrm,
// installs the tarball into an empty project outside this repository, and
// there checks the types, a Vite build, the Vite dev server, and a page with
// no bundler at all (an import map, as from a CDN), in a real browser.
//   node scripts/build-npm.mjs && node scripts/test-npm.mjs [--keep]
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

const project = mkdtempSync(join(tmpdir(), 'vrmjs-npm-'));
console.log(`project: ${project}`);
let failed = true;
const children = [];
try {
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'vrmjs-npm-test', private: true, type: 'module' }));
  const install = run('npm', ['install', '--no-audit', '--no-fund', `"${tarball}"`, 'vite@8.4.1', 'typescript@7.0.2'], project);
  check('npm install', install.status === 0, install.stderr);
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
  const tsconfig = (extra) => JSON.stringify({ compilerOptions: { target: 'es2022', lib: ['es2022', 'dom', 'dom.iterable'], strict: true, noEmit: true, skipLibCheck: false, types: [], ...extra }, files: ['src/types.ts'] });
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
  } finally {
    await browser.close();
  }
  failed = checks.includes(false);
} finally {
  await Promise.all(children.map((child) => new Promise((resolve) => (child.exitCode !== null ? resolve() : (child.once('exit', resolve), child.kill())))));
  if (keep || failed) console.log(`left in place: ${project}`);
  else {
    try {
      rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch {
      console.log(`(could not remove ${project}: something still holds it)`);
    }
  }
}
process.exit(failed ? 1 : 0);
