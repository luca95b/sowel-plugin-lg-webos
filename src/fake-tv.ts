/** Test only: a TV that answers like the real one, with addresses reserved for documentation or private use. */

import { EventEmitter } from "node:events";
import type { Payload, Socket } from "./ssap.js";

class FakeSocket extends EventEmitter implements Socket {
  readyState = 1;
  constructor(private readonly onSend: (data: string) => void) {
    super();
  }
  send(data: string, done: (err?: Error | null) => void): void {
    if (this.readyState !== 1) return done(new Error("not open"));
    done();
    this.onSend(data);
  }
  ping(): void {
    this.emit("pong");
  }
  terminate(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
}

const URI = {
  power: "com.webos.service.tvpower/power/getPowerState",
  app: "com.webos.applicationManager/getForegroundAppInfo",
  apps: "com.webos.applicationManager/listLaunchPoints",
  audio: "audio/getVolume",
  inputs: "tv/getExternalInputList",
  channel: "tv/getCurrentChannel",
};

export class FakeTv {
  /** Off the network, as a TV off for a minute. */
  silent = false;
  /** What the person does with the request on the screen. */
  prompt: "accept" | "refuse" | "ignore" = "accept";
  /** Closes each connection as soon as it is accepted. */
  drops = false;
  /** Before the socket of the keys opens. */
  keysDelay = 1;
  opened = 0;
  prompts = 0;
  readonly presses: string[] = [];
  readonly requests: [string, Payload][] = [];
  /** By URI; a missing one is refused. */
  answers: Record<string, Payload>;
  /** Opens what it is asked to, unless told otherwise. */
  obeys = true;
  private sockets: FakeSocket[] = [];
  private subscribed = new Map<string, { id: string; socket: FakeSocket }>();

  constructor(
    readonly host: string,
    readonly token: string,
    readonly mac: string,
  ) {
    this.answers = {
      "system/getSystemInfo": { modelName: "TEST-55" },
      "com.webos.service.connectionmanager/getinfo": { wiredInfo: { macAddress: mac }, wifiInfo: {} },
      "com.webos.service.networkinput/getPointerInputSocket": { socketPath: `wss://${host}:3001/keys` },
      [URI.power]: { state: "Active" },
      [URI.app]: { appId: "netflix" },
      [URI.apps]: { launchPoints: [{ id: "netflix", title: "Netflix" }, { id: "music", title: "Music" }] },
      [URI.audio]: { volumeStatus: { volume: 10, muteStatus: false, maxVolume: 100 } },
      [URI.inputs]: { devices: [{ id: "HDMI_1", label: "HDMI 1", appId: "com.webos.app.hdmi1" }] },
      [URI.channel]: { channelNumber: "5", channelName: "Channel 5" },
    };
  }

  open(url: string): Socket {
    const isKeys = url.endsWith("/keys");
    const socket: FakeSocket = new FakeSocket((data) =>
      isKeys ? void this.presses.push(data) : this.onMessage(socket, JSON.parse(data) as Payload),
    );
    this.sockets.push(socket);
    if (!isKeys) this.opened++;
    setTimeout(() => {
      if (this.silent) {
        // What Node says, address included.
        socket.emit("error", new Error(`connect EHOSTUNREACH ${this.host}:3001`));
        socket.terminate();
        return;
      }
      socket.emit("open");
      if (this.drops && !isKeys) setTimeout(() => socket.terminate(), 1);
    }, isKeys ? this.keysDelay : 1);
    return socket;
  }

  lose(): void {
    for (const socket of this.sockets.splice(0)) socket.terminate();
    this.subscribed.clear();
  }

  turnOn(): void {
    this.silent = false;
    this.push("power", { state: "Active" });
  }

  turnOff(): void {
    this.push("power", { state: "Active Standby" });
    this.silent = true;
    this.lose();
  }

  push(what: keyof typeof URI, payload: Payload): void {
    this.answers[URI[what]] = payload;
    const sub = this.subscribed.get(URI[what]);
    if (sub) this.reply(sub.socket, { id: sub.id, type: "response", payload });
  }

  private reply(socket: FakeSocket, message: object): void {
    socket.emit("message", Buffer.from(JSON.stringify(message)));
  }

  private onMessage(socket: FakeSocket, message: Payload): void {
    const { id, type } = message;
    const payload = (message.payload ?? {}) as Payload;
    const uri = String(message.uri ?? "").replace("ssap://", "");
    const later = (answer: object): void => void setTimeout(() => this.reply(socket, { id, ...answer }), 1);
    if (type === "register") {
      const registered = { type: "registered", payload: { "client-key": this.token } };
      if (payload["client-key"] === this.token) return later(registered);
      this.prompts++;
      later({ type: "response", payload: { pairingType: "PROMPT", returnValue: true } });
      if (this.prompt === "ignore") return;
      setTimeout(
        () => this.reply(socket, { id, ...(this.prompt === "accept" ? registered : { type: "error", error: "403 User rejected pairing" }) }),
        5,
      );
      return;
    }
    if (type === "unsubscribe") return;
    if (type === "subscribe") this.subscribed.set(uri, { id: String(id), socket });
    else this.requests.push([uri, payload]);
    const answer = this.answers[uri];
    if (answer) return later({ type: "response", payload: { returnValue: true, ...answer } });
    if (type !== "request" || !/launch$|switchInput$|turnOff$|set(Volume|Mute)$/.test(uri)) {
      return later({ type: "error", error: `404 no such service at ${this.host}` });
    }
    later({ type: "response", payload: { returnValue: true } });
    if (!this.obeys) return;
    if (uri.endsWith("launch")) this.push("app", { appId: payload.id });
    if (uri.endsWith("switchInput")) this.push("app", { appId: "com.webos.app.hdmi1" });
    if (uri.endsWith("turnOff")) this.turnOff();
    if (uri.endsWith("setVolume")) this.push("audio", { volumeStatus: { volume: payload.volume, muteStatus: false, maxVolume: 100 } });
    if (uri.endsWith("setMute")) this.push("audio", { volumeStatus: { volume: 10, muteStatus: payload.mute, maxVolume: 100 } });
  }
}
