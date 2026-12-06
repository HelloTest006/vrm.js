// What the stage and its control panel say to each other (over a `Remote`).
import type { RemoteOptions } from '@vrmjs/vrm';

/** How the avatar is framed: a computed shot, a camera saved in the scene file (`preset:<name>`), or wherever it was dragged to. */
export type Framing = 'full' | 'bust' | 'face' | 'custom' | `preset:${string}`;

/**
 * Everything the stage shows, as data. The stage keeps it in local storage
 * and comes back the same after OBS restarts.
 */
export interface StageState {
  /** A URL, or `file:model` for a file the panel handed over. */
  model: string | null;
  modelName: string;
  /** A scene file (see `Scene.load`): a URL, or `file:scene`. */
  scene: string | null;
  sceneName: string;
  /** A .vrma animation: a URL, or `file:animation`. */
  animation: string | null;
  animationName: string;
  framing: Framing;
  /** The camera, when `framing` is 'custom'. */
  camera: { position: [number, number, number]; target: [number, number, number]; fov: number } | null;
  /** Seconds a change of framing takes. */
  glide: number;
  expressions: Record<string, number>;
  idle: boolean;
  blink: boolean;
  lookAtCamera: boolean;
  shadows: boolean;
  /** Degrees around the avatar, and a brightness multiplier. Left alone when a scene file sets the lights. */
  lightAngle: number;
  brightness: number;
  /** 'transparent': OBS shows what is under the source. */
  backdrop: 'transparent' | 'color' | 'sky';
  /** sRGB, 0-1, for the 'color' backdrop. */
  color: [number, number, number];
  /** OBS scene name to framing: the shot changes with the OBS scene. */
  obsScenes: Record<string, Framing>;
}

export const DEFAULT_STATE: StageState = {
  model: null,
  modelName: '',
  scene: null,
  sceneName: '',
  animation: null,
  animationName: '',
  framing: 'bust',
  camera: null,
  glide: 0.8,
  expressions: {},
  idle: true,
  blink: true,
  lookAtCamera: true,
  shadows: false,
  lightAngle: 30,
  brightness: 1,
  backdrop: 'transparent',
  color: [0, 0.69, 0.25],
  obsScenes: {},
};

/** What the stage reports back. */
export interface StageStatus {
  state: StageState;
  /** What is loading or went wrong, for the panel to show. */
  busy: string;
  error: string;
  model: { name: string; expressions: string[]; warnings: number } | null;
  /** Camera presets in the scene file. */
  cameras: string[];
  backend: string;
  fps: number;
  obs: { available: boolean; scene: string | null; visible: boolean; streaming: boolean; recording: boolean };
}

/** Messages. panel -> stage: 'hello', 'set' (a partial StageState), 'file' (FileMessage). stage -> panel: 'status' (StageStatus). */
export interface FileMessage {
  slot: 'model' | 'scene' | 'animation';
  name: string;
  blob: Blob;
}

/**
 * The line's settings, from the page's address:
 * `?channel=name` (when running more than one stage), and to go through
 * OBS's WebSocket server `?ws=4455` (or a full ws:// address) with
 * `&password=...` when OBS asks for one.
 */
export function remoteOptions(params: URLSearchParams): RemoteOptions {
  const ws = params.get('ws');
  return {
    channel: params.get('channel') ?? 'vrmjs',
    obsWebSocket: ws === null ? false : { url: /^wss?:/.test(ws) ? ws : `ws://127.0.0.1:${ws || 4455}`, password: params.get('password') ?? '' },
  };
}
