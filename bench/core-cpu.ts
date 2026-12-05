// The core's CPU frame cost on real models, without a GPU or browser:
// avatars load into a World through the real loader (textures stubbed), are
// posed like bench/src/vrmjs.ts, and world.frame is timed.
//
//   node bench/core-cpu.ts [--model Name.vrm] [--avatars 16] [--frames 600] [--wasm file] [--cold]
//
// Runs on Node's type stripping (Node 22.18+).
import { readFileSync } from 'node:fs';
import { Core } from '../packages/core/src/index.ts';
import { VRM } from '../packages/vrm/src/vrm.ts';
import { emptyPose, gridPosition, poseAt, summarize } from './src/scenario.ts';

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const modelPath = option('model', 'bench/public/models/Seed-san.vrm');
const avatarCount = Number(option('avatars', '16'));
const frames = Number(option('frames', '600'));
const warmup = 120;
const DT = 1 / 60;

// Stub image decoding: the core only records texture sizes.
(globalThis as Record<string, unknown>).createImageBitmap = async () => ({ width: 1, height: 1, close() {} });

const wasmPath = option('wasm', '');
const wasm = wasmPath ? readFileSync(wasmPath) : readFileSync(new URL('../packages/core/dist/vrmjs_core.wasm', import.meta.url));
const core = await Core.create({ wasm });
const world = core.createWorld();
const engine = { core, world, backend: { registerImage: (() => { let slot = 0; return () => ++slot; })() } };
const bytes = new Uint8Array(readFileSync(modelPath));

const loadStart = performance.now();
const avatars: VRM[] = [];
for (let i = 0; i < avatarCount; i++) {
  avatars.push(await VRM.load(bytes, { engine: engine as never }));
}
const loadMs = performance.now() - loadStart;
world.setCamera({ position: [0, 1.5, 6 + avatarCount * 0.4], target: [0, 1, 0], fovY: 0.5, near: 0.1, far: 200 });

const pose = emptyPose();
const applyPose = (frame: number): void => {
  for (let i = 0; i < avatars.length; i++) {
    const vrm = avatars[i]!;
    const humanoid = vrm.humanoid!;
    const [x, z] = gridPosition(i, avatars.length);
    poseAt(frame, i, pose);
    humanoid.setEuler('hips', 0, pose.hipsY, 0);
    vrm.setPosition(x + pose.hipsSwayX, 0, z);
    humanoid.setEuler('spine', 0, 0, pose.spineZ);
    humanoid.setEuler('chest', pose.chestX, 0, 0);
    humanoid.setEuler('head', pose.headX, pose.headY, 0);
    humanoid.setEuler('leftUpperArm', 0, 0, pose.leftUpperArmZ);
    humanoid.setEuler('rightUpperArm', 0, 0, pose.rightUpperArmZ);
    vrm.expressions.set('aa', pose.mouth);
    vrm.expressions.set('blink', pose.blink);
    if (vrm.lookAt) vrm.lookAt.target = [x + pose.lookX, pose.lookY, z + 2];
  }
};

// --cold: sweep 32 MB between frames, as a browser's GPU and compositor work
// does, so the core starts each frame with cold caches.
const cold = args.includes('--cold');
const sweep = new Float64Array(cold ? 4 << 20 : 0);
let sink = 0;
const samples = new Float64Array(frames);
for (let f = 0; f < warmup + frames; f++) {
  if (cold) {
    for (let i = 0; i < sweep.length; i += 8) sink += sweep[i]! += 1;
  }
  applyPose(f);
  const t = performance.now();
  world.frame(DT, 1280, 720);
  const ms = performance.now() - t;
  if (f >= warmup) samples[f - warmup] = ms;
}
if (sink < 0) console.log(sink);
const s = summarize(samples);
const name = modelPath.split(/[\\/]/).pop();
console.log(
  `${name} x${avatarCount}: core frame ${s.median.toFixed(3)} ms median / ${s.p95.toFixed(3)} p95 ` +
    `(${(s.median / avatarCount * 1000).toFixed(1)} us per avatar), load ${(loadMs / 1000).toFixed(1)} s`,
);
