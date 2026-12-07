// Smoke test for motion layers (vrm.motion), in a real browser, through the
// viewer application: a layer turns the head, moves the mouth and the eyes on
// a real avatar, by its weight, and gives them back when it fades or goes.
//   node scripts/smoke-motion.mjs [--backend webgl2] [--headed] [--model /models/x.vrm]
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
const backend = option('backend') ?? 'webgpu';
const model = option('model') ?? '/models/Seed-san.vrm';

const server = await createServer({ root: join(root, 'examples'), logLevel: 'error', server: { port: 0 } });
await server.listen();
const { port } = server.httpServer.address();
const { browser } = await launchBrowser({ headed: args.includes('--headed') });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  const errors = watchErrors(page);
  await page.goto(`http://localhost:${port}/app/?backend=${backend}&model=${model}`);
  await page.waitForFunction(() => document.querySelector('#info').textContent.includes('Format') || document.querySelector('#message').textContent, null, { timeout: 180_000 });

  const report = await page.evaluate(async () => {
    const { engine } = window.app;
    const vrm = window.app.vrm();
    engine.stop();
    engine.onFrame = null;
    vrm.springs.enabled = false;
    vrm.humanoid.setEuler('head', 0, 0, 0); // the viewer's idle sway leaves it slightly turned
    if (vrm.lookAt) vrm.lookAt.target = null;
    engine.camera = { position: [0, 1.45, 1.6], target: [0, 1.4, 0], fov: 30, near: 0.05, far: 100 };
    const canvas = document.querySelector('#canvas');
    const scratch = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true });
    const image = async (dt = 1 / 60) => {
      engine.renderFrame(dt);
      scratch.clearRect(0, 0, canvas.width, canvas.height);
      scratch.drawImage(canvas, 0, 0);
      const pixels = scratch.getImageData(0, 0, canvas.width, canvas.height).data;
      await engine.backend.finish();
      return pixels;
    };
    const differing = (a, b) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 24) count++;
      }
      return count;
    };
    const head = vrm.humanoid.getBoneNode('head');
    const headRotation = () => Array.from(vrm.nodeTransforms.subarray(head * 10 + 3, head * 10 + 7));
    for (let i = 0; i < 3; i++) await image();
    const base = await image();
    // How far the head is turned from where it is without layers (its node has a rest rotation of its own).
    const rest = headRotation();
    const headYaw = () => {
      const q = headRotation();
      return 2 * Math.acos(Math.min(1, Math.abs(q[0] * rest[0] + q[1] * rest[1] + q[2] * rest[2] + q[3] * rest[3])));
    };
    const restAngle = headYaw();

    const out = { expression: vrm.expressions.names.includes('aa') ? 'aa' : vrm.expressions.names[0], hasLookAt: !!vrm.lookAt };
    const layer = vrm.motion.layer({ name: 'test' });
    layer.setEuler('head', 0, 0.5, 0);
    const turned = await image();
    out.turned = differing(base, turned);
    out.turnedAngle = headYaw();
    layer.weight = 0.5;
    await image();
    out.halfAngle = headYaw();
    layer.weight = 0;
    out.weightZero = differing(base, await image());

    layer.weight = 1;
    layer.clearRotation();
    layer.setExpression(out.expression, 1);
    out.mouth = differing(base, await image());
    out.handWeight = vrm.expressions.getValue?.(out.expression) ?? 0;
    layer.clearExpression();
    out.mouthCleared = differing(base, await image());

    if (vrm.lookAt) {
      layer.setLookAt(15, 0);
      out.eyes = differing(base, await image());
      out.appliedYaw = vrm.lookAt.appliedYaw;
      layer.clearLookAt();
      await image();
      out.yawAfter = vrm.lookAt.appliedYaw;
    }

    // A fade gives the head back over time; removing the layer too.
    layer.setEuler('head', 0, 0.5, 0);
    layer.fadeTo(0, 0.5);
    for (let i = 0; i < 15; i++) await image();
    out.fadeMidWeight = layer.weight;
    out.fadeMidAngle = headYaw();
    for (let i = 0; i < 20; i++) await image();
    out.fadeEnd = differing(base, await image());
    layer.weight = 1;
    const sway = vrm.motion.layer({ mode: 'add', weight: 1 });
    sway.setEuler('spine', 0, 0, 0.2);
    out.both = differing(base, await image());
    out.count = vrm.motion.layers.length;
    layer.remove();
    sway.remove();
    out.removed = differing(base, await image());
    out.restAngle = restAngle;
    out.endAngle = headYaw();
    engine.start();
    return out;
  });

  const near = (a, b, e = 0.01) => Math.abs(a - b) < e;
  console.log(JSON.stringify(report));
  const checks = [
    ['a layer turns the head', report.turned > 2000 && near(report.turnedAngle, 0.5)],
    ['half weight turns it half way', near(report.halfAngle, 0.25)],
    ['at weight 0 the picture is the one without the layer', report.weightZero === 0],
    [`a layer drives an expression (${report.expression})`, report.mouth > 50 && report.mouthCleared === 0],
    ['a layer drives the gaze', !report.hasLookAt || (report.eyes > 5 && near(report.appliedYaw, 15, 0.1) && near(report.yawAfter, 0, 0.1))],
    ['a fade gives the head back over time', near(report.fadeMidWeight, 0.5, 0.02) && near(report.fadeMidAngle, 0.25, 0.02) && report.fadeEnd === 0],
    ['layers stack, and removing them restores the avatar', report.both > 2000 && report.count === 2 && report.removed === 0 && near(report.endAngle, report.restAngle, 1e-4)],
    ['no console errors', errors.length === 0],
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
