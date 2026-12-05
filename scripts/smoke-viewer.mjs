// Smoke test for the viewer example: it loads a model in a real browser,
// renders it without errors, and reports per-frame CPU time.
//   node scripts/smoke-viewer.mjs [--headed] [--screenshot path.png] [--model file.vrm]
// `--model` names a file in bench/public/models (a bare name, so shells that
// rewrite /-prefixed arguments, like Git Bash, leave it alone).
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { launchBrowser, watchErrors } from './lib/browser.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : null;
};
const headed = args.includes('--headed');
const screenshot = option('screenshot');
const model = `/models/${option('model') ?? 'VRM1_Constraint_Twist_Sample.vrm'}`;

const server = await createServer({ root: join(root, 'examples'), logLevel: 'error', server: { port: 0 } });
await server.listen();
const { port } = server.httpServer.address();

const { browser, channel } = await launchBrowser({ headed });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  const errors = watchErrors(page);
  await page.goto(`http://localhost:${port}/viewer/?paused&model=${encodeURIComponent(model)}`);
  await page.waitForFunction(() => window.vrm || window.viewerError, null, { timeout: 60_000 });

  const report = await page.evaluate(async () => {
    if (window.viewerError) return { error: window.viewerError };
    const engine = window.engine;
    const canvas = engine.canvas;
    const device = engine.backend.device;

    // First frame uploads everything; let the GPU finish before timing.
    engine.renderFrame(0);
    await device.queue.onSubmittedWorkDone();

    // CPU time of renderFrame: core frame + command execution + submit.
    const samples = [];
    for (let i = 0; i < 300; i++) {
      const t0 = performance.now();
      engine.renderFrame(1 / 60);
      samples.push(performance.now() - t0);
      if (i % 30 === 29) await device.queue.onSubmittedWorkDone();
    }
    samples.sort((a, b) => a - b);

    engine.renderFrame(0);
    const copy = new OffscreenCanvas(canvas.width, canvas.height);
    const ctx = copy.getContext('2d');
    ctx.drawImage(canvas, 0, 0);
    const pixels = ctx.getImageData(0, 0, copy.width, copy.height).data;
    let covered = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (Math.abs(pixels[i] - pixels[0]) + Math.abs(pixels[i + 1] - pixels[1]) + Math.abs(pixels[i + 2] - pixels[2]) > 24) covered++;
    }
    // M5 controls: gaze follows the camera, the animation toggle plays
    // test.vrma, the view switch hides meshes.
    const vrm = window.vrm;
    const play = document.querySelector('#play');
    play.checked = true;
    play.dispatchEvent(new Event('change'));
    const deadline = performance.now() + 10_000;
    while (vrm.actions.length === 0 && performance.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    for (let i = 0; i < 60; i++) engine.renderFrame(1 / 60);
    const action = vrm.actions[0];
    const view = document.querySelector('#view');
    view.value = 'firstPerson';
    view.dispatchEvent(new Event('change'));
    engine.renderFrame(0);
    const firstPersonView = vrm.view;
    view.value = 'all';
    view.dispatchEvent(new Event('change'));
    return {
      width: canvas.width,
      height: canvas.height,
      covered,
      lookAtFollowsCamera: vrm.lookAt ? vrm.lookAt.target !== null : null,
      animationTime: action?.time ?? null,
      animationWeight: action?.weight ?? null,
      firstPersonView,
      frameMedianMs: samples[150],
      frameP95Ms: samples[284],
      commandWords: engine.world.commandWords,
      warnings: window.vrm.warnings,
      meta: window.vrm.meta?.name,
    };
  });

  if (screenshot) {
    await page.evaluate(() => window.engine.start());
    await page.waitForTimeout(300);
    await page.screenshot({ path: screenshot });
  }

  console.log(`browser: ${channel} ${browser.version()}${headed ? '' : ' (headless)'}`);
  console.log(JSON.stringify(report, null, 2));
  const total = (report.width ?? 0) * (report.height ?? 0);
  const checks = [
    ['model loaded', !report.error],
    ['no console errors', errors.length === 0],
    ['model covers 3-60% of the view', report.covered > total * 0.03 && report.covered < total * 0.6],
    ['look-at follows the camera', report.lookAtFollowsCamera !== false],
    ['animation plays and has faded in', report.animationTime > 0.9 && report.animationWeight === 1],
    ['first-person view switch', report.firstPersonView === 'firstPerson'],
  ];
  for (const [name, ok] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
    if (!ok) failed = true;
  }
  for (const error of errors) console.log(`console error: ${error}`);
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
