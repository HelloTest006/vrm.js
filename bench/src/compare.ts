// Golden comparison: renders one model with VRM.js (WebGPU) and with plain
// three.js GLTFLoader (WebGL) from the same camera, then compares them.
//
// M1 draws every material unlit (base colour x texture). three.js only does
// that for materials with the KHR_materials_unlit fallback; plain PBR
// materials would come out black in an unlit scene. So the reference swaps
// every material for its unlit equivalent, keeping texture, texture
// transform, alpha mode and sidedness. Both silhouettes and colours should
// then agree.
//
// With a `pose`, the reference is three-vrm: normalized bone rotations, the
// hips position and expression weights are set on both sides, and three-vrm
// runs only humanoid.update() and expressionManager.update() (no spring
// bones, constraints or look-at, which VRM.js does not have yet). Materials
// are swapped to unlit after the expression update so colour binds carry
// over; texture transform binds act on the (shared) texture objects.
//
// With `springs`, both sides run the same motion for a number of fixed-step
// frames before rendering, and three-vrm also runs
// springBoneManager.update(dt). Both settle the springs against the first
// frame's pose (VRM.js does this on its first frame; three-vrm via reset()).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, type VRM as ThreeVRM, type VRMHumanBoneName } from '@pixiv/three-vrm';
import { Engine, VRM, type HumanBoneName } from '@vrmjs/vrm';

export interface CompareCamera {
  position: [number, number, number];
  target: [number, number, number];
  fov: number;
}

export interface PoseSpec {
  /** Normalized bone rotations as Euler angles in radians (three.js 'XYZ' order). */
  bones?: Partial<Record<HumanBoneName, [number, number, number]>>;
  /** Added to the rest hips position (avatar space). */
  hipsOffset?: [number, number, number];
  expressions?: Record<string, number>;
}

export interface SpringRun {
  /** Frames simulated before rendering. */
  frames: number;
  /** Fixed step in seconds. */
  dt: number;
}

export interface CompareOptions {
  model: string;
  width: number;
  height: number;
  camera: CompareCamera;
  pose?: PoseSpec;
  /** Simulate spring bones under a swinging, turning motion (on top of `pose`). */
  springs?: SpringRun;
}

/**
 * The pose for `frame`: the static pose eased in over 0.4 s, plus a hips
 * swing and turn that throws hair and skirts around.
 */
function poseAt(options: CompareOptions, frame: number): PoseSpec {
  const base = options.pose ?? {};
  if (!options.springs) return base;
  const t = frame * options.springs.dt;
  const ramp = Math.min(1, t / 0.4);
  const bones: NonNullable<PoseSpec['bones']> = {};
  for (const [bone, [x, y, z]] of Object.entries(base.bones ?? {})) bones[bone as HumanBoneName] = [x * ramp, y * ramp, z * ramp];
  bones.hips = [0, 0.7 * Math.sin(t * 5), 0.1 * Math.sin(t * 3)];
  const offset = base.hipsOffset ?? [0, 0, 0];
  return {
    bones,
    hipsOffset: [offset[0] * ramp + 0.12 * Math.sin(t * 7), offset[1] * ramp + 0.04 * Math.abs(Math.sin(t * 7)), offset[2] * ramp],
    expressions: base.expressions,
  };
}

export interface CompareResult {
  /** Intersection over union of the two silhouettes. */
  iou: number;
  oursPixels: number;
  threePixels: number;
  /** Mean absolute per-channel difference (0-255) where both drew the model. */
  meanColorDiff: number;
  /** Fraction of shared pixels whose largest channel difference exceeds 48. */
  colorOutlierFraction: number;
  /** PNG of [VRM.js | three.js | silhouette diff]. */
  image: string;
  warnings: readonly string[];
}

declare global {
  interface Window {
    __compare?: (options: CompareOptions) => Promise<CompareResult>;
    __springTrace?: (options: CompareOptions) => Promise<Array<{ frame: number; maxDeg: number; node: string }>>;
  }
}

const BACKGROUND = { r: 0.07, g: 0.08, b: 0.11 };
const NEAR = 0.05;
const FAR = 100;

function sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number): void {
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  canvas.width = width;
  canvas.height = height;
}

function pixelsOf(source: HTMLCanvasElement): Uint8ClampedArray {
  const copy = document.createElement('canvas');
  copy.width = source.width;
  copy.height = source.height;
  const ctx = copy.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(source, 0, 0);
  return ctx.getImageData(0, 0, copy.width, copy.height).data;
}

/** A pixel is covered when it differs clearly from the background (read from the top-left corner). */
function coverage(pixels: Uint8ClampedArray): Uint8Array {
  const mask = new Uint8Array(pixels.length / 4);
  const [br, bg, bb] = [pixels[0]!, pixels[1]!, pixels[2]!];
  for (let i = 0; i < mask.length; i++) {
    const d = Math.max(Math.abs(pixels[i * 4]! - br), Math.abs(pixels[i * 4 + 1]! - bg), Math.abs(pixels[i * 4 + 2]! - bb));
    mask[i] = d > 8 ? 1 : 0;
  }
  return mask;
}

async function renderOurs(canvas: HTMLCanvasElement, options: CompareOptions): Promise<{ pixels: Uint8ClampedArray; warnings: readonly string[] }> {
  sizeCanvas(canvas, options.width, options.height);
  const engine = await Engine.create(canvas, { maxPixelRatio: 1 });
  engine.background = [BACKGROUND.r, BACKGROUND.g, BACKGROUND.b, 1];
  engine.camera = { ...options.camera, near: NEAR, far: FAR };
  const vrm = await VRM.load(options.model, { engine });
  const device = (engine.backend as unknown as { device: GPUDevice }).device;
  const apply = (pose: PoseSpec): void => {
    for (const [bone, [x, y, z]] of Object.entries(pose.bones ?? {})) vrm.humanoid!.setEuler(bone as HumanBoneName, x, y, z);
    const rest = vrm.humanoid!.restHipsPosition;
    const offset = pose.hipsOffset ?? [0, 0, 0];
    vrm.humanoid!.setHipsPosition(rest[0] + offset[0], rest[1] + offset[1], rest[2] + offset[2]);
    for (const [name, weight] of Object.entries(pose.expressions ?? {})) {
      if (!vrm.expressions.has(name)) throw new Error(`model has no expression "${name}"`);
      vrm.expressions.set(name, weight);
    }
  };
  // The first frame uploads resources.
  engine.renderFrame(0);
  await device.queue.onSubmittedWorkDone();
  if (options.springs) {
    vrm.springs.reset();
    for (let f = 0; f < options.springs.frames; f++) {
      apply(poseAt(options, f));
      engine.renderFrame(options.springs.dt);
      if (f % 30 === 29) await device.queue.onSubmittedWorkDone();
    }
    await device.queue.onSubmittedWorkDone();
  } else if (options.pose) {
    apply(options.pose);
  }
  // Read back in the same task as the render, before the browser presents
  // and clears the WebGPU canvas. dt = 0 leaves the springs where they are.
  engine.renderFrame(0);
  const pixels = pixelsOf(canvas);
  return { pixels, warnings: vrm.warnings };
}

async function renderThree(canvas: HTMLCanvasElement, options: CompareOptions): Promise<Uint8ClampedArray> {
  sizeCanvas(canvas, options.width, options.height);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(options.width, options.height, false);
  const scene = new THREE.Scene();
  // Our clear colour is written to the framebuffer as-is (sRGB); give three
  // the same sRGB value.
  scene.background = new THREE.Color().setRGB(BACKGROUND.r, BACKGROUND.g, BACKGROUND.b, THREE.SRGBColorSpace);
  const loader = new GLTFLoader();
  const useVrm = options.pose !== undefined || options.springs !== undefined;
  if (useVrm) loader.register((parser) => new VRMLoaderPlugin(parser));
  const gltf = await loader.loadAsync(options.model);
  if (useVrm) {
    const vrm = gltf.userData.vrm as ThreeVRM;
    const restHips = vrm.humanoid.getNormalizedBoneNode('hips')!.position.clone();
    if (options.springs) {
      const springs = vrm.springBoneManager!;
      for (let f = 0; f < options.springs.frames; f++) {
        applyThreePose(vrm, poseAt(options, f), restHips);
        if (f === 0) {
          gltf.scene.updateMatrixWorld(true);
          springs.reset();
        }
        springs.update(options.springs.dt);
      }
    } else {
      applyThreePose(vrm, options.pose!, restHips);
    }
  }
  gltf.scene.traverse((object) => {
    object.frustumCulled = false;
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    const toUnlit = (source: THREE.Material): THREE.Material => {
      const m = source as THREE.MeshStandardMaterial;
      // three-vrm's MToon outline pass has no counterpart yet (M4).
      if ((source as { isOutline?: boolean }).isOutline) return new THREE.MeshBasicMaterial({ visible: false });
      return new THREE.MeshBasicMaterial({
        color: m.color,
        map: m.map,
        opacity: m.opacity,
        transparent: m.transparent,
        alphaTest: m.alphaTest,
        side: m.side,
        depthWrite: m.depthWrite,
      });
    };
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(toUnlit) : toUnlit(mesh.material);
  });
  scene.add(gltf.scene);
  const { camera: c } = options;
  const camera = new THREE.PerspectiveCamera(c.fov, options.width / options.height, NEAR, FAR);
  camera.position.set(...c.position);
  camera.lookAt(...c.target);
  renderer.render(scene, camera);
  return pixelsOf(canvas);
}

function applyThreePose(vrm: ThreeVRM, pose: PoseSpec, restHips: THREE.Vector3): void {
  for (const [bone, [x, y, z]] of Object.entries(pose.bones ?? {})) {
    const node = vrm.humanoid.getNormalizedBoneNode(bone as VRMHumanBoneName);
    if (!node) throw new Error(`three-vrm: model has no bone "${bone}"`);
    node.rotation.set(x, y, z, 'XYZ');
  }
  vrm.humanoid.getNormalizedBoneNode('hips')!.position.copy(restHips).add(new THREE.Vector3(...(pose.hipsOffset ?? [0, 0, 0])));
  for (const [name, weight] of Object.entries(pose.expressions ?? {})) vrm.expressionManager!.setValue(name, weight);
  vrm.humanoid.update();
  vrm.expressionManager!.update();
}

async function compare(options: CompareOptions): Promise<CompareResult> {
  const oursCanvas = document.querySelector<HTMLCanvasElement>('#ours')!;
  const threeCanvas = document.querySelector<HTMLCanvasElement>('#three')!;
  const ours = await renderOurs(oursCanvas, options);
  const theirs = await renderThree(threeCanvas, options);

  const a = coverage(ours.pixels);
  const b = coverage(theirs);
  let both = 0, either = 0, oursPixels = 0, threePixels = 0, diffSum = 0, outliers = 0;
  for (let i = 0; i < a.length; i++) {
    oursPixels += a[i]!;
    threePixels += b[i]!;
    if (a[i] || b[i]) either++;
    if (a[i] && b[i]) {
      both++;
      let maxDiff = 0;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(ours.pixels[i * 4 + c]! - theirs[i * 4 + c]!);
        diffSum += d;
        maxDiff = Math.max(maxDiff, d);
      }
      if (maxDiff > 48) outliers++;
    }
  }

  // Side-by-side image: ours | three | diff (grey = both, red = only VRM.js, cyan = only three.js).
  const { width: w, height: h } = options;
  const out = document.createElement('canvas');
  out.width = w * 3;
  out.height = h;
  const ctx = out.getContext('2d')!;
  // Use the pixels captured at render time: the WebGPU canvas is cleared
  // once the browser presents it.
  ctx.putImageData(new ImageData(new Uint8ClampedArray(ours.pixels), w, h), 0, 0);
  ctx.putImageData(new ImageData(new Uint8ClampedArray(theirs), w, h), w, 0);
  const diff = ctx.createImageData(w, h);
  for (let i = 0; i < a.length; i++) {
    const [r, g, bl] = a[i] && b[i] ? [90, 90, 90] : a[i] ? [255, 40, 40] : b[i] ? [40, 220, 255] : [18, 20, 28];
    diff.data.set([r, g, bl, 255], i * 4);
  }
  ctx.putImageData(diff, w * 2, 0);

  const result: CompareResult = {
    iou: either === 0 ? 0 : both / either,
    oursPixels,
    threePixels,
    meanColorDiff: both === 0 ? 0 : diffSum / (both * 3),
    colorOutlierFraction: both === 0 ? 0 : outliers / both,
    image: out.toDataURL('image/png'),
    warnings: ours.warnings,
  };
  document.querySelector('#log')!.textContent = JSON.stringify({ ...result, image: undefined }, null, 2);
  return result;
}

/**
 * Diagnostic: steps both implementations side by side (no rendering on the
 * three.js side) and reports, per frame, the largest angle in degrees between
 * corresponding spring joint rotations, and which joint it was.
 */
async function springTrace(options: CompareOptions): Promise<Array<{ frame: number; maxDeg: number; node: string }>> {
  const canvas = document.querySelector<HTMLCanvasElement>('#ours')!;
  sizeCanvas(canvas, 64, 64);
  const engine = await Engine.create(canvas, { maxPixelRatio: 1 });
  const ours = await VRM.load(options.model, { engine });
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));
  const gltf = await loader.loadAsync(options.model);
  const theirs = gltf.userData.vrm as ThreeVRM;
  const nodes = (await gltf.parser.getDependencies('node')) as THREE.Object3D[];
  const restHips = theirs.humanoid.getNormalizedBoneNode('hips')!.position.clone();
  const jointNodes = new Set<number>();
  for (const joint of theirs.springBoneManager!.joints) jointNodes.add(nodes.indexOf(joint.bone));

  engine.renderFrame(0);
  ours.springs.reset();
  const run = options.springs!;
  const out: Array<{ frame: number; maxDeg: number; node: string }> = [];
  for (let f = 0; f < run.frames; f++) {
    const pose = poseAt(options, f);
    for (const [bone, [x, y, z]] of Object.entries(pose.bones ?? {})) ours.humanoid!.setEuler(bone as HumanBoneName, x, y, z);
    const rest = ours.humanoid!.restHipsPosition;
    const o = pose.hipsOffset ?? [0, 0, 0];
    ours.humanoid!.setHipsPosition(rest[0] + o[0], rest[1] + o[1], rest[2] + o[2]);
    engine.renderFrame(run.dt);
    applyThreePose(theirs, pose, restHips);
    if (f === 0) {
      gltf.scene.updateMatrixWorld(true);
      theirs.springBoneManager!.reset();
    }
    theirs.springBoneManager!.update(run.dt);

    const trs = ours.nodeTransforms;
    let maxDeg = 0;
    let worst = -1;
    for (const n of jointNodes) {
      const q = nodes[n]!.quaternion;
      const d = Math.abs(q.x * trs[n * 10 + 3]! + q.y * trs[n * 10 + 4]! + q.z * trs[n * 10 + 5]! + q.w * trs[n * 10 + 6]!);
      const deg = (2 * Math.acos(Math.min(1, d)) * 180) / Math.PI;
      if (deg > maxDeg) (maxDeg = deg), (worst = n);
    }
    out.push({ frame: f, maxDeg, node: worst >= 0 ? nodes[worst]!.name : '' });
  }
  engine.dispose();
  return out;
}

window.__compare = compare;
window.__springTrace = springTrace;
