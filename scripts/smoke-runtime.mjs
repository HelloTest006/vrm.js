// Smoke test for the runtime queries, in a real browser, through the viewer
// application: world-space bones and projection, bounds and camera framing,
// hit regions, IK, pixel readback and the render scale, on a real avatar.
//   node scripts/smoke-runtime.mjs [--backend webgl2] [--headed] [--model /models/x.vrm]
import { execFileSync } from 'node:child_process';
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

// Panels with clearcoat and specular textures, and the same without the textures.
const generator = join(root, 'scripts', 'gen-material-test.mjs');
execFileSync(process.execPath, [generator, join(root, 'bench/public/models/samples/coat/coat.glb')], { stdio: 'ignore' });
execFileSync(process.execPath, [generator, join(root, 'bench/public/models/samples/coat/flat.glb'), '--flat'], { stdio: 'ignore' });
// Two metal spheres, polished and rough, for reflections.
execFileSync(process.execPath, [join(root, 'scripts', 'gen-sphere-test.mjs'), join(root, 'bench/public/models/samples/coat/spheres.glb')], { stdio: 'ignore' });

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
    if (vrm.lookAt) vrm.lookAt.target = null;
    engine.background = [0, 0, 0, 0];
    const canvas = engine.canvas;
    const frame = async () => {
      engine.renderFrame(1 / 60);
      await engine.backend.finish();
    };
    const out = {};
    for (let i = 0; i < 3; i++) await frame();

    // Bounds and framing.
    const bounds = vrm.bounds;
    out.bounds = bounds;
    engine.frameBounds(bounds);
    await frame();
    out.camera = engine.camera;
    const corners = [];
    for (const x of [bounds.min[0], bounds.max[0]]) for (const y of [bounds.min[1], bounds.max[1]]) for (const z of [bounds.min[2], bounds.max[2]]) corners.push(engine.project([x, y, z]));
    out.cornersVisible = corners.every((c) => c.visible);
    out.cornerSpan = Math.max(...corners.map((c) => c.y)) - Math.min(...corners.map((c) => c.y));
    out.clientHeight = canvas.clientHeight;

    // World-space bones, projection and its inverse.
    const head = vrm.getBoneWorldPosition('head');
    const hips = vrm.getBoneWorldPosition('hips');
    const leftHand = vrm.getBoneWorldPosition('leftHand');
    const rightFoot = vrm.getBoneWorldPosition('rightFoot');
    out.head = head;
    out.hips = hips;
    out.leftHand = leftHand;
    const screen = engine.project(head);
    out.headScreen = screen;
    const back = engine.unproject(screen.x, screen.y, screen.depth);
    out.roundTrip = Math.hypot(back[0] - head[0], back[1] - head[1], back[2] - head[2]);
    const matrix = vrm.getBoneWorldMatrix('head');
    out.matrixMatches = Math.hypot(matrix[12] - head[0], matrix[13] - head[1], matrix[14] - head[2]);

    // Pixel readback: opaque on the body, clear in a corner.
    const hipsScreen = engine.project(hips);
    out.alphaBody = await engine.alphaAt(hipsScreen.x, hipsScreen.y);
    out.alphaCorner = await engine.alphaAt(3, 3);
    const ratio = canvas.width / canvas.clientWidth;
    const block = await engine.readPixels(Math.round(hipsScreen.x * ratio) - 2, Math.round(hipsScreen.y * ratio) - 2, 4, 4);
    out.blockLength = block.length;
    out.blockOpaque = block[3] === 255 && block[63] === 255;
    // Against what the browser itself reads from the canvas.
    const scratch = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true });
    engine.renderFrame(0);
    scratch.drawImage(canvas, 0, 0);
    const mine = await engine.readPixels(0, 0, canvas.width, canvas.height);
    const theirs = scratch.getImageData(0, 0, canvas.width, canvas.height).data;
    let worst = 0;
    let opaque = 0;
    for (let i = 0; i < mine.length; i += 4) {
      if (mine[i + 3] !== 255) continue; // the 2D canvas un-multiplies see-through pixels
      opaque++;
      worst = Math.max(worst, Math.abs(mine[i] - theirs[i]), Math.abs(mine[i + 1] - theirs[i + 1]), Math.abs(mine[i + 2] - theirs[i + 2]), Math.abs(mine[i + 3] - theirs[i + 3]));
    }
    out.readbackWorst = worst;
    out.readbackOpaque = opaque;
    const outside = await engine.readPixels(-2, -2, 4, 4);
    out.outsideZero = outside.slice(0, 4).every((v) => v === 0);

    // Hit regions.
    const at = (point) => {
      const s = engine.project(point);
      return vrm.hitTest(s.x, s.y);
    };
    const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
    out.hitHead = at([head[0], head[1] + 0.08, head[2]])?.region;
    out.hitHand = at(leftHand)?.region;
    out.hitFoot = at(rightFoot)?.region;
    out.hitArm = at(mid(vrm.getBoneWorldPosition('rightUpperArm'), vrm.getBoneWorldPosition('rightLowerArm')))?.region;
    out.hitLeg = at(mid(vrm.getBoneWorldPosition('leftUpperLeg'), vrm.getBoneWorldPosition('leftLowerLeg')))?.region;
    out.hitBody = at(mid(hips, vrm.getBoneWorldPosition('spine')))?.region;
    out.hitNothing = vrm.hitTest(2, 2);

    // IK: the hand goes to a point in front of the chest and comes back.
    const target = [hips[0] + 0.1, hips[1] + 0.35, hips[2] + 0.25];
    vrm.ik.leftHand.target = target;
    await frame();
    const reached = vrm.getBoneWorldPosition('leftHand');
    out.ikError = Math.hypot(reached[0] - target[0], reached[1] - target[1], reached[2] - target[2]);
    vrm.ik.leftHand.weight = 0.5;
    await frame();
    const half = vrm.getBoneWorldPosition('leftHand');
    out.ikHalf = Math.hypot(half[0] - (target[0] + leftHand[0]) / 2, half[1] - (target[1] + leftHand[1]) / 2, half[2] - (target[2] + leftHand[2]) / 2);
    vrm.ik.clear();
    await frame();
    const after = vrm.getBoneWorldPosition('leftHand');
    out.ikRestored = Math.hypot(after[0] - leftHand[0], after[1] - leftHand[1], after[2] - leftHand[2]);
    // A floor above the ground the avatar stands on lifts the feet with it.
    vrm.ik.floor = 0.1;
    await frame();
    out.floorLift = vrm.getBoneWorldPosition('rightFoot')[1] - rightFoot[1];
    vrm.ik.clear();
    await frame();

    // Render scale.
    const full = [canvas.width, canvas.height];
    engine.renderScale = 0.5;
    await frame();
    out.scaled = [canvas.width / full[0], canvas.height / full[1]];
    out.alphaScaled = await engine.alphaAt(hipsScreen.x, hipsScreen.y);
    engine.renderScale = 1;
    await frame();
    out.restored = canvas.width === full[0] && canvas.height === full[1];

    const W = canvas.width;
    const H = canvas.height;
    const grab = async () => {
      engine.renderFrame(0);
      return await engine.readPixels(0, 0, W, H);
    };
    const pixel = async (x, y) => Array.from(await engine.readPixels(Math.round(x * W), Math.round(y * H)));

    // Background image: four colours, with each fit.
    {
      const c = new OffscreenCanvas(200, 100);
      const g = c.getContext('2d');
      [['#ff0000', 0, 0], ['#00ff00', 100, 0], ['#0000ff', 0, 50], ['#ffff00', 100, 50]].forEach(([colour, x, y]) => {
        g.fillStyle = colour;
        g.fillRect(x, y, 100, 50);
      });
      const blob = await c.convertToBlob();
      out.backdrop = {};
      for (const fit of ['cover', 'contain', 'fill']) {
        await engine.setBackgroundImage(blob, { fit });
        engine.renderFrame(0);
        out.backdrop[fit] = [await pixel(0.02, 0.02), await pixel(0.98, 0.02), await pixel(0.02, 0.98), await pixel(0.98, 0.98), await pixel(0.02, 0.45)];
      }
      await engine.setBackgroundImage(null);
      engine.renderFrame(0);
      out.backdrop.none = await pixel(0.02, 0.02);
    }

    // Post-processing.
    {
      const diff = (a, b) => {
        let count = 0;
        for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 2) count++;
        return count;
      };
      const base = await grab();
      const post = {};
      engine.postProcessing = { brightness: 1.0000001 }; // on, and neutral
      post.neutral = diff(base, await grab());
      engine.postProcessing = { saturation: 0 };
      const grey = await grab();
      post.chroma = 0;
      for (let i = 0; i < grey.length; i += 4) post.chroma = Math.max(post.chroma, Math.abs(grey[i] - grey[i + 1]), Math.abs(grey[i + 1] - grey[i + 2]));
      engine.postProcessing = { bloom: { strength: 1, threshold: 0.5 } };
      // One frame only after turning it on: the first frame must already be whole.
      engine.renderFrame(0);
      const first = await engine.readPixels(0, 0, W, H);
      const glow = await grab();
      post.firstFrame = diff(first, glow);
      post.halo = 0;
      post.lost = 0;
      for (let i = 3; i < glow.length; i += 4) {
        if (base[i] === 0 && glow[i] > 0) post.halo++;
        if (base[i] === 255 && glow[i] < 255) post.lost++;
      }
      engine.postProcessing = null;
      engine.background = [1, 1, 1, 1];
      const plain = await grab();
      engine.postProcessing = { vignette: { amount: 1, radius: 0.2 } };
      const dark = await grab();
      const middle = ((H >> 1) * W + (W >> 1)) * 4;
      // The corner, and how much the very middle changed.
      post.vignette = [dark[(3 * W + 3) * 4], Math.abs(dark[middle] - plain[middle]) + Math.abs(dark[middle + 1] - plain[middle + 1])];
      engine.background = [0, 0, 0, 0];
      engine.postProcessing = null;
      post.off = diff(base, await grab());
      out.post = post;
    }

    // An HDR sky with a small, very bright sun.
    {
      const w = 256, h = 128;
      const head = new TextEncoder().encode(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${h} +X ${w}\n`);
      const bytes = new Uint8Array(head.length + w * h * 4);
      bytes.set(head);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const up = y < h / 2;
          const sun = Math.hypot(x - 200, y - 30) < 3;
          const c = sun ? [6000, 5400, 4500] : up ? [0.4, 0.6, 1.0] : [0.2, 0.17, 0.13];
          const e = Math.ceil(Math.log2(Math.max(...c)));
          const o = head.length + (y * w + x) * 4;
          for (let k = 0; k < 3; k++) bytes[o + k] = Math.min(255, (c[k] * 256) / 2 ** e);
          bytes[o + 3] = e + 128;
        }
      }
      const before = engine.environment;
      const tone = engine.toneMapping;
      const centre = engine.project(hips);
      const body = async () => {
        engine.renderFrame(0);
        return (await engine.readPixels(Math.round(centre.x * ratio), Math.round(centre.y * ratio)))[1];
      };
      const hdr = {};
      hdr.unlit = await body();
      await engine.setEnvironmentMap(new Blob([bytes]));
      engine.toneMapping = 'aces';
      engine.environment = { ...before, intensity: 1, background: true };
      hdr.lit = await body();
      hdr.sky = await pixel(0.02, 0.02);
      await engine.setEnvironmentMap(null);
      engine.environment = before;
      engine.toneMapping = tone;
      hdr.after = await body();
      out.hdr = hdr;
    }

    // Idle motion: the head turns to a target, the avatar blinks, and all of it lets go.
    {
      const column = (m) => [m[8], m[9], m[10]];
      const angle = (a, b) => (Math.acos(Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])) * 180) / Math.PI;
      const run = (n) => {
        for (let i = 0; i < n; i++) engine.renderFrame(1 / 60);
      };
      run(2);
      const rest = column(vrm.getBoneWorldMatrix('head'));
      const idle = {};
      vrm.idle.lookTarget = [head[0] + 2, head[1], head[2] + 1];
      run(180);
      const turned = column(vrm.getBoneWorldMatrix('head'));
      idle.yaw = angle(rest, turned);
      idle.toLeft = turned[0] - rest[0];
      vrm.idle.lookTarget = null;
      vrm.idle.enable();
      idle.blinks = 0;
      let was = 0;
      for (let i = 0; i < 1200; i++) {
        engine.renderFrame(1 / 60);
        const value = vrm.motion.find('idle')?.getExpression('blink') ?? 0;
        if (value > 0.5 && was <= 0.5) idle.blinks++;
        was = value;
      }
      idle.layer = vrm.motion.layers.some((l) => l.name === 'idle');
      vrm.idle.enable(false);
      run(240);
      idle.layerAfter = vrm.motion.layers.some((l) => l.name === 'idle');
      idle.back = angle(rest, column(vrm.getBoneWorldMatrix('head')));
      idle.hasBlink = vrm.expressions.names.includes('blink');
      out.idle = idle;
    }

    // Cloth links: tying and untying leaves the simulation sound.
    {
      const pairs = vrm.springs.linkCloth({ hair: true });
      for (let i = 0; i < 30; i++) engine.renderFrame(1 / 60);
      const b = vrm.bounds;
      out.cloth = { pairs: pairs.length, links: vrm.springs.links.length, finite: b.min.concat(b.max).every(Number.isFinite) };
      vrm.springs.clearLinks();
      out.cloth.cleared = vrm.springs.links.length;
    }

    // Clearcoat and specular textures, on two panels, against the same panels without the textures.
    {
      vrm.setPosition(0, 0, -30);
      const before = engine.environment;
      engine.environment = { skyColor: [4, 4, 4], groundColor: [4, 4, 4], intensity: 1 };
      engine.camera = { position: [0, 1.4, 3], target: [0, 1.4, 0], fov: 30, near: 0.05, far: 100 };
      const at = async (x) => {
        const s = engine.project([x, 1.4, 0]);
        return Array.from(await engine.readPixels(Math.round(s.x * ratio), Math.round(s.y * ratio))).slice(0, 3);
      };
      const read = async (file) => {
        const before = new Set(window.app.scene.scenery);
        await window.app.addScenery(file);
        engine.renderFrame(0);
        const values = { coatOn: await at(-0.6), coatOff: await at(-0.3), specularOff: await at(0.3), specularRed: await at(0.6) };
        for (const item of window.app.scene.scenery) if (!before.has(item)) window.app.scene.remove(item);
        return values;
      };
      out.materials = { flat: await read('/models/samples/coat/flat.glb'), textured: await read('/models/samples/coat/coat.glb') };
      engine.environment = before;
      vrm.setPosition(0, 0, 0);
    }

    // HDR reflections on metal: a polished and a rough sphere under a sky with a small, very bright sun.
    {
      vrm.setPosition(0, 0, -30);
      const w = 512, h = 256;
      const sun = [0.3, 0.6, 0.742];
      const head2 = new TextEncoder().encode(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${h} +X ${w}\n`);
      const bytes = new Uint8Array(head2.length + w * h * 4);
      bytes.set(head2);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const lat = (0.5 - (y + 0.5) / h) * Math.PI;
          const lon = ((x + 0.5) / w - 0.5) * 2 * Math.PI;
          const d = [Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon)];
          const c = d[0] * sun[0] + d[1] * sun[1] + d[2] * sun[2] > Math.cos(0.05) ? [600, 540, 450] : lat > 0 ? [0.4, 0.6, 1.0] : [0.2, 0.17, 0.13];
          const e = Math.ceil(Math.log2(Math.max(...c)));
          const o = head2.length + (y * w + x) * 4;
          for (let k = 0; k < 3; k++) bytes[o + k] = Math.min(255, (c[k] * 256) / 2 ** e);
          bytes[o + 3] = e + 128;
        }
      }
      const saved = { environment: engine.environment, tone: engine.toneMapping, light: engine.light };
      engine.light = { ...engine.light, intensity: 0 };
      engine.camera = { position: [0, 1.4, 5], target: [0, 1.4, 0], fov: 30, near: 0.05, far: 100 };
      await engine.setEnvironmentMap(new Blob([bytes]));
      engine.toneMapping = 'aces';
      engine.environment = { ...saved.environment, intensity: 1, background: false, rotation: 0 };
      const had = new Set(window.app.scene.scenery);
      await window.app.addScenery('/models/samples/coat/spheres.glb');
      const measure = async (x) => {
        engine.renderFrame(0);
        const c = engine.project([x, 1.4, 0]);
        const edge = engine.project([x + 0.35, 1.4, 0]);
        const r = Math.floor((edge.x - c.x) * ratio);
        const size = 2 * r + 1;
        const px = await engine.readPixels(Math.round(c.x * ratio) - r, Math.round(c.y * ratio) - r, size, size);
        const at = (dx, dy) => {
          const o = ((dy + r) * size + dx + r) * 4;
          return [px[o], px[o + 1], px[o + 2]];
        };
        // Within the sphere, away from its outline: how much of it is blown out, and the largest step between neighbours.
        let bright = 0, inside = 0, step = 0;
        const inner = Math.floor(r * 0.8);
        for (let dy = -inner; dy <= inner; dy++) {
          for (let dx = -inner; dx < inner; dx++) {
            if (dx * dx + dy * dy > inner * inner || (dx + 1) * (dx + 1) + dy * dy > inner * inner) continue;
            inside++;
            const p = at(dx, dy);
            if (Math.min(...p) >= 250) bright++;
            step = Math.max(step, Math.abs(p[1] - at(dx + 1, dy)[1]));
          }
        }
        return { bright: bright / inside, step, top: at(0, -Math.round(r * 0.75)), bottom: at(0, Math.round(r * 0.75)) };
      };
      const reflections = { polished: await measure(-0.5), rough: await measure(0.5) };
      // Turned half way round, the sun is behind the spheres.
      engine.environment = { ...engine.environment, rotation: Math.PI };
      reflections.turned = await measure(-0.5);
      for (const item of window.app.scene.scenery) if (!had.has(item)) window.app.scene.remove(item);
      await engine.setEnvironmentMap(null);
      engine.environment = saved.environment;
      engine.toneMapping = saved.tone;
      engine.light = saved.light;
      vrm.setPosition(0, 0, 0);
      out.reflections = reflections;
    }

    // Animation tools on a real clip: in place, root motion, mirroring, .vrma export, events.
    {
      const { VRMAnimation } = window.app;
      const clip = await VRMAnimation.load('/models/anim/samba.fbx', { engine });
      const still = clip.inPlace();
      const flipped = clip.mirrored();
      const again = await VRMAnimation.load(new File([clip.toVRMA()], 'clip.vrma'), { engine });
      const pose = (animation, time, bones) => {
        const action = vrm.play(animation);
        action.speed = 0;
        action.time = time;
        engine.renderFrame(1 / 60);
        const positions = bones.map((bone) => vrm.getBoneWorldPosition(bone));
        action.stop();
        return positions;
      };
      const times = [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => f * clip.duration);
      const scale = vrm.restHipsHeight / clip.restHipsY;
      const start = pose(clip, 0, ['hips'])[0];
      const stillStart = pose(still, 0, ['hips'])[0];
      const anim = { duration: clip.duration, durationAgain: again.duration, travel: 0, stillTravel: 0, rootError: 0, heightError: 0, mirrorError: 0, vrmaError: 0 };
      const limbs = ['hips', 'head', 'leftHand', 'rightHand', 'leftFoot', 'rightFoot'];
      const mirroredLimbs = ['hips', 'head', 'rightHand', 'leftHand', 'rightFoot', 'leftFoot'];
      for (const t of times) {
        const a = pose(clip, t, limbs);
        const p = a[0];
        const q = pose(still, t, ['hips'])[0];
        const m = clip.rootMotion(t, scale);
        anim.travel = Math.max(anim.travel, Math.hypot(p[0] - start[0], p[2] - start[2]));
        anim.stillTravel = Math.max(anim.stillTravel, Math.hypot(q[0] - stillStart[0], q[2] - stillStart[2]));
        anim.rootError = Math.max(anim.rootError, Math.hypot(p[0] - start[0] - m[0], p[2] - start[2] - m[2]));
        anim.heightError = Math.max(anim.heightError, Math.abs(p[1] - q[1]));
        const b = pose(flipped, t, mirroredLimbs);
        const c = pose(again, t, limbs);
        a.forEach((v, i) => {
          anim.mirrorError = Math.max(anim.mirrorError, Math.hypot(v[0] + b[i][0], v[1] - b[i][1], v[2] - b[i][2]));
          anim.vrmaError = Math.max(anim.vrmaError, Math.hypot(v[0] - c[i][0], v[1] - c[i][1], v[2] - c[i][2]));
        });
      }
      // Events.
      const run = (seconds) => {
        for (let i = 0; i < Math.ceil(seconds * 30); i++) engine.renderFrame(1 / 30);
      };
      const settled = (promise) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('pending'), 200))]);
      anim.finishes = 0;
      const once = vrm.play(clip, { loop: false, onFinish: () => anim.finishes++ });
      run(clip.duration * 0.5);
      anim.finishedEarly = await settled(once.finished);
      run(clip.duration * 0.5 + 0.5);
      anim.finished = await settled(once.finished);
      once.stop();
      anim.loops = 0;
      anim.hits = 0;
      const looping = vrm.play(clip, { onLoop: () => anim.loops++ });
      const off = looping.addEvent(clip.duration / 2, () => anim.hits++);
      run(clip.duration * 2.6);
      off();
      run(clip.duration);
      const stopping = looping.finished;
      looping.stop();
      anim.stopped = await settled(stopping);
      for (const animation of [clip, still, flipped, again]) animation.dispose();
      engine.renderFrame(1 / 60);
      out.anim = anim;
    }

    // Cloth on an avatar with a skirt: shaken about, tied chains stay closer together than free ones.
    {
      const other = await vrm.constructor.load('/models/AliciaSolid_vrm-0.51.vrm', { engine });
      const pairs = other.springs.linkCloth();
      other.springs.clearLinks();
      const tip = (spring) => other.springs.getJointNodes(spring).at(-1);
      const gaps = () =>
        pairs.map(([a, b]) => {
          const p = other.getNodeWorldPosition(tip(a));
          const q = other.getNodeWorldPosition(tip(b));
          return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
        });
      const shake = () => {
        other.setPosition(3, 0, 0);
        other.springs.reset();
        for (let i = 0; i < 30; i++) engine.renderFrame(1 / 60);
        const rest = gaps();
        // How far apart each pair's tips get, at most, next to how far apart they hang.
        const worst = rest.map(() => 0);
        for (let i = 0; i < 240; i++) {
          const phase = (i / 60) * 2 * Math.PI * 1.5;
          other.setPosition(3 + 0.25 * Math.sin(phase), 0, 0.25 * Math.sin(phase * 0.7));
          engine.renderFrame(1 / 60);
          gaps().forEach((gap, k) => (worst[k] = Math.max(worst[k], gap / rest[k])));
        }
        return { worst: Math.max(...worst), mean: worst.reduce((sum, v) => sum + v, 0) / worst.length };
      };
      const free = shake();
      other.springs.linkCloth();
      const tied = shake();
      out.skirt = { pairs: pairs.length, free, tied };
      other.dispose();
      engine.renderFrame(1 / 60);
    }
    engine.start();
    return out;
  });

  // The viewer example's controls for these features.
  const viewer = await browser.newPage({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 1 });
  const viewerErrors = watchErrors(viewer);
  const logs = [];
  viewer.on('console', (message) => logs.push(message.text()));
  await viewer.goto(`http://localhost:${port}/viewer/?paused&backend=${backend}&model=${encodeURIComponent('/models/AliciaSolid_vrm-0.51.vrm')}`);
  await viewer.waitForFunction(() => window.vrm || window.viewerError, null, { timeout: 60_000 });
  const controls = {};
  await viewer.check('#bloom');
  await viewer.check('#vignette');
  controls.post = await viewer.evaluate(() => window.engine.postProcessing);
  await viewer.uncheck('#bloom');
  await viewer.uncheck('#vignette');
  controls.postOff = await viewer.evaluate(() => window.engine.postProcessing);
  controls.scale = await viewer.evaluate(() => {
    const engine = window.engine;
    const slider = document.querySelector('#renderScale');
    const set = (value) => {
      slider.value = value;
      slider.dispatchEvent(new Event('input'));
      engine.renderFrame(0);
      return engine.canvas.width;
    };
    const full = set('100');
    const half = set('50');
    set('100');
    return half / full;
  });
  await viewer.check('#cloth');
  controls.links = await viewer.evaluate(() => window.vrm.springs.links.length);
  await viewer.uncheck('#cloth');
  controls.linksOff = await viewer.evaluate(() => window.vrm.springs.links.length);
  const framing = () =>
    viewer.evaluate(() => {
      const engine = window.engine;
      engine.renderFrame(0);
      const { min, max } = window.vrm.bounds;
      const corners = [];
      for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) corners.push(engine.project([x, y, z]));
      return { visible: corners.every((c) => c.visible), span: (Math.max(...corners.map((c) => c.y)) - Math.min(...corners.map((c) => c.y))) / engine.canvas.clientHeight };
    });
  // From far away first, so that framing has something to do.
  await viewer.locator('#canvas').hover();
  await viewer.mouse.wheel(0, 1500);
  controls.before = await framing();
  await viewer.click('#frame');
  controls.framed = await framing();
  const headPoint = await viewer.evaluate(() => {
    const engine = window.engine;
    const box = engine.canvas.getBoundingClientRect();
    // A part of the avatar that the page's panel does not cover.
    for (const bone of ['head', 'hips', 'leftLowerLeg', 'rightFoot']) {
      const at = engine.project(window.vrm.getBoneWorldPosition(bone));
      if (document.elementFromPoint(box.left + at.x, box.top + at.y) !== engine.canvas) continue;
      return { x: box.left + at.x, y: box.top + at.y, region: window.vrm.hitTest(at.x, at.y)?.region ?? null };
    }
    return { x: 0, y: 0, region: null };
  });
  await viewer.mouse.click(headPoint.x, headPoint.y);
  await viewer.waitForTimeout(300); // console messages arrive a moment later
  controls.clicked = headPoint.region !== null && logs.some((text) => text.startsWith(`clicked the ${headPoint.region} `));
  await viewer.evaluate(() => {
    const head = new TextEncoder().encode('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 16 +X 32\n');
    const bytes = new Uint8Array(head.length + 32 * 16 * 4);
    bytes.set(head);
    for (let i = head.length; i < bytes.length; i += 4) bytes.set([128, 160, 255, 128], i);
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'sky.hdr'));
    document.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  await viewer.waitForFunction(() => window.engine.environment.background === true, null, { timeout: 20_000 }).catch(() => {});
  controls.hdr = await viewer.evaluate(() => ({ background: window.engine.environment.background ?? false, tone: window.engine.toneMapping }));
  console.log(JSON.stringify(controls));

  const near = (a, b, e = 0.01) => Math.abs(a - b) < e;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const RED = [255, 0, 0, 255], GREEN = [0, 255, 0, 255], BLUE = [0, 0, 255, 255], YELLOW = [255, 255, 0, 255], CLEAR = [0, 0, 0, 0];
  console.log(JSON.stringify(report));
  const size = report.bounds ? report.bounds.max.map((v, i) => v - report.bounds.min[i]) : [0, 0, 0];
  const checks = [
    ['bounds are the size of an avatar', size[1] > 0.5 && size[1] < 3 && size[0] > 0.2 && report.bounds.min[1] > -0.2],
    ['framing puts the whole box in view, filling most of the height', report.cornersVisible && report.cornerSpan > report.clientHeight * 0.6],
    ['bone positions: head above hips, inside the bounds', report.head[1] > report.hips[1] + 0.2 && report.head[1] < report.bounds.max[1] && near(report.matrixMatches, 0, 1e-6)],
    ['project and unproject agree', report.headScreen.visible && report.roundTrip < 1e-4],
    ['readback: opaque on the body, clear in the corner', report.alphaBody === 1 && report.alphaCorner === 0 && report.blockLength === 64 && report.blockOpaque && report.outsideZero],
    ['readback matches what the browser reads from the canvas', report.readbackOpaque > 1000 && report.readbackWorst <= 1],
    ['hit regions', report.hitHead === 'head' && report.hitHand === 'leftHand' && report.hitFoot === 'rightFoot' && report.hitArm === 'rightArm' && report.hitLeg === 'leftLeg' && report.hitBody === 'body' && report.hitNothing === null],
    ['IK takes the hand to its target, half way at half weight, and gives it back', report.ikError < 0.005 && report.ikHalf < 0.05 && report.ikRestored < 1e-4],
    ['a floor lifts the feet', near(report.floorLift, 0.1, 0.01)],
    ['render scale halves the drawing buffer and readback still works', near(report.scaled[0], 0.5, 0.01) && near(report.scaled[1], 0.5, 0.01) && report.alphaScaled === 1 && report.restored],
    [
      'background image: cover crops, contain leaves the sides clear, fill stretches, and it goes away',
      same(report.backdrop.cover, [RED, GREEN, BLUE, YELLOW, RED]) &&
        same(report.backdrop.contain, [CLEAR, CLEAR, CLEAR, CLEAR, RED]) &&
        same(report.backdrop.fill, [RED, GREEN, BLUE, YELLOW, RED]) &&
        same([report.backdrop.none], [CLEAR]),
    ],
    ['post-processing at its neutral values changes no pixel, and none once it is off again', report.post.neutral === 0 && report.post.off === 0],
    ['saturation 0 is grey; a vignette darkens the corner, not the middle', report.post.chroma <= 1 && report.post.vignette[0] < 40 && report.post.vignette[1] <= 2],
    ['bloom glows past the outline on a see-through canvas, keeps what is opaque, and is whole on its first frame', report.post.halo > 1000 && report.post.lost === 0 && report.post.firstFrame === 0],
    ['an HDR environment lights the avatar and shows as a tone-mapped sky', report.hdr.lit > report.hdr.unlit && report.hdr.sky[3] === 255 && report.hdr.sky[2] > 100 && report.hdr.sky[2] < 255 && report.hdr.after === report.hdr.unlit],
    ['idle: the head turns to its target and comes back, the avatar blinks, the layer goes when it is off', near(report.idle.yaw, 44.3, 2) && report.idle.toLeft > 0 && (!report.idle.hasBlink || report.idle.blinks >= 2) && report.idle.layer && !report.idle.layerAfter && report.idle.back < 0.01],
    ['cloth links tie and untie', report.cloth.links === report.cloth.pairs && report.cloth.finite && report.cloth.cleared === 0],
    [
      'clearcoat and specular textures: each half of each panel differs as its texture says',
      same([report.materials.flat.coatOn], [report.materials.flat.coatOff]) &&
        report.materials.textured.coatOn[0] > report.materials.textured.coatOff[0] + 20 &&
        report.materials.textured.specularOff[0] < report.materials.flat.specularOff[0] - 20 &&
        report.materials.textured.specularRed[0] > report.materials.textured.specularRed[1] + 20,
    ],
    [
      'HDR reflections: the polished sphere mirrors sky above and ground below with a small sun; the rough one spreads it smoothly; turning the map moves it',
      report.reflections.polished.bright > 0 &&
        report.reflections.polished.bright < 0.03 &&
        report.reflections.polished.step > 30 &&
        report.reflections.rough.bright === 0 &&
        report.reflections.rough.step < 12 &&
        report.reflections.rough.top[1] > report.reflections.polished.top[1] + 10 &&
        report.reflections.polished.top[2] > report.reflections.polished.top[0] + 15 &&
        report.reflections.polished.bottom[0] > report.reflections.polished.bottom[2] &&
        report.reflections.turned.bright === 0,
    ],
    ['animation in place: the hips stay on the spot at the same height, and rootMotion says where they would be', report.anim.travel > 0.05 && report.anim.stillTravel < 0.005 && report.anim.heightError < 0.005 && report.anim.rootError < 0.01],
    ['a mirrored animation is the mirror image', report.anim.mirrorError < 0.03],
    ['a clip exported as .vrma plays back the same', report.anim.vrmaError < 0.01 && near(report.anim.duration, report.anim.durationAgain, 0.02)],
    [
      'animation events: finish once at the end, loops and timed events counted, a stopped action settles false',
      report.anim.finishedEarly === 'pending' && report.anim.finished === true && report.anim.finishes === 1 && report.anim.loops === 3 && report.anim.hits === 3 && report.anim.stopped === false,
    ],
    ['cloth on a skirt: tied chains spread less than free ones', report.skirt.pairs >= 4 && report.skirt.free.worst > 2 && report.skirt.tied.worst < 1.4],
    ['the viewer: bloom and vignette switches', controls.post?.bloom === true && controls.post?.vignette === true && controls.postOff === null],
    ['the viewer: render scale slider', near(controls.scale, 0.5, 0.01)],
    ['the viewer: cloth links switch', controls.links > 0 && controls.linksOff === 0],
    ['the viewer: frame avatar puts all of it in view', controls.framed.visible && controls.framed.span > 0.6 && controls.before.span < 0.6],
    ['the viewer: a click on the avatar is told which part it hit', controls.clicked],
    ['the viewer: a dropped .hdr becomes the sky', controls.hdr.background === true && controls.hdr.tone === 'aces'],
    ['no console errors', errors.length === 0 && viewerErrors.length === 0],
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
