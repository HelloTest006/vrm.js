// VRM.js side of the benchmark scenario. Same driver interface as
// three-vrm.ts: `window.__runBench(options)`.
//
// Every mode is supported. Outside full mode, constraints and look-at are
// turned off to match the subset three-vrm runs. `renderCpuMs` is the single
// per-frame call (core frame: pose, look-at, constraints, expressions,
// springs, palette, morphs, draw list; then command execution and submit);
// `totalCpuMs` adds writing the pose.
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
  const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
  const engine = await Engine.create(canvas, { maxPixelRatio: 1, gpuTiming: options.gpuTiming === true });
  const device = (engine.backend as unknown as { device: GPUDevice }).device;
  engine.background = [0.07, 0.08, 0.11, 1];
  if (options.shadows) engine.shadow = { enabled: true, mapSize: 1024 };
  if (options.springLod) engine.springLod = { enabled: true };
  if (options.merge === false) engine.merging = false;
  // GPU timing splits the compute dispatches so each gets its own time.
  if (options.gpuTiming) engine.world.setProfiling(true);

  const response = await fetch(options.model);
  if (!response.ok) throw new Error(`failed to fetch ${options.model}: ${response.status}`);
  const data = new Uint8Array(await response.arrayBuffer());

  const loadStart = performance.now();
  const avatars: VRM[] = [];
  const loadEachMs: number[] = [];
  for (let i = 0; i < options.avatars; i++) {
    const t0 = performance.now();
    const vrm = await VRM.load(data, { engine });
    loadEachMs.push(performance.now() - t0);
    const [x, z] = gridPosition(i, options.avatars);
    vrm.setPosition(x, 0, z);
    // Settle the springs at the grid position, not at the origin.
    vrm.springs.reset();
    if (options.mode !== 'full') {
      vrm.constraints.enabled = false;
      if (vrm.lookAt) vrm.lookAt.enabled = false;
    }
    avatars.push(vrm);
    log.textContent = `loading ${i + 1}/${options.avatars}`;
  }
  // Include the first frame (GPU resource creation) in load time.
  const firstFrameStart = performance.now();
  engine.renderFrame(0);
  const firstFrameCpuMs = performance.now() - firstFrameStart;
  await device.queue.onSubmittedWorkDone();
  const loadMs = performance.now() - loadStart;
  const firstFrameMs = performance.now() - firstFrameStart;

  const view = benchCamera(options.avatars);
  engine.camera = { ...view, near: 0.1, far: 200 };

  const yieldToBrowser = async (): Promise<void> => {
    // Keep the GPU queue from backing up, outside the timed region.
    await device.queue.onSubmittedWorkDone();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  // The same motion as three-vrm.ts.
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

  // Time the core's frame call on its own (simulation + render preparation).
  const world = engine.world;
  const coreFrame = world.frame.bind(world);
  let coreMs = 0;
  world.frame = (dt, width, height) => {
    const t = performance.now();
    coreFrame(dt, width, height);
    coreMs = performance.now() - t;
  };

  const step = (
    frame: number,
    renderOut: Float64Array | null,
    totalOut: Float64Array | null,
    coreOut: Float64Array | null,
    slot: number,
  ): void => {
    const start = performance.now();
    if (options.mode !== 'static') applyPose(frame);
    const t0 = performance.now();
    engine.renderFrame(DT);
    const end = performance.now();
    if (renderOut) renderOut[slot] = end - t0;
    if (totalOut) totalOut[slot] = end - start;
    if (coreOut) coreOut[slot] = coreMs;
  };

  log.textContent = 'warming up';
  for (let f = 0; f < options.warmup; f++) {
    step(f, null, null, null, 0);
    if (f % 30 === 29) await yieldToBrowser();
  }

  log.textContent = 'measuring';
  await yieldToBrowser();
  const samples = new Float64Array(options.frames);
  const totals = new Float64Array(options.frames);
  const cores = new Float64Array(options.frames);
  for (let f = 0; f < options.frames; f++) {
    step(options.warmup + f, samples, totals, cores, f);
    if (f % 30 === 29) await yieldToBrowser();
  }

  // Frame latency: each frame waits for the GPU, so this includes GPU time
  // (which draw calls and state changes cost) but not overlap.
  const latencies = new Float64Array(Math.min(120, options.frames));
  const backend = engine.backend as unknown as {
    gpuTimings: { compute: number; shadow: number; main: number; passes: Array<[number, number]> } | null;
  };
  const gpu = { compute: [] as number[], shadow: [] as number[], main: [] as number[] };
  const computePasses: number[][] = [];
  for (let f = 0; f < latencies.length; f++) {
    const t0 = performance.now();
    step(options.warmup + options.frames + f, null, null, null, 0);
    await device.queue.onSubmittedWorkDone();
    latencies[f] = performance.now() - t0;
    // Let the timestamp readback resolve (it maps asynchronously).
    await new Promise((resolve) => setTimeout(resolve, 0));
    const t = backend.gpuTimings;
    if (t) {
      gpu.compute.push(t.compute);
      gpu.shadow.push(t.shadow);
      gpu.main.push(t.main);
      t.passes.filter(([kind]) => kind === 0).forEach(([, ms], k) => (computePasses[k] ??= []).push(ms));
    }
  }
  const gpuStats = (values: number[]) => (values.length ? summarize(Float64Array.from(values)) : null);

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
      springJoints: avatars[0]?.springs.jointCount ?? 0,
      colliders: 0,
      bones: Object.keys(avatars[0]?.humanoid?.bones ?? {}).length,
      expressions: avatars[0]?.expressions.names.length ?? 0,
      constraints: avatars[0]?.constraints.count ?? 0,
    },
    updateMs: options.mode === 'static' ? null : summarize(cores),
    renderCpuMs: summarize(samples),
    totalCpuMs: summarize(totals),
    drawCalls,
    triangles,
    loadMs,
    loadEachMs,
    springLodLevels: options.springLod
      ? avatars.reduce((n, vrm) => (n[vrm.springs.lod]!++, n), [0, 0, 0, 0])
      : undefined,
    frameLatencyMs: summarize(latencies),
    gpuMs: options.gpuTiming
      ? {
          compute: gpuStats(gpu.compute),
          shadow: gpuStats(gpu.shadow),
          main: gpuStats(gpu.main),
          computePasses: computePasses.map(gpuStats),
        }
      : undefined,
    firstFrameMs,
    firstFrameCpuMs,
    wasmHeapMiB: engine.core.memory.buffer.byteLength / (1 << 20),
    timerResolutionIsolated: globalThis.crossOriginIsolated === true,
    gpu: info ? `${info.vendor} ${info.architecture} ${info.description}`.trim() : 'unknown',
  };
  log.textContent = JSON.stringify(result, null, 2);
  return result;
}

window.__runBench = runBench;
