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
// runs VRM.update's steps in its order (humanoid, look-at, expressions, node
// constraints, spring bones). Materials are swapped to unlit after the
// expression update so colour binds carry over; texture transform binds act
// on the (shared) texture objects.
//
// `lookAt` aims the eyes on both sides (a target or yaw / pitch), `animation`
// plays a .vrma at a fixed time (three-vrm-animation + AnimationMixer on the
// reference side), and `firstPerson` draws the first-person view (three-vrm's
// VRMFirstPerson layers).
//
// With `springs`, both sides run the same motion for a number of fixed-step
// frames before rendering, and three-vrm also runs
// springBoneManager.update(dt). Both settle the springs against the first
// frame's pose (VRM.js does this on its first frame; three-vrm via reset()).
//
// With `lighting`, nothing is swapped: three-vrm renders its own MToon
// materials (outlines included) and plain glTF materials as
// MeshStandardMaterial, under the same directional and ambient light that
// VRM.js gets. Without it, VRM.js loads with `unlit: true`.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, type VRM as ThreeVRM, type VRMHumanBoneName } from '@pixiv/three-vrm';
import {
  VRMAnimationLoaderPlugin,
  VRMLookAtQuaternionProxy,
  createVRMAnimationClip,
  type VRMAnimation as ThreeVRMAnimation,
} from '@pixiv/three-vrm-animation';
import { Engine, VRM, VRMAnimation, type HumanBoneName } from '@vrmjs/vrm';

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

export interface Lighting {
  /** Travel direction of the directional light. */
  direction: [number, number, number];
  color: [number, number, number];
  intensity: number;
  ambient: number;
  /** More lights: directional (`position` shining at the origin) or point. */
  extra?: Array<{
    type: 'directional' | 'point';
    position: [number, number, number];
    color: [number, number, number];
    intensity: number;
    distance?: number;
    decay?: number;
  }>;
  hemisphere?: { sky: [number, number, number]; ground: [number, number, number]; intensity: number };
}

/** The directional light's shadow map, with a fixed light camera on both sides. */
export interface ShadowSpec {
  mapSize: number;
  bias: number;
  normalBias: number;
  radius: number;
  camera: {
    target: [number, number, number];
    distance: number;
    left: number;
    right: number;
    bottom: number;
    top: number;
    near: number;
    far: number;
  };
}

export interface LookAtSpec {
  /** World-space point; otherwise yaw / pitch in degrees. */
  target?: [number, number, number];
  yaw?: number;
  pitch?: number;
}

export interface AnimationSpec {
  url: string;
  /** Seconds into the animation. */
  time: number;
}

export interface CompareOptions {
  model: string;
  /** Which VRM.js backend renders our side. Default: WebGPU. */
  backend?: 'webgpu' | 'webgl2';
  lookAt?: LookAtSpec;
  animation?: AnimationSpec;
  /** Draw the first-person view (meshes annotated for it, head removed from 'auto' meshes). */
  firstPerson?: boolean;
  /** Lit rendering (MToon and standard materials) instead of unlit. */
  lighting?: Lighting;
  /**
   * glTF material properties to merge into the model's materials, by
   * material index, before either side loads it (e.g. textures no sample
   * model uses).
   */
  materialPatch?: Record<number, Record<string, unknown>>;
  /** Shadows from the directional light (needs `lighting`). */
  shadow?: ShadowSpec;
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
  /**
   * With `shadow`: the fraction of each side's model pixels that the shadow
   * changes (against the same render without it), so parity cannot pass
   * with no shadow drawn on either side.
   */
  shadowed?: { ours: number; three: number };
  /** PNG of [VRM.js | three.js | silhouette diff]. */
  image: string;
  warnings: readonly string[];
}

declare global {
  interface Window {
    __compare?: (options: CompareOptions) => Promise<CompareResult>;
    __springTrace?: (options: CompareOptions) => Promise<Array<{ frame: number; maxDeg: number; node: string }>>;
    __shaderCheck?: (model: string, backend?: 'webgpu' | 'webgl2') => Promise<ShaderCheck>;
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
  const engine = await Engine.create(canvas, { antialias: false, maxPixelRatio: 1, backend: options.backend ?? 'webgpu' });
  engine.background = [BACKGROUND.r, BACKGROUND.g, BACKGROUND.b, 1];
  engine.camera = { ...options.camera, near: NEAR, far: FAR };
  const lit = options.lighting;
  if (lit) {
    engine.light = { direction: lit.direction, color: lit.color, intensity: lit.intensity };
    engine.ambient = { color: [1, 1, 1], intensity: lit.ambient };
    engine.lights = lit.extra ?? [];
    if (lit.hemisphere) engine.hemisphere = { skyColor: lit.hemisphere.sky, groundColor: lit.hemisphere.ground, intensity: lit.hemisphere.intensity };
  }
  if (options.shadow) engine.shadow = { enabled: true, ...options.shadow };
  const vrm = await VRM.load(options.model, { engine, unlit: !lit, exactSamplers: true });
  if (options.lookAt) {
    if (!vrm.lookAt) throw new Error('model has no lookAt');
    vrm.lookAt.target = options.lookAt.target ?? null;
    vrm.lookAt.yaw = options.lookAt.yaw ?? 0;
    vrm.lookAt.pitch = options.lookAt.pitch ?? 0;
  }
  if (options.firstPerson) vrm.view = 'firstPerson';
  if (options.animation) {
    const animation = await VRMAnimation.load(options.animation.url, { engine });
    vrm.play(animation, { time: options.animation.time, speed: 0 });
  }
  const apply = (pose: PoseSpec): void => {
    for (const [bone, [x, y, z]] of Object.entries(pose.bones ?? {})) vrm.humanoid!.setEuler(bone as HumanBoneName, x, y, z);
    const rest = vrm.humanoid!.restHipsPosition;
    const offset = pose.hipsOffset ?? [0, 0, 0];
    vrm.humanoid!.setHipsPosition(rest[0] + offset[0], rest[1] + offset[1], rest[2] + offset[2]);
    // Expressions the model lacks (VRM 0.x has no "surprised") are skipped
    // on both sides; one side missing one shows up as a colour difference.
    for (const [name, weight] of Object.entries(pose.expressions ?? {})) {
      if (vrm.expressions.has(name)) vrm.expressions.set(name, weight);
    }
  };
  // The first frame uploads resources.
  engine.renderFrame(0);
  await engine.backend.finish();
  if (options.springs) {
    vrm.springs.reset();
    for (let f = 0; f < options.springs.frames; f++) {
      apply(poseAt(options, f));
      engine.renderFrame(options.springs.dt);
      if (f % 30 === 29) await engine.backend.finish();
    }
    await engine.backend.finish();
  } else if (options.pose) {
    apply(options.pose);
  }
  // Read back in the same task as the render, before the browser presents
  // and clears the WebGPU canvas. dt = 0 leaves the springs where they are.
  engine.renderFrame(0);
  const pixels = pixelsOf(canvas);
  if (engine.backend.kind !== (options.backend ?? 'webgpu')) throw new Error(`wrong backend: ${engine.backend.kind}`);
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
  const lit = options.lighting;
  const animated = options.pose !== undefined || options.springs !== undefined || options.lookAt !== undefined || options.animation !== undefined;
  // VRM 0.x always goes through three-vrm: its materials only become MToon
  // (with v0 colours converted) there, and VRM.js always converts them.
  const useVrm = animated || lit !== undefined || options.firstPerson === true || (await isVrm0File(options.model));
  if (useVrm) loader.register((parser) => new VRMLoaderPlugin(parser));
  const gltf = await loader.loadAsync(options.model);
  const vrm = gltf.userData.vrm as ThreeVRM | undefined;
  turnVrm0(gltf);
  if (lit) {
    const light = new THREE.DirectionalLight(new THREE.Color().setRGB(...lit.color, THREE.LinearSRGBColorSpace), lit.intensity);
    light.position.set(-lit.direction[0], -lit.direction[1], -lit.direction[2]);
    scene.add(light, light.target);
    scene.add(new THREE.AmbientLight(0xffffff, lit.ambient));
    const linear = (c: [number, number, number]): THREE.Color => new THREE.Color().setRGB(...c, THREE.LinearSRGBColorSpace);
    for (const e of lit.extra ?? []) {
      const extra =
        e.type === 'point'
          ? new THREE.PointLight(linear(e.color), e.intensity, e.distance ?? 0, e.decay ?? 2)
          : new THREE.DirectionalLight(linear(e.color), e.intensity);
      extra.position.set(...e.position);
      scene.add(extra);
    }
    if (lit.hemisphere) scene.add(new THREE.HemisphereLight(linear(lit.hemisphere.sky), linear(lit.hemisphere.ground), lit.hemisphere.intensity));
    const sh = options.shadow;
    if (sh) {
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFShadowMap;
      const c = sh.camera;
      light.target.position.set(...c.target);
      light.position.set(...c.target).addScaledVector(new THREE.Vector3(...lit.direction).normalize(), -c.distance);
      light.castShadow = true;
      light.shadow.mapSize.set(sh.mapSize, sh.mapSize);
      light.shadow.bias = sh.bias;
      light.shadow.normalBias = sh.normalBias;
      light.shadow.radius = sh.radius;
      Object.assign(light.shadow.camera, { left: c.left, right: c.right, bottom: c.bottom, top: c.top, near: c.near, far: c.far });
      light.shadow.camera.updateProjectionMatrix();
      gltf.scene.traverse((o) => {
        o.castShadow = true;
        o.receiveShadow = true;
      });
    }
  }
  if (vrm && animated) {
    const restHips = vrm.humanoid.getNormalizedBoneNode('hips')!.position.clone();
    if (options.lookAt) {
      if (options.lookAt.target) {
        const target = new THREE.Object3D();
        target.position.set(...options.lookAt.target);
        scene.add(target);
        vrm.lookAt!.target = target;
      } else {
        vrm.lookAt!.yaw = options.lookAt.yaw ?? 0;
        vrm.lookAt!.pitch = options.lookAt.pitch ?? 0;
      }
    }
    if (options.animation) {
      const animationLoader = new GLTFLoader();
      animationLoader.register((parser) => new VRMAnimationLoaderPlugin(parser));
      const animationGltf = await animationLoader.loadAsync(options.animation.url);
      const proxy = new VRMLookAtQuaternionProxy(vrm.lookAt!);
      proxy.name = 'VRMLookAtQuaternionProxy';
      vrm.scene.add(proxy);
      const clip = createVRMAnimationClip((animationGltf.userData.vrmAnimations as ThreeVRMAnimation[])[0]!, vrm);
      const mixer = new THREE.AnimationMixer(vrm.scene);
      mixer.clipAction(clip).play();
      mixer.update(options.animation.time);
    }
    if (options.springs) {
      const springs = vrm.springBoneManager!;
      for (let f = 0; f < options.springs.frames; f++) {
        applyThreePose(vrm, poseAt(options, f), restHips);
        updateThree(vrm, options.springs.dt, () => {
          if (f === 0) {
            gltf.scene.updateMatrixWorld(true);
            springs.reset();
          }
        });
      }
    } else {
      if (options.pose) applyThreePose(vrm, options.pose, restHips);
      updateThree(vrm, 0);
      // three-vrm's look-at reads the head's world matrix as of the previous
      // frame (VRM.js uses the current one). With a static pose, a second
      // frame settles it to what an app shows from then on.
      if (options.lookAt || options.animation) {
        gltf.scene.updateMatrixWorld(true);
        updateThree(vrm, 0);
      }
    }
  }
  if (vrm && options.firstPerson) vrm.firstPerson!.setup();
  // MToon uploads texture transforms (and expression texture binds) to its
  // uniforms only in update().
  for (const material of (gltf.userData.vrmMToonMaterials ?? []) as Array<{ update(delta: number): void }>) material.update(0);
  gltf.scene.traverse((object) => {
    object.frustumCulled = false;
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh || lit) return;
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
  if (vrm && options.firstPerson) {
    camera.layers.enable(vrm.firstPerson!.firstPersonOnlyLayer);
    camera.layers.disable(vrm.firstPerson!.thirdPersonOnlyLayer);
  }
  camera.position.set(...c.position);
  camera.lookAt(...c.target);
  renderer.render(scene, camera);
  return pixelsOf(canvas);
}

/**
 * VRM 0.x on the three-vrm side: VRMUtils.rotateVRM0 (the scene turned half
 * a turn about Y). VRM.js turns the model itself at load time instead.
 */
function turnVrm0(gltf: { scene: THREE.Object3D; parser: { json: { extensions?: Record<string, unknown> } } }): boolean {
  const v0 = !gltf.parser.json.extensions?.VRMC_vrm && gltf.parser.json.extensions?.VRM !== undefined;
  if (v0) gltf.scene.rotation.y = Math.PI;
  return v0;
}

function applyThreePose(vrm: ThreeVRM, pose: PoseSpec, restHips: THREE.Vector3): void {
  // three-vrm poses a VRM 0.x model in its own (-Z facing) frame; VRM.js
  // uses VRM 1.0's for both. Half a turn about Y: x and z negate.
  const s = vrm.meta?.metaVersion === '0' ? -1 : 1;
  for (const [bone, [x, y, z]] of Object.entries(pose.bones ?? {})) {
    const node = vrm.humanoid.getNormalizedBoneNode(bone as VRMHumanBoneName);
    if (!node) throw new Error(`three-vrm: model has no bone "${bone}"`);
    node.rotation.set(s * x, y, s * z, 'XYZ');
  }
  const [ox, oy, oz] = pose.hipsOffset ?? [0, 0, 0];
  vrm.humanoid.getNormalizedBoneNode('hips')!.position.copy(restHips).add(new THREE.Vector3(s * ox, oy, s * oz));
  for (const [name, weight] of Object.entries(pose.expressions ?? {})) {
    if (vrm.expressionManager!.getExpression(name)) vrm.expressionManager!.setValue(name, weight);
  }
}

/** Whether a .vrm URL is VRM 0.x, from its GLB JSON chunk. */
async function isVrm0File(url: string): Promise<boolean> {
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const view = new DataView(bytes.buffer);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + view.getUint32(12, true))));
  return !json.extensions?.VRMC_vrm && json.extensions?.VRM !== undefined;
}

/** VRM.update's steps in its order, with a hook before the spring bones. */
function updateThree(vrm: ThreeVRM, dt: number, beforeSprings?: () => void): void {
  vrm.humanoid.update();
  vrm.lookAt?.update(dt);
  vrm.expressionManager?.update();
  vrm.nodeConstraintManager?.update();
  beforeSprings?.();
  if (dt > 0) vrm.springBoneManager?.update(dt);
}

/** Rewrites a GLB's JSON chunk: deep-merges `patch` into the listed materials. */
async function patchedModel(url: string, patch: Record<number, Record<string, unknown>>): Promise<string> {
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const view = new DataView(bytes.buffer);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)));
  const merge = (target: Record<string, unknown>, source: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(source)) {
      const current = target[key];
      if (value && typeof value === 'object' && !Array.isArray(value) && current && typeof current === 'object') {
        merge(current as Record<string, unknown>, value as Record<string, unknown>);
      } else {
        target[key] = value;
      }
    }
  };
  for (const [index, properties] of Object.entries(patch)) merge(json.materials[Number(index)], properties);
  let text = new TextEncoder().encode(JSON.stringify(json));
  const padded = new Uint8Array((text.length + 3) & ~3).fill(0x20);
  padded.set(text);
  text = padded;
  const rest = bytes.subarray(20 + jsonLength);
  const out = new Uint8Array(20 + text.length + rest.length);
  out.set(bytes.subarray(0, 12));
  const outView = new DataView(out.buffer);
  outView.setUint32(8, out.length, true);
  outView.setUint32(12, text.length, true);
  outView.setUint32(16, 0x4e4f534a, true); // JSON
  out.set(text, 20);
  out.set(rest, 20 + text.length);
  return URL.createObjectURL(new Blob([out], { type: 'model/gltf-binary' }));
}

async function compare(options: CompareOptions): Promise<CompareResult> {
  if (options.materialPatch) options = { ...options, model: await patchedModel(options.model, options.materialPatch) };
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
  if (options.shadow) {
    const plain = { ...options, shadow: undefined };
    const changed = (lit: Uint8ClampedArray, unlit: Uint8ClampedArray, mask: Uint8Array): number => {
      let n = 0, total = 0;
      for (let i = 0; i < mask.length; i++) {
        if (!mask[i]) continue;
        total++;
        let d = 0;
        for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(lit[i * 4 + c]! - unlit[i * 4 + c]!));
        if (d > 8) n++;
      }
      return total === 0 ? 0 : n / total;
    };
    result.shadowed = {
      ours: changed(ours.pixels, (await renderOurs(oursCanvas, plain)).pixels, a),
      three: changed(theirs, await renderThree(threeCanvas, plain), b),
    };
  }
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
  const engine = await Engine.create(canvas, { antialias: false, maxPixelRatio: 1 });
  const ours = await VRM.load(options.model, { engine });
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));
  const gltf = await loader.loadAsync(options.model);
  const theirs = gltf.userData.vrm as ThreeVRM;
  // VRM 0.x: our node rotations are theirs turned half a turn (x, z negated).
  const s = turnVrm0(gltf) ? -1 : 1;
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
    updateThree(theirs, run.dt, () => {
      if (f === 0) {
        gltf.scene.updateMatrixWorld(true);
        theirs.springBoneManager!.reset();
      }
    });

    const trs = ours.nodeTransforms;
    let maxDeg = 0;
    let worst = -1;
    for (const n of jointNodes) {
      const q = nodes[n]!.quaternion;
      const d = Math.abs(s * q.x * trs[n * 10 + 3]! + q.y * trs[n * 10 + 4]! + s * q.z * trs[n * 10 + 5]! + q.w * trs[n * 10 + 6]!);
      const deg = (2 * Math.acos(Math.min(1, d)) * 180) / Math.PI;
      if (deg > maxDeg) (maxDeg = deg), (worst = n);
    }
    out.push({ frame: f, maxDeg, node: worst >= 0 ? nodes[worst]!.name : '' });
  }
  engine.dispose();
  return out;
}

export interface ShaderCheck {
  /** Covered pixels with the built-in shader. */
  covered: number;
  /** Fraction of covered pixels that came out exactly the user colour with a finalHook override. */
  userColorFraction: number;
  /** Fraction of covered pixels that changed when the shading ramp was forced to fully lit. */
  shadingChangedFraction: number;
  /** Covered pixels after switching back to the built-in shader that match the first render. */
  restoredFraction: number;
}

/**
 * Custom shader hooks end to end: a finalHook that outputs a per-material
 * user colour, a shadingHook that removes the toon shade, then the built-in
 * shader again. Also compiles a broken shader, whose error must reach the
 * console (the caller checks for it).
 */
async function shaderCheck(model: string, backend: 'webgpu' | 'webgl2' = 'webgpu'): Promise<ShaderCheck> {
  const canvas = document.querySelector<HTMLCanvasElement>('#ours')!;
  sizeCanvas(canvas, 320, 480);
  const engine = await Engine.create(canvas, { antialias: false, maxPixelRatio: 1, backend });
  engine.background = [BACKGROUND.r, BACKGROUND.g, BACKGROUND.b, 1];
  engine.camera = { position: [0, 0.85, 3.4], target: [0, 0.8, 0], fov: 30, near: NEAR, far: FAR };
  engine.light = { direction: [-0.8, -0.3, 0.2], color: [1, 1, 1], intensity: Math.PI };
  const vrm = await VRM.load(model, { engine });
  const render = async (): Promise<Uint8ClampedArray> => {
    engine.renderFrame(0);
    const pixels = pixelsOf(canvas);
    await engine.backend.finish();
    return pixels;
  };
  await render();
  const base = await render();
  const mask = coverage(base);
  const covered = mask.reduce((n, v) => n + v, 0);
  const fraction = (pixels: Uint8ClampedArray, test: (i: number) => boolean): number => {
    let n = 0;
    for (let i = 0; i < mask.length; i++) if (mask[i] && test(i)) n++;
    return covered ? n / covered : 0;
  };

  const flat = engine.createShader(/* wgsl */ `
    fn finalHook(s: Surface, color: vec4f) -> vec4f {
      return vec4f(userParam(s, 0u).rgb, 1.0);
    }`);
  vrm.materials.setShader(flat);
  vrm.materials.setUser([1, 0, 0, 0]);
  await render();
  const red = await render();
  const userColorFraction = fraction(red, (i) => red[i * 4] === 255 && red[i * 4 + 1] === 0 && red[i * 4 + 2] === 0);

  const lit = engine.createShader(/* wgsl */ `
    fn shadingHook(s: Surface, dotNL: f32, shift: f32, toony: f32) -> f32 { return 1.0; }`);
  vrm.materials.setShader(lit);
  await render();
  const bright = await render();
  const changed = (a: Uint8ClampedArray, b: Uint8ClampedArray, i: number): boolean =>
    Math.max(Math.abs(a[i * 4]! - b[i * 4]!), Math.abs(a[i * 4 + 1]! - b[i * 4 + 1]!), Math.abs(a[i * 4 + 2]! - b[i * 4 + 2]!)) > 2;
  const shadingChangedFraction = fraction(bright, (i) => changed(bright, base, i));

  vrm.materials.setShader(null);
  await render();
  const restored = await render();
  const restoredFraction = fraction(restored, (i) => !changed(restored, base, i));

  engine.createShader('fn finalHook(s: Surface, color: vec4f) -> vec4f { return color.rgb; }');
  await render();
  await new Promise((resolve) => setTimeout(resolve, 200));
  engine.dispose();
  return { covered, userColorFraction, shadingChangedFraction, restoredFraction };
}

window.__compare = compare;
window.__shaderCheck = shaderCheck;
window.__springTrace = springTrace;
