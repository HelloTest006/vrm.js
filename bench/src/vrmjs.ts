// VRM.js side of the benchmark scenario. Same driver interface as
// three-vrm.ts: `window.__runBench(options)`.
//
// Until milestone M2 VRM.js cannot pose avatars, so only static runs are
// supported; `renderCpuMs` is the whole per-frame CPU cost (core frame +
// command execution + submit), which in a static scene is all there is.
import { protocol } from '@vrmjs/core';
import { Engine, VRM } from '@vrmjs/vrm';
import { benchCamera, DT, gridPosition, summarize, type BenchOptions, type BenchResult } from './scenario.ts';

declare global {
  interface Window {
    __runBench?: (options: BenchOptions) => Promise<BenchResult>;
  }
}

const log = document.querySelector<HTMLDivElement>('#log')!;

async function runBench(options: BenchOptions): Promise<BenchResult> {
  if (!options.static) throw new Error('VRM.js cannot pose avatars before milestone M2; run with --static');
  const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
  const engine = await Engine.create(canvas, { maxPixelRatio: 1 });
  const device = (engine.backend as unknown as { device: GPUDevice }).device;
  engine.background = [0.07, 0.08, 0.11, 1];

  const response = await fetch(options.model);
  if (!response.ok) throw new Error(`failed to fetch ${options.model}: ${response.status}`);
  const data = new Uint8Array(await response.arrayBuffer());

  const loadStart = performance.now();
  for (let i = 0; i < options.avatars; i++) {
    const vrm = await VRM.load(data, { engine });
    const [x, z] = gridPosition(i, options.avatars);
    vrm.setPosition(x, 0, z);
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

  log.textContent = 'warming up';
  for (let f = 0; f < options.warmup; f++) {
    engine.renderFrame(DT);
    if (f % 30 === 29) await yieldToBrowser();
  }

  log.textContent = 'measuring';
  await yieldToBrowser();
  const samples = new Float64Array(options.frames);
  for (let f = 0; f < options.frames; f++) {
    const t0 = performance.now();
    engine.renderFrame(DT);
    samples[f] = performance.now() - t0;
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
    model: { springJoints: 0, colliders: 0, bones: 0, expressions: 0, constraints: 0 },
    updateMs: null,
    renderCpuMs: summarize(samples),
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
