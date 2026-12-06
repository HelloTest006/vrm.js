# API guide

Everything here is exported from `@vrmjs/vrm`. The source carries a doc comment on every member; this guide shows how the parts fit together.

- [Engine](#engine)
- [Loading avatars](#loading-avatars)
- [Humanoid](#humanoid)
- [Expressions](#expressions)
- [Look-at](#look-at)
- [Spring bones and physics](#spring-bones-and-physics)
- [Animation](#animation)
- [Lighting](#lighting)
- [Shadows](#shadows)
- [PBR materials and environment lighting](#pbr-materials-and-environment-lighting)
- [Accessories](#accessories)
- [Materials and custom shaders](#materials-and-custom-shaders)
- [First-person views](#first-person-views)
- [Performance options](#performance-options)
- [Backends](#backends)

Conventions: lengths are metres, +Y is up, avatars face +Z. Colours are linear RGB in 0–1 unless noted. Angles are radians unless noted (look-at yaw and pitch, the camera's field of view and the spring angle limit are degrees, as in three-vrm and VRM).

## Engine

```ts
const engine = await Engine.create(canvas, {
  backend: 'auto',     // 'auto' | 'webgpu' | 'webgl2'
  maxPixelRatio: 2,    // cap on devicePixelRatio
});
```

One engine owns one canvas, one renderer and one world of avatars.

| Member | |
| --- | --- |
| `camera` | `{ position, target, fov (degrees), near, far }`. Read every frame; mutate it freely. |
| `background` | Clear colour, sRGB RGBA in 0–1. |
| `onFrame` | `(dt) => void`, called before each frame: the place to pose avatars. |
| `start()` / `stop()` / `running` | The frame loop. |
| `renderFrame(dt)` | Steps and draws one frame yourself, instead of `start()`. |
| `prepare()` | Waits until everything loaded so far has its GPU resources and compiled shaders. `VRM.load` already does this. |
| `dispose()` | Frees the engine and everything in it. |
| `backend.kind` | `'webgpu'` or `'webgl2'`. |

Lighting, shadows, wind and performance settings are properties of the engine too; they are covered in their sections below. All of them are plain objects read every frame, so assigning or mutating them is all it takes.

## Loading avatars

```ts
const vrm = await VRM.load(source, { engine, signal, unlit, exactSamplers });
```

`source` is a URL, `Blob`, `ArrayBuffer` or `Uint8Array`. It may be a VRM 1.0 file, a VRM 0.x file (converted on load: it faces +Z and follows VRM 1.0 conventions afterwards, so no `rotateVRM0` step), or a plain `.glb`.

| Member | |
| --- | --- |
| `meta`, `metaVersion`, `metaV0`, `specVersion` | The file's metadata. `metaVersion` is `'1'`, `'0'` or `null` for plain glTF. |
| `warnings` | Notes about anything skipped or approximated while loading. |
| `humanoid`, `expressions`, `lookAt`, `springs`, `constraints`, `materials` | The avatar's features (see below). `humanoid` and `lookAt` are `null` when the file has none. |
| `setPosition(x, y, z, yaw?)` | Places the avatar, upright. |
| `setTransform(matrix)` | Places it with a column-major 4×4 matrix. |
| `nodeNames`, `nodeTransforms`, `setMorphWeight(node, target, weight)` | Low-level access to nodes and morph targets. |
| `castShadow`, `receiveShadow` | Both `true` by default. |
| `dispose()` | Removes the avatar. |

Loading the same file twice shares its textures and draws the copies instanced.

## Humanoid

Bones are addressed by their VRM names (`'hips'`, `'leftUpperArm'`, … — the list is exported as `HUMAN_BONES`). Rotations are *normalized*: every bone's rest rotation is identity and its axes are the avatar's, so the same numbers pose every model alike. This is three-vrm's normalized humanoid.

```ts
const h = vrm.humanoid!;
h.setEuler('rightUpperArm', 0, 0, 1.2);    // radians, applied X then Y then Z (this lowers the arm)
h.setRotation('head', x, y, z, w);         // quaternion
h.setHipsPosition(0, 0.9, 0);
h.getRotation('head');                     // [x, y, z, w]
h.resetPose();
```

For bulk updates, `h.pose` is a `Float32Array` view straight into the core's memory (four floats per bone in `HUMAN_BONES` order, then the hips position). Fetch it each frame rather than keeping it: the view is replaced when WebAssembly memory grows.

`vrm.constraints` (node constraints: roll, aim, rotation) run automatically; `constraints.enabled` and `constraints.weights` adjust them.

## Expressions

```ts
vrm.expressions.names;            // presets and custom expressions in the file
vrm.expressions.set('happy', 1);
vrm.expressions.get('happy');
vrm.expressions.has('surprised');
vrm.expressions.reset();
```

Overrides between expressions (blink / look-at / mouth blocking or blending) and material colour and UV binds are applied by the core, as VRM specifies.

## Look-at

```ts
const look = vrm.lookAt!;
look.target = [0, 1.5, 2];              // a point in world space…
look.target = engine.camera.position;   // set it again (in onFrame) when the point moves
look.target = null;
look.yaw = 20; look.pitch = -5;         // degrees, used while there is no target
look.appliedYaw;                        // what was applied after range mapping
look.enabled = false;
```

`look.type` says whether the model moves eye bones (`'bone'`) or drives expressions (`'expression'`).

## Spring bones and physics

Hair, clothes and tails are simulated every frame with no code. By default they move exactly as in three-vrm.

```ts
const s = vrm.springs;
s.names;                                        // spring names from the file
s.set({ stiffness: 1.5, dragForce: 0.4 });      // every spring
s.set({ gravityPower: 0.2, maxAngle: 60 }, 'Skirt');  // one spring, by name
s.reset();                                      // after teleporting the avatar
s.enabled = false;
```

`maxAngle` (degrees) limits how far a bone may swing from its rest direction: it keeps skirts from flipping up and hair from folding back through the head.

Two improvements over the VRM algorithm are opt-in per avatar:

```ts
vrm.springs.physics = {
  frameRateIndependent: true,  // the same motion at 30, 60 and 144 Hz
  boneCollision: true,         // whole bones collide, not just their tips
};
```

Wind is set on the engine and acts on every avatar:

```ts
engine.wind = [0.45, 0, 0.15];   // direction, and strength as its length: 0.3 is a breeze, 1 a gale
engine.windTurbulence = { strength: 0.8, frequency: 0.6, scale: 1.5 };  // gusts
```

Wind acts in proportion to each spring's own stiffness, shared over its chain, so every model leans about as far whatever its spring settings: a wind of length 1 leans the tips of hair roughly 45 degrees. (`engine.world.setSpringForce` is the raw alternative: a plain acceleration like gravity, which carries soft or long springs away.)

`engine.springMaxStep` splits long frames into sub-steps (for stability at low frame rates); see [Performance options](#performance-options) for spring level of detail.

## Animation

```ts
const clip = await VRMAnimation.load('/wave.vrma', { engine });
const action = vrm.play(clip, { loop: true, speed: 1, weight: 1, fadeIn: 0.3, time: 0 });

action.time; action.speed; action.weight; action.loop;   // read and write
action.fadeTo(0.5, 0.2);
action.crossFadeTo(vrm.play(other, { weight: 0 }), 0.5);
action.stop(0.3);                                         // fade out, then free
vrm.actions;                                              // what is playing
```

Animations drive bones, expressions and look-at, and blend with each other and with what you set by hand, like three.js `AnimationMixer` actions. A clip is uploaded once and can play on any number of avatars.

## Lighting

```ts
// The key light. It is the one that casts the shadow.
engine.light = { direction: [-1, -1, -1], color: [1, 1, 1], intensity: Math.PI };

// Or place it: it shines from `position` towards `target`.
engine.light = { position: [2, 3, 2], target: [0, 1, 0], color: [1, 1, 1], intensity: Math.PI };

// A lamp: it sits at `position`, shines every way and fades with distance.
engine.light = { type: 'point', position: [0.5, 1.8, 1], color: [1, 0.9, 0.8], intensity: 12, distance: 0, decay: 2 };

// Up to three more lights (fill, rim, lamps). They cast no shadow.
engine.lights = [{ position: [-2, 1.5, -2], color: [0.55, 0.7, 1], intensity: 1.2 }];

engine.ambient = { color: [1, 1, 1], intensity: 0.3 * Math.PI };
engine.hemisphere = { skyColor: [0.6, 0.8, 1], groundColor: [0.45, 0.35, 0.25], intensity: 1 };
engine.exposure = 1.2;   // overall brightness
```

Lights behave as their three.js counterparts (`DirectionalLight`, `PointLight`, `AmbientLight`, `HemisphereLight`) with the same intensity units, and MToon materials respond to them as in three-vrm.

## Shadows

```ts
engine.shadow = {
  enabled: true,
  mapSize: 2048,   // texels per side (default 1024)
  radius: 2,       // softness in texels
  bias: -0.0005,
  normalBias: 0,
  intensity: 1,
};
vrm.castShadow = false;
```

The shadow follows the key light and is fitted to the avatars every frame; pass `camera` for a fixed light frustum instead. A point key light still casts a directional shadow, from its position towards its target.

## PBR materials and environment lighting

Materials that are not MToon or unlit — most accessories and props, and the non-toon parts of some avatars — are shaded as glTF metallic-roughness, matching three.js `MeshPhysicalMaterial`:

- base colour, metallic, roughness, normal, occlusion and emissive textures and factors;
- multiple-scattering compensation, so rough metals do not darken;
- `KHR_materials_clearcoat`: a clear lacquer layer (car paint, glossy card, varnish);
- `KHR_materials_ior`: index of refraction, which sets how reflective non-metals are;
- `KHR_materials_specular`: strength and tint of that reflection;
- `KHR_materials_emissive_strength`, `KHR_texture_transform`.

Nothing needs switching on: the loader reads these from the file. Only the factors of clearcoat and specular are used; their textures are not read (a load warning says so).

### Environment

Lights alone leave metal and gloss looking flat, because there is nothing for them to reflect. The environment is light arriving from all around:

```ts
engine.environment = {
  skyColor: [0.75, 0.88, 1],
  horizonColor: [1, 0.95, 0.88],   // optional
  groundColor: [0.3, 0.26, 0.22],
  intensity: 1,                    // 0 (the default) is off
  rotation: 0,                     // radians about the vertical axis
};
```

PBR materials reflect it, sharply when smooth and blurred when rough. Every lit material, MToon included, also receives it as soft diffuse light (MToon evens it out by the material's GI equalization, so toon faces stay flat).

To reflect a real scene, give it a panorama (an equirectangular 2:1 image):

```ts
await engine.setEnvironmentMap('/studio.jpg');   // URL, Blob, File or ImageBitmap
engine.environment.intensity = 1;
await engine.setEnvironmentMap(null);            // back to the gradient
```

The map is an ordinary 8-bit image, so it holds scenery and soft light but not the brightness of a sun: keep `engine.light` for that. Rough reflections are blurred using the image's mip chain, which is an approximation.

## Accessories

Any model loaded into the same engine can be attached to a bone of an avatar:

```ts
const hat = await VRM.load('/hat.glb', { engine });
vrm.attach(hat, { bone: 'head', position: [0, 0.2, 0] });

vrm.attach(sword, {
  bone: 'rightHand',
  position: [0, 0, 0.05],
  rotation: [0, 0, 0.7071, 0.7071],   // quaternion
  scale: 0.8,
});

vrm.attach(tail, { node: 'J_Bip_C_Spine' });   // any node, by name or index
vrm.detach(hat);
vrm.attachments;      // what hangs on this avatar
hat.attachedTo;       // the avatar it hangs on, or null
```

By default (`space: 'avatar'`) the offset is in the avatar's own axes in its rest pose — x to its left, y up, z forward — so `[0, 0.2, 0]` is 20 cm above the bone on every model, and the accessory stands as it was modelled. `space: 'bone'` uses the bone node's local axes instead.

The accessory follows the bone through animation, look-at and physics. It keeps everything of its own: spring bones (a ponytail accessory swings), expressions, materials, shadows, and accessories of its own. Calling `attach` again moves it. Dispose it like any avatar.

## Materials and custom shaders

```ts
vrm.materials.names;
vrm.materials.setColor('Color', [1, 0.8, 0.8, 1], 'Face');   // or Emission, Shade, Matcap, Rim, Outline
```

A custom shader replaces stages of the built-in material shader with WGSL functions. It works on both backends (WGSL is translated for WebGL2).

```ts
const shader = engine.createShader(/* wgsl */ `
  fn finalHook(s: Surface, color: vec4f) -> vec4f {
    let pulse = 0.5 + 0.5 * sin(time() * 4.0);
    return vec4f(mix(color.rgb, userParam(s, 0).rgb, pulse * 0.5), color.a);
  }
`);
vrm.materials.setShader(shader);                 // every material, or pass a name / index
vrm.materials.setUser([1, 0, 0, 1], 'Body');     // up to 16 floats, read with userParam(s, i)
vrm.materials.setShader(null);                   // back to the built-in shader
```

Hooks: `vertexHook`, `baseColorHook`, `shadingHook`, `rimHook`, `emissiveHook`, `outlineHook`, `finalHook`. Their signatures are listed on `Engine.createShader`. A hook that does not compile is reported on the console with the error's line within the hook.

## First-person views

```ts
vrm.view = 'firstPerson';   // 'all' (default) | 'firstPerson' | 'thirdPerson'
```

Applies the model's first-person annotations: in the first-person view the head is hidden so a camera at the eyes sees the body but not the inside of the face.

## Performance options

| Setting | Effect |
| --- | --- |
| `engine.merging` (default `true`) | Draws each avatar's compatible primitives as one draw call. |
| `engine.springLod = { enabled: true, thresholds, offscreen }` | Small or off-screen avatars simulate springs every 2nd or 4th frame, tiny ones not at all. `vrm.springs.lod` reads the current level; `vrm.springs.lodOverride` pins it. |
| `engine.springMaxStep` | Longest spring step in seconds; longer frames are sub-stepped. |
| `VRM.load(…, { unlit: true })` | Draws every material unlit. |
| `Engine.create(…, { maxPixelRatio })` | Caps the drawing buffer's resolution. |
| `Engine.create(…, { gpuTiming: true })` | WebGPU only: measures GPU pass times (`engine.backend.gpuTimings`). |

On integrated graphics, frame time is usually bounded by the GPU (vertex count and resolution), not by anything above; lowering `maxPixelRatio` helps most there.

## Backends

`backend: 'auto'` uses WebGPU and falls back to WebGL2 when the browser has no WebGPU or no usable adapter. The API and the image are the same. Differences:

- WebGL2 computes bone matrices and morph weights on the CPU and skins with transform feedback, so it costs more CPU per avatar (about 0.7 ms for one avatar and 12 ms for sixteen on the laptop the README's numbers come from, against 0.5 ms and 1.3 ms on WebGPU).
- `gpuTiming` is WebGPU only.
- `preserveDrawingBuffer` (for reading the canvas back later) is a WebGL2 option; on WebGPU read the canvas in the same task as `renderFrame`.
