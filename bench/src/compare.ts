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

export interface CompareOptions {
  model: string;
  width: number;
  height: number;
  camera: CompareCamera;
  pose?: PoseSpec;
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
  const pose = options.pose;
  if (pose) {
    for (const [bone, [x, y, z]] of Object.entries(pose.bones ?? {})) vrm.humanoid!.setEuler(bone as HumanBoneName, x, y, z);
    const rest = vrm.humanoid!.restHipsPosition;
    const offset = pose.hipsOffset ?? [0, 0, 0];
    vrm.humanoid!.setHipsPosition(rest[0] + offset[0], rest[1] + offset[1], rest[2] + offset[2]);
    for (const [name, weight] of Object.entries(pose.expressions ?? {})) {
      if (!vrm.expressions.has(name)) throw new Error(`model has no expression "${name}"`);
      vrm.expressions.set(name, weight);
    }
  }
  // Two frames: the first uploads resources; read back the second in the
  // same task, before the browser presents and clears the WebGPU canvas.
  engine.renderFrame(0);
  await (engine.backend as unknown as { device: GPUDevice }).device.queue.onSubmittedWorkDone();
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
  if (options.pose) loader.register((parser) => new VRMLoaderPlugin(parser));
  const gltf = await loader.loadAsync(options.model);
  if (options.pose) applyThreePose(gltf.userData.vrm as ThreeVRM, options.pose);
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

function applyThreePose(vrm: ThreeVRM, pose: PoseSpec): void {
  for (const [bone, [x, y, z]] of Object.entries(pose.bones ?? {})) {
    const node = vrm.humanoid.getNormalizedBoneNode(bone as VRMHumanBoneName);
    if (!node) throw new Error(`three-vrm: model has no bone "${bone}"`);
    node.rotation.set(x, y, z, 'XYZ');
  }
  if (pose.hipsOffset) vrm.humanoid.getNormalizedBoneNode('hips')!.position.add(new THREE.Vector3(...pose.hipsOffset));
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

window.__compare = compare;
