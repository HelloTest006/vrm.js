// Golden test: renders each sample model with VRM.js and with three.js from
// the same cameras and compares silhouettes and colours.
//   node scripts/golden.mjs [--headed] [--only view] [--model name]
// Writes side-by-side images to build/golden/.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { launchBrowser, watchErrors } from './lib/browser.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const headed = process.argv.includes('--headed');
// --only <substring>: run just the views whose name contains it.
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
// --model <substring>: run just the models whose file name contains it.
// --backend webgl2 renders VRM.js with the WebGL2 backend (default: WebGPU).
const backend = process.argv.includes('--backend') ? process.argv[process.argv.indexOf('--backend') + 1] : 'webgpu';
const onlyModel = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1] : null;
const outDir = join(root, 'build/golden');

// AliciaSolid is VRM 0.x (0.51): converted on load, compared against
// three-vrm with rotateVRM0.
const MODELS = ['VRM1_Constraint_Twist_Sample.vrm', 'Seed-san.vrm', 'AliciaSolid_vrm-0.51.vrm'];
const ASSETS = [...MODELS, 'test.vrma'];
const VIEWS = {
  full: { width: 480, height: 640, camera: { position: [0, 0.85, 3.4], target: [0, 0.8, 0], fov: 30 } },
  face: { width: 480, height: 480, camera: { position: [0.25, 1.42, 0.8], target: [0, 1.36, 0], fov: 30 } },
  back: { width: 480, height: 640, camera: { position: [-1.2, 1.3, -3.0], target: [0, 0.8, 0], fov: 30 } },
};

// Posed and emoting comparisons against three-vrm (normalized pose,
// expressions with their overrides and binary snapping).
const POSE = {
  bones: {
    spine: [0.1, 0.3, 0],
    chest: [0, 0.15, 0.05],
    neck: [0.15, 0, 0],
    head: [0.1, -0.4, 0.2],
    leftUpperArm: [0, 0, -1.2],
    leftLowerArm: [0, -1.0, 0],
    leftHand: [0.4, 0, 0.3],
    rightUpperArm: [0.3, 0.2, 1.1],
    rightLowerArm: [0, 1.4, 0],
    leftUpperLeg: [-0.6, 0, 0.1],
    leftLowerLeg: [1.0, 0, 0],
    rightUpperLeg: [0.3, 0, -0.1],
    leftIndexProximal: [0, 0, 0.8],
    rightThumbProximal: [0, 0.5, 0],
  },
  hipsOffset: [0.05, -0.1, 0.1],
};
const EXPRESSIONS = { happy: 0.7, aa: 0.8, blink: 0.4, blinkLeft: 0.6, surprised: 0.3 };
const POSED_VIEWS = {
  posed: { ...VIEWS.full, pose: POSE },
  'posed-back': { ...VIEWS.back, pose: POSE },
  emote: { ...VIEWS.face, pose: { expressions: EXPRESSIONS } },
  'emote-posed': { ...VIEWS.face, pose: { ...POSE, expressions: EXPRESSIONS } },
};

// Spring bones against three-vrm: the same swinging, turning motion on both
// sides, simulated at a fixed step, rendered mid-swing.
const SPRING_RUN = { frames: 50, dt: 1 / 60 };
const SPRING_VIEWS = {
  springs: { ...VIEWS.full, springs: SPRING_RUN },
  'springs-back': { ...VIEWS.back, springs: SPRING_RUN },
  'springs-posed': { ...VIEWS.full, pose: POSE, springs: { frames: 90, dt: 1 / 60 } },
};

// MToon against three-vrm's own materials and outlines, under one
// directional light from the front right and a dim ambient light.
const LIGHTING = { direction: [-0.6, -0.5, -0.62], color: [1, 1, 1], intensity: Math.PI, ambient: 0.6 };
const LIT_VIEWS = {
  lit: { ...VIEWS.full, lighting: LIGHTING },
  'lit-face': { ...VIEWS.face, lighting: LIGHTING },
  'lit-back': { ...VIEWS.back, lighting: LIGHTING },
  'lit-emote-posed': { ...VIEWS.face, pose: { ...POSE, expressions: EXPRESSIONS }, lighting: LIGHTING },
};

// Point lights, extra lights and a hemisphere light against three.js
// (PointLight with its distance falloff, DirectionalLight, HemisphereLight).
const POINT = { type: 'point', position: [0.8, 1.6, 1.2], color: [1, 0.85, 0.7], intensity: 12, distance: 6, decay: 2 };
const FILL = { type: 'directional', position: [3, 1, -2], color: [0.4, 0.5, 1], intensity: 1.5 };
const DIM = { ...LIGHTING, intensity: 1, ambient: 0.1 };
const LIGHT_VIEWS = {
  'light-point': { ...VIEWS.full, lighting: { ...DIM, extra: [POINT] } },
  'light-point-face': { ...VIEWS.face, pose: POSE, lighting: { ...DIM, intensity: 0.3, extra: [{ ...POINT, position: [-0.3, 1.5, 0.5], intensity: 2, distance: 0 }] } },
  'light-multi': { ...VIEWS.back, lighting: { ...DIM, extra: [POINT, FILL, { ...POINT, position: [-1, 0.4, -1.5], color: [0.3, 1, 0.4], intensity: 6 }] } },
  'light-hemisphere': { ...VIEWS.full, lighting: { ...DIM, hemisphere: { sky: [0.6, 0.8, 1], ground: [0.5, 0.3, 0.1], intensity: 2 } } },
};

// M6: the directional light's shadow map against three.js PCFShadowMap, with
// three-vrm's MToon multiplying it into its shading term.
const SHADOW = {
  mapSize: 1024,
  bias: -0.0005,
  normalBias: 0,
  radius: 2,
  camera: { target: [0, 0.9, 0], distance: 3, left: -1, right: 1, bottom: -1.1, top: 1.1, near: 0.1, far: 6 },
};
const SHADOW_VIEWS = {
  shadow: { ...VIEWS.full, pose: POSE, lighting: LIGHTING, shadow: SHADOW },
  'shadow-face': { ...VIEWS.face, pose: POSE, lighting: LIGHTING, shadow: SHADOW },
  'shadow-back': { ...VIEWS.back, pose: POSE, lighting: LIGHTING, shadow: SHADOW },
};

// M6: glTF metallic-roughness textures (MeshStandardMaterial roughnessMap,
// metalnessMap, aoMap). No sample model has them, so Seed-san's standard
// materials (backpack, metal parts) get some of its textures patched in on
// both sides. Seed-san only.
const PBR_PATCH = {
  9: { pbrMetallicRoughness: { metallicRoughnessTexture: { index: 10 } }, occlusionTexture: { index: 2, strength: 0.8 } },
  13: { pbrMetallicRoughness: { metallicRoughnessTexture: { index: 2 } }, occlusionTexture: { index: 10 } },
  14: { pbrMetallicRoughness: { metallicRoughnessTexture: { index: 10 } }, occlusionTexture: { index: 2, strength: 0.5 } },
  15: { pbrMetallicRoughness: { metallicFactor: 0.6, metallicRoughnessTexture: { index: 2 } } },
};
// The physical extensions (three.js MeshPhysicalMaterial): clearcoat, index
// of refraction and specular factors on the same materials. They cover few
// pixels, so these views get a tighter colour limit: without the extensions
// the difference is 0.33 and 0.44.
const PHYSICAL_PATCH = {
  9: { extensions: { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatRoughnessFactor: 0.1 } } },
  13: {
    pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.35 },
    extensions: { KHR_materials_ior: { ior: 2.2 }, KHR_materials_clearcoat: { clearcoatFactor: 0.6, clearcoatRoughnessFactor: 0.4 } },
  },
  14: {
    pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.3 },
    extensions: { KHR_materials_specular: { specularFactor: 0.5, specularColorFactor: [1, 0.3, 0.2] }, KHR_materials_ior: { ior: 1.9 } },
  },
  15: { pbrMetallicRoughness: { metallicFactor: 0.5, roughnessFactor: 0.4 }, extensions: { KHR_materials_specular: { specularFactor: 0.2 } } },
};
const PBR_VIEWS = {
  pbr: { ...VIEWS.full, lighting: LIGHTING, materialPatch: PBR_PATCH, onlyModel: 'Seed-san.vrm' },
  'pbr-back': { ...VIEWS.back, lighting: LIGHTING, materialPatch: PBR_PATCH, onlyModel: 'Seed-san.vrm' },
  physical: { ...VIEWS.full, lighting: LIGHTING, materialPatch: PHYSICAL_PATCH, onlyModel: 'Seed-san.vrm', maxColorDiff: 0.2 },
  'physical-back': { ...VIEWS.back, lighting: LIGHTING, materialPatch: PHYSICAL_PATCH, onlyModel: 'Seed-san.vrm', maxColorDiff: 0.25 },
};

// M5 against three-vrm: look-at (a target, also with the head turned, and
// raw yaw / pitch), the first-person view, and a VRM animation sampled
// mid-clip by three-vrm-animation. Node constraints run in every posed view.
const LOOK_VIEWS = {
  'look-target': { ...VIEWS.face, lookAt: { target: [0.5, 1.65, 0.9] } },
  'look-posed': { ...VIEWS.face, pose: POSE, lookAt: { target: [-0.4, 1.2, 1.0] } },
  'look-yaw-pitch': { ...VIEWS.face, lookAt: { yaw: -20, pitch: 12 } },
  'first-person': { ...VIEWS.full, firstPerson: true },
  'first-person-back': { ...VIEWS.back, firstPerson: true },
  // test.vrma moves the right upper arm (0-1 s), then "happy" (1-2 s), then the gaze (2-3 s).
  vrma: { ...VIEWS.full, animation: { url: '/models/test.vrma', time: 0.7 } },
  'vrma-expression': { ...VIEWS.face, animation: { url: '/models/test.vrma', time: 1.3 } },
  'vrma-look': { ...VIEWS.face, animation: { url: '/models/test.vrma', time: 2.2 } },
};

// On the reference machine both renderers agree to the pixel (IoU >= 0.9999,
// mean colour diff < 0.01). The margins allow for rasterization and
// filtering differences between GPU vendors, not for real regressions.
const MIN_IOU = 0.995;
const MAX_MEAN_COLOR_DIFF = 2;
const MAX_COLOR_OUTLIERS = 0.005;

for (const model of ASSETS) {
  if (!existsSync(join(root, 'bench/public/models', model))) {
    console.error(`Missing bench/public/models/${model}. Run: pnpm bench:fetch`);
    process.exit(1);
  }
}
mkdirSync(outDir, { recursive: true });

const server = await createServer({ root: join(root, 'bench'), logLevel: 'error', server: { port: 0 } });
await server.listen();
const { port } = server.httpServer.address();
const { browser, channel } = await launchBrowser({ headed });
console.log(`browser: ${channel} ${browser.version()}${headed ? '' : ' (headless)'}, VRM.js backend: ${backend}\n`);

let failed = false;
try {
  for (const model of MODELS) {
    if (onlyModel && !model.includes(onlyModel)) continue;
    for (const [view, setup] of Object.entries({ ...VIEWS, ...POSED_VIEWS, ...SPRING_VIEWS, ...LIT_VIEWS, ...LOOK_VIEWS, ...SHADOW_VIEWS, ...PBR_VIEWS, ...LIGHT_VIEWS })) {
      if (only && !view.includes(only)) continue;
      if (setup.onlyModel && setup.onlyModel !== model) continue;
      // A fresh page per comparison, so each starts from a clean GPU device.
      const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
      const errors = watchErrors(page);
      await page.goto(`http://localhost:${port}/compare.html`);
      await page.waitForFunction(() => typeof window.__compare === 'function');
      const result = await page.evaluate((options) => window.__compare(options), { model: `/models/${model}`, backend, ...setup });
      await page.close();

      const file = join(outDir, `${model.replace(/\.vrm$/, '')}-${view}.png`);
      writeFileSync(file, Buffer.from(result.image.split(',')[1], 'base64'));

      const maxColorDiff = setup.maxColorDiff ?? MAX_MEAN_COLOR_DIFF;
      const checks = [
        [`silhouette IoU ${result.iou.toFixed(4)} >= ${MIN_IOU}`, result.iou >= MIN_IOU],
        [`mean colour diff ${result.meanColorDiff.toFixed(2)} <= ${maxColorDiff}`, result.meanColorDiff <= maxColorDiff],
        [
          `colour outliers ${(result.colorOutlierFraction * 100).toFixed(2)}% <= ${MAX_COLOR_OUTLIERS * 100}%`,
          result.colorOutlierFraction <= MAX_COLOR_OUTLIERS,
        ],
        ['model covers > 1% of the view', result.oursPixels > setup.width * setup.height * 0.01],
        ...(result.shadowed
          ? [[
              `shadow changes ${(result.shadowed.ours * 100).toFixed(1)}% of pixels (three.js ${(result.shadowed.three * 100).toFixed(1)}%), >= 2%, within 1%`,
              result.shadowed.ours >= 0.02 && Math.abs(result.shadowed.ours - result.shadowed.three) <= 0.01,
            ]]
          : []),
        ['no console errors', errors.length === 0],
        ['no load warnings', result.warnings.length === 0],
      ];
      console.log(`${model} / ${view}   (${result.oursPixels} px vs ${result.threePixels} px)`);
      for (const [name, ok] of checks) {
        console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
        if (!ok) failed = true;
      }
      for (const error of errors) console.log(`  console: ${error}`);
      for (const warning of result.warnings) console.log(`  warning: ${warning}`);
    }
  }
  if (!only || 'shader'.includes(only)) {
    // Custom shader hooks (see shaderCheck in bench/src/compare.ts).
    const model = MODELS[0];
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
    const errors = watchErrors(page);
    await page.goto(`http://localhost:${port}/compare.html`);
    await page.waitForFunction(() => typeof window.__shaderCheck === 'function');
    const r = await page.evaluate(([m, b]) => window.__shaderCheck(m, b), [`/models/${model}`, backend]);
    await page.close();
    // The broken hook shows up twice: our compile report, and the device's
    // uncaptured validation error.
    const shaderErrors = errors.filter((e) => e.includes('VRM.js: shader error') || e.includes('parsing WGSL'));
    const reported = errors.find((e) => e.includes('VRM.js: shader error at hook line 1:'));
    const checks = [
      [`finalHook + user params: ${(r.userColorFraction * 100).toFixed(2)}% of pixels are the user colour (>= 99%)`, r.userColorFraction >= 0.99],
      [`shadingHook changes ${(r.shadingChangedFraction * 100).toFixed(1)}% of pixels (>= 10%)`, r.shadingChangedFraction >= 0.1],
      [`built-in shader restored: ${(r.restoredFraction * 100).toFixed(2)}% identical (>= 99.9%)`, r.restoredFraction >= 0.999],
      ['a broken hook reports a compile error at its own line', reported !== undefined],
      ['no other console errors', errors.length === shaderErrors.length],
    ];
    console.log(`${model} / custom shaders   (${r.covered} px)`);
    for (const [name, ok] of checks) {
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
      if (!ok) failed = true;
    }
    for (const error of errors) if (!shaderErrors.includes(error)) console.log(`  console: ${error}`);
  }
} finally {
  await browser.close();
  await server.close();
}
console.log(`\nimages: ${outDir}`);
process.exit(failed ? 1 : 0);
