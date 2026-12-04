import { Engine } from '@vrmjs/vrm';

declare global {
  interface Window {
    /** Exposed for the smoke test and for poking at the engine from devtools. */
    engine?: Engine;
    engineError?: string;
  }
}

const canvas = document.querySelector<HTMLCanvasElement>('#canvas')!;
const status = document.querySelector<HTMLDivElement>('#status')!;

try {
  const engine = await Engine.create(canvas);
  window.engine = engine;
  // `?paused` leaves the loop off so a test can drive frames itself.
  if (!new URLSearchParams(location.search).has('paused')) engine.start();
  status.textContent = `${engine.backend.kind} · core ${engine.core.memory.buffer.byteLength / 1024} KiB`;
} catch (error) {
  window.engineError = String(error);
  status.textContent = String(error);
  throw error;
}
