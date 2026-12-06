// Smoke test for VMC tracking, end to end: a stand-in tracker sends UDP
// packets, the real bridge passes them on, and a stage in a real browser
// follows them on a real avatar, then goes back to idling when they stop.
//   node scripts/smoke-vmc.mjs [--backend webgl2] [--headed]
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { launchBrowser, watchErrors } from './lib/browser.mjs';
import { oscBundle, oscMessage } from './lib/osc.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const backend = args.includes('--backend') ? args[args.indexOf('--backend') + 1] : 'webgpu';

const bridge = spawn(process.execPath, [join(root, 'packages/vmc-bridge/bridge.mjs'), '--port', '0', '--ws', '0', '--quiet']);
const line = await new Promise((resolve, reject) => {
  bridge.stdout.once('data', (data) => resolve(String(data)));
  bridge.stderr.once('data', (data) => reject(new Error(String(data))));
});
const [, udpPort, wsUrl] = /udp 127\.0\.0\.1:(\d+) -> (ws:\S+)/.exec(line);
const sender = createSocket('udp4');
const half = 0.2; // the head turned 0.4 radians about Unity's Y
const packet = () =>
  oscBundle(
    oscMessage('/VMC/Ext/Bone/Pos', 'Hips', 0, 5, 0, 0, 0.7071, 0, 0.7071), // not taken: 'upper' leaves the hips
    oscMessage('/VMC/Ext/Bone/Pos', 'Head', 0, 0, 0, 0, Math.sin(half), 0, Math.cos(half)),
    oscMessage('/VMC/Ext/Bone/Pos', 'LeftEye', 0, 0, 0, 0, Math.sin(0.1), 0, Math.cos(0.1)),
    oscMessage('/VMC/Ext/Blend/Val', 'A', 1),
    oscMessage('/VMC/Ext/Blend/Apply'),
  );
let sending = null;
const send = (on) => {
  clearInterval(sending);
  if (on) sending = setInterval(() => sender.send(packet(), Number(udpPort), '127.0.0.1'), 33);
};

const server = await createServer({ root: join(root, 'examples'), logLevel: 'error', server: { port: 0 } });
await server.listen();
const { port } = server.httpServer.address();
const { browser } = await launchBrowser({ headed: args.includes('--headed') });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  const errors = watchErrors(page);
  await page.goto(`http://localhost:${port}/stage/?backend=${backend}&model=/models/Seed-san.vrm&channel=smoke-vmc&tracking=${encodeURIComponent(wsUrl)}`);
  await page.bringToFront();
  await page.waitForFunction(() => window.stage?.vrm && !window.stage.status().busy, null, { timeout: 180_000 });
  await page.waitForFunction(() => window.stage.status().tracking?.connected, null, { timeout: 10_000 });

  // How far the head is from where the stage's own motion has it, and what the layer is doing.
  const read = () =>
    page.evaluate(() => {
      const { stage } = window;
      const vrm = stage.vrm;
      const layer = vrm.motion.find('vmc');
      const node = (bone) => Array.from(vrm.nodeTransforms.subarray(vrm.humanoid.getBoneNode(bone) * 10, vrm.humanoid.getBoneNode(bone) * 10 + 7));
      return { weight: layer?.weight ?? -1, layers: vrm.motion.layers.length, head: node('head'), hips: node('hips'), yaw: vrm.lookAt?.appliedYaw ?? null, tracking: stage.status().tracking };
    });
  const angle = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(a[3] * b[3] + a[4] * b[4] + a[5] * b[5] + a[6] * b[6])));

  // The stage's own motion off, so the head moves by the tracker alone.
  await page.evaluate(() => window.stage.set({ idle: false, lookAtCamera: false }));
  await page.waitForTimeout(300);
  const before = await read();
  send(true);
  await page.waitForFunction(() => window.stage.vrm.motion.find('vmc')?.weight === 1, null, { timeout: 10_000 });
  await page.waitForTimeout(500); // the layer's smoothing settles
  const during = await read();
  send(false);
  await page.waitForFunction(() => window.stage.vrm.motion.find('vmc')?.weight === 0, null, { timeout: 10_000 });
  await page.waitForTimeout(200);
  const after = await read();

  // A change of avatar keeps the tracker on.
  send(true);
  await page.evaluate(() => window.stage.set({ model: '/models/VRM1_Constraint_Twist_Sample.vrm' }));
  await page.waitForFunction(() => window.stage.vrm?.motion.find('vmc')?.weight === 1 && !window.stage.status().busy, null, { timeout: 120_000 });
  const second = await read();
  await page.evaluate(() => window.stage.set({ tracking: null }));
  await page.waitForFunction(() => window.stage.status().tracking === null, null, { timeout: 5_000 });
  const off = await read();
  send(false);

  const turn = angle(before.head, during.head);
  console.log(JSON.stringify({ turn, back: angle(before.head, after.head), hipsY: [before.hips[1], during.hips[1]], yaw: during.yaw, before: before.tracking, during: during.tracking, after: after.tracking, off: [off.layers, off.tracking] }));
  const checks = [
    ['the stage connects to the bridge and waits', before.tracking.connected && !before.tracking.receiving && before.weight === 0],
    ['the tracker turns the head', during.tracking.receiving && Math.abs(turn - 0.4) < 0.01],
    ["the hips stay the stage's", Math.abs(during.hips[1] - before.hips[1]) < 0.05],
    ['the eyes follow the tracker', during.yaw === null || Math.abs(Math.abs(during.yaw) - 11.46) < 0.5],
    ['the avatar is given back when the data stops', after.weight === 0 && !after.tracking.receiving && angle(before.head, after.head) < 0.001],
    ['a new avatar is tracked too', second.weight === 1 && second.layers === 1],
    ['turning tracking off takes the layer away', off.layers === 0 && off.tracking === null],
    ['no console errors', errors.length === 0],
  ];
  for (const [name, ok] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
    if (!ok) failed = true;
  }
  for (const error of errors) console.log(`console error: ${error}`);
} finally {
  send(false);
  sender.close();
  bridge.kill();
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
