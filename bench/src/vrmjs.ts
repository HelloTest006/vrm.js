// VRM.js side of the benchmark scenario. Same driver interface as
// three-vrm.ts: `window.__runBench(options)`.
//
// Static and pose modes are supported (full mode needs spring bones,
// constraints and look-at: milestone M3). `renderCpuMs` is the single
// per-frame call (core frame: pose, expressions, palette, morphs, draw list;
// then command execution and submit); `totalCpuMs` adds writing the pose.
import { protocol } from '@vrmjs/core';
import { Engine, VRM } from '@vrmjs/vrm';
import {
  benchCamera,
  DT,
  emptyPose,
  gridPosition,
  poseAt,
  summarize,
  type BenchOptions,
  type BenchResult,
} from './scenario.ts';

declare global {
  interface Window {
    __runBench?: (options: BenchOptions) => Promise<BenchResult>;
  }
}

const log = document.querySelector<HTMLDivElement>('#log')!;

async function runBench(options: BenchOptions): Promise<BenchResult> {
  if (options.mode === 'full') throw new Error('VRM.js full mode needs spring bones and constraints (milestone M3)');
  const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
  const engine = await Engine.create(canvas, { maxPixelRatio: 1 });
  const device = (engine.backend as unknown as { device: GPUDevice }).device;
  engine.background = [0.07, 0.08, 0.11, 1];

  const response = await fetch(options.model);
  if (!response.ok) throw new Error(`failed to fetch ${options.model}: ${response.status}`);
  const data = new Uint8Array(await response.arrayBuffer());

  const loadStart = performance.now();
  const avatars: VRM[] = [];
  for (let i = 0; i < options.avatars; i++) {
    const vrm = await VRM.load(data, { engine });
    const [x, z] = gridPosition(i, options.avatars);
    vrm.setPosition(x, 0, z);
    avatars.push(vrm);
    log.textContent = `loading ${i + 1}/${options.avatars}`;
  }
  // Include the first frame (GPU resource creation) in load time.
  engine.renderFrame(0);
  await device.queue.onSubmittedWorkDone();
  const loadMs = performance.now() - loadStart;

  const view = benchCamera(options.avatars);
  engine.camera = { ...view, near: 0.1, far: 200 };

  const yieldToBrowser = async (): Promise<void> => {
    // Keep the GPU queue from backing up, outside the timed region.
    await device.queue.onSubmittedWorkDone();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  // The same motion as three-vrm.ts (minus look-at, which arrives in M3).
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
    }
  };

  const step = (frame: number, renderOut: Float64Array | null, totalOut: Float64Array | null, slot: number): void => {
    const start = performance.now();
    if (options.mode === 'pose') applyPose(frame);
    const t0 = performance.now();
    engine.renderFrame(DT);
    const end = performance.now();
    if (renderOut) renderOut[slot] = end - t0;
    if (totalOut) totalOut[slot] = end - start;
  };

  log.textContent = 'warming up';
  for (let f = 0; f < options.warmup; f++) {
    step(f, null, null, 0);
    if (f % 30 === 29) await yieldToBrowser();
  }

  log.textContent = 'measuring';
  await yieldToBrowser();
  const samples = new Float64Array(options.frames);
  const totals = new Float64Array(options.frames);
  for (let f = 0; f < options.frames; f++) {
    step(options.warmup + f, samples, totals, f);
    if (f % 30 === 29) await yieldToBrowser();
  }

  // Count draws and triangles from the last command stream.
  const words = engine.world.commands();
  let drawCalls = 0;
  let triangles = 0;
  for (let i = 0; i < words.length; i += words[i]! >>> 16) {
    const op = words[i]! & 0xffff;
    if (op === protocol.Op.DrawIndexed || op === protocol.Op.Draw) {
      drawCalls++;
      triangles += Math.floor(words[i + 1]! / 3) * words[i + 2]!;
    }
  }

  const info = engine.backend.kind === 'webgpu' ? (engine.backend as unknown as { adapterInfo: GPUAdapterInfo }).adapterInfo : null;
  const result: BenchResult = {
    implementation: `VRM.js (${engine.backend.kind})`,
    options,
    model: {
      springJoints: 0,
      colliders: 0,
      bones: Object.keys(avatars[0]?.humanoid?.bones ?? {}).length,
      expressions: avatars[0]?.expressions.names.length ?? 0,
      constraints: 0,
    },
    updateMs: null,
    renderCpuMs: summarize(samples),
    totalCpuMs: summarize(totals),
    drawCalls,
    triangles,
    loadMs,
    timerResolutionIsolated: globalThis.crossOriginIsolated === true,
    gpu: info ? `${info.vendor} ${info.architecture} ${info.description}`.trim() : 'unknown',
  };
  log.textContent = JSON.stringify(result, null, 2);
  return result;
}

window.__runBench = runBench;
