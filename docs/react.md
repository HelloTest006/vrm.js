# React

`@vrmjs/react` is a thin wrapper around the library for React 18 and later: a canvas component that owns the engine and an avatar, and three hooks. Everything you do with the engine and the avatar is the plain [API](api.md).

```sh
npm install @vrmjs/vrm @vrmjs/react
```

```jsx
import { VRMCanvas, useFrame } from '@vrmjs/react';

function Nod() {
  // Before every frame: the step in seconds, the engine, the avatar (null while it loads).
  useFrame((dt, engine, vrm) => {
    vrm?.humanoid?.setEuler('head', Math.sin(performance.now() / 400) * 0.2, 0, 0);
  });
  return null;
}

export default function App() {
  return (
    <VRMCanvas
      src="/avatar.vrm"
      style={{ width: 480, height: 640 }}
      camera={{ position: [0, 1.3, 2.6], target: [0, 1.1, 0] }}
      onLoad={(vrm, engine) => console.log(vrm.meta, engine.backend.kind)}
    >
      <Nod />
    </VRMCanvas>
  );
}
```

## `<VRMCanvas>`

Renders a `<canvas>`, creates an `Engine` on it when it mounts, starts its loop, and disposes it (with its avatar) when it unmounts. It is safe under `<StrictMode>`: the mount React throws away creates nothing. The engine draws at the size CSS gives the canvas, so size it with `style` or `className`.

| Prop | |
| --- | --- |
| `src` | The avatar: a URL, or the file's bytes (`ArrayBuffer`, `Uint8Array`, `Blob`). Changing it disposes the old avatar and loads the new one; leave it out for an engine with nothing in it. |
| `options` | [`EngineOptions`](api.md#engine): `backend`, `antialias`, `maxPixelRatio` and so on. They are read when the engine is created; changing `backend` or `antialias` makes a new canvas and a new engine. |
| `loadOptions` | The options of `VRM.load`, apart from `engine` and `signal`. |
| `background` | The clear colour `[r, g, b, a]` (`engine.background`); `[0, 0, 0, 0]` for a see-through canvas. |
| `camera` | Any part of `engine.camera`: `position`, `target`, `fov`, `near`, `far`. |
| `paused` | Stops the render loop while true. |
| `onCreated(engine)` | The engine exists: the place for lights, an environment, scenery. |
| `onLoad(vrm, engine)` | The avatar of `src` is ready. |
| `onError(error)` | The engine could not be created or the avatar could not be loaded. Without it, the error is logged to the console. |
| `className`, `style` | Given to the canvas element. |
| `children` | Rendered after the canvas, inside the component's context. |

## Hooks

For components among a `<VRMCanvas>`'s children (they throw anywhere else):

- `useEngine()`: the `Engine`, or `null` until it is ready.
- `useVRM()`: the avatar of `src`, or `null` while there is none.
- `useFrame((dt, engine, vrm) => { ... })`: called at the start of every frame the engine draws. The callback can be a new function on every render.

`useEngine` and `useVRM` re-render the component when the engine or the avatar arrives or changes, so effects can depend on them:

```jsx
function Clip({ url }) {
  const engine = useEngine();
  const vrm = useVRM();
  useEffect(() => {
    if (!engine || !vrm) return;
    let action;
    VRMAnimation.load(url, { engine }).then((clip) => (action = vrm.play(clip, { loop: true })));
    return () => action?.stop();
  }, [engine, vrm, url]);
  return null;
}
```

## Next.js

The package is marked `'use client'`, and the engine is only created in the browser, in an effect: on the server the component renders the empty canvas. Import it from a client component:

```jsx
'use client';
import { VRMCanvas } from '@vrmjs/react';

export default function Avatar() {
  return <VRMCanvas src="/avatar.vrm" style={{ width: 480, height: 640 }} />;
}
```

No configuration is needed: Next.js finds the library's `.wasm` files the way every bundler does (see [Getting started](getting-started.md#install)).
