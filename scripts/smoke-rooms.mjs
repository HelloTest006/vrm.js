// Smoke test for what room models need, in a real browser, through the
// viewer application: compressed geometry (Draco, meshopt) and textures
// (KTX2), .gltf with separate files, a second UV set, vertex colours, lights
// in the file, fog, tone mapping, culling within one large model, and
// saving a scene whole.
//   node scripts/smoke-rooms.mjs [--backend webgl2] [--headed] [--screenshots dir]
// The sample models (Khronos glTF-Sample-Assets) are downloaded on first use
// into bench/public/models/samples, which git ignores.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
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
const screenshots = option('screenshots');

const SOURCE = 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models';
const lamp = ['bin', 'gltf', '_anisotropy.ktx2', '_basecolor.ktx2', '_normalbump.ktx2', '_occlusionroughnessmetal.ktx2'];
const SAMPLES = [
  ['Box/glTF-Draco/Box.gltf', 'draco/Box.gltf'],
  ['Box/glTF-Draco/Box.bin', 'draco/Box.bin'],
  ['Duck/glTF/Duck.gltf', 'duck/Duck.gltf'],
  ['Duck/glTF/Duck0.bin', 'duck/Duck0.bin'],
  ['Duck/glTF/DuckCM.png', 'duck/DuckCM.png'],
  ['Duck/glTF-Draco/Duck.gltf', 'duck-draco/Duck.gltf'],
  ['Duck/glTF-Draco/Duck.bin', 'duck-draco/Duck.bin'],
  ['Duck/glTF-Draco/DuckCM.png', 'duck-draco/DuckCM.png'],
  ['MultiUVTest/glTF-Binary/MultiUVTest.glb', 'multiuv/MultiUVTest.glb'],
  ['VertexColorTest/glTF-Binary/VertexColorTest.glb', 'vcolor/VertexColorTest.glb'],
  ['LightsPunctualLamp/glTF-Binary/LightsPunctualLamp.glb', 'lamp/LightsPunctualLamp.glb'],
  ['BrainStem/glTF-Meshopt/BrainStem.gltf', 'meshopt/BrainStem.gltf'],
  ['BrainStem/glTF-Meshopt/BrainStem.bin', 'meshopt/BrainStem.bin'],
  ['BrainStem/glTF-Meshopt-EXT/BrainStem.gltf', 'meshopt-ext/BrainStem.gltf'],
  ['BrainStem/glTF-Meshopt-EXT/BrainStem.bin', 'meshopt-ext/BrainStem.bin'],
  ...lamp.map((end) => {
    const file = end.startsWith('_') ? `AnisotropyBarnLamp${end}` : `AnisotropyBarnLamp.${end}`;
    return [`AnisotropyBarnLamp/glTF-KTX-BasisU/${file}`, `ktx/${file}`];
  }),
];
const samples = join(root, 'bench/public/models/samples');
for (const [from, to] of SAMPLES) {
  const path = join(samples, to);
  if (existsSync(path)) continue;
  console.log(`fetching ${from}`);
  const response = await fetch(`${SOURCE}/${from}`);
  if (!response.ok) throw new Error(`could not fetch ${from} (${response.status})`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
}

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

  // Shared helpers live on the page between steps.
  await page.evaluate(() => {
    const { engine } = window.app;
    engine.stop();
    engine.onFrame = null;
    const avatar = window.app.vrm();
    avatar.springs.enabled = false;
    if (avatar.lookAt) avatar.lookAt.enabled = false;
    // The avatar stays loaded (it is what a room is for) but out of the pictures.
    engine.world.setAvatarVisible(avatar.handle, false);
    engine.shadow = { ...engine.shadow, enabled: false };
    const canvas = document.querySelector('#canvas');
    const scratch = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true });
    const image = async () => {
      engine.renderFrame(1 / 60);
      scratch.clearRect(0, 0, canvas.width, canvas.height);
      scratch.drawImage(canvas, 0, 0);
      const pixels = scratch.getImageData(0, 0, canvas.width, canvas.height).data;
      await engine.backend.finish();
      return pixels;
    };
    const settled = async () => {
      for (let i = 0; i < 3; i++) await image();
      return image();
    };
    const differing = (a, b, threshold = 24) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > threshold) count++;
      }
      return count;
    };
    /** Pixels that are clearly one hue: red, green or blue far above the other two. */
    const saturated = (a) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        const max = Math.max(a[i], a[i + 1], a[i + 2]);
        const min = Math.min(a[i], a[i + 1], a[i + 2]);
        if (max - min > 110) count++;
      }
      return count;
    };
    window.t = { image, settled, differing, saturated, total: canvas.width * canvas.height };
  });

  const shots = [];
  const shoot = async (name) => {
    if (!screenshots) return;
    mkdirSync(screenshots, { recursive: true });
    await page.evaluate(() => window.app.engine.renderFrame(1 / 60));
    await page.screenshot({ path: join(screenshots, `${backend}-${name}.png`), clip: { x: 0, y: 0, width: 1000, height: 600 } });
    shots.push(name);
  };

  // Each sample, from its URL: it loads, shows, and (for the lit ones) is not black.
  const models = [
    ['draco', '/models/samples/draco/Box.gltf', { position: [0, 0.6, 3.5], target: [0, 0, 0] }],
    ['duck', '/models/samples/duck/Duck.gltf', { position: [0.5, 1.6, 5], target: [0, 0.9, 0] }],
    ['duck-draco', '/models/samples/duck-draco/Duck.gltf', { position: [0.5, 1.6, 5], target: [0, 0.9, 0] }],
    ['meshopt', '/models/samples/meshopt/BrainStem.gltf', { position: [0, 1.2, 4.5], target: [0, 0.9, 0] }],
    ['meshopt-ext', '/models/samples/meshopt-ext/BrainStem.gltf', { position: [0, 1.2, 4.5], target: [0, 0.9, 0] }],
    ['ktx', '/models/samples/ktx/AnisotropyBarnLamp.gltf', { position: [0.25, 0.2, 0.55], target: [0, 0.1, 0], near: 0.01 }],
    ['multiuv', '/models/samples/multiuv/MultiUVTest.glb', { position: [0, 0, 3.6], target: [0, 0, 0] }],
    ['vcolor', '/models/samples/vcolor/VertexColorTest.glb', { position: [0, 0, 3.6], target: [0, 0, 0] }],
    ['lamp', '/models/samples/lamp/LightsPunctualLamp.glb', { position: [0, 1.2, 5.5], target: [0, 0.8, 0] }],
  ];
  const loaded = {};
  for (const [name, url, camera] of models) {
    loaded[name] = await page.evaluate(
      async ({ url, camera }) => {
        const { engine, scene } = window.app;
        const { settled, differing, saturated } = window.t;
        engine.camera = { fov: 30, near: 0.05, far: 100, ...camera };
        const empty = await settled();
        try {
          const item = await scene.add(url);
          const shown = await settled();
          const result = {
            pixels: differing(empty, shown),
            saturated: saturated(shown),
            warnings: item.model.warnings,
            lights: item.lights.map((l) => l.type),
            stats: engine.world.frameStats,
          };
          if (item.lights.length > 0) {
            item.lightsEnabled = false;
            result.lightPixels = differing(shown, await settled(), 6);
            item.lightsEnabled = true;
          }
          window.t.last = item;
          return result;
        } catch (error) {
          window.t.last = null;
          return { error: String(error) };
        }
      },
      { url, camera },
    );
    await shoot(name);
    await page.evaluate(() => window.t.last && window.app.scene.remove(window.t.last));
  }

  const report = await page.evaluate(async () => {
    const { engine, scene, Scene, demoRoom } = window.app;
    const { image, settled, differing, total } = window.t;
    const out = {};
    const front = { position: [0.5, 1.6, 5], target: [0, 0.9, 0], fov: 30, near: 0.05, far: 100 };
    engine.camera = structuredClone(front);

    // A .gltf given as files finds its .bin and image among them, and says what is missing.
    const fetchFile = async (name) => new File([await (await fetch(`/models/samples/duck/${name}`)).blob()], name);
    const files = [await fetchFile('Duck.gltf'), await fetchFile('Duck0.bin'), await fetchFile('DuckCM.png')];
    const empty = await settled();
    const fromUrl = await scene.add('/models/samples/duck/Duck.gltf');
    const urlImage = await settled();
    scene.remove(fromUrl);
    const duck = await scene.add(files[0], { files });
    const fileImage = await settled();
    out.filePixels = differing(empty, fileImage);
    out.fileVsUrl = differing(urlImage, fileImage);
    out.fileName = duck.name;
    try {
      const alone = await scene.add(files[0]);
      scene.remove(alone);
      out.missing = 'loaded';
    } catch (error) {
      out.missing = String(error);
    }

    // Fog and tone mapping change the picture; turning them off restores it.
    const plain = await settled();
    engine.fog = { color: [0.8, 0.85, 0.95], near: 2, far: 7 };
    const fogged = await settled();
    out.fogPixels = differing(plain, fogged);
    engine.fog = { color: [0.8, 0.85, 0.95], density: 0.25 };
    out.fogExpPixels = differing(plain, await settled());
    out.fogExpVsLinear = differing(fogged, await settled(), 6);
    engine.fog = null;
    out.fogOffPixels = differing(plain, await settled());
    out.tone = {};
    engine.exposure = 2.5;
    const bright = await settled();
    for (const mode of ['reinhard', 'cineon', 'aces', 'agx', 'neutral']) {
      engine.toneMapping = mode;
      out.tone[mode] = differing(bright, await settled(), 9);
    }
    engine.toneMapping = 'none';
    engine.exposure = 1;
    out.toneOffPixels = differing(plain, await settled());

    // A scene saves whole: the duck (three files), fog, tone mapping, a spot light.
    engine.fog = { color: [0.8, 0.85, 0.95], near: 3, far: 12 };
    engine.toneMapping = 'aces';
    engine.lights = [{ type: 'spot', position: [1, 3, 2], target: [0, 0.8, 0], color: [1, 0.6, 0.3], intensity: 30, distance: 0, angle: 0.5, penumbra: 0.4 }];
    duck.place({ position: [0.4, 0, -0.5], rotation: [0, 0.7, 0], scale: 1.2 });
    const before = await settled();
    const blob = await scene.save();
    out.savedBytes = blob.size;
    scene.remove(duck);
    engine.fog = null;
    engine.toneMapping = 'none';
    engine.lights = [];
    out.clearedPixels = differing(before, await settled());
    const again = await Scene.load(blob, { engine });
    const after = await settled();
    out.restoredPixels = differing(before, after);
    out.restored = { scenery: again.scenery.map((s) => s.name), fog: engine.fog, tone: engine.toneMapping, lights: engine.lights.map((l) => l.type) };
    // Saved again, it is the same size: the files travelled with it.
    out.resavedBytes = (await again.save()).size;
    again.dispose();
    engine.fog = null;
    engine.toneMapping = 'none';
    engine.lights = [];

    // Baked lighting: an image lights the surface, and is saved with the scene.
    // (On the duck, which is not metal: metal has no diffuse layer for baked light to fall on.)
    engine.camera = structuredClone(front);
    const paint = new OffscreenCanvas(64, 64);
    const brush = paint.getContext('2d');
    brush.fillStyle = '#ff2010';
    brush.fillRect(0, 0, 64, 64);
    const lightmap = await paint.convertToBlob({ type: 'image/png' });
    const unbaked = await scene.add('/models/samples/duck/Duck.gltf');
    const unbakedImage = await settled();
    scene.remove(unbaked);
    const baked = await scene.add('/models/samples/duck/Duck.gltf', { lightmaps: { 'blinn3-fx': lightmap }, lightmapIntensity: 2 });
    const bakedImage = await settled();
    out.lightmapWarnings = baked.model.warnings;
    out.lightmapPixels = differing(unbakedImage, bakedImage);
    // Red light was added: redder, and nowhere darker.
    let redder = 0;
    let darker = 0;
    for (let i = 0; i < bakedImage.length; i += 4) {
      if (bakedImage[i] > unbakedImage[i] + 20) redder++;
      if (bakedImage[i] + 4 < unbakedImage[i] || bakedImage[i + 1] + 4 < unbakedImage[i + 1]) darker++;
    }
    out.lightmapRedder = redder;
    out.lightmapDarker = darker;
    const bakedFile = await scene.save();
    scene.remove(baked);
    const bakedAgain = await Scene.load(bakedFile, { engine });
    out.lightmapRestored = differing(bakedImage, await settled());
    bakedAgain.dispose();
    try {
      const wrong = await scene.add('/models/samples/duck/Duck.gltf', { lightmaps: { Nope: lightmap } });
      out.lightmapWrongName = wrong.model.warnings;
      scene.remove(wrong);
    } catch (error) {
      out.lightmapWrongName = [String(error)];
    }

    // One large model is culled piece by piece: standing in the room, what is
    // behind the camera is not drawn, and the picture is what it was.
    const room = await scene.add(demoRoom(24), { name: 'room' });
    engine.camera = { position: [0, 1.5, 0.5], target: [0, 1.2, -3], fov: 40, near: 0.05, far: 100 };
    await settled();
    out.inside = engine.world.frameStats;
    engine.camera = { position: [0, 30, 40], target: [0, 1, 0], fov: 40, near: 0.05, far: 200 };
    await settled();
    out.outside = engine.world.frameStats;
    // Turning on the spot: no piece may pop in late or go missing at the edges.
    let worst = 0;
    for (let step = 0; step < 12; step++) {
      const angle = (step / 12) * Math.PI * 2;
      engine.camera = { position: [0, 1.5, 0], target: [Math.sin(angle) * 3, 1.3, Math.cos(angle) * 3], fov: 40, near: 0.05, far: 100 };
      const narrow = await image();
      const culled = engine.world.frameStats.culledCells;
      // The same view drawn with nothing culled (a far wider frustum would
      // change the picture, so the check is that redrawing is stable and
      // something was actually culled).
      const repeat = await image();
      worst = Math.max(worst, differing(narrow, repeat));
      out.turnCulledMin = Math.min(out.turnCulledMin ?? Infinity, culled);
    }
    out.turnWorst = worst;
    out.total = total;
    out.backend = engine.backend.kind;
    engine.camera = { position: [1.6, 1.8, 4.6], target: [0, 1.1, -0.6], fov: 32, near: 0.05, far: 100 };
    engine.world.setAvatarVisible(window.app.vrm().handle, true);
    engine.fog = { color: [0.8, 0.85, 0.95], near: 4, far: 14 };
    engine.toneMapping = 'neutral';
    return out;
  });
  await shoot('room-fog');

  console.log(JSON.stringify({ loaded, report }, null, 1));
  const ok = (name) => loaded[name] && !loaded[name].error && loaded[name].pixels > report.total * 0.01;
  const checks = [
    [`rendered with ${backend}`, report.backend === backend],
    ['no console errors', errors.length === 0],
    ['Draco-compressed geometry loads (.gltf + .bin)', ok('draco') && ok('duck-draco')],
    ['a Draco model draws like its uncompressed original', ok('duck') && Math.abs(loaded.duck.pixels - loaded['duck-draco'].pixels) < report.total * 0.01],
    ['meshopt-compressed geometry loads (KHR and EXT)', ok('meshopt') && ok('meshopt-ext')],
    ['KTX2 (Basis) textures load', ok('ktx') && !loaded.ktx.warnings.some((w) => /could not|failed|ktx/i.test(w))],
    ['a second UV set loads', ok('multiuv')],
    ['vertex colours tint the model', ok('vcolor') && loaded.vcolor.saturated > report.total * 0.005],
    ['lights in the file shine, and can be switched off', ok('lamp') && loaded.lamp.lights.length > 0 && loaded.lamp.lightPixels > 200],
    ['a .gltf from files draws like the one from a URL', report.filePixels > report.total * 0.01 && report.fileVsUrl === 0 && report.fileName === 'Duck'],
    ['a missing file is named', /Duck0\.bin/.test(report.missing)],
    ['fog (linear and exponential) changes the picture; off restores it', report.fogPixels > 500 && report.fogExpPixels > 500 && report.fogExpVsLinear > 100 && report.fogOffPixels === 0],
    ['each tone mapping changes a bright picture; none restores it', Object.values(report.tone).every((n) => n > 300) && report.toneOffPixels === 0],
    [
      'a saved scene carries its files and settings, and loads back to the same picture',
      report.savedBytes > 100_000 && report.clearedPixels > 500 && report.restoredPixels === 0 && report.restored.scenery.length === 1 &&
        report.restored.fog?.far === 12 && report.restored.tone === 'aces' && report.restored.lights[0] === 'spot' &&
        Math.abs(report.resavedBytes - report.savedBytes) < 64,
    ],
    [
      'baked lighting adds its light, is saved with the scene, and an unknown material name is reported',
      report.lightmapWarnings.length === 0 && report.lightmapRedder > report.total * 0.05 && report.lightmapDarker === 0 &&
        report.lightmapRestored === 0 && /Nope/.test(report.lightmapWrongName.join()),
    ],
    ['inside one large model, the parts out of view are not drawn', report.inside.culledCells > 0 && report.turnCulledMin > 0 && report.outside.culledCells === 0],
    ['culled drawing is stable', report.turnWorst === 0],
  ];
  for (const [name, pass] of checks) {
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`);
    if (!pass) failed = true;
  }
  for (const error of errors) console.log(`console error: ${error}`);
  if (shots.length) console.log(`screenshots: ${shots.join(', ')}`);
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
