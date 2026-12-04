// Records benchmark numbers in a real browser.
//   node scripts/bench.mjs [--headed] [--avatars 1] [--frames 600] [--model file.vrm] [--no-render]
// Defaults to a single avatar. Multi-avatar runs are opt-in (pnpm bench:multi)
// because loading many full avatars is slow and memory-heavy.
// Writes bench/results/three-vrm-baseline.json (or -multi.json for >1 count).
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
const avatarCounts = option('avatars', '1').split(',').map(Number);
const frames = Number(option('frames', '600'));
const warmup = Number(option('warmup', '120'));
const modelFile = option('model', 'VRM1_Constraint_Twist_Sample.vrm');

if (!existsSync(join(benchDir, 'public/models', modelFile))) {
  console.error(`Missing bench/public/models/${modelFile}. Run: pnpm bench:fetch`);
  process.exit(1);
}

// Benchmark the production build, not the dev server.
await build({ root: benchDir, logLevel: 'error' });
const server = await preview({ root: benchDir, logLevel: 'error', preview: { port: 0 } });
const { port } = server.httpServer.address();

const { browser, channel } = await launchBrowser({ headed });
const runs = [];
try {
  for (const avatars of avatarCounts) {
    // A fresh page per run, so one run's garbage does not land in the next.
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    const errors = watchErrors(page);
    await page.goto(`http://localhost:${port}/three-vrm.html`);
    await page.waitForFunction(() => typeof window.__runBench === 'function');
    const result = await page.evaluate((options) => window.__runBench(options), {
      model: `/models/${modelFile}`,
      avatars,
      warmup,
      frames,
      render,
    });
    if (errors.length) throw new Error(`page errors during ${avatars}-avatar run:\n${errors.join('\n')}`);
    runs.push(result);
    await page.close();

    const r = result.renderCpuMs;
    console.log(
      `${String(avatars).padStart(4)} avatars  update ${result.updateMs.mean.toFixed(3)} ms mean / ${result.updateMs.p95.toFixed(3)} p95` +
        (r ? `   render CPU ${r.mean.toFixed(3)} ms mean / ${r.p95.toFixed(3)} p95   ${result.drawCalls} draws` : ''),
    );
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
}

const version = (name) => JSON.parse(readFileSync(join(benchDir, 'node_modules', name, 'package.json'), 'utf8')).version;
const report = {
  recordedAt: new Date().toISOString(),
  environment: {
    browser: `${channel} ${browser.version()}`,
    headless: !headed,
    cpu: os.cpus()[0]?.model.trim(),
    cores: os.cpus().length,
    os: `${os.type()} ${os.release()}`,
    gpu: runs[0]?.gpu,
    three: version('three'),
    threeVrm: version('@pixiv/three-vrm'),
  },
  model: { file: modelFile, perAvatar: runs[0]?.model },
  runs: runs.map(({ gpu, model, ...rest }) => rest),
};
const multi = avatarCounts.some((n) => n > 1);
const outPath = join(benchDir, `results/three-vrm-baseline${multi ? '-multi' : ''}.json`);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
console.log(`\nper avatar: ${JSON.stringify(report.model.perAvatar)}`);
console.log(`gpu: ${report.environment.gpu}`);
console.log(`wrote ${outPath}`);
