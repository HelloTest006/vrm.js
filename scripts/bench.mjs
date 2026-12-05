// Records benchmark numbers in a real browser.
//   node scripts/bench.mjs [--mode full|pose|static] [--impl three-vrm,vrmjs] [--avatars 1]
//                          [--frames 600] [--model file.vrm] [--no-render] [--headed]
//
// Modes (see BenchOptions in bench/src/scenario.ts):
//   full   (default) pose, emote and simulate (three-vrm's vrm.update()); three-vrm only until M3.
//   pose   normalized pose + expressions, then render; compares both implementations.
//   springs pose + expressions + spring bones; compares both implementations.
//   static render only; compares both implementations. `--static` is short for `--mode static`.
//
// Defaults to a single avatar. Multi-avatar runs are opt-in (pnpm bench:multi)
// because loading many full avatars is slow and memory-heavy.
// Writes bench/results/{three-vrm-baseline,pose,springs,static}[-multi].json.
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
const render = !args.includes('--no-render');
const mode = args.includes('--static') ? 'static' : option('mode', 'full');
if (!['full', 'pose', 'springs', 'static'].includes(mode)) throw new Error(`unknown mode "${mode}"`);
const impls = option('impl', mode === 'full' ? 'three-vrm' : 'three-vrm,vrmjs').split(',');
const avatarCounts = option('avatars', '1').split(',').map(Number);
const frames = Number(option('frames', '600'));
const warmup = Number(option('warmup', '120'));
const modelFile = option('model', 'VRM1_Constraint_Twist_Sample.vrm');

const PAGES = { 'three-vrm': 'three-vrm.html', vrmjs: 'vrmjs.html' };
for (const impl of impls) {
  if (!PAGES[impl]) throw new Error(`unknown implementation "${impl}" (known: ${Object.keys(PAGES).join(', ')})`);
  if (impl === 'vrmjs' && mode === 'full') throw new Error('VRM.js full mode needs constraints and look-at (M5); use --mode springs');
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
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
      const errors = watchErrors(page);
      await page.goto(`http://localhost:${port}/${PAGES[impl]}`);
      await page.waitForFunction(() => typeof window.__runBench === 'function');
      const result = await page.evaluate((options) => window.__runBench(options), {
        model: `/models/${modelFile}`,
        avatars,
        warmup,
        frames,
        render,
        mode,
      });
      if (errors.length) throw new Error(`page errors during ${impl} ${avatars}-avatar run:\n${errors.join('\n')}`);
      runs.push(result);
      await page.close();

      console.log(
        `${String(avatars).padStart(4)} avatars  ${result.implementation.padEnd(26)}` +
          (result.updateMs ? `update ${fmt(result.updateMs)}   ` : '') +
          `render CPU ${fmt(result.renderCpuMs)}   total ${fmt(result.totalCpuMs)}   ${result.drawCalls} draws`,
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
  model: { file: modelFile, perAvatar: threeRun?.model },
  runs: runs.map(({ gpu, model, ...rest }) => rest),
};
const multi = avatarCounts.some((n) => n > 1);
const outName = { full: 'three-vrm-baseline', pose: 'pose', springs: 'springs', static: 'static' }[mode];
const outPath = join(benchDir, `results/${outName}${multi ? '-multi' : ''}.json`);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
console.log(`\nper avatar: ${JSON.stringify(report.model.perAvatar)}`);
console.log(`wrote ${outPath}`);
