// Smoke test for scenes, in a real browser, through the viewer application:
// scenery is static (prepared once, not every frame), culled out of view,
// hidden on request; the sky backdrop draws; a scene saves and loads.
//   node scripts/smoke-scene.mjs [--backend webgl2] [--headed] [--screenshot path.png]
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
const screenshot = option('screenshot');

const server = await createServer({ root: join(root, 'examples'), logLevel: 'error', server: { port: 0 } });
await server.listen();
const { port } = server.httpServer.address();
const { browser } = await launchBrowser({ headed: args.includes('--headed') });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 600 }, deviceScaleFactor: 1 });
  const errors = watchErrors(page);
  await page.goto(`http://localhost:${port}/app/?backend=${backend}&model=/models/VRM1_Constraint_Twist_Sample.vrm`);
  await page.waitForFunction(() => document.querySelector('#info').textContent.includes('Format') || document.querySelector('#message').textContent, null, { timeout: 120_000 });

  const report = await page.evaluate(async () => {
    const { engine, scene, Scene, demoRoom } = window.app;
    engine.stop();
    engine.onFrame = null; // the test places the camera itself
    // The avatar holds still, so pictures differ by the scenery alone.
    const avatar = window.app.vrm();
    avatar.springs.enabled = false;
    if (avatar.lookAt) avatar.lookAt.enabled = false;
    const canvas = document.querySelector('#canvas');
    const scratch = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true });
    // Renders a frame and reads it back in the same task (a WebGPU canvas is cleared after it is shown).
    const image = async () => {
      engine.renderFrame(1 / 60);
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
    const settle = async () => {
      for (let i = 0; i < 3; i++) await image();
    };
    const total = canvas.width * canvas.height;
    const front = { position: [0, 1.3, 4.2], target: [0, 1, 0], fov: 30, near: 0.05, far: 100 };
    engine.camera = structuredClone(front);

    // Scenery: static, drawn, culled, hidden.
    await settle();
    const alone = await image();
    const aloneStats = engine.world.frameStats;
    const room = await scene.add(demoRoom(2), { name: 'room' });
    const firstFrame = (await image(), engine.world.frameStats.skinnedChunks);
    await settle();
    const withRoom = await image();
    const steady = engine.world.frameStats.skinnedChunks;
    room.place({ position: [0.5, 0, 0] });
    const movedFrame = (await image(), engine.world.frameStats.skinnedChunks);
    const moved = await image();
    room.place({ position: [0, 0, 0] });
    await settle();
    engine.camera = { ...front, position: [0, 1.3, 60], target: [0, 1.3, 120] };
    await settle();
    const culled = engine.world.frameStats.culledAvatars;
    engine.camera = structuredClone(front);
    room.visible = false;
    await settle();
    const hidden = await image();
    room.visible = true;
    await settle();
    const shown = await image();

    // The sky backdrop: the top corner is sky-coloured, not the clear colour.
    const corner = (pixels) => [pixels[40 * canvas.width * 4 + 160], pixels[40 * canvas.width * 4 + 161], pixels[40 * canvas.width * 4 + 162]];
    room.visible = false;
    engine.environment = { skyColor: [0.2, 0.5, 1], groundColor: [0.3, 0.3, 0.3], intensity: 0, background: true };
    await settle();
    const sky = await image();
    engine.environment = { ...engine.environment, background: false };
    await settle();
    const noSky = await image();
    room.visible = true;

    // A scene saves and loads: scenery (from a URL), camera presets, lights.
    const url = URL.createObjectURL(new Blob([demoRoom(1)], { type: 'model/gltf-binary' }));
    const loaded = await Scene.load(
      {
        version: 1,
        scenery: [{ url, name: 'second room', position: [0, 0, -6], rotation: [0, Math.PI, 0], scale: 0.5, castShadow: true }],
        cameras: { closeup: { position: [0.3, 1.4, 1.2], target: [0, 1.35, 0], fov: 25 } },
        ambient: { color: [1, 1, 1], intensity: 0.7 },
        exposure: 0.9,
      },
      { engine },
    );
    const saved = JSON.parse(JSON.stringify(loaded));
    loaded.useCamera('closeup', 0.5);
    engine.renderFrame(0.25);
    const midway = [...engine.camera.position];
    engine.renderFrame(0.3);
    const arrived = [...engine.camera.position];
    await engine.backend.finish();
    const sceneryCount = scene.scenery.length + loaded.scenery.length;
    loaded.dispose();
    engine.camera = structuredClone(front);
    engine.exposure = 1;
    engine.ambient.intensity = 0.3 * Math.PI;
    let badVersion = '';
    try {
      await Scene.load({ version: 2 }, { engine });
    } catch (error) {
      badVersion = String(error);
    }
    await settle();
    return {
      backend: engine.backend.kind,
      total,
      aloneChunks: aloneStats.skinnedChunks,
      firstFrame,
      steady,
      movedFrame,
      roomPixels: differing(alone, withRoom),
      movedPixels: differing(withRoom, moved),
      culled,
      hiddenPixels: differing(alone, hidden),
      shownPixels: differing(withRoom, shown),
      skyCorner: corner(sky),
      clearCorner: corner(noSky),
      saved,
      midway,
      arrived,
      sceneryCount,
      badVersion,
      roomWarnings: room.model.warnings,
    };
  });

  if (screenshot) {
    await page.evaluate(() => {
      document.querySelector('#sky').click();
      window.app.engine.camera = { position: [1.6, 1.8, 4.6], target: [0, 1.1, -0.6], fov: 32, near: 0.05, far: 100 };
      window.app.engine.renderFrame(1 / 60);
    });
    await page.screenshot({ path: screenshot });
  }

  const { saved } = report;
  const item = saved.scenery?.[0];
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  console.log(JSON.stringify({ ...report, saved: undefined }, null, 1));
  const checks = [
    [`rendered with ${backend}`, report.backend === backend],
    ['no console errors', errors.length === 0],
    ['the room loads without warnings and changes the picture', report.roomWarnings.length === 0 && report.roomPixels > report.total * 0.2],
    [
      'scenery is prepared once: its first frame does more work, later frames none',
      report.firstFrame > report.aloneChunks && report.steady === report.aloneChunks,
    ],
    ['moving scenery prepares it again and moves it', report.movedFrame > report.aloneChunks && report.movedPixels > report.total * 0.02],
    ['scenery out of view is culled', report.culled === 1],
    ['hidden scenery disappears and comes back unchanged', report.hiddenPixels === 0 && report.shownPixels === 0],
    [
      'the sky backdrop is drawn behind everything',
      report.skyCorner[2] > 150 && report.skyCorner[2] > report.skyCorner[0] + 60 && report.clearCorner[2] < 60,
    ],
    [
      'a scene saves what it loaded',
      saved.version === 1 && item?.name === 'second room' && near(item.position[2], -6) && near(item.rotation[1], Math.PI) &&
        item.scale.every((s) => near(s, 0.5)) && item.castShadow === true && near(saved.exposure, 0.9) &&
        near(saved.ambient.intensity, 0.7) && near(saved.cameras.closeup.fov, 25) && report.sceneryCount === 2,
    ],
    [
      'camera presets glide: part way after half the time, there at the end',
      report.midway[2] < 4.2 - 0.3 && report.midway[2] > 1.2 + 0.3 && near(report.arrived[2], 1.2) && near(report.arrived[0], 0.3),
    ],
    ['an unknown scene version is refused', /unsupported scene version/.test(report.badVersion)],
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
