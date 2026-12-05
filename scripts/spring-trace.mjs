// Diagnostic: per-frame divergence of spring joint rotations, VRM.js vs three-vrm.
//   node scripts/spring-trace.mjs [model.vrm] [frames]
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { launchBrowser, watchErrors } from './lib/browser.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const model = process.argv[2] ?? 'VRM1_Constraint_Twist_Sample.vrm';
const frames = Number(process.argv[3] ?? 50);
const server = await createServer({ root: join(root, 'bench'), logLevel: 'error', server: { port: 0 } });
await server.listen();
const { browser } = await launchBrowser({});
try {
  const page = await browser.newPage();
  const errors = watchErrors(page);
  await page.goto(`http://localhost:${server.httpServer.address().port}/compare.html`);
  await page.waitForFunction(() => typeof window.__springTrace === 'function');
  const trace = await page.evaluate(
    (options) => window.__springTrace(options),
    { model: `/models/${model}`, width: 64, height: 64, camera: { position: [0, 1, 3], target: [0, 1, 0], fov: 30 }, springs: { frames, dt: 1 / 60 } },
  );
  for (const row of trace) console.log(`${String(row.frame).padStart(3)}  ${row.maxDeg.toFixed(5).padStart(10)} deg  ${row.node}`);
  for (const e of errors) console.log('console:', e);
} finally {
  await browser.close();
  await server.close();
}
