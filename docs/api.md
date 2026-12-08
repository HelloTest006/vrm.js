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
- [Scenes and scenery](#scenes-and-scenery)
- [OBS](#obs)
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
  antialias: true,     // smooth edges (4x multisampling); the default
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
| `renderScale` | Size of the drawing buffer relative to the canvas: 1 native, 0.5 a quarter of the pixels (the quickest way to win back frame rate), above 1 supersamples. Read every frame. |
| `project(point)` / `ray(x, y)` / `unproject(x, y, depth)` | Between world space and canvas pixels: see [Where things are](#where-things-are). |
| `frameBounds(bounds, options)` | Points the camera at a box so all of it is in view. |
| `readPixels(x, y, w, h)` / `alphaAt(x, y)` | Reads the drawn picture back: see [Reading pixels](#reading-pixels). |
| `setBackgroundImage(source, { fit })` | An image behind everything, inside the canvas: see [Background image](#background-image). |
| `postProcessing` | Bloom, vignette, colour adjustments, grain: see [Post-processing](#post-processing). |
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
| `visible` | Hidden avatars are not drawn. |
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

## Where things are

After a frame has been drawn, the avatar can tell where its parts ended up, with animations, IK, look-at and everything else applied:

```ts
vrm.getBoneWorldPosition('head');        // [x, y, z] of the head joint, or null if the model lacks the bone
vrm.getBoneWorldMatrix('leftHand');      // column-major 4x4
vrm.getNodeWorldPosition('Hair_Tip');    // any node, by name or index
vrm.bounds;                              // { min, max } around everything it draws, in its pose; null if it draws nothing

const at = engine.project(vrm.getBoneWorldPosition('head')!);
bubble.style.transform = `translate(${at.x}px, ${at.y}px)`;   // CSS pixels from the canvas's top left
at.visible;                              // in front of the camera and inside the canvas
at.depth;                                // metres from the camera

engine.frameBounds(vrm.bounds);                               // the whole avatar in view, whatever its size
engine.frameBounds(vrm.bounds, { seconds: 0.6, padding: 0.2, direction: [0.3, 0.1, 1] });
```

`engine.project` is what places HTML over the avatar (a speech bubble, a name tag); `engine.ray(x, y)` gives the ray under a point of the canvas and `engine.unproject(x, y, depth)` the point on it at a depth, for the other direction (dragging something through the scene).

**Click and hover regions.** `vrm.hitTest(x, y)` says which part of the body is at a point of the canvas (a pointer event's `offsetX`, `offsetY`):

```ts
canvas.addEventListener('pointerdown', (e) => {
  const hit = vrm.hitTest(e.offsetX, e.offsetY);
  if (hit?.region === 'head') vrm.expressions.set('happy', 1);   // 'head' | 'body' | 'leftArm' | 'rightHand' | 'leftLeg' | 'rightFoot' ...
  hit?.bone;       // the humanoid bone nearest to the pointer, e.g. 'leftLowerArm'
  hit?.point;      // the point on it, in world space
});
vrm.hitTest(x, y, { bones: ['head', 'leftHand', 'rightHand'], radius: 0.12 });   // only these, with your own thickness in metres
```

It tests against the skeleton (each bone as a line as thick as a limb), not the mesh, so it costs nothing and needs no extra pass; wide clothes and long hair are not part of it. To know whether a pixel is drawn at all, use `engine.alphaAt`.

### Reading pixels

```ts
const alpha = await engine.alphaAt(e.offsetX, e.offsetY);     // 0: nothing drawn there, 1: opaque
const pixels = await engine.readPixels(x, y, width, height);  // RGBA bytes, top row first, in drawing-buffer pixels
```

With a see-through canvas (`engine.background = [0, 0, 0, 0]`) `alphaAt` tells whether the pointer is over the avatar: a desktop pet or stream overlay lets clicks through where it is 0. The pixels are those of the next frame drawn (if the engine is not running, one is drawn for it), as the canvas holds them: sRGB, multiplied by alpha. A read takes a frame or two to come back on WebGPU; ask on `pointermove`, keep the last answer.

## Inverse kinematics

`vrm.ik` places hands and feet: the two bones above (upper and lower arm, or leg) are turned so the wrist or ankle reaches a point in world space, on top of whatever pose the animations arrive at.

```ts
const hand = vrm.ik!.rightHand;          // leftHand, rightHand, leftFoot, rightFoot
hand.target = [0.3, 1.2, 0.4];           // where the wrist should be; null lets go
hand.weight = 0.5;                       // 0-1: fade it in and out
hand.pole = [0.6, 1.0, -0.3];            // a point the elbow leans towards (optional)
hand.rotation = [0, 0, 0, 1];            // the hand's own rotation, a world quaternion (optional: it keeps facing as it did)

vrm.ik!.floor = 0;                       // feet that an animation puts below this height are lifted onto it
vrm.ik!.clear();
```

Targets out of reach leave the limb stretched towards them. The floor is what keeps a short-legged avatar from sinking into the ground in an animation made for long legs (and with a raised floor, lets it stand on a step): a foot above the floor is left alone. IK runs after animations, motion layers and look-at, before constraints and spring bones, so sleeves and hair follow.

## Idle motion

Small motion that keeps an avatar alive when nothing else moves it. Each part is off until turned on, and all of it is added on top of the pose and the animations (as a motion layer named `idle`):

```ts
vrm.idle.blink = true;                           // or { interval: [1.5, 6], duration: 0.15, double: 0.15 }
vrm.idle.breathing = true;                       // or { rate: 14, amount: 1 }
vrm.idle.sway = { amount: 0.6 };                 // a slow drift through the spine and head; the feet stay put
vrm.idle.enable();                               // the three above at once; enable(false) turns everything off

vrm.idle.lookTarget = 'camera';                  // the head and upper body turn to the viewer...
vrm.idle.lookTarget = [1, 1.5, 2];               // ...or to a point in world space; null lets go
vrm.idle.look = { amount: 0.7, spine: 0.25, maxYaw: 70, maxPitch: 35, smoothing: 0.25 };
vrm.idle.weight = 0.5;                           // all of it, 0-1
```

`lookTarget` turns the body; the eyes are `vrm.lookAt`'s. Give both the same target and the eyes lead while the head follows, as people look.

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

**Cloth.** A skirt or coat in VRM is separate chains of bones, which spread apart when the legs move and let a knee through between them. Tying neighbouring chains together makes them move as one sheet:

```ts
vrm.springs.linkCloth();                         // finds the chains that hang side by side and ties them; returns the pairs
vrm.springs.linkCloth({ names: /skirt|coat/i, stiffness: 0.6 });
vrm.springs.link(3, 4);                          // or tie two springs yourself, by index into springs.names
vrm.springs.getJointNodes(3);                    // the nodes of a spring's joints, root to tip
vrm.springs.clearLinks();
```

Tied joints cannot move further apart than they are at rest, but can still come together, as cloth folds. `linkCloth` leaves whatever hangs from the head alone (strands tied together stop moving like hair) unless you pass `hair: true`. Off by default: without links the motion is three-vrm's.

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

### Other animation formats

`VRMAnimation.load` reads more than `.vrma`. It tells the format from the file's contents, not its name:

| File | What is read |
| --- | --- |
| `.vrma` (VRMC_vrm_animation) | Bones, expressions and look-at, as they are. |
| `.fbx`, binary (Mixamo, Blender, Maya, motion libraries) | The skeleton's rotation curves and the hips' motion. Text FBX is refused with a message saying so. |
| `.bvh` (motion capture) | The same. |
| `.glb` with a skeleton, or a `.vrm` that carries animations | The same. |

```ts
const dance = await VRMAnimation.load('/dance.fbx', { engine });        // a Mixamo download, say
vrm.play(dance);

const clips = await VRMAnimation.loadAll('/character.glb', { engine }); // every animation of the file
clips.map((clip) => clip.name);                                         // ['idle', 'walk', 'run']
const run = await VRMAnimation.load('/character.glb', { engine, index: 2 });
```

Everything but `.vrma` is made for some other skeleton, so it is retargeted onto the VRM humanoid as it loads; the result plays on any avatar, like a `.vrma`. Only bone rotations and the hips' position come across: these formats have nothing that maps to VRM expressions or look-at.

- **Which bone is which** is worked out from the names of the file's joints: VRM's and Unity's names, Mixamo's (`mixamorig:LeftForeArm`), 3ds Max Biped's (`Bip001 L Forearm`), VRoid's (`J_Bip_L_LowerArm`), Blender's (`forearm.L`) and the usual motion-capture ones (`LeftElbow`, `lShin`). A `.vrm` or `.glb` that says which nodes are its humanoid bones is taken at its word. A wrong guess shows in `animation.warnings` or on screen; `bones` puts it right.
- **Naming bones yourself**, for a skeleton whose names say nothing, or where a guess is wrong: `bones` maps humanoid bones to the file's joint names. Bones you do not list are still found by name; `null` leaves one out.

  ```ts
  await VRMAnimation.load('/capture.bvh', {
    engine,
    bones: { hips: 'Root_M', leftUpperArm: 'Bone.017', jaw: null },
  });
  ```

- **How the file stands** does not matter: a skeleton that is Z-up or faces another way is turned, and its size (centimetres, metres, inches) is taken out, because the hips move in units of the skeleton's own hip height.
- **Rest pose**: a skeleton that rests in a T-pose is retargeted exactly as three-vrm's Mixamo example does it. One that rests in another pose (arms down in an A-pose, elbows bent, sitting, or caught in the first frame of its motion) has the difference taken out, bone by bone, so the avatar's limbs point where the source's do. What cannot be told from a skeleton alone is how such a limb is twisted about its own length, and whether a skeleton that rests lying down is lying or is standing with another axis up; it is taken to be standing.
- **Joints that are not bones**: twist and helper joints between two bones, and a root above the hips that carries the whole character, are counted into the bone below them, so their motion is kept. Joints that hang off the side of the skeleton (finger tips, props) are left out.
- **FBX pivots** (rotation and scaling pivots and offsets, as Maya and 3ds Max write them) are applied.
- `animation.warnings` says what was left out or adjusted (joints that are not bones, a turned skeleton, a rest pose that is not a T-pose).

The file needs a hips joint. Compressed FBX files are unpacked with the browser's `DecompressionStream`, which every current browser has.

### Events

```ts
const action = vrm.play(wave, { loop: false, onFinish: () => vrm.play(idle, { fadeIn: 0.3 }) });
await action.finished;                 // true: reached its end; false: stopped (or disposed) before that

const walk = vrm.play(walkClip, { onLoop: (action) => steps++ });
const off = walk.addEvent(0.35, () => footstep.play());   // every time playback passes 0.35 s
off();                                                    // takes the event off again
walk.onLoop = null; walk.onFinish = null;                 // both can be set at any time
```

`onLoop` is called each time a looping action starts over, `onFinish` when one that does not loop reaches its end and holds there (again if you rewind it and it gets there again). Events at a time fire when playback passes it, forwards or backwards, in order, however long the frame was; setting `action.time` yourself is a jump and passes nothing. Callbacks run at the start of the frame that takes the action there, before it is drawn. `finished` also settles (with `false`) when the action is stopped, faded out by `stop(seconds)` or `crossFadeTo`, or its animation is disposed, so an `await` on it never hangs.

### Root motion, mirroring and saving

```ts
const still = walkClip.inPlace();      // a copy that stays on the spot: travel over the ground taken out, height kept
const left = waveClip.mirrored();      // a copy with left and right swapped
walkClip.rootMotion(action.time);      // [x, 0, z]: how far the hips have travelled since the clip's start
walkClip.rootTravel();                 // the same at the end of the clip: one loop's travel
const file = clip.toVRMA();            // ArrayBuffer: the clip as a .vrma file
VRMAnimation.create(engine, data);     // from animation data (clip.data, the loader's, or your own)
```

- **`inPlace()`** and **`mirrored()`** return new animations in the same engine (dispose them like any other); the original is unchanged. Mirroring swaps left and right bones, reverses the hips' sideways motion and the gaze, and swaps expressions named for a side (`blinkLeft`, `lookRight`).
- **`rootMotion(time, scale = 1)`** is what `inPlace()` takes out, so you can move the avatar yourself: play the in-place copy, count loops with `onLoop`, and set the avatar's position to `start + loops x rootTravel + rootMotion(action.time)`. It is in the units of the animation's own skeleton, like the hips track; an avatar plays hips motion scaled by its hips height at rest over `clip.restHipsY`, so pass that ratio, `vrm.restHipsHeight / clip.restHipsY` (times the avatar's own scale), as `scale` to get metres. The travel is along the animation's axes; turn it by the avatar's rotation if the avatar is turned.
- **`toVRMA()`** writes a VRMC_vrm_animation 1.0 file: `new Blob([clip.toVRMA()])` is a download. Since clips loaded from .bvh, .fbx and .glb are already retargeted, this converts them to .vrma, which VRM.js, three-vrm and other VRM software play as they are. The file's skeleton is a plain T-pose figure of the animation's size, not the source file's.
- **`clip.data`** is the animation as tracks (`VrmAnimationData`); `@vrmjs/loader` has the same edits as functions on it (`inPlaceAnimation`, `mirrorAnimation`, `rootMotionAt`, `writeVrma`) for use without an engine, in Node for instance.

## Motion layers

`vrm.motion` is for motion that comes from code: tracking data, a head that
follows the mouse, breathing, a nod on a chat message. Each source gets a
layer, and layers are laid over the avatar instead of overwriting each
other.

```ts
const face = vrm.motion.layer({ name: 'face', smoothing: 0.06 });

// Whenever data arrives, at any rate:
face.setEuler('head', pitch, yaw, roll);      // radians, as humanoid.setEuler
face.setExpression('aa', mouthOpen);          // 0-1
face.setExpression('blink', blink);
face.setLookAt(eyeYaw, eyePitch);             // degrees

// When the data stops:
face.fadeTo(0, 0.4);                          // what is underneath shows again
```

From the bottom up, an avatar's pose is what you set by hand (`vrm.humanoid`,
`vrm.expressions`, `vrm.lookAt`), then the animations playing, then the
layers in the order they were added. A layer covers only what it has set,
by its `weight`: here the face layer has the head and the mouth, and an
animation playing underneath keeps the rest of the body. Values stay until
they are set again or cleared (`clearRotation`, `clearExpression`,
`clearLookAt`, `clearHipsPosition`, or `clear()` for all of it).

| On a layer | |
| --- | --- |
| `setRotation(bone, x, y, z, w)`, `setEuler(bone, x, y, z)` | A bone's rotation, in normalized space like the humanoid's |
| `setHipsPosition(x, y, z)` | Where the hips are, in avatar space |
| `setExpression(name, value)` | An expression's value; names the avatar lacks are ignored |
| `setLookAt(yaw, pitch)` | Where the eyes look, in degrees; wins over a look-at target. In an `'add'` layer, degrees added to wherever they look |
| `setNodeRotation(node, x, y, z, w)` | The rotation of any node, by index or name, for what the humanoid does not cover (a tail, ears); in the node's own local space |
| `weight`, `fadeTo(weight, seconds)` | How much of the layer shows |
| `getRotation(bone)`, `getNodeRotation(node)`, `getExpression(name)`, `getHipsPosition()`, `getLookAt()` | What was last set, or `null` when the layer does not hold it; `bones` and `expressions` list what it holds |
| `smoothing` | Seconds the layer takes to catch up with what was set. Tracking data often arrives slower than the picture is drawn; 0.05 to 0.1 hides the steps |
| `blend` | Seconds a bone, expression or gaze takes to come in when first set and to go when cleared, instead of jumping |
| `moveTo(index)`, `index` | Where the layer comes among the others: 0 is the bottom, `Infinity` the top |
| `follow` | `'ease'` (default) or `'linear'`: with `'linear'` a value arrives exactly `smoothing` seconds after it was set, at an even pace, which plays stepped data back as continuous motion |
| `remove(seconds?)` | Takes the layer off, at once or after fading it out |

A layer made with `mode: 'add'` adds to what is underneath instead of
replacing it: a rotation turns the bone further, about the bone's own axes
as it then stands (so a nod stays a nod whichever way the head is turned),
and an expression value or hips offset is summed. This is the blending of
three.js's additive animation actions. It suits small motion on top of
anything:

```ts
const breath = vrm.motion.layer({ mode: 'add' });
engine.onFrame = () => breath.setEuler('chest', Math.sin(performance.now() / 700) * 0.02, 0, 0);
```

Added rotations go on after all the replacing layers, whatever the order
they were made in. `vrm.motion.layers` lists the layers, bottom first,
`vrm.motion.find(name)` gets one by name, and `vrm.motion.clear()` takes
them all off.

What the layers and the animations came to can be read back:
`vrm.motion.getRotation(bone)`, `getHipsPosition()` and
`getExpression(name)` give the values the last frame drew (where
`vrm.humanoid` and `vrm.expressions` give only what you set by hand), and
`vrm.lookAt.appliedYaw` / `appliedPitch` the gaze.

Two things to know. Expression values that layers produce are kept within
0 to 1, however much is added. And node rotations set on a layer leave
`vrm.nodeTransforms` as it was; spring bones run after the layers, so on a
node that is a spring joint the spring has the last word.

### Tracking data

VRM.js does not track faces or receive tracker protocols itself: like
three-vrm, it gives you the avatar to drive, and a layer is the place to
drive it from. Whatever brings the data (a VMC or OSC receiver behind a
WebSocket, a camera model, a controller) sets it on a layer as it arrives.
For VMC, whose UDP packets a page cannot receive, `npx @vrmjs/vmc-bridge`
passes them on over a WebSocket unchanged (see `packages/vmc-bridge`);
reading them is yours to write:

```ts
const tracking = vrm.motion.layer({ name: 'tracking', smoothing: 0.08, follow: 'linear', blend: 0.3 });
source.onPose = (pose) => {
  for (const [bone, q] of pose.bones) tracking.setRotation(bone, ...q);
  for (const [name, value] of pose.expressions) tracking.setExpression(name, value);
};
source.onLost = () => tracking.fadeTo(0, 0.4);
source.onFound = () => tracking.fadeTo(1, 0.4);
```

Trackers often send fewer updates than the page draws frames. With
`follow: 'linear'` and `smoothing` at the time between updates, each update
is reached at an even pace, so motion is continuous, one update behind.
Rotations are in VRM's normalized space (+Y up, +Z forward, right-handed);
data from Unity-based trackers has X mirrored, so a quaternion `(x, y, z, w)`
becomes `(x, -y, -z, w)`.

## Lighting

```ts
// The key light. It is the one that casts the shadow.
engine.light = { direction: [-1, -1, -1], color: [1, 1, 1], intensity: Math.PI };

// Or place it: it shines from `position` towards `target`.
engine.light = { position: [2, 3, 2], target: [0, 1, 0], color: [1, 1, 1], intensity: Math.PI };

// A lamp: it sits at `position`, shines every way and fades with distance.
engine.light = { type: 'point', position: [0.5, 1.8, 1], color: [1, 0.9, 0.8], intensity: 12, distance: 0, decay: 2 };

// More lights (fill, rim, lamps, spots). They cast no shadow.
engine.lights = [
  { position: [-2, 1.5, -2], color: [0.55, 0.7, 1], intensity: 1.2 },
  // A spot: a cone `angle` radians wide from its axis, soft over the outer `penumbra` (0-1) of it.
  { type: 'spot', position: [0, 3, 1], target: [0, 1, 0], color: [1, 1, 1], intensity: 40, distance: 0, angle: 0.5, penumbra: 0.3 },
];

engine.ambient = { color: [1, 1, 1], intensity: 0.3 * Math.PI };
engine.hemisphere = { skyColor: [0.6, 0.8, 1], groundColor: [0.45, 0.35, 0.25], intensity: 1 };
engine.exposure = 1.2;   // overall brightness
```

Lights behave as their three.js counterparts (`DirectionalLight`, `PointLight`, `SpotLight`, `AmbientLight`, `HemisphereLight`) with the same intensity units, and MToon materials respond to them as in three-vrm. Up to 16 lights shine at once, counting the key light and the lights in scenery files; more than that are left out, with a warning in the console.

### Tone mapping and fog

```ts
engine.toneMapping = 'neutral';   // 'none' (default) | 'neutral' | 'aces' | 'agx' | 'reinhard' | 'cineon'

engine.fog = { color: [0.8, 0.85, 0.95], near: 4, far: 30 };   // fades in between two distances
engine.fog = { color: [0.8, 0.85, 0.95], density: 0.05 };      // or thickens with distance
engine.fog = null;
```

Tone mapping squeezes bright light into what a screen can show instead of clipping it to white, which matters in lit rooms: lamps and windows keep their colour. The curves are three.js's (`NeutralToneMapping`, `ACESFilmicToneMapping`, `AgXToneMapping`, `ReinhardToneMapping`, `CineonToneMapping`), and `engine.exposure` applies before them. Fog colour is sRGB, like `engine.background`: give both the same colour and the far end of a scene fades into the backdrop.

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

Nothing needs switching on: the loader reads these from the file. Clearcoat and specular textures are read too (coat and its roughness in one texture, specular colour with its strength in the alpha, as files nearly always have them); when a file gives the two halves as different images, the first is read and a load warning says so. A clearcoat's own normal map is not supported: the coat follows the surface.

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

An ordinary 8-bit image holds scenery and soft light but not the brightness of a sun: keep `engine.light` for that. Its rough reflections are blurred using the image's mip chain, which is an approximation.

**HDR.** A Radiance `.hdr` file holds the real brightness of everything in it, so it can light the scene by itself:

```ts
await engine.setEnvironmentMap('/sunset.hdr');   // or { size: 2048 } as a second argument; default 1024
engine.environment = { ...engine.environment, intensity: 1, background: true };
engine.toneMapping = 'aces';
engine.light = { ...engine.light, intensity: 0 };   // the sky and its sun do the lighting
```

As it loads, the map is blurred once for every roughness (a GGX lobe per mip level), so rough metal shows the sun as a soft highlight instead of a blocky average, and its diffuse light is worked out from the whole image (spherical harmonics). As a backdrop it goes through the exposure and tone mapping like the scene does. The preparation runs on the CPU and takes a few hundred milliseconds at the default size. The sun in the image casts no shadow: for one, keep a directional light pointing the same way.

### Background image

```ts
await engine.setBackgroundImage('/room.jpg');                    // URL, Blob, File or ImageBitmap
await engine.setBackgroundImage(file, { fit: 'contain' });       // 'cover' (default) | 'contain' | 'fill', as CSS object-fit
await engine.setBackgroundImage(null);
```

A flat image drawn behind everything, as it is (lights, exposure and tone mapping leave it alone). Unlike a CSS background behind a see-through canvas, it is part of the picture: it is in screenshots and recordings, under post-processing, and read by `readPixels`. It takes the place of the environment's `background`; the environment still lights the scene.

### Post-processing

```ts
engine.postProcessing = {
  bloom: true,                         // or { strength: 0.6, threshold: 0.8, radius: 0.6 }
  vignette: { amount: 0.3 },           // or true; { amount, radius }
  brightness: 1, contrast: 1.05, saturation: 1.1,
  tint: [1, 0.97, 0.94],               // multiplied in: a little warmer
  grain: 0.04,
};
engine.postProcessing = null;          // off (the default)
```

Effects over the finished picture. With any of them on, the scene is drawn into a texture and one more pass puts it on the canvas; bloom adds a chain of small passes (about a third of a full one). They work on the picture as displayed, after tone mapping, and keep a see-through canvas see-through: there bloom shows as a glow past the avatar's outline. With everything at its neutral value nothing extra is drawn, and the picture is bit for bit the one without.

## Scenes and scenery

Scenery is what stands behind and around the avatars: a room, a stage, furniture, a landscape. Any glTF model works: a `.glb`, or a `.gltf` with its `.bin` and image files.

```ts
import { Scenery } from '@vrmjs/vrm';

const room = await Scenery.load('/room.glb', { engine });
const chair = await Scenery.load('/chair.glb', {
  engine,
  position: [1, 0, -0.5],
  rotation: [0, 0.6, 0],   // Euler angles, radians
  scale: 1.2,
  castShadow: true,
});

chair.place({ position: [1.5, 0, -0.5] });   // move, turn or resize later
room.visible = false;
room.materials.setColor('Color', [0.8, 0.7, 0.6, 1], 'wall');
chair.dispose();
```

Scenery is static, and that is what makes it cheap. An avatar is posed and prepared for drawing every frame; scenery is prepared once, when it is loaded or moved, and after that costs only its draw calls. What is out of view is not drawn, and that works within a model too: a room that is one large file is split into parts of about two thousand triangles when it is loaded, and only the parts in view are drawn (`engine.world.frameStats.culledCells` counts the rest). Standing inside a test room of 1.75 million vertices, that halves the time the GPU spends drawing it. Hidden scenery costs nothing. (On a test room of 1.75 million vertices this takes the per-frame preparation on the GPU from 24 ms to 0.3 ms.) In exchange, animations, spring bones and look-at do not run on scenery; load a model with `VRM.load` when you need those. After changing a scenery model's nodes or morph weights by hand, call `scenery.refresh()`.

Shadows fall on scenery by default, but scenery does not cast them unless you ask (`castShadow: true`). The shadow map is fitted around everything that casts, so a whole room casting would spread it thin and blur the avatar's shadow; turn it on for props near the avatar.

### Model files

What room models commonly use is read:

- **Compressed files**: Draco and meshopt geometry (`KHR_draco_mesh_compression`, `EXT_meshopt_compression`, `KHR_meshopt_compression`) and KTX2/Basis textures (`KHR_texture_basisu`), besides PNG, JPEG, WebP and AVIF. The decoders are part of the library and are only downloaded when a file needs them; there is nothing to install or configure.
- **`.gltf` with separate files**: from a URL, the `.bin` and images are fetched from next to it. From files, pass the others along; the whole drop or file selection is fine:

  ```ts
  input.onchange = () => {
    const files = [...input.files];
    const main = files.find((f) => /\.(gltf|glb)$/i.test(f.name));
    Scenery.load(main, { engine, files });
  };
  ```

- **A second UV set** (`TEXCOORD_1`), for the textures that name it, and **vertex colours** (`COLOR_0`), which tint standard and unlit materials.
- **Lights in the file** (`KHR_lights_punctual`: lamps, spots, suns). They shine like `engine.lights`, move with the scenery, and go out when it is hidden. `scenery.lights` lists them, `scenery.lightsEnabled = false` turns them off and `scenery.lightIntensity` scales them; `lights: false` and `lightIntensity` are load options too. They cast no shadows.
- **Baked lighting.** A lightmap is an image of the light that falls on each surface, computed ahead of time in a tool such as Blender; it costs one texture read however many lamps it stands for. Give one per material name, laid out on the model's second UV set (the first when it has only one):

  ```ts
  const room = await Scenery.load('/room.glb', {
    engine,
    lightmaps: { walls: '/room-walls-light.jpg', floor: '/room-floor-light.jpg' },
    lightmapIntensity: 1,
  });
  ```

  A file can also carry its own (the `MOZ_lightmap` extension). Baked light adds to standard (PBR) materials; with a fully baked room, turn the live lights down so they are not counted twice.

All of this applies to `VRM.load` as well (avatars and accessories), which takes the same `files`, `baseUrl`, `lightmaps` and `lightmapIntensity` options.

### The backdrop

What shows where there is no scenery is, by default, `engine.background`, a flat colour. Three other options:

```ts
// A sky: the environment drawn behind everything.
engine.environment = { skyColor: [0.45, 0.65, 1], groundColor: [0.3, 0.3, 0.28], intensity: 0.5, background: true };

// A panorama as the backdrop (and as what glossy surfaces reflect).
await engine.setEnvironmentMap('/panorama.jpg');
engine.environment.background = true;
engine.environment.backgroundBlur = 0.3;   // 0 sharp to 1

// A picture, a video or the page itself: make the canvas transparent and put anything behind it.
engine.background = [0, 0, 0, 0];
```

`background` can also be a number, the backdrop's brightness. It is separate from `intensity`, which is how strongly the environment lights the scene: a backdrop can be shown without lighting anything, and the other way round.

### Scenes

A `Scene` gathers the scenery, lights, environment, fog, tone mapping and camera positions, and loads from and saves to a file:

```ts
import { Scene } from '@vrmjs/vrm';

const scene = await Scene.load('/scenes/studio.json', { engine });
scene.useCamera('closeup', 0.8);     // glide there in 0.8 s
scene.find('chair')?.place({ rotation: [0, 1.2, 0] });

const sofa = await scene.add('/sofa.glb', { position: [-1.5, 0, -1] });
scene.saveCamera('wide');            // remember the current camera under a name

const file = await scene.save();     // everything, as one file (a Blob)
const again = await Scene.load(file, { engine });

scene.dispose();                     // frees the scenery; lights and camera stay
```

The description is plain JSON, and can be written by hand:

```json
{
  "version": 1,
  "scenery": [
    { "url": "room.glb", "name": "room" },
    { "url": "chair.glb", "name": "chair", "position": [1, 0, -0.5], "rotation": [0, 0.6, 0], "castShadow": true }
  ],
  "cameras": {
    "front": { "position": [0, 1.3, 3.5], "target": [0, 1, 0], "fov": 30 },
    "closeup": { "position": [0.3, 1.4, 1.2], "target": [0, 1.35, 0], "fov": 25 }
  },
  "light": { "position": [2, 3, 2], "target": [0, 1, 0], "color": [1, 1, 1], "intensity": 2.5 },
  "ambient": { "color": [1, 1, 1], "intensity": 0.6 },
  "environment": { "skyColor": [0.45, 0.65, 1], "groundColor": [0.3, 0.3, 0.28], "intensity": 0.5, "background": true, "map": "sky.jpg" },
  "shadow": { "enabled": true, "mapSize": 2048 }
}
```

Every key is optional, and loading a scene only touches what it names (`toneMapping`, `fog`, `lights` and `exposure` are keys too). URLs are relative to the scene file. Avatars are not part of a scene: load them with `VRM.load` as before.

`scene.save()` returns the whole scene as one file: a zip archive holding the description (`scene.json`) and the models and images that were loaded from files or data — a dropped room with its `.bin` and textures, lightmaps, a panorama — which a description alone could not refer to. What came from a URL stays a URL; `scene.save({ embed: 'all' })` puts those in the file too, so it works anywhere. `Scene.load` takes such a file as a URL, `File`, `Blob` or bytes, as well as a description or the URL of one. Offer the Blob as a download or keep it in IndexedDB.

`JSON.stringify(scene)` gives the description alone, which is small enough for `localStorage`; what was loaded from files is left out of it.

`engine.moveCamera(camera, seconds)` is the glide on its own, without a scene.

Limits for now:

- KTX2 textures are unpacked to plain RGBA when loaded: they save download size, not GPU memory.
- Lights in scenery files cast no shadows (only the key light does), and at most 16 lights shine at once.
- MToon materials ignore vertex colours and lightmaps, as in three-vrm.
- Parts of a room hidden behind other parts (rather than outside the view) are still drawn: there is no occlusion culling.
- `save({ embed: 'all' })` leaves a `.gltf` that was loaded from a URL as a URL, since its other files are not known; `.glb` models are embedded.
- Animations in scenery files do not play.
- All models in an engine share vertex buffers of at most 128 MB each, which is roughly two to four million vertices in total; a model that does not fit is refused.

## OBS

OBS shows web pages as **browser sources**, so a VRM.js page is an avatar in OBS with nothing to install: the page draws on a see-through background and OBS puts it over the game, the camera, or whatever is underneath. Turning on OBS's virtual camera then makes the avatar a webcam for other programs.

### A stage in a few lines

`Stage` is the whole thing in one call: an avatar on a see-through background that idles, blinks and looks at the camera, pauses while OBS hides it, and remembers how it was set up.

```html
<canvas id="canvas" style="width: 100vw; height: 100vh; display: block"></canvas>
<script type="module">
  import { Stage } from '@vrmjs/vrm';
  await Stage.create(document.querySelector('#canvas'), { model: '/avatar.vrm' });
</script>
```

Leave the page's own background unset so it stays see-through, then in OBS add a **Browser** source with the page's address, at the size of your canvas. Dragging in the picture moves the camera: right-click the source and choose **Interact**.

Everything a stage shows is its `state`, plain data you change with `set`:

```ts
const stage = await Stage.create(canvas, { model: '/avatar.vrm', framing: 'bust' });

await stage.set({ framing: 'face' });                       // 'full' | 'bust' | 'face' | 'preset:<scene camera>' | 'custom'
await stage.set({ expressions: { happy: 1 }, blink: false });
await stage.set({ scene: '/scenes/room.vrmscene' });        // a room, lights and cameras (see Scenes)
await stage.set({ backdrop: 'color', color: [0, 0.7, 0.25] });
await stage.set({ obsScenes: { 'Just chatting': 'face', Game: 'bust' } });   // the shot follows the OBS scene
```

| State | |
| --- | --- |
| `model`, `scene`, `animation` | What is loaded: a URL (or a file handed over with `setFile`). |
| `framing`, `camera`, `glide` | The shot, the camera when the shot is `'custom'`, and how many seconds a change takes. |
| `expressions`, `idle`, `blink`, `lookAtCamera` | What the avatar does when left alone. |
| `backdrop`, `color` | `'transparent'` (the default), a `'color'`, or a `'sky'`. |
| `shadows`, `lightAngle`, `brightness` | Lighting, when no scene file sets it. |
| `obsScenes` | OBS scene name to framing. |
| `custom` | Yours: any JSON, remembered and shared with panels like the rest. |

The state is kept in local storage (and files in IndexedDB), so the stage comes back the same when OBS restarts; `persist: false` turns that off. The page's address can set it too, which is how one page serves several OBS sources: `?model=`, `?scene=`, `?framing=`, `?backdrop=`, `?channel=`, and `?backend=webgl2` (try that one if the picture stays empty: OBS's built-in browser is older than a desktop browser's).

Underneath is an ordinary engine, there to build your own stage on:

```ts
stage.engine; stage.vrm; stage.scene; stage.obs;            // the usual objects

stage.onFrame = (dt) => stage.vrm?.humanoid?.setEuler('head', 0, yawFromSomewhere, 0);   // after the idle pose: yours wins
stage.onModel = (vrm) => vrm?.attach(hat, { bone: 'head' });
stage.onChange = (state, changed) => { if (changed.includes('custom')) applyOutfit(state.custom.outfit); };
stage.obs.onStatus = ({ streaming }) => stage.set({ expressions: { happy: streaming ? 1 : 0 } });
```

### A control panel

You cannot comfortably click inside a browser source, so settings belong on a second page, which OBS shows as a dock (**Docks > Custom Browser Docks**). `StageControl` is its other end of the line: it finds the stage, mirrors its state and sends changes.

```ts
import { StageControl } from '@vrmjs/vrm';

const control = await StageControl.connect();
control.onUpdate = () => {
  label.textContent = control.connected ? `${control.status.model?.name} · ${control.status.fps} fps` : 'no stage';
};
faceButton.onclick = () => control.set({ framing: 'face' });
fileInput.onchange = () => control.setFile('model', fileInput.files[0]);   // the stage keeps the file

control.send('wave');                       // orders of your own…
stage.on('wave', () => stage.vrm?.play(waving));   // …handled on the stage
```

`control.status` is what the stage reports: its state, the avatar's name and expression names, the scene's camera presets, the frame rate, and how OBS sees it (scene, visible, streaming, recording).

The panel reaches the stage directly when both are pages of the same browser, which a dock and a source in OBS should be. To use a panel from an ordinary browser window instead, send the messages through OBS: turn on **Tools > WebSocket Server Settings** in OBS and add `?ws=4455&password=…` to both addresses (or pass `obsWebSocket: { password }` to both `create` and `connect`). Files cannot travel that way, only addresses.

`examples/stage` is a stage and a full panel built this way (`pnpm stage` opens them): avatar, shot, expression sliders, animation, scene file, backdrop and OBS scene pairing.

### The parts

`Stage` is built from two small classes that also work on their own, in a page that is not a stage:

```ts
import { Engine, OBS, Remote } from '@vrmjs/vrm';

const engine = await Engine.create(canvas);
const obs = OBS.attach(engine);   // see-through background; stops drawing while OBS hides the source
obs.onScene = (name) => scene.useCamera(name === 'Just chatting' ? 'closeup' : 'wide', 0.8);
obs.onStatus = ({ streaming }) => console.log(streaming ? 'on air' : 'off air');
```

`obs.available` says whether the page is in OBS; `obs.scene`, `obs.visible`, `obs.active`, `obs.streaming` and `obs.recording` are what OBS last reported. Without OBS, a see-through page needs only `engine.background = [0, 0, 0, 0]` and no background on the page itself.

`Remote` is the line between a page that draws and a page that controls:

```ts
// the panel                                     // the stage
const remote = await Remote.open();              const remote = await Remote.open();
remote.send('expression', { happy: 1 });         remote.on('expression', (w) => vrm.expressions.set('happy', w.happy));

// through OBS's WebSocket server as well, for pages in different browsers
const far = await Remote.open({ obsWebSocket: { password: '…' } });
await far.obs('SetCurrentProgramScene', { sceneName: 'Game' });   // and OBS itself can be driven
```

Messages are anything structured-cloneable; files and binary data only travel between pages of the same browser.

Limits for now: there is no face or body tracking, so the avatar moves by idle motion, animations, what the panel sets and what your own code feeds its [motion layers](#motion-layers); and the frame reaches OBS through its browser, not through Spout, NDI or a virtual camera of its own.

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
