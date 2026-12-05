// three-vrm baseline for the VRM.js benchmark scenario.
//
// Exposes `window.__runBench(options)`; scripts/bench.mjs drives it from a
// headless browser. Opening the page by hand with `?avatars=10` also works.
import * as THREE from 'three';
import { GLTFLoader, type GLTFParser } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import { benchCamera, DT, emptyPose, GRID_SPACING, gridHalfExtent, gridPosition, poseAt, summarize, type BenchOptions, type BenchResult } from './scenario.ts';

declare global {
  interface Window {
    __runBench?: (options: BenchOptions) => Promise<BenchResult>;
  }
}

const log = document.querySelector<HTMLDivElement>('#log')!;

async function loadAvatars(url: string, count: number): Promise<VRM[]> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`failed to fetch ${url}: ${response.status}`);
  const data = await response.arrayBuffer();

  // Every avatar is parsed separately so each has its own skeleton, springs
  // and materials, as independent avatars in a real scene would. Decoded
  // textures are shared between parses: 100 copies of the same images would
  // only measure memory pressure, which is not what this benchmark is about.
  const textures = new Map<number, Promise<THREE.Texture>>();
  const loader = new GLTFLoader();
  loader.register((parser: GLTFParser) => ({
    name: 'BENCH_shared_textures',
    loadTexture(index: number) {
      let texture = textures.get(index);
      if (!texture) {
        texture = parser.loadTexture(index) as Promise<THREE.Texture>;
        textures.set(index, texture);
      }
      return texture;
    },
  }));
  loader.register((parser: GLTFParser) => new VRMLoaderPlugin(parser));

  const avatars: VRM[] = [];
  for (let i = 0; i < count; i++) {
    const gltf = await loader.parseAsync(data.slice(0), '');
    const vrm = gltf.userData.vrm as VRM;
    // The load-time optimizations three-vrm's own examples recommend.
    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.combineSkeletons(gltf.scene);
    vrm.scene.traverse((object) => {
      object.frustumCulled = false;
    });
    avatars.push(vrm);
    log.textContent = `loading ${i + 1}/${count}`;
  }
  return avatars;
}

function describeModel(vrm: VRM): BenchResult['model'] {
  let bones = 0;
  vrm.scene.traverse((object) => {
    if ((object as THREE.Bone).isBone) bones++;
  });
  return {
    springJoints: vrm.springBoneManager?.joints.size ?? 0,
    colliders: vrm.springBoneManager?.colliders.length ?? 0,
    bones,
    expressions: vrm.expressionManager?.expressions.length ?? 0,
    constraints: vrm.nodeConstraintManager?.constraints.size ?? 0,
  };
}

function gpuName(renderer: THREE.WebGLRenderer): string {
  const gl = renderer.getContext();
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'unknown';
}

async function runBench(options: BenchOptions): Promise<BenchResult> {
  const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(1);
  renderer.setSize(1280, 720, false);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x12141c);
  const light = new THREE.DirectionalLight(0xffffff, Math.PI);
  light.position.set(1, 1, 1);
  scene.add(light);
  if (options.shadows) {
    // The same light, its shadow camera framing the whole grid (three.js
    // has no automatic fit; VRM.js fits its own).
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    const columns = Math.ceil(Math.sqrt(options.avatars));
    const half = gridHalfExtent(options.avatars) + 1.2;
    const depth = (columns - 1) * GRID_SPACING;
    light.target.position.set(0, 0.8, -depth / 2);
    light.position.copy(light.target.position).add(new THREE.Vector3(1, 1, 1).normalize().multiplyScalar(10));
    scene.add(light.target);
    light.castShadow = true;
    light.shadow.mapSize.set(1024, 1024);
    light.shadow.bias = -0.0005;
    Object.assign(light.shadow.camera, { left: -half, right: half, bottom: -half, top: half, near: 5, far: 15 });
    light.shadow.camera.updateProjectionMatrix();
  }

  const loadStart = performance.now();
  const avatars = await loadAvatars(options.model, options.avatars);
  const loadMs = performance.now() - loadStart;

  const lookTargets: THREE.Object3D[] = [];
  avatars.forEach((vrm, i) => {
    const [x, z] = gridPosition(i, avatars.length);
    vrm.scene.position.set(x, 0, z);
    scene.add(vrm.scene);
    if (options.shadows) {
      vrm.scene.traverse((o) => {
        o.castShadow = true;
        o.receiveShadow = true;
      });
    }
    // Settle the springs at the grid position, as the VRM.js side does.
    vrm.scene.updateMatrixWorld(true);
    vrm.springBoneManager?.reset();
    const target = new THREE.Object3D();
    scene.add(target);
    if (vrm.lookAt) vrm.lookAt.target = target;
    lookTargets.push(target);
  });

  const view = benchCamera(avatars.length);
  const camera = new THREE.PerspectiveCamera(view.fov, 1280 / 720, 0.1, 200);
  camera.position.set(...view.position);
  camera.lookAt(...view.target);

  const pose = emptyPose();
  const applyPose = (frame: number): void => {
    for (let i = 0; i < avatars.length; i++) {
      const vrm = avatars[i]!;
      const [x, z] = gridPosition(i, avatars.length);
      poseAt(frame, i, pose);
      const humanoid = vrm.humanoid;
      const hips = humanoid.getNormalizedBoneNode('hips');
      if (hips) hips.rotation.y = pose.hipsY;
      vrm.scene.position.x = x + pose.hipsSwayX;
      const spine = humanoid.getNormalizedBoneNode('spine');
      if (spine) spine.rotation.z = pose.spineZ;
      const chest = humanoid.getNormalizedBoneNode('chest');
      if (chest) chest.rotation.x = pose.chestX;
      const head = humanoid.getNormalizedBoneNode('head');
      if (head) head.rotation.set(pose.headX, pose.headY, 0);
      const leftArm = humanoid.getNormalizedBoneNode('leftUpperArm');
      if (leftArm) leftArm.rotation.z = pose.leftUpperArmZ;
      const rightArm = humanoid.getNormalizedBoneNode('rightUpperArm');
      if (rightArm) rightArm.rotation.z = pose.rightUpperArmZ;
      vrm.expressionManager?.setValue('aa', pose.mouth);
      vrm.expressionManager?.setValue('blink', pose.blink);
      lookTargets[i]!.position.set(x + pose.lookX, pose.lookY, z + 2);
    }
  };

  const step = (
    frame: number,
    updateOut: Float64Array | null,
    renderOut: Float64Array | null,
    totalOut: Float64Array | null,
    slot: number,
  ): void => {
    const start = performance.now();
    if (options.mode !== 'static') {
      applyPose(frame);
      const t0 = performance.now();
      for (let i = 0; i < avatars.length; i++) {
        const vrm = avatars[i]!;
        if (options.mode === 'full') {
          vrm.update(DT);
        } else {
          // The subset VRM.js implements so far, in vrm.update()'s order.
          vrm.humanoid.update();
          vrm.expressionManager?.update();
          if (options.mode === 'springs') vrm.springBoneManager?.update(DT);
        }
      }
      const t1 = performance.now();
      if (updateOut) updateOut[slot] = t1 - t0;
    }
    if (options.render) {
      const t2 = performance.now();
      renderer.render(scene, camera);
      const t3 = performance.now();
      if (renderOut) renderOut[slot] = t3 - t2;
    }
    if (totalOut) totalOut[slot] = performance.now() - start;
  };

  // Yield between chunks so the page stays responsive and the browser does
  // not flag the tab as hung during long runs.
  const yieldToBrowser = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  log.textContent = 'warming up';
  await yieldToBrowser();
  for (let f = 0; f < options.warmup; f++) {
    step(f, null, null, null, 0);
    if (f % 30 === 29) await yieldToBrowser();
  }

  log.textContent = 'measuring';
  await yieldToBrowser();
  const updateSamples = options.mode === 'static' ? null : new Float64Array(options.frames);
  const renderSamples = options.render ? new Float64Array(options.frames) : null;
  const totalSamples = new Float64Array(options.frames);
  for (let f = 0; f < options.frames; f++) {
    step(options.warmup + f, updateSamples, renderSamples, totalSamples, f);
    if (f % 30 === 29) await yieldToBrowser();
  }

  const result: BenchResult = {
    implementation: `three-vrm (three r${THREE.REVISION})`,
    options,
    model: describeModel(avatars[0]!),
    updateMs: updateSamples ? summarize(updateSamples) : null,
    renderCpuMs: renderSamples ? summarize(renderSamples) : null,
    totalCpuMs: summarize(totalSamples),
    drawCalls: options.render ? renderer.info.render.calls : null,
    triangles: options.render ? renderer.info.render.triangles : null,
    loadMs,
    timerResolutionIsolated: globalThis.crossOriginIsolated === true,
    gpu: gpuName(renderer),
  };
  log.textContent = JSON.stringify(result, null, 2);
  return result;
}

window.__runBench = runBench;

// Manual mode: /three-vrm.html?avatars=10[&model=...&frames=...&render=0]
const params = new URLSearchParams(location.search);
if (params.has('avatars')) {
  void runBench({
    model: params.get('model') ?? '/models/VRM1_Constraint_Twist_Sample.vrm',
    avatars: Number(params.get('avatars')),
    warmup: Number(params.get('warmup') ?? 120),
    frames: Number(params.get('frames') ?? 600),
    render: params.get('render') !== '0',
    mode: (params.get('mode') as BenchOptions['mode'] | null) ?? 'full',
  });
}
