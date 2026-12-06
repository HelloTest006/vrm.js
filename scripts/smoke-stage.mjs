// Smoke test for the OBS stage, in a real browser with OBS stood in for:
// the page gets a fake `window.obsstudio`, and a mock of OBS's WebSocket
// server relays messages. Checks the see-through background, the control
// panel driving the stage, files and settings surviving a restart, pausing
// when hidden, shots following OBS scenes, and the route through OBS.
//   node scripts/smoke-stage.mjs [--backend webgl2] [--headed] [--screenshots dir]
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { launchBrowser, watchErrors } from './lib/browser.mjs';
import { mockObsWebSocket } from './lib/mock-obs.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : null;
};
const backend = option('backend') ?? 'webgpu';
const screenshots = option('screenshots');

const server = await createServer({ root: join(root, 'examples'), logLevel: 'error', server: { port: 0 } });
await server.listen();
const { port } = server.httpServer.address();
const base = `http://localhost:${port}/stage/`;
const obsServer = await mockObsWebSocket({ password: 'secret' });
const { browser } = await launchBrowser({ headed: args.includes('--headed') });
let failed = false;
const checks = [];
const check = (name, ok, detail) => checks.push([name, Boolean(ok), detail]);

/** What OBS gives a browser source. */
const fakeObs = () => {
  window.obsstudio = {
    pluginVersion: '2.24.0',
    getCurrentScene: (callback) => callback({ name: 'Main', width: 1920, height: 1080 }),
    getStatus: (callback) => callback({ streaming: false, recording: false }),
  };
};
const obsEvent = (page, name, detail) => page.evaluate(([n, d]) => window.dispatchEvent(new CustomEvent(n, { detail: d })), [name, detail]);
const stageReady = (page, model = true) =>
  page.waitForFunction((m) => window.stage && (!m || window.stage.vrm) && !window.stage.status().busy, model, { timeout: 120_000 });
/** Alpha of the drawn canvas: at a corner, and over the avatar. */
const alpha = (page) =>
  page.evaluate(async () => {
    const { engine } = window.stage;
    const canvas = document.querySelector('#canvas');
    const scratch = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true });
    engine.renderFrame(0);
    scratch.drawImage(canvas, 0, 0);
    const pixels = scratch.getImageData(0, 0, canvas.width, canvas.height).data;
    await engine.backend.finish();
    let clear = 0;
    let solid = 0;
    let partial = 0;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] === 0) clear++;
      else if (pixels[i] === 255) solid++;
      else partial++;
    }
    const total = pixels.length / 4;
    return { corner: pixels[3], clear: clear / total, solid: solid / total, partial: partial / total };
  });

try {
  // --- One browser: the panel and the stage talk directly ---------------------
  const context = await browser.newContext({ viewport: { width: 960, height: 540 }, deviceScaleFactor: 1 });
  let stage = await context.newPage();
  const errors = watchErrors(stage);
  await stage.addInitScript(fakeObs);
  await stage.goto(`${base}?backend=${backend}&model=/models/VRM1_Constraint_Twist_Sample.vrm`);
  await stageReady(stage);
  check(`rendered with ${backend}`, (await stage.evaluate(() => window.stage.engine.backend.kind)) === backend);
  check('the stage knows it is in OBS, and the scene', await stage.evaluate(() => window.stage.obs.available && window.stage.obs.scene === 'Main'));

  const seeThrough = await alpha(stage);
  // The avatar is solid; only its anti-aliased edge is partly see-through.
  check('see-through around a solid avatar', seeThrough.corner === 0 && seeThrough.clear > 0.5 && seeThrough.solid > 0.03 && seeThrough.partial < seeThrough.solid * 0.25, JSON.stringify(seeThrough));
  if (screenshots) {
    mkdirSync(screenshots, { recursive: true });
    await stage.screenshot({ path: join(screenshots, `${backend}-stage.png`), omitBackground: true });
  }

  const control = await context.newPage();
  const controlErrors = watchErrors(control);
  await control.goto(`${base}control.html`);
  await control.waitForFunction(() => document.querySelector('#connection').textContent.includes('Stage connected'), null, { timeout: 30_000 });
  const panel = await control.evaluate(() => ({
    connection: document.querySelector('#connection').textContent,
    sliders: document.querySelectorAll('#expressions input').length,
    bust: document.querySelector('[data-framing="bust"]').classList.contains('on'),
  }));
  check('the panel finds the stage and lists its expressions', /OBS scene: Main/.test(panel.connection) && panel.sliders > 5 && panel.bust, panel.connection);

  // A shot: the camera glides there.
  const before = await stage.evaluate(() => window.stage.engine.camera.position[2]);
  await control.click('[data-framing="full"]');
  await stage.waitForFunction(() => window.stage.state.framing === 'full');
  // (The stage's tab is behind the panel's here, where browsers slow drawing down; OBS never does.)
  await stage.bringToFront();
  await stage.waitForFunction((z) => window.stage.engine.camera.position[2] > z + 1, before, { timeout: 15_000 }).catch(() => {});
  await control.bringToFront();
  const after = await stage.evaluate(() => window.stage.engine.camera.position[2]);
  check('choosing a shot moves the camera', after > before + 1, `${before.toFixed(2)} -> ${after.toFixed(2)}`);

  // An expression slider.
  await control.evaluate(() => {
    const slider = document.querySelector('#expressions input[data-expression="happy"]');
    slider.value = '0.8';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await stage.waitForFunction(() => Math.abs(window.stage.vrm.expressions.get('happy') - 0.8) < 0.01, null, { timeout: 5000 }).catch(() => {});
  check('an expression slider reaches the avatar', await stage.evaluate(() => Math.abs(window.stage.vrm.expressions.get('happy') - 0.8) < 0.01));

  // Orders and state of one's own, the way a custom stage would use them.
  await stage.evaluate(() => {
    window.got = {};
    window.stage.on('wave', (data) => (window.got.wave = data));
    window.stage.onChange = (state, changed) => (window.got.changed = changed, window.got.custom = state.custom);
    let frames = 0;
    window.stage.onFrame = () => (window.got.frames = ++frames);
  });
  await control.evaluate(() => {
    window.control.send('wave', { hand: 'left' });
    window.control.set({ custom: { outfit: 'red' } });
  });
  await stage.waitForFunction(() => window.got.wave && window.got.custom?.outfit === 'red' && window.got.frames > 0, null, { timeout: 15_000 }).catch(() => {});
  const got = await stage.evaluate(() => window.got);
  check('custom orders, custom state and a frame callback reach your code', got.wave?.hand === 'left' && got.custom?.outfit === 'red' && got.changed?.includes('custom') && got.frames > 0, JSON.stringify(got));

  // Shots follow OBS scenes.
  await control.click('#pair');
  await stage.waitForFunction(() => window.stage.state.obsScenes.Main === 'full');
  await control.click('[data-framing="face"]');
  await stage.waitForFunction(() => window.stage.state.framing === 'face');
  await obsEvent(stage, 'obsSceneChanged', { name: 'Game', width: 1920, height: 1080 });
  const onGame = await stage.evaluate(() => window.stage.state.framing);
  await obsEvent(stage, 'obsSceneChanged', { name: 'Main', width: 1920, height: 1080 });
  await stage.waitForFunction(() => window.stage.state.framing === 'full', null, { timeout: 5000 }).catch(() => {});
  check('a shot tied to an OBS scene comes back with it', onGame === 'face' && (await stage.evaluate(() => window.stage.state.framing)) === 'full');

  // Hidden in OBS: drawing stops; shown: it carries on.
  await obsEvent(stage, 'obsSourceVisibleChanged', { visible: false });
  const hidden = await stage.evaluate(() => window.stage.engine.running);
  await obsEvent(stage, 'obsSourceVisibleChanged', { visible: true });
  check('drawing pauses while OBS hides the source', hidden === false && (await stage.evaluate(() => window.stage.engine.running)) === true);

  // A colour backdrop is solid.
  await control.selectOption('[data-state="backdrop"]', 'color');
  await stage.waitForFunction(() => window.stage.state.backdrop === 'color');
  const solid = await alpha(stage);
  check('a colour backdrop fills the picture', solid.corner === 255 && solid.clear === 0, JSON.stringify(solid));
  await control.selectOption('[data-state="backdrop"]', 'transparent');
  await stage.waitForFunction(() => window.stage.state.backdrop === 'transparent');

  // A file from the panel: loaded, and still there after the stage restarts.
  await control.setInputFiles('#pickModel', join(root, 'bench/public/models/AliciaSolid_vrm-0.51.vrm'));
  await stage.waitForFunction(() => window.stage.state.model === 'file:model' && window.stage.vrm?.metaVersion === '0' && !window.stage.status().busy, null, { timeout: 120_000 });
  check('a file chosen in the panel loads on the stage', true);
  await stage.close();
  stage = await context.newPage();
  const errorsAfter = watchErrors(stage);
  await stage.addInitScript(fakeObs);
  await stage.goto(`${base}?backend=${backend}`);
  await stageReady(stage);
  const restored = await stage.evaluate(() => ({
    version: window.stage.vrm?.metaVersion,
    framing: window.stage.state.framing,
    happy: window.stage.state.expressions.happy,
    pairs: window.stage.state.obsScenes,
  }));
  check('after a restart the stage is as it was (file, shot, expressions, scene pairs)', restored.version === '0' && restored.framing === 'full' && restored.happy === 0.8 && restored.pairs.Main === 'full', JSON.stringify(restored));
  await control.waitForFunction(() => document.querySelector('#modelName').textContent.length > 4, null, { timeout: 10_000 }).catch(() => {});
  check('no console errors', errors.length + errorsAfter.length + controlErrors.length === 0, [...errors, ...errorsAfter, ...controlErrors].join(' | '));
  await context.close();

  // --- Two browsers: the panel reaches the stage through OBS ---------------------
  const line = `ws=${obsServer.port}&password=secret&channel=far`;
  const inObs = await browser.newContext({ viewport: { width: 960, height: 540 }, deviceScaleFactor: 1 });
  const outside = await browser.newContext({ viewport: { width: 420, height: 800 } });
  const farStage = await inObs.newPage();
  const farErrors = watchErrors(farStage);
  await farStage.addInitScript(fakeObs);
  await farStage.goto(`${base}?backend=${backend}&${line}&model=/models/VRM1_Constraint_Twist_Sample.vrm`);
  await stageReady(farStage);
  const farControl = await outside.newPage();
  const farControlErrors = watchErrors(farControl);
  await farControl.goto(`${base}control.html?${line}`);
  await farControl.waitForFunction(() => document.querySelector('#connection').textContent.includes('Stage connected'), null, { timeout: 30_000 }).catch(() => {});
  check('through OBS: the panel in another browser finds the stage', (await farControl.textContent('#connection')).includes('Stage connected') && obsServer.clients.size === 2);
  await farControl.click('[data-framing="face"]');
  await farStage.waitForFunction(() => window.stage.state.framing === 'face', null, { timeout: 5000 }).catch(() => {});
  check('through OBS: a shot chosen in the panel reaches the stage', (await farStage.evaluate(() => window.stage.state.framing)) === 'face');
  check('through OBS: OBS itself can be asked things', (await farStage.evaluate(async () => (await window.stage.remote.obs('GetVersion')).obsVersion)) === 'mock');
  await farControl.setInputFiles('#pickModel', join(root, 'bench/public/models/AliciaSolid_vrm-0.51.vrm'));
  check('through OBS: a file is refused with an explanation', /cannot carry files/.test(await farControl.textContent('#message')));
  if (screenshots) await farControl.screenshot({ path: join(screenshots, `${backend}-control.png`), fullPage: true });

  // A wrong password is reported, not fatal.
  const wrong = await outside.newPage();
  await wrong.goto(`${base}control.html?ws=${obsServer.port}&password=nope&channel=far`);
  await wrong.waitForTimeout(1500);
  check('a wrong OBS password leaves the panel running, unconnected', (await wrong.textContent('#connection')).includes('Looking for the stage'));
  check('through OBS: no console errors', farErrors.length + farControlErrors.length === 0, [...farErrors, ...farControlErrors].join(' | '));

  for (const [name, ok, detail] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${detail}` : ''}`);
    if (!ok) failed = true;
  }
} finally {
  await browser.close();
  await server.close();
  await obsServer.close();
}
process.exit(failed ? 1 : 0);
