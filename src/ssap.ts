/**
 * The TV's own protocol (SSAP): JSON over a secure WebSocket, and a second socket for the remote keys.
 * Knows nothing of Sowel.
 */

import WebSocket from "ws";

const PORT = 3001;
const OPEN_TIMEOUT_MS = 4_000;
const ANSWER_TIMEOUT_MS = 5_000;
/** Time to accept the request on the screen. */
const PROMPT_TIMEOUT_MS = 120_000;
/** A TV that loses its mains closes nothing. */
const PING_EVERY_MS = 15_000;
/** A key that waited longer is dropped: it would act on a screen the person has left. */
const KEY_WAIT_MS = 3_000;
const MESSAGE_MAX = 160;

const PERMISSIONS = [
  "LAUNCH",
  "CONTROL_AUDIO",
  "CONTROL_POWER",
  "CONTROL_INPUT_TV",
  "CONTROL_INPUT_JOYSTICK",
  "CONTROL_INPUT_MEDIA_PLAYBACK",
  "CONTROL_MOUSE_AND_KEYBOARD",
  "READ_INSTALLED_APPS",
  "READ_RUNNING_APPS",
  "READ_APP_STATUS",
  "READ_CURRENT_CHANNEL",
  "READ_INPUT_DEVICE_LIST",
  "READ_NETWORK_STATE",
  "READ_POWER_STATE",
];

export type Payload = Record<string, unknown>;

/** What is used of a `ws` socket; tests give their own. */
export interface Socket {
  readonly readyState: number;
  on(event: "open" | "close" | "pong", listener: () => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "message", listener: (data: { toString(): string }) => void): unknown;
  send(data: string, done: (err?: Error | null) => void): void;
  ping(): void;
  terminate(): void;
}
export type OpenSocket = (url: string) => Socket;

/** The TV signs its own certificate. This holds for these connections only, never for the process. */
export const openSocket: OpenSocket = (url) =>
  new WebSocket(url, { rejectUnauthorized: false, handshakeTimeout: OPEN_TIMEOUT_MS, perMessageDeflate: false });

/** The person refused the request on the screen, or did not answer it. */
export class PairingRefused extends Error {}

/** The text of an error, without the TV's address, key or MACs: a network error quotes the address. */
export function describeError(err: unknown, secrets: Iterable<string | undefined>): string {
  let message = (err instanceof Error ? err.message : String(err)) || "unknown error";
  for (const secret of secrets) if (secret) message = message.split(secret).join("<redacted>");
  return message.length > MESSAGE_MAX ? `${message.slice(0, MESSAGE_MAX)}…` : message;
}

function whenOpen(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.on("open", resolve);
    socket.on("error", reject);
    socket.on("close", () => reject(new Error("The TV closed the connection")));
  });
}

interface Message {
  id?: string;
  type?: string;
  error?: string;
  payload?: Payload;
}
interface Waiting {
  onMessage(message: Message): void;
  onClosed(err: Error): void;
}

export class SsapLink {
  /** Resolves when the connection ends, whoever ended it. */
  readonly closed: Promise<void>;
  private readonly waiting = new Map<string, Waiting>();
  private nextId = 1;
  private ended = false;
  private keys: Promise<Socket> | null = null;

  private constructor(
    private readonly host: string,
    private readonly open: OpenSocket,
    private readonly socket: Socket,
  ) {
    let alive = true;
    const ping = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, PING_EVERY_MS);
    socket.on("pong", () => (alive = true));
    socket.on("message", (data) => {
      alive = true;
      this.onMessage(data.toString());
    });
    this.closed = new Promise((resolve) => {
      socket.on("close", () => {
        this.ended = true;
        clearInterval(ping);
        void this.keys?.then((keys) => keys.terminate(), () => undefined);
        for (const { onClosed } of [...this.waiting.values()]) onClosed(new Error("The TV closed the connection"));
        this.waiting.clear();
        resolve();
      });
    });
  }

  static async connect(host: string, open: OpenSocket): Promise<SsapLink> {
    const socket = open(`wss://${host}:${PORT}`);
    await whenOpen(socket);
    return new SsapLink(host, open, socket);
  }

  get isClosed(): boolean {
    return this.ended;
  }

  close(): void {
    this.socket.terminate();
  }

  /** Gives the key to keep. `onPrompt`: the TV shows its request, because it does not know the key. */
  register(token: string | undefined, onPrompt: () => void): Promise<string> {
    let prompted = false;
    return this.exchange<string>(
      {
        type: "register",
        payload: {
          forcePairing: false,
          pairingType: "PROMPT",
          ...(token ? { "client-key": token } : {}),
          manifest: { manifestVersion: 1, permissions: PERMISSIONS },
        },
      },
      (message, settle) => {
        if (message.type === "registered") {
          const key = message.payload?.["client-key"] ?? token;
          if (typeof key === "string" && key) settle.resolve(key);
          else settle.reject(new Error("The TV gave no pairing key"));
        } else if (message.type === "error") {
          settle.reject(prompted ? new PairingRefused("refused") : new Error(message.error ?? "The TV refused the connection"));
        } else if (message.payload?.pairingType === "PROMPT" && !prompted) {
          prompted = true;
          settle.extend(PROMPT_TIMEOUT_MS, new PairingRefused("not accepted in time"));
          onPrompt();
        }
      },
    );
  }

  request(uri: string, payload: Payload = {}): Promise<Payload> {
    return this.exchange<Payload>({ type: "request", uri: `ssap://${uri}`, payload }, (message, settle) => {
      const problem = problemOf(message);
      if (problem) settle.reject(problem);
      else settle.resolve(message.payload ?? {});
    });
  }

  /** `onChange` gets the first answer too, before this resolves with the way to stop. */
  subscribe(uri: string, onChange: (payload: Payload) => void): Promise<() => void> {
    let id = "";
    let started = false;
    const stop = (): void => {
      if (!this.waiting.delete(id) || this.ended) return;
      this.socket.send(JSON.stringify({ id, type: "unsubscribe", uri: `ssap://${uri}` }), () => undefined);
    };
    return this.exchange<() => void>(
      { type: "subscribe", uri: `ssap://${uri}`, payload: {} },
      (message, settle) => {
        const problem = problemOf(message);
        if (problem) {
          if (!started) settle.reject(problem);
          return;
        }
        started = true;
        onChange(message.payload ?? {});
        settle.resolve(stop, true);
      },
      (given) => (id = given),
    );
  }

  /** Opens the socket of the remote keys; throws when the TV has none. */
  async openKeys(): Promise<void> {
    await this.keySocket();
  }

  async press(button: string): Promise<void> {
    const until = Date.now() + KEY_WAIT_MS;
    const keys = await this.keySocket();
    if (Date.now() > until) throw new Error("the TV was slow to answer, the key was dropped");
    await new Promise<void>((resolve, reject) => {
      keys.send(`type:button\nname:${button}\n\n`, (err) => (err ? reject(err) : resolve()));
    });
  }

  private keySocket(): Promise<Socket> {
    if (this.keys) return this.keys;
    const opening = this.request("com.webos.service.networkinput/getPointerInputSocket").then(async ({ socketPath }) => {
      const url = new URL(String(socketPath));
      if (url.protocol !== "wss:" || url.hostname !== this.host) throw new Error("Unexpected address for the remote keys");
      const socket = this.open(url.href);
      await whenOpen(socket);
      socket.on("close", () => {
        if (this.keys === opening) this.keys = null;
      });
      if (this.ended) socket.terminate();
      return socket;
    });
    this.keys = opening;
    opening.catch(() => {
      if (this.keys === opening) this.keys = null;
    });
    return opening;
  }

  private onMessage(text: string): void {
    let message: Message;
    try {
      message = JSON.parse(text) as Message;
    } catch {
      return;
    }
    if (typeof message?.id === "string") this.waiting.get(message.id)?.onMessage(message);
  }

  private exchange<T>(
    body: object,
    onMessage: (
      message: Message,
      settle: { resolve(value: T, keep?: boolean): void; reject(err: Error): void; extend(ms: number, err: Error): void },
    ) => void,
    onId?: (id: string) => void,
  ): Promise<T> {
    const id = `sowel_${this.nextId++}`;
    onId?.(id);
    return new Promise((resolve, reject) => {
      if (this.ended) return reject(new Error("The TV closed the connection"));
      const fail = (err: Error): void => {
        clearTimeout(timer);
        this.waiting.delete(id);
        reject(err);
      };
      let timer = setTimeout(() => fail(new Error("The TV did not answer in time")), ANSWER_TIMEOUT_MS);
      const settle = {
        resolve: (value: T, keep = false): void => {
          clearTimeout(timer);
          if (!keep) this.waiting.delete(id);
          resolve(value);
        },
        reject: fail,
        extend: (ms: number, err: Error): void => {
          clearTimeout(timer);
          timer = setTimeout(() => fail(err), ms);
        },
      };
      this.waiting.set(id, { onMessage: (message) => onMessage(message, settle), onClosed: fail });
      this.socket.send(JSON.stringify({ id, ...body }), (err) => err && fail(err));
    });
  }
}

function problemOf({ type, error, payload }: Message): Error | null {
  if (type === "error") return new Error(error ?? "The TV refused the request");
  if (payload?.returnValue === false) return new Error(String(payload.errorText ?? "The TV refused the request"));
  return null;
}
