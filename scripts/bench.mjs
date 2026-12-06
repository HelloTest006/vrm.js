// Records benchmark numbers in a real browser.
//   node scripts/bench.mjs [--mode full|pose|static] [--impl three-vrm,vrmjs] [--avatars 1]
//                          [--frames 600] [--model file.vrm] [--no-render] [--shadows] [--spring-lod] [--no-merge] [--gpu-timing] [--viewport WxH]
//                          [--out name] [--headed]
//
// Modes (see BenchOptions in bench/src/scenario.ts):
//   full   (default) pose, emote, look at a moving target and simulate: three-vrm's vrm.update()
//          (humanoid, look-at, expressions, constraints, springs); compares both implementations.
//   pose   normalized pose + expressions, then render; compares both implementations.
//   springs pose + expressions + spring bones; compares both implementations.
//   static render only; compares both implementations. `--static` is short for `--mode static`.
//
// Defaults to a single avatar. Multi-avatar runs are opt-in (pnpm bench:multi)
// because loading many full avatars is slow and memory-heavy.
// Writes bench/results/{full,pose,springs,static}[-multi].json (three-vrm-baseline.json is the M0 record).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { build, preview } from 'vite';
import { launchBrowser, watchErrors } from './lib/browser.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const benchDir = join(root, 'bench');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};

const headed = args.includes('--headed');
// Directional light shadows on both sides; results go to <mode>-shadows[-multi].json.
const shadows = args.includes('--shadows');
// VRM.js spring bone level of detail; results go to <mode>-springlod[...].json.
const springLod = args.includes('--spring-lod');
// VRM.js primitive merging off; results go to <mode>-nomerge[...].json.
const merge = !args.includes('--no-merge');
// Per-pass GPU time (timestamp queries); --gpu-timing.
const gpuTiming = args.includes('--gpu-timing');
if (gpuTiming) process.env.VRMJS_GPU_TIMING = '1';
const render = !args.includes('--no-render');
const mode = args.includes('--static') ? 'static' : option('mode', 'full');
if (!['full', 'pose', 'springs', 'static'].includes(mode)) throw new Error(`unknown mode "${mode}"`);
const impls = option('impl', 'three-vrm,vrmjs').split(',');
const avatarCounts = option('avatars', '1').split(',').map(Number);
const frames = Number(option('frames', '600'));
const warmup = Number(option('warmup', '120'));
const modelFile = option('model', 'VRM1_Constraint_Twist_Sample.vrm');
// --viewport WxH (default 1280x720): fill-rate vs vertex-bound experiments.
const [viewWidth, viewHeight] = option('viewport', '1280x720').split('x').map(Number);

const PAGES = { 'three-vrm': 'three-vrm.html', vrmjs: 'vrmjs.html' };
for (const impl of impls) {
  if (!PAGES[impl]) throw new Error(`unknown implementation "${impl}" (known: ${Object.keys(PAGES).join(', ')})`);
}
if (!existsSync(join(benchDir, 'public/models', modelFile))) {
  console.error(`Missing bench/public/models/${modelFile}. Run: pnpm bench:fetch`);
  process.exit(1);
}

// Benchmark the production build, not the dev server.
await build({ root: benchDir, logLevel: 'error' });
const server = await preview({ root: benchDir, logLevel: 'error', preview: { port: 0 } });
const { port } = server.httpServer.address();

const fmt = (stats) => (stats ? `${stats.median.toFixed(3)} ms median / ${stats.p95.toFixed(3)} p95` : '-');

const { browser, channel } = await launchBrowser({ headed });
const runs = [];
try {
  for (const avatars of avatarCounts) {
    for (const impl of impls) {
      // A fresh page per run, so one run's garbage does not land in the next.
      const page = await browser.newPage({ viewport: { width: viewWidth, height: viewHeight }, deviceScaleFactor: 1 });
      const errors = watchErrors(page);
      await page.goto(`http://localhost:${port}/${PAGES[impl]}`);
      await page.waitForFunction(() => typeof window.__runBench === 'function');
      // --cpu-profile <dir>: a V8 CPU profile of each run (.cpuprofile).
      const profileDir = option('cpu-profile');
      const cdp = profileDir ? await page.context().newCDPSession(page) : null;
      if (cdp) {
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
        await cdp.send('Profiler.start');
      }
      const result = await page.evaluate((options) => window.__runBench(options), {
        model: `/models/${modelFile}`,
        avatars,
        warmup,
        frames,
        render,
        mode,
        shadows,
        springLod,
        merge,
        gpuTiming,
        backend: option('backend', 'webgpu'),
      });
      if (cdp) {
        const { profile } = await cdp.send('Profiler.stop');
        mkdirSync(profileDir, { recursive: true });
        writeFileSync(join(profileDir, `${impl}-${avatars}.cpuprofile`), JSON.stringify(profile));
      }
      if (errors.length) throw new Error(`page errors during ${impl} ${avatars}-avatar run:\n${errors.join('\n')}`);
      runs.push(result);
      await page.close();

      console.log(
        `${String(avatars).padStart(4)} avatars  ${result.implementation.padEnd(26)}` +
          (result.updateMs ? `update ${fmt(result.updateMs)}   ` : '') +
          `render CPU ${fmt(result.renderCpuMs)}   total ${fmt(result.totalCpuMs)}   ` +
          (result.frameLatencyMs ? `latency ${fmt(result.frameLatencyMs)}   ` : '') +
          (result.gpuMs
            ? `GPU compute/shadow/main ${['compute', 'shadow', 'main'].map((k) => result.gpuMs[k]?.median.toFixed(2) ?? '-').join('/')} ms ` +
              `(dispatches ${(result.gpuMs.computePasses ?? []).map((s) => s?.median.toFixed(2) ?? '-').join('/')})   `
            : '') +
          `${result.drawCalls} draws`,
      );
    }
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
}

const version = (name) => JSON.parse(readFileSync(join(benchDir, 'node_modules', name, 'package.json'), 'utf8')).version;
const threeRun = runs.find((r) => r.implementation.startsWith('three-vrm'));
const report = {
  recordedAt: new Date().toISOString(),
  environment: {
    browser: `${channel} ${browser.version()}`,
    headless: !headed,
    cpu: os.cpus()[0]?.model.trim(),
    cores: os.cpus().length,
    os: `${os.type()} ${os.release()}`,
    gpu: Object.fromEntries(runs.map((r) => [r.implementation, r.gpu])),
    three: version('three'),
    threeVrm: version('@pixiv/three-vrm'),
  },
  model: { file: modelFile, perAvatar: threeRun?.model ?? runs[0]?.model },
  runs: runs.map(({ gpu, model, ...rest }) => rest),
};
const multi = avatarCounts.some((n) => n > 1);
const outName = { full: 'full', pose: 'pose', springs: 'springs', static: 'static' }[mode];
// Runs on another model get their own files, so the committed results stay comparable.
const modelTag = modelFile === 'VRM1_Constraint_Twist_Sample.vrm' ? '' : `-${modelFile.replace(/\.vrm$/i, '')}`;
// --out <name> writes bench/results/<name>.json instead.
const outPath = option('out') ? join(benchDir, `results/${option('out')}.json`) : join(benchDir, `results/${outName}${shadows ? '-shadows' : ''}${springLod ? '-springlod' : ''}${merge ? '' : '-nomerge'}${multi ? '-multi' : ''}${modelTag}.json`);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
console.log(`\nper avatar: ${JSON.stringify(report.model.perAvatar)}`);
console.log(`wrote ${outPath}`);
