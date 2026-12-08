# @vrmjs/react

React bindings for [VRM.js](https://github.com/HelloTest006/vrm.js), the fast VRM avatar runtime for the browser: a canvas component that owns the engine and an avatar, and hooks to reach them.

```
npm install @vrmjs/vrm @vrmjs/react
```

```jsx
import { VRMCanvas, useFrame, useVRM } from '@vrmjs/react';

function Wave() {
  // Runs before every frame: dt in seconds, the engine, and the avatar (null while it loads).
  useFrame((dt, engine, vrm) => {
    vrm?.humanoid?.setEuler('rightUpperArm', 0, 0, Math.sin(performance.now() / 300) * 0.4 - 1);
  });
  return null;
}

export default function App() {
  return (
    <VRMCanvas
      src="/avatar.vrm"
      style={{ width: 480, height: 640 }}
      camera={{ position: [0, 1.3, 2.6], target: [0, 1.1, 0] }}
      background={[0, 0, 0, 0]}
      onLoad={(vrm, engine) => console.log(vrm.meta, engine.backend.kind)}
    >
      <Wave />
    </VRMCanvas>
  );
}
```

## `<VRMCanvas>`

Renders a `<canvas>`, creates an `Engine` on it when it mounts and disposes it when it unmounts (it is safe under `<StrictMode>`). The canvas is drawn at the size CSS gives it, so size it with `style` or `className`.

| Prop | |
| --- | --- |
| `src` | The avatar: a URL, or the file's bytes (`ArrayBuffer`, `Uint8Array`, `Blob`). Changing it swaps the avatar; leave it out for an empty engine. |
| `options` | `EngineOptions` (`backend`, `antialias`, `maxPixelRatio`, ...). Changing `backend` or `antialias` makes a new canvas and engine. |
| `loadOptions` | Options of `VRM.load`, apart from `engine` and `signal`. |
| `background` | The clear colour, `[r, g, b, a]`; `[0, 0, 0, 0]` is see-through. |
| `camera` | Any part of `engine.camera`: `position`, `target`, `fov`, `near`, `far`. |
| `paused` | Stops the render loop while true. |
| `onCreated(engine)` | The engine exists (set lights, an environment, load scenery). |
| `onLoad(vrm, engine)` | The avatar of `src` is ready. |
| `onError(error)` | The engine or the avatar failed. Without it, errors go to the console. |
| `className`, `style` | For the canvas element. |
| `children` | Rendered after the canvas, inside the context: components using the hooks, or HTML to lay over the avatar. |

## Hooks

For components inside a `<VRMCanvas>`:

- `useEngine()`: the `Engine`, or `null` until it is ready.
- `useVRM()`: the avatar of `src`, or `null` while there is none.
- `useFrame((dt, engine, vrm) => { ... })`: called at the start of every frame.

Everything else is the plain [VRM.js API](https://github.com/HelloTest006/vrm.js/blob/main/docs/api.md) on those objects.

## Next.js and server rendering

The package is marked `'use client'`. The engine is only created in the browser (in an effect), so the component can be rendered on the server: it produces the empty canvas.

MIT
