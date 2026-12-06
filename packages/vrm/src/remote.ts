/** How a `Remote` reaches the other pages. */
export type RemoteTransport = 'broadcast' | 'obs-websocket';

export interface RemoteOptions {
  /** Pages with the same channel name hear each other. Default 'vrmjs'. */
  channel?: string;
  /**
   * Also talk through OBS's own WebSocket server (Tools > WebSocket Server
   * Settings in OBS), which reaches pages that a `BroadcastChannel` cannot:
   * another browser, another origin, an OBS dock. `true` for the default
   * address without a password. Default: not used.
   */
  obsWebSocket?: boolean | { url?: string; password?: string };
  /** Set false to leave `BroadcastChannel` out (it reaches same-origin pages of the same browser). Default true. */
  broadcast?: boolean;
}

interface Envelope {
  vrmjs: 1;
  channel: string;
  from: string;
  seq: number;
  type: string;
  data: unknown;
}

/** `from` is the sender's id; `via` is the way the message came. */
type Handler = (data: any, from: string, via: RemoteTransport) => void;

/**
 * A line between pages: a stage that draws and a panel that controls it.
 * Whatever one page sends, the others on the same channel receive.
 *
 *   // the panel                               // the stage
 *   const remote = await Remote.open();        const remote = await Remote.open();
 *   remote.send('expression', { happy: 1 });   remote.on('expression', (w) => vrm.expressions.set('happy', w.happy));
 *
 * Pages of one site in one browser are reached with a `BroadcastChannel`,
 * and need nothing else. Pages further apart (a panel in your browser, the
 * stage inside OBS) are reached through OBS's built-in WebSocket server,
 * which relays the messages: see `obsWebSocket`. Both can be on at once.
 */
export class Remote {
  /** This page's id on the channel. */
  readonly id = Math.random().toString(36).slice(2, 10);
  readonly channel: string;
  /** Called when the connection to OBS's WebSocket server comes or goes. */
  onObsConnection: ((connected: boolean, error?: string) => void) | null = null;
  readonly #handlers = new Map<string, Set<Handler>>();
  /** The last message number seen from each sender: a message arriving both ways is delivered once. */
  readonly #seen = new Map<string, number>();
  #seq = 0;
  #broadcast: BroadcastChannel | null = null;
  #obs: ObsSocket | null = null;
  #closed = false;

  private constructor(channel: string) {
    this.channel = channel;
  }

  /**
   * Opens the line. Resolves once it can send; when OBS's server cannot be
   * reached, the connection is retried in the background (see `onObsConnection`).
   */
  static async open(options: RemoteOptions = {}): Promise<Remote> {
    const remote = new Remote(options.channel ?? 'vrmjs');
    if (options.broadcast !== false && typeof BroadcastChannel !== 'undefined') {
      remote.#broadcast = new BroadcastChannel(`vrmjs:${remote.channel}`);
      remote.#broadcast.onmessage = (event) => remote.#receive(event.data, 'broadcast');
    }
    if (options.obsWebSocket) {
      const settings = options.obsWebSocket === true ? {} : options.obsWebSocket;
      remote.#obs = new ObsSocket(
        settings.url ?? 'ws://127.0.0.1:4455',
        settings.password ?? '',
        (data) => remote.#receive(data, 'obs-websocket'),
        (connected, error) => remote.onObsConnection?.(connected, error),
      );
      await remote.#obs.firstAttempt;
    }
    return remote;
  }

  /** The ways out that are open right now. */
  get transports(): RemoteTransport[] {
    const open: RemoteTransport[] = [];
    if (this.#broadcast) open.push('broadcast');
    if (this.#obs?.connected) open.push('obs-websocket');
    return open;
  }

  /**
   * Sends to every other page on the channel. `data` is anything
   * structured-cloneable; files and binary data (`Blob`, `ArrayBuffer`)
   * only travel by `BroadcastChannel`, since OBS relays JSON.
   */
  send(type: string, data?: unknown): void {
    if (this.#closed) return;
    const envelope: Envelope = { vrmjs: 1, channel: this.channel, from: this.id, seq: ++this.#seq, type, data };
    this.#broadcast?.postMessage(envelope);
    if (this.#obs) {
      if (hasBinary(data)) {
        if (!this.#broadcast) throw new Error('VRM.js: files cannot be sent through OBS; send a URL instead');
      } else {
        this.#obs.broadcast(envelope);
      }
    }
  }

  /** Listens for one type of message. Returns a function that stops listening. */
  on(type: string, handler: Handler): () => void {
    let set = this.#handlers.get(type);
    if (!set) this.#handlers.set(type, (set = new Set()));
    set.add(handler);
    return () => set.delete(handler);
  }

  /**
   * Calls OBS itself over its WebSocket server (obs-websocket 5 requests),
   * for example `remote.obs('SetCurrentProgramScene', { sceneName: 'Game' })`.
   */
  obs(requestType: string, requestData?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.#obs?.connected) return Promise.reject(new Error('VRM.js: not connected to OBS'));
    return this.#obs.request(requestType, requestData);
  }

  close(): void {
    this.#closed = true;
    this.#broadcast?.close();
    this.#broadcast = null;
    this.#obs?.close();
    this.#obs = null;
    this.#handlers.clear();
  }

  #receive(message: unknown, via: RemoteTransport): void {
    const m = message as Partial<Envelope> | null;
    if (!m || m.vrmjs !== 1 || m.channel !== this.channel || m.from === this.id) return;
    if (typeof m.from !== 'string' || typeof m.seq !== 'number' || typeof m.type !== 'string') return;
    if ((this.#seen.get(m.from) ?? 0) >= m.seq) return;
    this.#seen.set(m.from, m.seq);
    for (const handler of this.#handlers.get(m.type) ?? []) {
      try {
        handler(m.data, m.from, via);
      } catch (error) {
        console.error(error);
      }
    }
  }
}

function hasBinary(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== 'object' || depth > 8) return false;
  if (value instanceof Blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
  return Object.values(value).some((v) => hasBinary(v, depth + 1));
}

async function sha256Base64(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A client of obs-websocket 5: identifies, relays custom events, reconnects. */
class ObsSocket {
  connected = false;
  /** Settles when the first connection attempt has succeeded or failed. */
  readonly firstAttempt: Promise<void>;
  #socket: WebSocket | null = null;
  #closed = false;
  #retry = 1000;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #requestId = 0;
  readonly #pending = new Map<string, { resolve: (data: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  readonly #url: string;
  readonly #password: string;
  readonly #onEvent: (data: unknown) => void;
  readonly #onConnection: (connected: boolean, error?: string) => void;

  constructor(url: string, password: string, onEvent: (data: unknown) => void, onConnection: (connected: boolean, error?: string) => void) {
    this.#url = url;
    this.#password = password;
    this.#onEvent = onEvent;
    this.#onConnection = onConnection;
    this.firstAttempt = new Promise((resolve) => this.#connect(resolve));
  }

  #connect(settled?: () => void): void {
    if (this.#closed) return settled?.();
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.#url);
    } catch (error) {
      this.#onConnection(false, String(error));
      return settled?.();
    }
    this.#socket = socket;
    let reason = '';
    socket.onmessage = async (event) => {
      let message: { op: number; d: Record<string, any> };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const { op, d } = message;
      if (op === 0) {
        // Hello: identify, answering the password challenge when there is one.
        const identify: Record<string, unknown> = { rpcVersion: 1, eventSubscriptions: 1 };
        if (d.authentication) {
          const secret = await sha256Base64(this.#password + d.authentication.salt);
          identify.authentication = await sha256Base64(secret + d.authentication.challenge);
        }
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op: 1, d: identify }));
      } else if (op === 2) {
        this.connected = true;
        this.#retry = 1000;
        this.#onConnection(true);
        settled?.();
        settled = undefined;
      } else if (op === 5) {
        if (d.eventType === 'CustomEvent') this.#onEvent(d.eventData);
      } else if (op === 7) {
        const pending = this.#pending.get(d.requestId);
        if (!pending) return;
        this.#pending.delete(d.requestId);
        if (d.requestStatus?.result) pending.resolve(d.responseData ?? {});
        else pending.reject(new Error(`OBS: ${d.requestStatus?.comment ?? `request failed (${d.requestStatus?.code})`}`));
      }
    };
    socket.onclose = (event) => {
      // 4009: the password was wrong (or missing).
      reason = event.code === 4009 ? 'OBS refused the password' : event.reason || 'OBS WebSocket server not reachable';
      const was = this.connected;
      this.connected = false;
      for (const pending of this.#pending.values()) pending.reject(new Error('VRM.js: the connection to OBS closed'));
      this.#pending.clear();
      if (was || settled) this.#onConnection(false, reason);
      settled?.();
      settled = undefined;
      if (this.#closed) return;
      // A wrong password will not get better by itself; try again slowly.
      this.#timer = setTimeout(() => this.#connect(), event.code === 4009 ? 15000 : this.#retry);
      this.#retry = Math.min(this.#retry * 2, 15000);
    };
    socket.onerror = () => {
      // `onclose` follows and reports.
    };
  }

  broadcast(eventData: unknown): void {
    if (!this.connected) return;
    this.#socket!.send(JSON.stringify({ op: 6, d: { requestType: 'BroadcastCustomEvent', requestId: `b${++this.#requestId}`, requestData: { eventData } } }));
  }

  request(requestType: string, requestData?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const requestId = `r${++this.#requestId}`;
    return new Promise((resolve, reject) => {
      this.#pending.set(requestId, { resolve, reject });
      this.#socket!.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#socket?.close();
  }
}
