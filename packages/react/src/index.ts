// React bindings for VRM.js: a canvas component that owns an engine and
// (optionally) an avatar, and hooks to reach them from components inside it.
// Written without JSX, so it builds with nothing but TypeScript.
import { createContext, createElement, Fragment, useContext, useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { Engine, VRM, type Camera, type EngineOptions, type VRMLoadOptions, type VRMSource } from '@vrmjs/vrm';

interface VRMContextValue {
  engine: Engine | null;
  vrm: VRM | null;
}

const VRMContext = createContext<VRMContextValue | null>(null);

export interface VRMCanvasProps {
  /** The avatar to show: a URL, or the file's bytes. Changing it swaps the avatar; without it the canvas is an empty engine. */
  src?: VRMSource | null;
  /** How the engine is created (renderer, antialiasing, ...). Read once per engine: changing `backend` or `antialias` makes a new canvas and engine. */
  options?: EngineOptions;
  /** How the avatar is loaded (see `VRM.load`), apart from the engine and the abort signal. */
  loadOptions?: Omit<VRMLoadOptions, 'engine' | 'signal'>;
  /** The clear colour, sRGB with alpha (`engine.background`): `[0, 0, 0, 0]` for a see-through canvas. */
  background?: readonly [number, number, number, number];
  /** The camera (`engine.camera`); any part left out keeps the engine's value. */
  camera?: Partial<Camera>;
  /** Stops the render loop while true. */
  paused?: boolean;
  /** Called once the engine exists, before any avatar loads. */
  onCreated?: (engine: Engine) => void;
  /** Called when the avatar of `src` is ready and drawn by the engine. */
  onLoad?: (vrm: VRM, engine: Engine) => void;
  /** Called when the engine cannot be created or the avatar cannot be loaded. Without it the error is logged. */
  onError?: (error: unknown) => void;
  /** Given to the canvas element. Its size on the page is the size drawn: size it with CSS. */
  className?: string;
  style?: CSSProperties;
  /** Rendered after the canvas, inside the context: components that use the hooks, or HTML laid over the avatar. */
  children?: ReactNode;
}

/**
 * A canvas with a VRM.js engine on it and, with `src`, an avatar. The engine
 * is made when the component mounts and disposed when it unmounts; components
 * among `children` reach it with `useEngine`, `useVRM` and `useFrame`.
 */
export function VRMCanvas(props: VRMCanvasProps): ReactElement {
  const { src, options, background, camera, paused, className, style, children } = props;
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [engine, setEngine] = useState<Engine | null>(null);
  const [vrm, setVrm] = useState<VRM | null>(null);
  // The callbacks and options as of the latest render, so changing them does not rebuild anything.
  const latest = useRef(props);
  latest.current = props;
  // A canvas keeps the kind of context it was first given, so a different renderer needs a new one.
  const key = `${options?.backend ?? 'auto'}:${options?.antialias ?? true}`;

  // Declared before the engine's effect: cleanups run in this order, so the avatar goes before its engine.
  useEffect(() => {
    if (!engine || src === undefined || src === null) return;
    const abort = new AbortController();
    let loaded: VRM | null = null;
    VRM.load(src, { ...latest.current.loadOptions, engine, signal: abort.signal }).then(
      (model) => {
        if (abort.signal.aborted) return model.dispose();
        loaded = model;
        setVrm(model);
        latest.current.onLoad?.(model, engine);
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        const { onError } = latest.current;
        if (onError) onError(error);
        else console.error(error);
      },
    );
    return () => {
      abort.abort();
      setVrm(null);
      loaded?.dispose();
    };
  }, [engine, src]);

  useEffect(() => {
    let cancelled = false;
    let created: Engine | null = null;
    const fail = (error: unknown): void => {
      if (cancelled) return;
      const { onError } = latest.current;
      if (onError) onError(error);
      else console.error(error);
    };
    void (async () => {
      // Strict mode mounts, unmounts and mounts again at once: wait a tick, so the mount that is thrown away makes nothing.
      await Promise.resolve();
      const element = canvas.current;
      if (cancelled || !element) return;
      try {
        const made = await Engine.create(element, latest.current.options ?? {});
        if (cancelled) return made.dispose();
        created = made;
        const now = latest.current;
        if (now.background) made.background = [...now.background];
        if (now.camera) made.camera = { ...made.camera, ...now.camera };
        if (!now.paused) made.start();
        now.onCreated?.(made);
        setEngine(made);
      } catch (error) {
        fail(error);
      }
    })();
    return () => {
      cancelled = true;
      setEngine(null);
      created?.dispose();
    };
  }, [key]);

  useEffect(() => {
    if (engine && background) engine.background = [...background];
  }, [engine, background?.[0], background?.[1], background?.[2], background?.[3]]);

  const cameraKey = camera ? JSON.stringify(camera) : '';
  useEffect(() => {
    if (engine && camera) engine.camera = { ...engine.camera, ...camera };
  }, [engine, cameraKey]);

  useEffect(() => {
    if (!engine) return;
    if (paused) engine.stop();
    else engine.start();
  }, [engine, paused]);

  return createElement(
    VRMContext.Provider,
    { value: { engine, vrm } },
    createElement(Fragment, null, createElement('canvas', { key, ref: canvas, className, style }), children),
  );
}

function useVRMContext(hook: string): VRMContextValue {
  const value = useContext(VRMContext);
  if (!value) throw new Error(`@vrmjs/react: ${hook} must be used inside <VRMCanvas>`);
  return value;
}

/** The engine of the `<VRMCanvas>` around this component, or null until it is ready. */
export function useEngine(): Engine | null {
  return useVRMContext('useEngine').engine;
}

/** The avatar of the `<VRMCanvas>` around this component (its `src`), or null while there is none. */
export function useVRM(): VRM | null {
  return useVRMContext('useVRM').vrm;
}

/**
 * Calls `callback` at the start of every frame the engine draws, with the
 * step in seconds, the engine and the avatar (null while it loads): the
 * place to pose the avatar or follow it with the camera. The callback may
 * change between renders without missing a frame.
 */
export function useFrame(callback: (dt: number, engine: Engine, vrm: VRM | null) => void): void {
  const { engine, vrm } = useVRMContext('useFrame');
  const latest = useRef({ callback, vrm });
  latest.current = { callback, vrm };
  useEffect(() => {
    if (!engine) return;
    return engine.addFrameTask((dt) => latest.current.callback(dt, engine, latest.current.vrm));
  }, [engine]);
}
