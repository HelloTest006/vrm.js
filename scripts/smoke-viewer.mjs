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
// --backend webgl2 forces the WebGL2 renderer (default: WebGPU).
// --fallback missing|no-adapter instead leaves the choice to the engine in a
// browser without WebGPU (no navigator.gpu, or no adapter): it must pick WebGL2.
const fallback = option('fallback');
const backend = fallback ? 'webgl2' : (option('backend') ?? 'webgpu');

const server = await createServer({ root: join(root, 'examples'), logLevel: 'error', server: { port: 0 } });
await server.listen();
const { port } = server.httpServer.address();

const { browser, channel } = await launchBrowser({ headed });
let failed = false;
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  const errors = watchErrors(page);
  if (fallback === 'missing') {
    await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined }));
  } else if (fallback === 'no-adapter') {
    await page.addInitScript(() => {
      if (navigator.gpu) navigator.gpu.requestAdapter = async () => null;
    });
  } else if (fallback) {
    throw new Error(`unknown --fallback ${fallback}`);
  }
  const choice = fallback ? '' : `&backend=${backend}`;
  await page.goto(`http://localhost:${port}/viewer/?paused${choice}&model=${encodeURIComponent(model)}`);
  await page.waitForFunction(() => window.vrm || window.viewerError, null, { timeout: 60_000 });

  const report = await page.evaluate(async (model) => {
    if (window.viewerError) return { error: window.viewerError };
    const engine = window.engine;
    const canvas = engine.canvas;

    // First frame uploads everything; let the GPU finish before timing.
    engine.renderFrame(0);
    await engine.backend.finish();

    // CPU time of renderFrame: core frame + command execution + submit.
    const samples = [];
    for (let i = 0; i < 300; i++) {
      const t0 = performance.now();
      engine.renderFrame(1 / 60);
      samples.push(performance.now() - t0);
      if (i % 30 === 29) await engine.backend.finish();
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
    const animationTime = action?.time ?? null;
    const animationWeight = action?.weight ?? null;
    const view = document.querySelector('#view');
    view.value = 'firstPerson';
    view.dispatchEvent(new Event('change'));
    engine.renderFrame(0);
    const firstPersonView = vrm.view;
    view.value = 'all';
    view.dispatchEvent(new Event('change'));
    // M6: shadows are on by default and the core drew a shadow map.
    engine.renderFrame(0);
    const shadowMap = engine.world.shadowMatrix() !== null;

    // Primitive merging changes draw calls, not pixels: the same frame with
    // merging off. Blended runs keep their order, so any difference would
    // come from depth ties between coplanar opaque triangles.
    const grab = async () => {
      // The canvas is copied in the same task as the frame: a WebGPU canvas
      // gives its picture up once the browser has presented it.
      engine.renderFrame(0);
      const c = new OffscreenCanvas(canvas.width, canvas.height);
      const g = c.getContext('2d');
      g.drawImage(canvas, 0, 0);
      await engine.backend.finish();
      return { pixels: g.getImageData(0, 0, c.width, c.height).data, words: engine.world.commandWords };
    };
    const countDraws = () => {
      const words = new Uint32Array(engine.core.memory.buffer, engine.world.commandPtr, engine.world.commandWords);
      let n = 0;
      for (let i = 0; i < words.length; i += words[i] >>> 16) if ((words[i] & 0xffff) === 16) n++;  // DrawIndexed
      return n;
    };
    const merged = await grab();
    const mergedDraws = countDraws();
    engine.merging = false;
    const unmerged = await grab();
    const unmergedDraws = countDraws();
    engine.merging = true;
    let mergeDiffPixels = 0;
    for (let i = 0; i < merged.pixels.length; i += 4) {
      let d = 0;
      for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(merged.pixels[i + c] - unmerged.pixels[i + c]));
      if (d > 2) mergeDiffPixels++;
    }

    // A second copy of the model shares the first one's textures: its
    // upload creates none. Disposing it leaves the first one intact.
    const textureCreations = () => {
      const words = new Uint32Array(engine.core.memory.buffer, engine.world.commandPtr, engine.world.commandWords);
      let n = 0;
      for (let i = 0; i < words.length; i += words[i] >>> 16) if ((words[i] & 0xffff) === 8) n++;
      return n;
    };
    const copy2 = await vrm.constructor.load(model, { engine });
    copy2.setPosition(1, 0, 0);
    engine.renderFrame(0);
    const secondCopyTextures = textureCreations();
    copy2.dispose();
    engine.renderFrame(0);
    await engine.backend.finish();

    // Lights: a lamp (point light) instead of the sun, then moved down;
    // back to the sun, the image is what it was.
    const set = (id, value) => {
      const el = document.querySelector(id);
      if (el.type === 'checkbox') el.checked = value;
      else el.value = value;
      el.dispatchEvent(new Event('input'));
      el.dispatchEvent(new Event('change'));
    };
    const image = async () => (await grab()).pixels;
    // Pixels that differ, and the centre of where they are.
    const compare = (a, b) => {
      let count = 0, sumX = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) <= 8) continue;
        count++;
        sumX += (i / 4) % canvas.width;
      }
      return { count, x: count ? sumX / count : 0 };
    };
    const sun = await image();
    set('#lightType', 'point');
    const lamp = await image();
    set('#lightHeight', 20);
    const lowLamp = await image();
    set('#fill', true);
    set('#sky', 60);
    const filled = await image();
    set('#fill', false);
    set('#sky', 0);
    set('#lightHeight', 290);
    set('#lightType', 'directional');
    const lights = {
      lamp: compare(sun, lamp).count,
      moved: compare(lamp, lowLamp).count,
      filled: compare(lowLamp, filled).count,
      restored: compare(sun, await image()).count,
    };

    // Environment lighting: the gradient, then a panorama image (left half
    // red, right half blue), then off again.
    set('#environment', 100);
    const gradient = await image();
    const panorama = new OffscreenCanvas(256, 128);
    const paint = panorama.getContext('2d');
    paint.fillStyle = '#ff2000';
    paint.fillRect(0, 0, 128, 128);
    paint.fillStyle = '#0040ff';
    paint.fillRect(128, 0, 128, 128);
    await window.engine.setEnvironmentMap(await panorama.convertToBlob());
    const mapped = await image();
    await window.engine.setEnvironmentMap(null);
    const gradientAgain = await image();
    set('#environment', 0);
    const environment = {
      gradient: compare(sun, gradient).count,
      mapped: compare(gradient, mapped).count,
      unmapped: compare(gradient, gradientAgain).count,
      restored: compare(sun, await image()).count,
    };

    // Accessories: the party hat goes on the head and moves with the avatar.
    set('#hat', true);
    const hatDeadline = performance.now() + 10_000;
    while (!window.accessories?.length && performance.now() < hatDeadline) await new Promise((r) => setTimeout(r, 50));
    const hat = window.accessories?.[0];
    const withHat = await image();
    vrm.setPosition(0.3, 0, 0);
    const movedWithHat = await image();
    const attachedTo = hat?.attachedTo === vrm && vrm.attachments.length === 1;
    set('#hat', false);
    const movedWithout = await image();
    vrm.setPosition(0, 0, 0);
    const hatAtRest = compare(sun, withHat);
    const hatMoved = compare(movedWithout, movedWithHat);
    const accessory = {
      attachedTo,
      pixels: hatAtRest.count,
      movedPixels: hatMoved.count,
      shift: hatMoved.x - hatAtRest.x,
      removed: window.accessories.length === 0 && vrm.attachments.length === 0 && compare(sun, await image()).count,
    };

    // Enhanced physics with gusty wind, at uneven frame rates: springs stay finite and move.
    set('#physics', true);
    set('#wind', true);
    const physicsOn = vrm.springs.physics.frameRateIndependent && vrm.springs.physics.boneCollision;
    const restTransforms = vrm.nodeTransforms.slice();
    for (let i = 0; i < 180; i++) engine.renderFrame(i % 3 === 0 ? 1 / 30 : 1 / 144);
    let finite = true, swing = 0;
    vrm.nodeTransforms.forEach((v, i) => {
      if (!Number.isFinite(v)) finite = false;
      swing = Math.max(swing, Math.abs(v - restTransforms[i]));
    });
    set('#physics', false);
    set('#wind', false);
    const physics = { on: physicsOn, finite, swing, joints: vrm.springs.jointCount };
    return {
      width: canvas.width,
      height: canvas.height,
      covered,
      lookAtFollowsCamera: vrm.lookAt ? vrm.lookAt.target !== null : null,
      animationTime,
      animationWeight,
      firstPersonView,
      shadowMap,
      mergedDraws,
      unmergedDraws,
      mergeDiffPixels,
      secondCopyTextures,
      lights,
      environment,
      accessory,
      physics,
      frameMedianMs: samples[150],
      frameP95Ms: samples[284],
      commandWords: engine.world.commandWords,
      warnings: window.vrm.warnings,
      meta: window.vrm.meta?.name,
      backend: engine.backend.kind,
    };
  }, model);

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
    [`rendered with ${backend}`, report.backend === backend],
    ['no console errors', errors.length === 0],
    ['model covers 3-60% of the view', report.covered > total * 0.03 && report.covered < total * 0.6],
    ['look-at follows the camera', report.lookAtFollowsCamera !== false],
    ['animation plays and has faded in', report.animationTime > 0.9 && report.animationWeight === 1],
    ['first-person view switch', report.firstPersonView === 'firstPerson'],
    ['shadow map rendered', report.shadowMap === true],
    [
      'merging: fewer or equal draws, same image',
      report.mergedDraws <= report.unmergedDraws && report.mergeDiffPixels <= total * 0.0005,
    ],
    ['a second copy reuses the textures', report.secondCopyTextures === 0],
    [
      'lights: a lamp, moving it and fill + sky light each change the image; the sun restores it',
      report.lights?.lamp > total * 0.005 && report.lights?.moved > total * 0.005 && report.lights?.filled > total * 0.005 && report.lights?.restored === 0,
    ],
    [
      'environment: the gradient and a panorama map each change the image; clearing them restores it',
      report.environment?.gradient > total * 0.005 && report.environment?.mapped > total * 0.005 &&
        report.environment?.unmapped === 0 && report.environment?.restored === 0,
    ],
    [
      'accessory: the hat attaches to the head, moves with the avatar and comes off',
      report.accessory?.attachedTo && report.accessory.pixels > 200 && report.accessory.movedPixels > 200 &&
        report.accessory.shift > 20 && report.accessory.removed === 0,
    ],
    [
      'enhanced physics with gusty wind stays finite and moves the springs',
      report.physics?.on && report.physics.finite && (report.physics.joints === 0 || report.physics.swing > 0.01),
    ],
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
