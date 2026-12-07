// Smoke test for imported animations (.fbx, .bvh, .glb), in a real browser:
// each sample file is loaded with VRMAnimation.load, played on an avatar,
// and at a moment in the middle the avatar's limbs are compared with the
// source skeleton's at the same moment. A picture of each is saved to
// build/tmp for a look. Needs the samples of `node scripts/fetch-models.mjs`.
//   node scripts/smoke-animation.mjs [--backend webgl2] [--headed] [--model /models/x.vrm]
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
const { parseBvh, parseFbx, parseGltfRig, resolveHumanBones, HUMAN_BONE_PARENTS } = await import(pathToFileURL(join(root, 'packages/loader/src/index.ts')).href);

/** File, which of its animations, and where in it (0-1) to look. */
const SAMPLES = [
  ['anim/samba.fbx', 0, 0.37],
  ['anim/pirouette.bvh', 0, 0.5],
  ['anim/xbot.glb', 6, 0.3],
  ['anim/soldier.glb', 1, 0.4],
];
// The limbs compared: from bone, to bone, and where the limb points on an avatar at rest.
const LIMBS = [
  ['leftUpperArm', 'leftLowerArm', [1, 0, 0]],
  ['leftLowerArm', 'leftHand', [1, 0, 0]],
  ['rightUpperArm', 'rightLowerArm', [-1, 0, 0]],
  ['rightLowerArm', 'rightHand', [-1, 0, 0]],
  ['leftUpperLeg', 'leftLowerLeg', [0, -1, 0]],
  ['leftLowerLeg', 'leftFoot', [0, -1, 0]],
  ['rightUpperLeg', 'rightLowerLeg', [0, -1, 0]],
  ['rightLowerLeg', 'rightFoot', [0, -1, 0]],
];

const qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const rotate = (q, v) => {
  const r = qmul(qmul(q, [v[0], v[1], v[2], 0]), [-q[0], -q[1], -q[2], q[3]]);
  return [r[0], r[1], r[2]];
};
const normalize = (v) => {
  const length = Math.hypot(...v);
  return v.map((x) => x / length);
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const degreesBetween = (a, b) => (Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * 180) / Math.PI;

/** A track's value at a time (keys joined by straight lines). */
function sample(track, t, size) {
  const { times, values } = track;
  let k = 0;
  while (k + 1 < times.length && times[k + 1] <= t) k++;
  const a = values.subarray(k * size, k * size + size);
  if (k + 1 >= times.length || t <= times[k]) return Array.from(a);
  const b = values.subarray((k + 1) * size, (k + 2) * size);
  const f = (t - times[k]) / (times[k + 1] - times[k]);
  const flip = size === 4 && a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0 ? -1 : 1;
  const out = Array.from(a, (x, i) => x + (b[i] * flip - x) * f);
  return size === 4 ? normalize(out) : out;
}

/** Where the source skeleton's limbs point at a time, as it stands in its own file. */
function sourceLimbs(rig, clip, bones, t) {
  const world = [];
  const pose = (n) => {
    if (world[n]) return world[n];
    const node = rig.nodes[n];
    const rotation = clip.rotations.has(n) ? sample(clip.rotations.get(n), t, 4) : node.rotation;
    const translation = clip.translations.has(n) ? sample(clip.translations.get(n), t, 3) : node.translation;
    if (node.parent < 0) return (world[n] = { rotation, position: translation });
    const parent = pose(node.parent);
    // Uniform scale does not change directions; non-uniform scale on a skeleton is not expected here.
    return (world[n] = { rotation: qmul(parent.rotation, rotation), position: rotate(parent.rotation, translation).map((x, i) => x + parent.position[i]) });
  };
  return LIMBS.map(([from, to]) => {
    if (!bones.has(from) || !bones.has(to)) return null;
    const a = pose(bones.get(from)).position;
    const b = pose(bones.get(to)).position;
    return normalize([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
  });
}

/** Where the avatar's limbs point, from the normalized rotations it ended up with. */
function avatarLimbs(rotations) {
  const world = (bone) => {
    const parent = HUMAN_BONE_PARENTS[bone];
    return parent ? qmul(world(parent), rotations[bone] ?? [0, 0, 0, 1]) : (rotations[bone] ?? [0, 0, 0, 1]);
  };
  return LIMBS.map(([from, , rest]) => rotate(world(from), rest));
}

mkdirSync(join(root, 'build/tmp'), { recursive: true });
const server = await createServer({ root: join(root, 'examples'), logLevel: 'error', server: { port: 0 } });
await server.listen();
const { port } = server.httpServer.address();
const { browser } = await launchBrowser({ headed: args.includes('--headed') });
let failed = false;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failed = true;
};
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  const errors = watchErrors(page);
  await page.goto(`http://localhost:${port}/app/?backend=${backend}&model=${model}`);
  await page.waitForFunction(() => document.querySelector('#info').textContent.includes('Format') || document.querySelector('#message').textContent, null, { timeout: 180_000 });
  await page.evaluate(() => {
    const { engine } = window.app;
    engine.stop();
    engine.onFrame = null;
    window.app.vrm().springs.enabled = false;
    engine.camera = { position: [0, 1.0, 4.2], target: [0, 0.9, 0], fov: 30, near: 0.05, far: 100 };
  });

  for (const [file, index, where] of SAMPLES) {
    const path = join(root, 'bench/public/models', file);
    if (!existsSync(path)) {
      console.log(`skip  ${file} (run node scripts/fetch-models.mjs)`);
      continue;
    }
    const bytes = new Uint8Array(readFileSync(path));
    const rig = file.endsWith('.bvh') ? parseBvh(new TextDecoder().decode(bytes)) : file.endsWith('.fbx') ? await parseFbx(bytes) : parseGltfRig(bytes);
    const clip = rig.clips[index];
    const bones = resolveHumanBones(rig);

    const report = await page.evaluate(
      async ({ url, index, where, names }) => {
        const { engine, VRMAnimation } = window.app;
        const vrm = window.app.vrm();
        const animation = await VRMAnimation.load(url, { engine, index });
        const time = animation.duration * where;
        const action = vrm.play(animation, { speed: 0, time, loop: false });
        engine.renderFrame(1 / 60);
        engine.renderFrame(0);
        const rotations = Object.fromEntries(names.map((name) => [name, vrm.motion.getRotation(name)]));
        const out = { name: animation.name, duration: animation.duration, warnings: [...animation.warnings], time, rotations, hips: vrm.motion.getHipsPosition() };
        await engine.backend.finish();
        window.smokeAnimation = { action, animation };
        return out;
      },
      { url: `/models/${file}`, index, where, names: Object.keys(HUMAN_BONE_PARENTS) },
    );
    await page.locator('#canvas').screenshot({ path: join(root, `build/tmp/animation-${file.replace(/\W+/g, '-')}-${backend}.png`) });
    await page.evaluate(() => {
      window.smokeAnimation.action.stop();
      window.smokeAnimation.animation.dispose();
    });

    const source = sourceLimbs(rig, clip, bones, report.time);
    const avatar = avatarLimbs(report.rotations);
    // The source may stand another way (Z up, say): pairs of limbs are compared by the angle
    // between them, which does not care, and their handedness tells a mirrored result.
    let worst = 0;
    let worstPair = '';
    for (let i = 0; i < LIMBS.length; i++) {
      for (let j = i + 1; j < LIMBS.length; j++) {
        if (!source[i] || !source[j]) continue;
        const difference = Math.abs(degreesBetween(source[i], source[j]) - degreesBetween(avatar[i], avatar[j]));
        if (difference > worst) {
          worst = difference;
          worstPair = `${LIMBS[i][0]} / ${LIMBS[j][0]}`;
        }
      }
    }
    // Three limbs that are not in one plane turn the same way round in both, unless one is the mirror image.
    const triple = (limbs, i, j, k) => dot(limbs[i], [limbs[j][1] * limbs[k][2] - limbs[j][2] * limbs[k][1], limbs[j][2] * limbs[k][0] - limbs[j][0] * limbs[k][2], limbs[j][0] * limbs[k][1] - limbs[j][1] * limbs[k][0]]);
    let triples = 0;
    let same = 0;
    for (let i = 0; i < LIMBS.length; i++) {
      for (let j = i + 1; j < LIMBS.length; j++) {
        for (let k = j + 1; k < LIMBS.length; k++) {
          if (!source[i] || !source[j] || !source[k] || Math.abs(triple(source, i, j, k)) < 0.3) continue;
          triples++;
          if (Math.sign(triple(source, i, j, k)) === Math.sign(triple(avatar, i, j, k))) same++;
        }
      }
    }
    console.log(`      ${file}: "${report.name}", ${report.duration.toFixed(2)} s, at ${report.time.toFixed(2)} s; hips at ${report.hips?.map((v) => v.toFixed(2))}${report.warnings.length ? `; ${report.warnings.join('; ')}` : ''}`);
    // The sources do not rest in an exact T-pose (legs apart, shoulders sloped), so a few degrees are expected.
    check(`${file}: the avatar's limbs are angled as the source's`, worst < 10, `worst ${worst.toFixed(1)} deg, ${worstPair}`);
    check(`${file}: not mirrored`, triples > 0 && same === triples, `${same} of ${triples} limb triples turn the same way`);
    check(`${file}: the hips are at a standing height`, report.hips && report.hips[1] > 0.3 && report.hips[1] < 1.5, `${report.hips?.[1].toFixed(2)} m`);
  }
  check('no console errors', errors.length === 0);
  for (const error of errors) console.log(`console error: ${error}`);
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
