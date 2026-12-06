// The benchmark scenario, shared by every implementation under test so that
// three-vrm and VRM.js are driven by exactly the same inputs.

export interface BenchOptions {
  /** URL of the VRM model. */
  model: string;
  /** Number of avatars in the scene. */
  avatars: number;
  /** Frames run before measuring, to let JIT and physics settle. */
  warmup: number;
  /** Frames measured. */
  frames: number;
  /** Also time the render call. */
  render: boolean;
  /**
   * - `static`: render only; no posing, expressions or simulation.
   * - `pose`: humanoid pose and expressions every frame, then render.
   * - `springs`: pose, expressions and spring bones (no constraints or look-at).
   * - `full`: everything three-vrm's `vrm.update()` does: pose, look-at at a
   *   moving target, expressions, node constraints and spring bones.
   */
  mode: BenchMode;
  /** Directional light shadows (a 1024 texel PCF map) on both sides. */
  shadows?: boolean;
  /** VRM.js only: spring bone level of detail (engine.springLod with its defaults). */
  springLod?: boolean;
  /** VRM.js only: primitive merging (engine.merging); default true. */
  merge?: boolean;
  /** VRM.js only: per-pass GPU time from timestamp queries (when the adapter supports them). */
  gpuTiming?: boolean;
  /** VRM.js only: which backend renders. Default: WebGPU. */
  backend?: 'webgpu' | 'webgl2';
}

export type BenchMode = 'static' | 'pose' | 'springs' | 'full';

export interface Stats {
  mean: number;
  median: number;
  p95: number;
  min: number;
  max: number;
}

export interface BenchResult {
  implementation: string;
  options: BenchOptions;
  /** Per-avatar content, so results from different models are comparable. */
  model: { springJoints: number; colliders: number; bones: number; expressions: number; constraints: number };
  /**
   * Milliseconds per frame spent updating all avatars (pose, expressions and,
   * in full mode, physics, constraints and lookAt); null when static. For
   * VRM.js this is the core's whole per-frame call, a superset: pose,
   * expressions, springs, joint palette, morphs, draw list and command stream.
   */
  updateMs: Stats | null;
  /** Milliseconds per frame of CPU time for everything: writing the pose, updating and rendering. */
  totalCpuMs: Stats | null;
  /** Milliseconds per frame of CPU time in the render call (scene traversal, skinning upload, draw submission). */
  renderCpuMs: Stats | null;
  drawCalls: number | null;
  triangles: number | null;
  loadMs: number;
  /** Milliseconds each avatar's load took, in order (VRM.js only). */
  loadEachMs?: number[];
  /** The first frame, which creates every queued GPU resource: until the GPU is done, and its CPU part. */
  firstFrameMs?: number;
  firstFrameCpuMs?: number;
  /** Size of the core's WASM heap after loading, MiB (VRM.js only). */
  wasmHeapMiB?: number;
  /** With springLod: how many avatars ran at each level (full, half, quarter, frozen) in the last frame. */
  springLodLevels?: number[];
  /** Frames timed from renderFrame to the GPU finishing them (CPU + GPU latency, one at a time). */
  frameLatencyMs?: Stats;
  /** With gpuTiming: GPU milliseconds per frame, per pass. */
  gpuMs?: {
    compute: Stats | null;
    shadow: Stats | null;
    main: Stats | null;
    /** Palette, morph (when any target is active) and skin dispatches. */
    computePasses?: Array<Stats | null>;
  };
  timerResolutionIsolated: boolean;
  gpu: string;
}

/** Fixed simulation step: results must not depend on the display refresh rate. */
export const DT = 1 / 60;

/** Spacing of the avatar grid in metres. */
export const GRID_SPACING = 1.2;

/** Half the width of the grid's footprint, for fitting a shadow camera. */
export function gridHalfExtent(count: number): number {
  const columns = Math.ceil(Math.sqrt(count));
  return ((columns - 1) / 2) * GRID_SPACING;
}

export function gridPosition(index: number, count: number): [x: number, z: number] {
  const columns = Math.ceil(Math.sqrt(count));
  const column = index % columns;
  const row = Math.floor(index / columns);
  return [(column - (columns - 1) / 2) * GRID_SPACING, -row * GRID_SPACING];
}

/**
 * Deterministic pose for avatar `index` at frame `frame`. Motion is vigorous
 * on purpose: spring bones only cost anything when their roots move.
 * Rotations are Euler XYZ in radians on normalized humanoid bones.
 */
export interface Pose {
  hipsY: number;
  hipsSwayX: number;
  spineZ: number;
  chestX: number;
  headX: number;
  headY: number;
  leftUpperArmZ: number;
  rightUpperArmZ: number;
  mouth: number;
  blink: number;
  lookX: number;
  lookY: number;
}

export function poseAt(frame: number, index: number, out: Pose): Pose {
  const t = frame * DT;
  const phase = index * 0.73;
  out.hipsY = Math.sin(t * 2.0 + phase) * 0.6;
  out.hipsSwayX = Math.sin(t * 3.1 + phase) * 0.08;
  out.spineZ = Math.sin(t * 2.6 + phase) * 0.2;
  out.chestX = Math.sin(t * 1.7 + phase) * 0.15;
  out.headX = Math.sin(t * 3.3 + phase) * 0.3;
  out.headY = Math.sin(t * 2.3 + phase) * 0.5;
  out.leftUpperArmZ = 1.1 + Math.sin(t * 2.9 + phase) * 0.4;
  out.rightUpperArmZ = -1.1 + Math.sin(t * 2.9 + phase + 1.0) * 0.4;
  out.mouth = 0.5 + 0.5 * Math.sin(t * 9.0 + phase);
  out.blink = Math.max(0, Math.sin(t * 4.0 + phase) * 4 - 3);
  out.lookX = Math.sin(t * 1.3 + phase) * 2;
  out.lookY = 1.3 + Math.sin(t * 1.9 + phase) * 0.5;
  return out;
}

export function emptyPose(): Pose {
  return {
    hipsY: 0, hipsSwayX: 0, spineZ: 0, chestX: 0, headX: 0, headY: 0,
    leftUpperArmZ: 0, rightUpperArmZ: 0, mouth: 0, blink: 0, lookX: 0, lookY: 0,
  };
}

export function summarize(samples: Float64Array): Stats {
  const sorted = Float64Array.from(samples).sort();
  const n = sorted.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += sorted[i]!;
  return {
    mean: sum / n,
    median: n % 2 ? sorted[(n - 1) / 2]! : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2,
    p95: sorted[Math.min(n - 1, Math.ceil(n * 0.95) - 1)]!,
    min: sorted[0]!,
    max: sorted[n - 1]!,
  };
}

/** Camera framing every implementation uses for `count` avatars on the grid. */
export function benchCamera(count: number): { position: [number, number, number]; target: [number, number, number]; fov: number } {
  const rows = Math.ceil(count / Math.ceil(Math.sqrt(count)));
  const distance = 3 + Math.sqrt(count) * 1.6;
  return { position: [0, 1.4 + distance * 0.25, distance], target: [0, 1, -rows * 0.6], fov: 35 };
}
