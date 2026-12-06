// An avatar for OBS: add this page to OBS as a Browser source. All of it is
// `Stage` from the library; see control.ts for the panel that drives it, and
// docs/api.md ("OBS") for the settings the address takes (?model=…, ?framing=…).
import { Stage } from '@vrmjs/vrm';

declare global {
  interface Window {
    /** Exposed for tests and for poking at things from devtools. */
    stage?: Stage;
  }
}

const notice = document.querySelector<HTMLElement>('#notice')!;
const show = (text: string): void => {
  notice.textContent = text;
};

try {
  const stage = (window.stage = await Stage.create(document.querySelector<HTMLCanvasElement>('#canvas')!));
  // Messages show in the picture only outside OBS: on air, the panel is the place for them.
  if (!stage.obs.available) {
    stage.onError = show;
    stage.onModel = () => show('');
    show(stage.status().error || (stage.vrm ? '' : 'No avatar yet. Open the control panel (control.html) to choose one.'));
  }
} catch (problem) {
  show(problem instanceof Error ? problem.message : String(problem));
  console.error(problem);
}
