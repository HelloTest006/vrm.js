# VRM.js

A fast VRM avatar runtime for the browser. It loads VRM 1.0 and VRM 0.x models and renders them with its own WebGPU renderer (WebGL2 where WebGPU is missing), with the avatar logic — humanoid, expressions, look-at, constraints, spring bones, animation — running in a C++ core compiled to WebAssembly.

It covers what [three-vrm](https://github.com/pixiv/three-vrm) does, renders the same image, and is built to stay fast with many avatars on screen.

```sh
npm install @vrmjs/vrm
```

On npm as [`@vrmjs/vrm`](https://www.npmjs.com/package/@vrmjs/vrm); the source, documentation, examples and issues are on [GitHub](https://github.com/HelloTest006/vrm.js).

```ts
import { Engine, VRM } from '@vrmjs/vrm';

const engine = await Engine.create(document.querySelector('canvas')!);
const vrm = await VRM.load('/models/avatar.vrm', { engine });

vrm.expressions.set('happy', 1);
vrm.humanoid?.setEuler('rightUpperArm', 0, 0, 1.2); // arm down
engine.start();
```

## What it does

- **VRM 1.0 and 0.x**: humanoid, expressions (with overrides and material binds), look-at (bone and expression), first-person views, node constraints, spring bones with colliders, MToon with outlines, animations with blending and cross-fades: `.vrma`, and Mixamo / binary `.fbx`, `.bvh` and `.glb` retargeted onto the avatar.
- **Matches three-vrm**: every feature is compared pixel by pixel against three-vrm and three.js r187 on sample models (`pnpm golden`, 560 checks per backend).
- **Two backends**: WebGPU, and WebGL2 as an automatic fallback. Same API, same image.
- **Lighting**: a key light you can place (sun or lamp), up to 15 more lights (suns, lamps, spots), ambient and hemisphere light, exposure, tone mapping, fog, soft shadows, anti-aliasing.
- **PBR**: glTF metallic-roughness with multiple-scattering compensation, clearcoat, index of refraction and specular with their textures (`KHR_materials_clearcoat`, `_ior`, `_specular`), and environment lighting from a colour gradient, a panorama image, or an HDR (`.hdr`) sky that lights the scene by itself.
- **Post-processing and backdrops**: bloom, vignette, colour adjustments and film grain that keep a see-through canvas see-through; a background image inside the canvas; a render scale to trade sharpness for frame rate at run time.
- **IK and idle motion**: two-bone IK for hands and feet with a floor for the feet (`vrm.ik`); blinking, breathing, a slow sway and a head that turns to what it looks at (`vrm.idle`).
- **Made for overlays and desktop pets**: where each bone is on screen (`vrm.getBoneWorldPosition`, `engine.project`), click regions on head, arms and feet (`vrm.hitTest`), the avatar's bounds and a camera that frames them, and pixel readback (`engine.alphaAt`) for click-through.
- **Animation tools**: events and a finished promise, root motion taken out or read off, mirroring, and export of any clip (from `.bvh` or `.fbx` too) as `.vrma`.
- **Scenes**: rooms, props and backdrops around the avatar, prepared once instead of every frame and drawn only where in view, with the lights in their files, baked lighting, a sky or panorama backdrop, camera presets, and scenes saved whole as one file.
- **Room models as they come**: `.glb` or `.gltf` with separate files, Draco and meshopt geometry, KTX2/Basis textures, second UV sets, vertex colours. The decoders are built in and load on demand; nothing to install.
- **OBS**: `Stage.create(canvas, { model })` is an avatar for an OBS browser source in one call: see-through background, idle motion, state that survives restarts, shots that follow OBS scenes, and a `StageControl` for panels that dock into OBS. Nothing to install.
- **Motion layers**: drive bones, expressions and gaze from code (`vrm.motion.layer()`), each source on its own layer with a weight, laid over animations instead of overwriting them. Made for tracking data and procedural motion: whatever feeds it (a VMC receiver, a camera, a game controller) is yours to write.
- **Accessories**: attach any `.glb` or `.vrm` to a bone of an avatar.
- **Physics beyond the spec** (opt-in): frame-rate independent springs, whole-bone collision, swing-angle limits, gusty wind, cloth links that make a skirt's chains move as one sheet.
- **Custom shaders**: replace stages of the material shader with WGSL hook functions; they work on both backends.
- **Built for crowds**: copies of a model share textures and draw instanced; skinning and morphing run on the GPU; spring bones have level of detail.

## Speed

CPU time per frame for a fully animated scene (pose, expressions, spring bones, constraints, rendering), `VRM1_Constraint_Twist_Sample.vrm`, Chrome 158, Intel i3-1005G1 with integrated graphics:

| Avatars | three-vrm 3.6.1 (three r187) | VRM.js (WebGPU) |
| ------: | ---------------------------: | --------------: |
|       1 |                      3.76 ms |         0.62 ms |
|       4 |                      6.60 ms |         1.93 ms |
|      16 |                     21.95 ms |         1.99 ms |

With shadows on, 16 avatars take 31.3 ms in three-vrm and 1.9 ms in VRM.js. These are means over 600 frames from `bench/results/full-multi.json` and `full-shadows-multi.json`; reproduce them with `pnpm bench:multi`. They measure CPU work, not GPU time: on a slow GPU the frame rate is limited by the GPU in both libraries. The WebGL2 backend does skinning setup on the CPU and costs more (about 0.7 ms for one avatar, 12 ms for sixteen).

## Documentation

- [Getting started](docs/getting-started.md)
- Packages on npm: [`@vrmjs/vrm`](https://www.npmjs.com/package/@vrmjs/vrm), the library; [`@vrmjs/vmc-bridge`](https://www.npmjs.com/package/@vrmjs/vmc-bridge), an optional relay that carries a tracker's VMC packets to a page
- [API guide](docs/api.md): engine, avatars, lighting, PBR and environment, scenes, OBS, accessories, physics, animation, custom shaders
- [React](docs/react.md): `@vrmjs/react`, a canvas component and hooks; works in Next.js
- [Migrating from three-vrm](docs/migrating-from-three-vrm.md)
- Examples in [`examples/`](examples): `pnpm dev`, then open the printed URL
  - `app`: a simple viewer application (`pnpm viewer` opens it): open or drop a model, orbit, expressions, animations, a demo room and scenery
  - `stage`: an avatar for OBS (`pnpm stage` opens its control panel): see [OBS](docs/api.md#obs)
  - `basic`: the least code that shows an avatar
  - `studio`: lights, environment, an accessory and wind
  - `viewer`: every feature behind a control; drag and drop models, animations, accessories and panoramas

## Status

`npm install @vrmjs/vrm` gets the whole library: one package with no dependencies, the WebAssembly core and the type declarations inside it (see [Getting started](docs/getting-started.md)).

Known limits:

- A lamp (point light) as the key light still casts the shadow of a directional light aimed the same way.
- Accessories are not hidden in the first-person view.
- Clearcoat and specular each read one texture (as files nearly always have them); a clearcoat's own normal map is not supported.
- Environment lighting is not compared against three.js. HDR maps are prefiltered by roughness; 8-bit ones are blurred with their mip chain, which is approximate on rough surfaces. The sun in an HDR map casts no shadow.
- Post-processing works on the displayed picture (after tone mapping), so bloom picks bright pixels, not light above white.
- Cloth links tie neighbouring spring chains at their joints; there is no cloth mesh between them, and cloth does not collide with itself.
- IK is two-bone (arms and legs) with no joint limits; `vrm.hitTest` tests the skeleton, not the mesh.

## Repository

| Path              | What                                                                     |
| ----------------- | ------------------------------------------------------------------------ |
| `packages/core`   | The C++ core (WebAssembly) and its TypeScript bindings                   |
| `packages/gpu`    | The WebGPU and WebGL2 backends, and the WGSL to GLSL translator          |
| `packages/loader` | glTF / VRM parsing, VRM 0.x conversion                                   |
| `packages/vrm`    | The public API: `Engine`, `VRM`, `VRMAnimation`                          |
| `examples`        | Example pages                                                            |
| `bench`           | Benchmarks and the image comparison against three-vrm                    |
| `scripts`         | Build, test and benchmark drivers                                        |

## Development

```sh
pnpm install
pnpm bench:fetch     # download the sample models
pnpm build:core      # build the WebAssembly core (needs the Emscripten SDK, see below)
pnpm dev             # examples at the printed URL

pnpm typecheck
pnpm test            # unit tests
pnpm test:native     # the core's own tests, built natively
pnpm smoke           # the viewer in a headless browser (add --backend webgl2)
pnpm smoke:scene     # scenery, backdrop and scene files, same
pnpm smoke:rooms     # room models: compression, lights, lightmaps, fog, saving (downloads samples)
pnpm smoke:stage     # the OBS stage and its control panel, with OBS stood in for
pnpm smoke:motion    # motion layers on a real avatar
pnpm test:bridge     # the VMC bridge on its own
pnpm build:npm       # the package that goes to npm, into build/npm/vrm
pnpm test:npm        # installs that package into an empty project: types, Vite, no bundler
pnpm golden          # image comparison against three-vrm (add --backend webgl2)
```

To skip building the core, download `vrmjs_core.wasm` from the [latest release](https://github.com/HelloTest006/vrm.js/releases/latest) into `packages/core/dist/`.

The core is built with the [Emscripten SDK](https://emscripten.org), found through the `EMSDK` environment variable or in `.toolchain/emsdk`:

```sh
git clone https://github.com/emscripten-core/emsdk .toolchain/emsdk
.toolchain/emsdk/emsdk install latest && .toolchain/emsdk/emsdk activate latest
```

After editing a `.wgsl` file or `protocol/commands.json`, run `pnpm gen` before building.

## License

[MIT](LICENSE)
