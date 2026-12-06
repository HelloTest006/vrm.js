# Getting started

## Requirements

- A browser with WebGPU or WebGL2. VRM.js picks WebGPU when it is there and falls back to WebGL2 otherwise.
- A bundler or dev server that understands TypeScript and `new URL('…', import.meta.url)` assets (Vite does, with no configuration).

## Install

The packages are not on npm yet. Until they are, work inside this repository (it is a pnpm workspace) or add it to yours:

```sh
git clone https://github.com/HelloTest006/vrm.js
cd vrm.js
pnpm install
pnpm build:core      # builds packages/core/dist/vrmjs_core.wasm (needs the Emscripten SDK, see the README);
                     # or download vrmjs_core.wasm from the latest GitHub release into packages/core/dist/
pnpm bench:fetch     # optional: sample models into bench/public/models
pnpm dev             # serves the examples
```

Everything an application needs is exported from `@vrmjs/vrm`.

## The smallest page

```html
<canvas id="canvas" style="width: 100vw; height: 100vh; display: block"></canvas>
<script type="module" src="./main.ts"></script>
```

```ts
import { Engine, VRM } from '@vrmjs/vrm';

const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
const engine = await Engine.create(canvas);
const vrm = await VRM.load('/models/avatar.vrm', { engine });

engine.start();
```

`Engine.create` sets up the renderer and the WebAssembly core. `VRM.load` takes a URL, a `Blob` / `File`, an `ArrayBuffer` or a `Uint8Array`, and resolves when the avatar is in the scene with its shaders compiled, so the first frame does not stall. `engine.start()` runs the frame loop; it sizes the drawing buffer to the canvas's CSS size every frame, so resizing needs no code.

VRM 1.0 avatars face +Z, and VRM 0.x files are converted on load so they do too. The default camera stands in front, at `[0, 1.3, 2.5]`, looking at `[0, 1, 0]`.

## Moving the avatar

Per-frame code goes in `engine.onFrame`, which runs before each frame is simulated and drawn:

```ts
let t = 0;
engine.onFrame = (dt) => {
  t += dt;
  // Bones: normalized humanoid rotations, as in three-vrm.
  vrm.humanoid?.setEuler('head', 0, Math.sin(t) * 0.4, 0);
  vrm.humanoid?.setEuler('leftUpperArm', 0, 0, -1.2);   // arm down from the T-pose
  // Expressions: weights from 0 to 1.
  vrm.expressions.set('blink', Math.sin(t * 3) > 0.95 ? 1 : 0);
};

// Eyes (and head, depending on the model) follow a point in world space.
if (vrm.lookAt) vrm.lookAt.target = engine.camera.position;
```

There is no `vrm.update(dt)` to call: spring bones, constraints, look-at and animations are stepped by the engine.

## Playing an animation

```ts
import { VRMAnimation } from '@vrmjs/vrm';

const wave = await VRMAnimation.load('/animations/wave.vrma', { engine });
const action = vrm.play(wave, { fadeIn: 0.3 });

// Later: cross-fade into another one.
const idle = await VRMAnimation.load('/animations/idle.vrma', { engine });
action.crossFadeTo(vrm.play(idle, { weight: 0 }), 0.5);
```

One loaded animation plays on any number of avatars.

## Lighting it

```ts
// The key light: where it is and what it shines at. It casts the shadow.
engine.light = { position: [2, 3, 2], target: [0, 1, 0], color: [1, 1, 1], intensity: Math.PI };
engine.ambient.intensity = 0.3 * Math.PI;
engine.shadow = { enabled: true, mapSize: 2048, radius: 2 };
```

Colours are linear RGB, and intensities follow three.js: a white directional light of intensity π lights a white surface facing it to full white.

## A room around it

```ts
import { Scenery } from '@vrmjs/vrm';

const room = await Scenery.load('/models/room.glb', { engine });
engine.environment = { skyColor: [0.45, 0.65, 1], groundColor: [0.3, 0.3, 0.28], intensity: 0.5, background: true };
```

Scenery is any glTF model (`.glb`, or `.gltf` with its files; Draco, meshopt and KTX2 compression are read). It is prepared once rather than every frame, so a large room costs little; see [Scenes and scenery](api.md#scenes-and-scenery) for backdrops, lights and baked lighting, fog, camera presets and scene files.

## Many avatars

Load the same file again and the copies share textures, materials and draw calls:

```ts
for (let i = 0; i < 16; i++) {
  const copy = await VRM.load('/models/avatar.vrm', { engine });
  copy.setPosition((i % 4) - 1.5, 0, -Math.floor(i / 4));
}
// Optional: distant avatars simulate their springs less often.
engine.springLod = { enabled: true };
```

## Cleaning up

```ts
vrm.dispose();     // one avatar (and what only it used)
engine.dispose();  // the engine and everything loaded into it
```

## Which backend am I on?

```ts
console.log(engine.backend.kind); // 'webgpu' or 'webgl2'
```

Force one with `Engine.create(canvas, { backend: 'webgl2' })`. Both draw the same image; WebGL2 does more of the per-avatar work on the CPU, so very large crowds are slower there.

## Next

- [API guide](api.md) for everything else: materials and PBR, environment lighting, scenes, accessories, physics options, custom shaders.
- [Migrating from three-vrm](migrating-from-three-vrm.md) if you have three-vrm code today.
