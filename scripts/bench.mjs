// Records benchmark numbers in a real browser.
//   node scripts/bench.mjs [--static] [--impl three-vrm,vrmjs] [--avatars 1] [--frames 600]
//                          [--model file.vrm] [--no-render] [--headed]
//
// Animated runs (default) pose, emote and simulate every avatar each frame;
// only three-vrm supports them until VRM.js milestone M2.
// Static runs (--static) only render, and compare both implementations.
//
// Defaults to a single avatar. Multi-avatar runs are opt-in (pnpm bench:multi)
// because loading many full avatars is slow and memory-heavy.
// Writes bench/results/{three-vrm-baseline,static}[-multi].json.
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
const isStatic = args.includes('--static');
const impls = option('impl', isStatic ? 'three-vrm,vrmjs' : 'three-vrm').split(',');
const avatarCounts = option('avatars', '1').split(',').map(Number);
const frames = Number(option('frames', '600'));
const warmup = Number(option('warmup', '120'));
const modelFile = option('model', 'VRM1_Constraint_Twist_Sample.vrm');

const PAGES = { 'three-vrm': 'three-vrm.html', vrmjs: 'vrmjs.html' };
for (const impl of impls) {
  if (!PAGES[impl]) throw new Error(`unknown implementation "${impl}" (known: ${Object.keys(PAGES).join(', ')})`);
  if (impl === 'vrmjs' && !isStatic) throw new Error('VRM.js cannot pose avatars before milestone M2; add --static');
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
        static: isStatic,
      });
      if (errors.length) throw new Error(`page errors during ${impl} ${avatars}-avatar run:\n${errors.join('\n')}`);
      runs.push(result);
      await page.close();

      console.log(
        `${String(avatars).padStart(4)} avatars  ${result.implementation.padEnd(26)}` +
          (result.updateMs ? `update ${fmt(result.updateMs)}   ` : '') +
          `render CPU ${fmt(result.renderCpuMs)}   ${result.drawCalls} draws`,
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
const outPath = join(benchDir, `results/${isStatic ? 'static' : 'three-vrm-baseline'}${multi ? '-multi' : ''}.json`);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
console.log(`\nper avatar: ${JSON.stringify(report.model.perAvatar)}`);
console.log(`wrote ${outPath}`);
