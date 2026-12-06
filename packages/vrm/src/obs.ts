import type { Engine } from './engine.ts';

/** What OBS gives a page in a browser source (`window.obsstudio`). */
interface ObsStudioApi {
  pluginVersion?: string;
  getCurrentScene?: (callback: (scene: { name: string; width: number; height: number } | null) => void) => void;
  getStatus?: (callback: (status: { streaming?: boolean; recording?: boolean; virtualcam?: boolean } | null) => void) => void;
}

export interface OBSOptions {
  /**
   * Stop drawing while the source is not visible in OBS (it is in no scene
   * on air or in preview), and carry on when it is again. Default true.
   */
  pauseWhenHidden?: boolean;
  /**
   * Make the canvas see-through where nothing is drawn, so OBS shows what is
   * under the source. Default true when the page runs in OBS. Sets the
   * alpha of `engine.background` to 0.
   */
  transparent?: boolean;
}

/**
 * Makes a page at home in an OBS browser source: it stops drawing when OBS
 * is not showing it, the background is see-through, and it knows OBS's
 * current scene and whether OBS is streaming or recording.
 *
 *   const obs = OBS.attach(engine);
 *   obs.onScene = (name) => scene.useCamera(name === 'Just chatting' ? 'closeup' : 'wide', 0.8);
 *
 * In an ordinary browser `attach` does nothing (`obs.available` is false),
 * so the same page works in both.
 */
export class OBS {
  readonly engine: Engine;
  /** Whether the page runs in an OBS browser source or dock. */
  readonly available: boolean;
  /** The version of OBS's browser plugin, when known. */
  readonly version: string | null;
  /** Called when OBS switches scene, with the new scene's name. */
  onScene: ((name: string) => void) | null = null;
  /** Called when the source appears in or disappears from what OBS shows. */
  onVisible: ((visible: boolean) => void) | null = null;
  /** Called when the source goes on or off air (the programme output). */
  onActive: ((active: boolean) => void) | null = null;
  /** Called when streaming or recording starts or stops. */
  onStatus: ((status: { streaming: boolean; recording: boolean }) => void) | null = null;
  #visible = true;
  #active = false;
  #scene: string | null = null;
  #streaming = false;
  #recording = false;
  #paused = false;
  readonly #pauseWhenHidden: boolean;
  readonly #abort = new AbortController();

  private constructor(engine: Engine, options: OBSOptions) {
    this.engine = engine;
    const api = (globalThis as { obsstudio?: ObsStudioApi }).obsstudio;
    this.available = api !== undefined;
    this.version = api?.pluginVersion ?? null;
    this.#pauseWhenHidden = options.pauseWhenHidden ?? true;
    if (options.transparent ?? this.available) {
      const [r, g, b] = engine.background;
      engine.background = [r, g, b, 0];
    }
    if (!api) return;

    const listen = (name: string, handler: (detail: Record<string, unknown>) => void): void => {
      globalThis.addEventListener(name, (event) => handler(((event as CustomEvent).detail ?? {}) as Record<string, unknown>), { signal: this.#abort.signal });
    };
    listen('obsSourceVisibleChanged', (d) => this.#setVisible(d.visible === true));
    listen('obsSourceActiveChanged', (d) => {
      this.#active = d.active === true;
      this.onActive?.(this.#active);
    });
    listen('obsSceneChanged', (d) => this.#setScene(d.name));
    const status = (key: 'streaming' | 'recording', value: boolean) => () => {
      if (key === 'streaming') this.#streaming = value;
      else this.#recording = value;
      this.onStatus?.({ streaming: this.#streaming, recording: this.#recording });
    };
    listen('obsStreamingStarted', status('streaming', true));
    listen('obsStreamingStopped', status('streaming', false));
    listen('obsRecordingStarted', status('recording', true));
    listen('obsRecordingStopped', status('recording', false));

    // What is true already (OBS only reports changes from here on). These
    // need the source's page permissions to allow reading; without that the
    // callbacks simply never come.
    try {
      api.getCurrentScene?.((scene) => {
        if (scene && this.#scene === null) this.#setScene(scene.name);
      });
      api.getStatus?.((s) => {
        if (!s) return;
        this.#streaming = s.streaming === true;
        this.#recording = s.recording === true;
        this.onStatus?.({ streaming: this.#streaming, recording: this.#recording });
      });
    } catch {
      // An older plugin without these calls.
    }
  }

  static attach(engine: Engine, options: OBSOptions = {}): OBS {
    return new OBS(engine, options);
  }

  /** Whether OBS is showing the source (always true outside OBS). */
  get visible(): boolean {
    return this.#visible;
  }
  /** Whether the source is on air. */
  get active(): boolean {
    return this.#active;
  }
  /** OBS's current scene, once known. */
  get scene(): string | null {
    return this.#scene;
  }
  get streaming(): boolean {
    return this.#streaming;
  }
  get recording(): boolean {
    return this.#recording;
  }

  /** Stops listening to OBS; drawing carries on if it had been paused. */
  dispose(): void {
    this.#abort.abort();
    if (this.#paused) {
      this.#paused = false;
      this.engine.start();
    }
  }

  #setScene(name: unknown): void {
    if (typeof name !== 'string' || name === this.#scene) return;
    this.#scene = name;
    this.onScene?.(name);
  }

  #setVisible(visible: boolean): void {
    if (visible === this.#visible) return;
    this.#visible = visible;
    if (this.#pauseWhenHidden) {
      if (!visible && this.engine.running) {
        this.engine.stop();
        this.#paused = true;
      } else if (visible && this.#paused) {
        this.#paused = false;
        this.engine.start();
      }
    }
    this.onVisible?.(visible);
  }
}
