# Migrating from three-vrm

VRM.js does what three-vrm does, and draws the same image, but it is not a three.js plugin: it brings its own renderer. That is where the speed comes from, and it is the one thing to plan for. The avatar-facing API maps almost one to one.

## Is it a fit?

VRM.js fits when the avatars are the scene: a viewer, a VTuber or chat application, a character creator, an avatar crowd.

Stay with three-vrm (for now) when avatars must live inside a three.js scene together with other three.js objects, post-processing or controls. VRM.js draws to its own canvas and does not share a scene graph with three.js. Layering works — a VRM.js canvas with a transparent background over or under another canvas, with the cameras kept in sync — but objects in the two canvases cannot occlude each other.

## Before and after

three-vrm:

```ts
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

const renderer = new THREE.WebGLRenderer({ canvas });
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, innerWidth / innerHeight, 0.1, 20);
camera.position.set(0, 1.3, 2.5);
const light = new THREE.DirectionalLight(0xffffff, Math.PI);
light.position.set(1, 1, 1);
scene.add(light);

const loader = new GLTFLoader();
loader.register((parser) => new VRMLoaderPlugin(parser));
const gltf = await loader.loadAsync('/avatar.vrm');
const vrm = gltf.userData.vrm;
VRMUtils.removeUnnecessaryVertices(gltf.scene);
VRMUtils.combineSkeletons(gltf.scene);
VRMUtils.rotateVRM0(vrm);
scene.add(vrm.scene);

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  const dt = clock.getDelta();
  vrm.humanoid.getNormalizedBoneNode('head').rotation.y = Math.sin(clock.elapsedTime);
  vrm.expressionManager.setValue('happy', 1);
  vrm.update(dt);
  renderer.render(scene, camera);
});
```

VRM.js:

```ts
import { Engine, VRM } from '@vrmjs/vrm';

const engine = await Engine.create(canvas);
engine.camera = { position: [0, 1.3, 2.5], target: [0, 1, 0], fov: 30, near: 0.1, far: 20 };
engine.light = { position: [1, 1, 1], color: [1, 1, 1], intensity: Math.PI };

const vrm = await VRM.load('/avatar.vrm', { engine });

let t = 0;
engine.onFrame = (dt) => {
  t += dt;
  vrm.humanoid?.setEuler('head', 0, Math.sin(t), 0);
  vrm.expressions.set('happy', 1);
};
engine.start();
```

What went away: the loader plugin, the `VRMUtils` optimisation calls (the loader always does that work), `rotateVRM0` (0.x models are converted on load and face +Z like 1.0 ones), `vrm.update(dt)` (the engine steps everything), resize handling (the drawing buffer follows the canvas's CSS size).

## API map

| three-vrm | VRM.js |
| --- | --- |
| `GLTFLoader` + `VRMLoaderPlugin`, `gltf.userData.vrm` | `VRM.load(source, { engine })` |
| `scene.add(vrm.scene)` | Loading adds it; `vrm.dispose()` removes it |
| `vrm.scene.position` / `.rotation` | `vrm.setPosition(x, y, z, yaw)` / `vrm.setTransform(matrix)` |
| `vrm.update(dt)` | Not needed |
| `VRMUtils.rotateVRM0`, `removeUnnecessaryVertices`, `combineSkeletons` | Not needed |
| `VRMUtils.deepDispose(vrm.scene)` | `vrm.dispose()` |
| `vrm.meta`, `vrm.meta.metaVersion` | `vrm.meta`, `vrm.metaVersion`, `vrm.metaV0` |
| `humanoid.getNormalizedBoneNode(name).quaternion.set(…)` | `humanoid.setRotation(name, x, y, z, w)` |
| `humanoid.getNormalizedBoneNode(name).rotation.set(…)` | `humanoid.setEuler(name, x, y, z)` (same `'XYZ'` order) |
| `humanoid.getNormalizedBoneNode('hips').position` | `humanoid.setHipsPosition(x, y, z)` |
| `humanoid.getRawBoneNode(name)` | `humanoid.getBoneNode(name)` gives the node index; `vrm.nodeTransforms` holds node transforms |
| `humanoid.resetNormalizedPose()` | `humanoid.resetPose()` |
| `expressionManager.setValue(name, w)` / `getValue` | `expressions.set(name, w)` / `get` |
| `expressionManager.expressionMap` | `expressions.names`, `expressions.has(name)` |
| `lookAt.target = object3d` | `lookAt.target = [x, y, z]` (set it again when the point moves) |
| `lookAt.yaw`, `lookAt.pitch`, `lookAt.autoUpdate` | `lookAt.yaw`, `lookAt.pitch`, `lookAt.enabled` |
| `springBoneManager.reset()` | `springs.reset()` |
| `springBoneManager.joints` → `joint.settings` | `springs.set({ stiffness, dragForce, gravityPower, gravityDir, hitRadius }, name?)` |
| `firstPerson.setup()` + camera layers | `vrm.view = 'firstPerson' \| 'thirdPerson' \| 'all'` |
| `nodeConstraintManager` | `vrm.constraints` (runs by itself) |
| `VRMAnimationLoaderPlugin` + `createVRMAnimationClip` + `AnimationMixer` | `VRMAnimation.load(source, { engine })` + `vrm.play(animation, options)` |
| `FBXLoader` / `BVHLoader` + your own retargeting (the Mixamo example's `loadMixamoAnimation`) | `VRMAnimation.load('/dance.fbx', { engine })`: retargeted as it loads |
| `action.crossFadeTo`, `fadeIn`, `time`, `timeScale`, `weight` | `action.crossFadeTo`, `fadeTo`, `time`, `speed`, `weight` |
| `MToonMaterial` uniforms | `vrm.materials.setColor(type, rgba, material?)` |
| `onBeforeCompile` / a custom material | `engine.createShader(wgslHooks)` + `vrm.materials.setShader(shader)` |
| `THREE.DirectionalLight` | `engine.light` (key light) and `engine.lights` |
| `THREE.PointLight`, `THREE.SpotLight` | A light with `type: 'point'` or `type: 'spot'` |
| `THREE.AmbientLight`, `THREE.HemisphereLight` | `engine.ambient`, `engine.hemisphere` |
| `renderer.toneMapping`, `renderer.toneMappingExposure` | `engine.toneMapping` (`'none'` by default), `engine.exposure` |
| `scene.fog` (`Fog`, `FogExp2`) | `engine.fog = { color, near, far }` or `{ color, density }` |
| `new WebGLRenderer({ antialias: true })` | On by default; `Engine.create(canvas, { antialias: false })` turns it off |
| `DRACOLoader`, `KTX2Loader`, `MeshoptDecoder` set-up | Not needed: the decoders are built in and load on demand |
| `material.lightMap` | `lightmaps: { materialName: image }` when loading |
| `light.castShadow`, `light.shadow.*`, `renderer.shadowMap` | `engine.shadow = { enabled, mapSize, bias, normalBias, radius, intensity, camera }` |
| `mesh.castShadow` / `receiveShadow` | `vrm.castShadow` / `vrm.receiveShadow` |
| `scene.environment` | `engine.environment`, `engine.setEnvironmentMap(image)` |
| `scene.background`, `renderer.setClearColor` | `engine.background`, or `engine.environment.background` for a sky |
| `scene.add(gltf.scene)` for a room or prop | `Scenery.load(url, { engine, position, rotation, scale })` |
| `bone.add(object3d)` to carry a prop | `vrm.attach(model, { bone, position, rotation, scale })` |
| `renderer.setAnimationLoop` | `engine.start()` + `engine.onFrame` |
| `renderer.setPixelRatio(Math.min(devicePixelRatio, 2))` | `Engine.create(canvas, { maxPixelRatio: 2 })` (2 is the default) |

## Things that behave differently

**Values instead of objects.** There are no `Object3D`, `Vector3` or `Quaternion` objects. Positions and colours are arrays, bones are addressed by name. If you compute poses with three.js math, keep doing so and pass the numbers: `humanoid.setRotation('head', q.x, q.y, q.z, q.w)`.

**Colours are linear.** `engine.light.color` and material colours take linear RGB. From an sRGB hex colour: `new THREE.Color(0xffcc88)` already holds linear components (`.r`, `.g`, `.b`) when colour management is on, which is three.js's default. `engine.background` is the exception: it is sRGB, like a CSS colour.

**Light direction.** `engine.light.direction` is the way the light *travels*. three.js lights shine from `light.position` towards `light.target`; write that as `{ position, target }` and it means the same thing.

**Same units for light.** Intensities match three.js r155 and later (no legacy lights): a three-vrm scene's light values carry over unchanged.

**VRM 0.x.** Models are converted to VRM 1.0 conventions when loaded. They face +Z without `rotateVRM0`, and bone, look-at and spring settings read as VRM 1.0 values. The original metadata is in `vrm.metaV0`.

**Spring bones** match three-vrm frame for frame by default, including its dependence on frame rate. The improvements (`vrm.springs.physics`, `maxAngle`, `engine.windTurbulence`, `engine.springMaxStep`, `engine.springLod`) are opt-in.

**Textures always get mipmaps**, which avoids shimmering at a distance. three.js follows the file's sampler literally; pass `exactSamplers: true` to `VRM.load` for that.

**Environment lighting reaches MToon** as diffuse light in VRM.js. In three-vrm, `scene.environment` affects only standard materials. Leave `engine.environment.intensity` at 0 for the three-vrm look.

**Edges are anti-aliased by default** (4x multisampling), where `WebGLRenderer` is not unless asked. Pass `antialias: false` to `Engine.create` for a pixel-exact match.

**No post-processing.** Tone mapping and fog are built in (`engine.toneMapping`, `engine.fog`); effects such as bloom or depth of field are not.

**Other objects in the scene.** There is no general scene graph. Rooms and props are scenery: load a `.glb` or `.gltf` with `Scenery.load` and place it; the lights in the file come with it. Things an avatar wears or holds are accessories: load them with `VRM.load` and attach them to a bone.

## Checking the result

The repository compares VRM.js with three-vrm pixel by pixel (`pnpm golden`) over poses, expressions, look-at, springs, shadows, lights and PBR materials on VRM 1.0 and 0.x sample models. To compare your own model, put it in `bench/public/models`, add its file name to the `MODELS` list at the top of `scripts/golden.mjs`, and run:

```sh
node scripts/golden.mjs --model your-model.vrm
```

The side-by-side images are written to `build/golden`.
