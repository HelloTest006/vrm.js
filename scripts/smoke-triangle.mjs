// Smoke test for the M0 exit criterion: the triangle example renders through
// core -> command stream -> WebGPU backend in a real browser.
//   node scripts/smoke-triangle.mjs [--headed] [--screenshot path.png]
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { launchBrowser, watchErrors } from './lib/browser.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const headed = args.includes('--headed');
const shotIndex = args.indexOf('--screenshot');
const screenshot = shotIndex >= 0 ? args[shotIndex + 1] : null;

const server = await createServer({ root: join(root, 'examples'), logLevel: 'error', server: { port: 0 } });
await server.listen();
const { port } = server.httpServer.address();

const { browser, channel } = await launchBrowser({ headed });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  const errors = watchErrors(page);
  await page.goto(`http://localhost:${port}/triangle/?paused`);
  await page.waitForFunction(() => window.engine || window.engineError, null, { timeout: 30_000 });

  const report = await page.evaluate(async () => {
    if (window.engineError) return { error: window.engineError };
    const engine = window.engine;
    const canvas = engine.canvas;

    // Render a frame and read it back in the same task, before the browser
    // presents and clears the WebGPU canvas.
    const read = (dt) => {
      engine.renderFrame(dt);
      const copy = new OffscreenCanvas(canvas.width, canvas.height);
      const ctx = copy.getContext('2d');
      ctx.drawImage(canvas, 0, 0);
      return ctx.getImageData(0, 0, copy.width, copy.height).data;
    };
    // A pixel belongs to the triangle if it differs clearly from the clear colour.
    const covered = (pixels) => {
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] > 60 || pixels[i + 1] > 60 || pixels[i + 2] > 60) count++;
      }
      return count;
    };

    const first = read(0);
    const second = read(1.0); // one second later: the triangle has rotated
    let changed = 0;
    for (let i = 0; i < first.length; i += 4) {
      if (Math.abs(first[i] - second[i]) > 30 || Math.abs(first[i + 1] - second[i + 1]) > 30) changed++;
    }
    await engine.backend.device.queue.onSubmittedWorkDone();
    return {
      width: canvas.width,
      height: canvas.height,
      coveredFirst: covered(first),
      coveredSecond: covered(second),
      changed,
      centre: Array.from(first.slice((300 * canvas.width + 400) * 4, (300 * canvas.width + 400) * 4 + 4)),
      corner: Array.from(first.slice(0, 4)),
      adapter: `${engine.backend.adapterInfo.vendor} ${engine.backend.adapterInfo.architecture} ${engine.backend.adapterInfo.description}`.trim(),
    };
  });

  if (screenshot) {
    await page.evaluate(() => window.engine?.start());
    await page.waitForTimeout(300);
    await page.screenshot({ path: screenshot });
  }

  console.log(`browser: ${channel} ${browser.version()}${headed ? '' : ' (headless)'}`);
  console.log(JSON.stringify(report, null, 2));

  const total = (report.width ?? 0) * (report.height ?? 0);
  const checks = [
    ['engine started', !report.error],
    ['no console errors', errors.length === 0],
    // The triangle covers roughly 13% of an 800x600 surface.
    ['triangle covers 5-30% of the surface', report.coveredFirst > total * 0.05 && report.coveredFirst < total * 0.3],
    ['centre pixel is inside the triangle', report.centre?.some((c, i) => i < 3 && c > 60)],
    ['corner pixel is the clear colour', report.corner?.slice(0, 3).every((c) => c < 60)],
    ['triangle rotates between frames', report.changed > total * 0.02],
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
