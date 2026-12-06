import { HUMAN_BONES, type HumanBoneName } from '@vrmjs/loader';
import type { MotionLayer } from './motion.ts';
import type { VRM } from './vrm.ts';

/** One OSC message: an address and its arguments (numbers, strings, booleans, byte blobs). */
export interface OscMessage {
  address: string;
  args: (number | string | boolean | Uint8Array | null)[];
}

const TEXT = new TextDecoder();

/**
 * Reads an OSC packet (a message, or a bundle of them, bundles within
 * bundles included) into its messages. Malformed input gives what could be
 * read before the damage, never an exception.
 */
export function parseOsc(packet: ArrayBuffer | Uint8Array, out: OscMessage[] = []): OscMessage[] {
  const bytes = packet instanceof Uint8Array ? packet : new Uint8Array(packet);
  readPacket(bytes, new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), 0, bytes.length, out, 0);
  return out;
}

function readPacket(bytes: Uint8Array, view: DataView, start: number, end: number, out: OscMessage[], depth: number): void {
  if (end - start < 4 || depth > 8) return;
  let at = start;
  const string = (): string | null => {
    let stop = at;
    while (stop < end && bytes[stop] !== 0) stop++;
    if (stop >= end) return null;
    const text = TEXT.decode(bytes.subarray(at, stop));
    at = stop + 4 - ((stop - start) & 3); // the terminator, then padding to four bytes
    return text;
  };
  if (bytes[start] === 0x23) {
    // '#bundle', a time tag, then elements each with its length in front.
    if (string() !== '#bundle') return;
    at += 8;
    while (at + 4 <= end) {
      const length = view.getInt32(at);
      at += 4;
      if (length <= 0 || at + length > end) return;
      readPacket(bytes, view, at, at + length, out, depth + 1);
      at += length;
    }
    return;
  }
  const address = string();
  if (address === null || !address.startsWith('/')) return;
  const message: OscMessage = { address, args: [] };
  const tags = at < end ? string() : ',';
  if (tags === null || !tags.startsWith(',')) return;
  for (let i = 1; i < tags.length; i++) {
    const tag = tags[i];
    if (tag === 'f' || tag === 'i') {
      if (at + 4 > end) return;
      message.args.push(tag === 'f' ? view.getFloat32(at) : view.getInt32(at));
      at += 4;
    } else if (tag === 's' || tag === 'S') {
      const text = string();
      if (text === null) return;
      message.args.push(text);
    } else if (tag === 'd' || tag === 'h' || tag === 't') {
      if (at + 8 > end) return;
      message.args.push(tag === 'd' ? view.getFloat64(at) : Number(view.getBigInt64(at)));
      at += 8;
    } else if (tag === 'b') {
      if (at + 4 > end) return;
      const length = view.getInt32(at);
      at += 4;
      if (length < 0 || at + length > end) return;
      message.args.push(new Uint8Array(bytes.subarray(at, at + length)));
      at += (length + 3) & ~3;
    } else if (tag === 'T' || tag === 'F') {
      message.args.push(tag === 'T');
    } else if (tag === 'N' || tag === 'I') {
      message.args.push(null);
    } else {
      return; // a type this reader does not know: its size is unknown too
    }
  }
  out.push(message);
}

/** Unity's names for the humanoid bones ('LeftUpperArm') to VRM's ('leftUpperArm'). */
const BONE_NAMES: ReadonlyMap<string, HumanBoneName> = (() => {
  const map = new Map<string, HumanBoneName>();
  for (const bone of HUMAN_BONES) map.set(bone.toLowerCase(), bone);
  // Unity (and VRM 0) call the thumb's three bones proximal, intermediate, distal; VRM 1 metacarpal, proximal, distal.
  for (const side of ['left', 'right'] as const) {
    map.set(`${side}thumbproximal`, `${side}ThumbMetacarpal`);
    map.set(`${side}thumbintermediate`, `${side}ThumbProximal`);
    map.set(`${side}thumbdistal`, `${side}ThumbDistal`);
  }
  return map;
})();

/** Expression names senders use (VRM 0 presets, lower-cased) to VRM 1's. */
const EXPRESSION_NAMES: Readonly<Record<string, string>> = {
  joy: 'happy',
  sorrow: 'sad',
  fun: 'relaxed',
  a: 'aa',
  i: 'ih',
  u: 'ou',
  e: 'ee',
  o: 'oh',
  blink_l: 'blinkLeft',
  blink_r: 'blinkRight',
  lookup: 'lookUp',
  lookdown: 'lookDown',
  lookleft: 'lookLeft',
  lookright: 'lookRight',
};

/** A bone as a tracker last sent it, converted to VRM's axes (+Y up, +Z forward, right-handed). */
export interface VMCBone {
  /** The bone's position relative to its parent, in the sender's metres. */
  position: [number, number, number];
  /** The bone's rotation relative to its parent, as a quaternion. */
  rotation: [number, number, number, number];
}

export interface VMCOptions {
  /**
   * Where the bridge is. Browsers cannot receive VMC's UDP packets, so a
   * small relay passes them on over a WebSocket: `npx @vrmjs/vmc-bridge`.
   * Default 'ws://127.0.0.1:39540', the bridge's default.
   */
  url?: string;
  /** Keep trying to connect while the bridge is not there, and again when it goes. Default true. */
  reconnect?: boolean;
}

export interface VMCDriveOptions {
  /**
   * Which bones the tracker drives: 'all', 'upper' (everything above the
   * hips: spine, head, arms, fingers; the default, which suits a webcam
   * tracker and leaves the legs to animations), 'head' (neck and head
   * only), or a list.
   */
  bones?: 'all' | 'upper' | 'head' | readonly HumanBoneName[];
  /** Drive expressions (the mouth, blinks, the rest the tracker sends). Default true. */
  expressions?: boolean;
  /**
   * Take the eyes from the tracker's eye bones, as a gaze the avatar's own
   * look-at settings apply. Default true.
   */
  eyes?: boolean;
  /**
   * Move the hips with the tracker (leaning, stepping). Default false:
   * the position is in the sender's model's measure, and is only right
   * when both ends have the same avatar.
   */
  hipsPosition?: boolean;
  /** Seconds of smoothing (see `MotionLayerOptions.smoothing`). Default 0.05. */
  smoothing?: number;
  /** Seconds without data after which the avatar is given back to what is underneath. Default 1. */
  timeout?: number;
  /** Seconds the hand-over takes, either way. Default 0.4. */
  fade?: number;
}

/** What `vmc.drive(vrm)` returns. */
export interface VMCDriver {
  /** The motion layer the tracker writes to: its weight and smoothing are yours to change. */
  readonly layer: MotionLayer;
  /** Whether the tracker has the avatar now (data is arriving). */
  readonly active: boolean;
  /** Stops driving and takes the layer off. */
  stop(): void;
}

const UPPER_EXCLUDED = /^(hips|(left|right)(UpperLeg|LowerLeg|Foot|Toes))$/;
const DEGREES = 180 / Math.PI;

/**
 * Motion from a tracker that speaks the VMC protocol (VSeeFace, VMagicMirror,
 * VirtualMotionCapture, Warudo, XR Animator, and most others): the tracker
 * does the camera work natively, and the avatar here follows it.
 *
 *   const vmc = await VMC.connect();
 *   vmc.drive(vrm);
 *
 * In the tracker, turn on its VMC protocol sender (port 39539, the usual
 * one), and run the bridge beside it: `npx @vrmjs/vmc-bridge`. The bridge is
 * needed because a web page cannot receive the UDP packets VMC uses.
 *
 * `drive` puts the tracker on a motion layer of its own (`vrm.motion`), so
 * animations carry on underneath and take over when the data stops. For
 * something else entirely, the data is here raw: `vmc.bones`,
 * `vmc.expressions`, `vmc.onMessage`.
 */
export class VMC {
  /** The bones as last received, by VRM bone name. */
  readonly bones = new Map<HumanBoneName, VMCBone>();
  /** The expression values as last applied by the sender, by the name it used. */
  readonly expressions = new Map<string, number>();
  /** The sender's root transform (where the avatar stands in its world), once received. */
  root: VMCBone | null = null;
  /** Called for every message, VMC's own and any other on the same port. */
  onMessage: ((address: string, args: OscMessage['args']) => void) | null = null;
  /** Called when the connection to the bridge comes or goes. */
  onConnection: ((connected: boolean) => void) | null = null;
  readonly url: string;
  #socket: WebSocket | null = null;
  #connected = false;
  #closed = false;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #lastData = -Infinity;
  readonly #reconnect: boolean;
  readonly #pending = new Map<string, number>();
  readonly #drivers = new Set<{ bone(name: HumanBoneName, bone: VMCBone): void; expressions(values: ReadonlyMap<string, number>): void }>();
  readonly #scratch: OscMessage[] = [];

  private constructor(options: VMCOptions) {
    this.url = options.url ?? 'ws://127.0.0.1:39540';
    this.#reconnect = options.reconnect ?? true;
  }

  /**
   * Connects to the bridge. Resolves once the first attempt has succeeded
   * or failed; with `reconnect` (the default) it keeps trying after that,
   * so the page and the bridge can be started in either order.
   */
  static async connect(options: VMCOptions = {}): Promise<VMC> {
    const vmc = new VMC(options);
    await vmc.#open();
    return vmc;
  }

  /** A receiver without a connection, to feed with `receive` yourself (packets from somewhere else, or a test). */
  static manual(): VMC {
    const vmc = new VMC({ reconnect: false });
    vmc.#closed = true;
    return vmc;
  }

  /** Whether the bridge is connected. */
  get connected(): boolean {
    return this.#connected;
  }

  /** Whether tracking data has arrived within the last second. */
  get receiving(): boolean {
    return performance.now() - this.#lastData < 1000;
  }

  /** Milliseconds since data last arrived (Infinity when none has). */
  get silence(): number {
    return performance.now() - this.#lastData;
  }

  /** Takes one OSC packet, as the bridge delivers them. */
  receive(packet: ArrayBuffer | Uint8Array): void {
    const messages = this.#scratch;
    messages.length = 0;
    parseOsc(packet, messages);
    for (const { address, args } of messages) {
      if (address === '/VMC/Ext/Bone/Pos' || address === '/VMC/Ext/Root/Pos') {
        const bone = readBone(args);
        if (bone) this.#lastData = performance.now();
        if (bone && address === '/VMC/Ext/Root/Pos') {
          this.root = bone;
        } else if (bone) {
          const name = BONE_NAMES.get(String(args[0]).toLowerCase());
          if (name) {
            this.bones.set(name, bone);
            for (const driver of this.#drivers) driver.bone(name, bone);
          }
        }
      } else if (address === '/VMC/Ext/Blend/Val') {
        if (typeof args[0] === 'string' && typeof args[1] === 'number' && Number.isFinite(args[1])) this.#pending.set(args[0], args[1]);
      } else if (address === '/VMC/Ext/Blend/Apply') {
        this.#lastData = performance.now();
        for (const [name, value] of this.#pending) this.expressions.set(name, value);
        this.#pending.clear();
        for (const driver of this.#drivers) driver.expressions(this.expressions);
      }
      this.onMessage?.(address, args);
    }
  }

  /**
   * Has the tracker drive an avatar, on a motion layer of its own. When the
   * data stops, the layer fades out and what is underneath (animations, an
   * idle pose) shows; when it comes back, the layer fades in again.
   */
  drive(vrm: VRM, options: VMCDriveOptions = {}): VMCDriver {
    const which = options.bones ?? 'upper';
    const wanted = (bone: HumanBoneName): boolean =>
      which === 'all' ? true : which === 'upper' ? !UPPER_EXCLUDED.test(bone) : which === 'head' ? bone === 'head' || bone === 'neck' : which.includes(bone);
    const eyes = (options.eyes ?? true) && vrm.lookAt !== null;
    const timeout = (options.timeout ?? 1) * 1000;
    const fade = options.fade ?? 0.4;
    const layer = vrm.motion.layer({ name: 'vmc', weight: 0, smoothing: options.smoothing ?? 0.05 });
    // The avatar's names for what the sender calls its expressions, worked out as they first appear.
    const names = new Map<string, string | null>();
    const lower = new Map(vrm.expressions.names.map((name) => [name.toLowerCase(), name]));
    const expressionName = (sent: string): string | null => {
      let name = names.get(sent);
      if (name === undefined) {
        const key = sent.toLowerCase();
        name = lower.get((EXPRESSION_NAMES[key] ?? key).toLowerCase()) ?? lower.get(key) ?? null;
        names.set(sent, name);
      }
      return name;
    };
    let active = false;
    const wake = (): void => {
      if (active) return;
      active = true;
      layer.fadeTo(1, fade);
    };
    const driver = {
      bone: (name: HumanBoneName, bone: VMCBone): void => {
        if (name === 'leftEye' || name === 'rightEye') {
          if (!eyes) return;
          // One gaze for both eyes, from the left one: the avatar's look-at settings turn it into eye motion.
          if (name === 'leftEye') {
            const [x, y, z, w] = bone.rotation;
            const yaw = Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y)) * DEGREES;
            const pitch = Math.asin(Math.max(-1, Math.min(1, 2 * (w * x - y * z)))) * DEGREES;
            layer.setLookAt(yaw, -pitch);
          }
        } else if (wanted(name)) {
          layer.setRotation(name, ...bone.rotation);
          if (name === 'hips' && options.hipsPosition) layer.setHipsPosition(...bone.position);
        }
        wake();
      },
      expressions: (values: ReadonlyMap<string, number>): void => {
        if (options.expressions === false) return;
        for (const [sent, value] of values) {
          const name = expressionName(sent);
          if (name) layer.setExpression(name, value);
        }
        wake();
      },
    };
    this.#drivers.add(driver);
    const watch = setInterval(() => {
      if (active && this.silence > timeout) {
        active = false;
        layer.fadeTo(0, fade);
      }
    }, 100);
    return {
      layer,
      get active() {
        return active;
      },
      stop: () => {
        clearInterval(watch);
        this.#drivers.delete(driver);
        layer.remove();
      },
    };
  }

  /** Closes the connection; drivers stay until stopped, and fade out for lack of data. */
  close(): void {
    this.#closed = true;
    if (this.#retry !== null) clearTimeout(this.#retry);
    this.#socket?.close();
    this.#socket = null;
  }

  #open(): Promise<void> {
    return new Promise((resolve) => {
      let socket: WebSocket;
      try {
        socket = new WebSocket(this.url);
      } catch {
        resolve();
        return;
      }
      socket.binaryType = 'arraybuffer';
      this.#socket = socket;
      socket.onopen = () => {
        this.#connected = true;
        this.onConnection?.(true);
        resolve();
      };
      socket.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) this.receive(event.data);
      };
      socket.onclose = () => {
        if (this.#socket === socket) this.#socket = null;
        if (this.#connected) {
          this.#connected = false;
          this.onConnection?.(false);
        }
        resolve();
        if (!this.#closed && this.#reconnect) this.#retry = setTimeout(() => void this.#open(), 2000);
      };
    });
  }
}

/**
 * Name, position (3), rotation (4), from Unity's axes to VRM's. Unity is
 * left-handed with the avatar facing +Z and its left at -X; VRM is
 * right-handed, facing +Z, left at +X: X is mirrored.
 */
function readBone(args: OscMessage['args']): VMCBone | null {
  if (args.length < 8) return null;
  for (let i = 1; i < 8; i++) if (typeof args[i] !== 'number' || !Number.isFinite(args[i])) return null;
  const n = args as number[];
  return { position: [-n[1]!, n[2]!, n[3]!], rotation: [n[4]!, -n[5]!, -n[6]!, n[7]!] };
}
