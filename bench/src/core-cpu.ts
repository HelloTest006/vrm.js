// The core's CPU frame cost without a GPU, in the browser: the same
// scenario as bench/core-cpu.ts (Node), for comparing JS engines.
// `window.__runCoreCpu({ model, avatars, frames })`.
import { Core } from '@vrmjs/core';
import { VRM } from '@vrmjs/vrm';
import { emptyPose, gridPosition, poseAt, summarize } from './scenario.ts';

declare global {
  interface Window {
    __runCoreCpu: (options: { model: string; avatars: number; frames: number }) => Promise<{ median: number; p95: number }>;
  }
}

window.__runCoreCpu = async ({ model, avatars: count, frames }) => {
  // Stub image decoding: the core only records texture sizes.
  (globalThis as Record<string, unknown>).createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
  const core = await Core.create();
  const world = core.createWorld();
  let slot = 0;
  const engine = { core, world, backend: { registerImage: () => ++slot } };
  const bytes = new Uint8Array(await (await fetch(model)).arrayBuffer());
  const avatars: VRM[] = [];
  for (let i = 0; i < count; i++) avatars.push(await VRM.load(bytes, { engine: engine as never }));
  world.setCamera({ position: [0, 1.5, 6 + count * 0.4], target: [0, 1, 0], fovY: 0.5, near: 0.1, far: 200 });
  const pose = emptyPose();
  const samples = new Float64Array(frames);
  for (let f = 0; f < 120 + frames; f++) {
    for (let i = 0; i < avatars.length; i++) {
      const vrm = avatars[i]!;
      const humanoid = vrm.humanoid!;
      const [x, z] = gridPosition(i, avatars.length);
      poseAt(f, i, pose);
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
    const t = performance.now();
    world.frame(1 / 60, 1280, 720);
    if (f >= 120) samples[f - 120] = performance.now() - t;
  }
  const s = summarize(samples);
  return { median: s.median, p95: s.p95 };
};
