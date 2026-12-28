/** One TV: its connection, its state and its orders. Another TV never waits for it. */

import type { Pairing } from "./config.js";
import { KEYS } from "./keys.js";
import { LIVE_TV, readAudio, readChannel, readMacs, readOn, readSources, type Source } from "./readings.js";
import { PairingRefused, SsapLink, describeError, type OpenSocket, type Payload } from "./ssap.js";
import { broadcastFor } from "./wake.js";

const RETRY_MS = 5_000;
/** A TV that is off does not answer: someone may turn it on with its remote at any time. */
const RETRY_OFF_MAX_MS = 30_000;
/** A TV that accepts the connection, then closes it. */
const RETRY_DROPPED_MAX_MS = 5 * 60_000;
/** A connection that lasts less counts as dropped: the next wait gets longer. */
const STABLE_MS = 60_000;
const OFFLINE_AFTER_DROPS = 3;
/** Sowel waits 30 s for the confirmation of an order. */
const WAKE_TIMEOUT_MS = 25_000;
const WAKE_EVERY_MS = 1_500;
const WAKE_CHECK_MS = 250;
/** While a source opens, the TV may still name the previous one. */
const SOURCE_SETTLE_MS = 15_000;
const CHANNEL_RETRY_MS = 5_000;
const CHANNEL_TRIES = 5;
/** What the TV did not give when it turned on is asked again: it may only have been busy. */
const READ_RETRY_MS = 10_000;
const READ_RETRIES = 3;

export interface DataPoint {
  key: string;
  type: "boolean" | "number" | "text";
  category: string;
}
export interface OrderPoint {
  key: string;
  type: "boolean" | "number" | "enum";
  category: string;
  min?: number;
  max?: number;
  step?: number;
  enumValues?: string[];
  valueOn?: boolean;
  valueOff?: boolean;
}

export interface TvOptions {
  name: string;
  host: string;
  pairing(): Pairing | undefined;
  savePairing(pairing: Pairing): void;
  open: OpenSocket;
  wake(macs: string[], host: string): Promise<void>;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void; debug(obj: object, msg: string): void };
  onDescribed(model: string, data: DataPoint[], orders: OrderPoint[]): void;
  onData(data: Record<string, unknown>): void;
  onOnline(online: boolean): void;
  /** `problem` or `usable` may have changed. */
  onChange(): void;
}

function toBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (/^(on|true)$/i.test(String(value))) return true;
  if (/^(off|false)$/i.test(String(value))) return false;
  throw new Error("Invalid value: on or off expected");
}

export class Tv {
  /** What the person has to know or do, if anything. */
  problem: string | null = null;
  /** The request was refused on the screen: it is not shown again until the next start. */
  refused = false;

  private readonly stopper = new AbortController();
  /** Set once the TV has accepted Sowel. */
  private link: SsapLink | null = null;
  private opening: SsapLink | null = null;
  private skipWait: () => void = () => undefined;
  private waking: Promise<void> | null = null;
  private loading: Promise<void> = Promise.resolve();
  private subscriptions: (() => void)[] = [];
  private described = "";
  /** The connection the TV was read on since it turned on. */
  private loadedOn: SsapLink | null = null;
  /** What Sowel was told since then. */
  private sent: Record<string, unknown> = {};
  private wakeFailed = false;

  private on: boolean | null = null;
  private model = "";
  private inputs: Payload = {};
  private apps: Payload = {};
  private sources: Source[] = [];
  // Seen once, then kept: Sowel removes what a device no longer declares.
  private hasKeys = false;
  private volumeMax: number | null = null;
  private hasMute = false;
  private audio: ReturnType<typeof readAudio> | null = null;
  private appId = "";
  private channel = "";
  /** The source ordered, until the TV reports it. */
  private pending: { name: string; timer: NodeJS.Timeout } | null = null;
  private channelTimer: NodeJS.Timeout | undefined;
  private stopChannel: (() => void) | null = null;
  private readTimer: NodeJS.Timeout | undefined;

  constructor(private readonly options: TvOptions) {}

  get name(): string {
    return this.options.name;
  }

  /** Paired: a TV that is off is still one Sowel can drive. */
  get usable(): boolean {
    return !this.refused && this.options.pairing() !== undefined;
  }

  start(): void {
    void this.run();
  }

  stop(): void {
    this.stopper.abort();
    this.opening?.close();
    this.link?.close();
    this.clearTimers();
    this.skipWait();
  }

  /** Tries again now a TV that did not answer. */
  retry(): void {
    this.skipWait();
  }

  async execute(key: string, value: unknown): Promise<void> {
    try {
      if (this.refused || !this.options.pairing()) throw new Error("not paired yet");
      if (key === "power") return await this.setPower(toBoolean(value));
      if (key === "input_source") return await this.setSource(String(value));
      const link = this.link;
      if (!link || !this.on) throw new Error("the TV is off or does not answer");
      if (key === "volume") await this.setVolume(link, value);
      else if (key === "mute") await this.setMute(link, toBoolean(value));
      else if (key === "key" && Object.hasOwn(KEYS, String(value))) await link.press(KEYS[String(value)]);
      else throw new Error(key === "key" ? "unknown remote key" : "unknown order");
    } catch (err) {
      // A new error: Sowel logs the one it gets, with all it holds.
      throw new Error(`${this.name}: ${this.describe(err)}`);
    }
  }

  // --- Connection -----------------------------------------------------------------------------

  private async run(): Promise<void> {
    const { signal } = this.stopper;
    let misses = 0;
    let drops = 0;
    while (!signal.aborted) {
      let openedAt: number | null = null;
      let reason = "the TV closed the connection";
      try {
        await this.follow(() => (openedAt = Date.now()));
      } catch (err) {
        if (err instanceof PairingRefused && !signal.aborted) return this.giveUp(err.message);
        reason = this.describe(err);
      }
      if (signal.aborted) return;
      this.onLost();
      let wait: number;
      if (openedAt === null) {
        this.safely(() => this.onSilent());
        this.options.logger.debug({ tv: this.name, reason }, "TV not reachable");
        wait = Math.min(RETRY_MS * 2 ** misses++, RETRY_OFF_MAX_MS);
      } else {
        misses = 0;
        drops = Date.now() - openedAt >= STABLE_MS ? 0 : drops + 1;
        // A TV in standby closes it: nothing to warn about.
        this.options.logger[this.on === false ? "debug" : "warn"]({ tv: this.name, reason, drops }, "TV connection lost, retrying");
        if (drops >= OFFLINE_AFTER_DROPS) {
          this.setOnline(false);
          this.setProblem("it keeps closing the connection, see the logs");
        }
        wait = Math.min(RETRY_MS * 2 ** Math.max(0, drops - 1), RETRY_DROPPED_MAX_MS);
      }
      await this.pause(this.waking ? Math.min(wait, WAKE_EVERY_MS) : wait);
    }
  }

  /** Connects and follows the TV until the connection ends. */
  private async follow(onOpen: () => void): Promise<void> {
    const { host, open, pairing, savePairing, logger } = this.options;
    const link = await SsapLink.connect(host, open);
    this.opening = link;
    if (this.stopper.signal.aborted) return link.close();
    onOpen();
    try {
      const before = pairing();
      const token = await link.register(before?.token, () => {
        this.setProblem("accept the request on its screen");
        logger.info({ tv: this.name }, "Waiting for the request to be accepted on the TV");
      });
      const macs = readMacs((await this.ask(link, "com.webos.service.connectionmanager/getinfo")) ?? {});
      if (this.stopper.signal.aborted) return;
      const known = before?.macs ?? [];
      if (token !== before?.token || (macs.length > 0 && macs.join() !== known.join())) {
        savePairing({ token, macs: macs.length > 0 ? macs : known });
      }
      this.link = link;
      this.wakeFailed = false;
      this.setProblem(null);
      this.setOnline(true);
      logger.info({ tv: this.name }, "TV connected");

      try {
        await link.subscribe("com.webos.service.tvpower/power/getPowerState", (payload) => {
          const on = readOn(payload);
          if (on !== null) this.setOn(link, on);
        });
      } catch (err) {
        if (link.isClosed) throw err;
        // shortcut: an old TV that does not tell its state counts as on while it answers.
        this.setOn(link, true);
      }
      await link.closed;
    } finally {
      link.close();
    }
  }

  private onLost(): void {
    this.opening = null;
    this.link = null;
    this.loadedOn = null;
    this.subscriptions = [];
    this.clearTimers();
  }

  /** No answer: a TV Sowel can turn on is off, not offline. */
  private onSilent(): void {
    const pairing = this.options.pairing();
    if (!pairing) return this.setProblem("no answer: turn it on, and check its address");
    this.setOff();
    if (!this.wakeFailed) this.setProblem(null);
    this.setOnline(pairing.macs.length > 0);
  }

  private giveUp(reason: string): void {
    this.onLost();
    this.refused = true;
    this.setOnline(false);
    this.options.logger.warn({ tv: this.name, reason }, "TV not paired");
    this.setProblem("the request on its screen was not accepted. Restart the integration to show it again");
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.skipWait = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private clearTimers(): void {
    clearTimeout(this.pending?.timer);
    this.pending = null;
    clearTimeout(this.readTimer);
    this.leaveChannel();
  }

  // --- State ----------------------------------------------------------------------------------

  private setOn(link: SsapLink, on: boolean): void {
    if (!on) return this.setOff();
    if (this.loadedOn === link) return;
    this.loadedOn = link;
    this.on = true;
    this.send({ power: true }, true);
    this.loading = this.load(link).catch((err: unknown) => {
      if (!link.isClosed) this.options.logger.warn({ tv: this.name, reason: this.describe(err) }, "Could not read the TV");
    });
  }

  private setOff(): void {
    // Once Sowel has taken it: a device that sends data is shown as online.
    if (this.on === false && this.sent.power === false) return;
    this.on = false;
    this.loadedOn = null;
    for (const stop of this.subscriptions.splice(0)) stop();
    this.clearTimers();
    this.send({ power: false, channel: "" }, true);
  }

  /** What the TV can do and what it shows. Read each time it turns on: in standby it answers in part. */
  private async load(link: SsapLink): Promise<void> {
    const follow = async (uri: string, onChange: (payload: Payload) => void): Promise<boolean> => {
      try {
        const stop = await link.subscribe(uri, (payload) => {
          // An answer may arrive after the TV was turned off.
          if (this.loadedOn === link) onChange(payload);
        });
        if (this.on) this.subscriptions.push(stop);
        else stop();
        return true;
      } catch (err) {
        if (link.isClosed) throw err;
        this.options.logger.debug({ tv: this.name, uri, reason: this.describe(err) }, "Not given by this TV");
        return false;
      }
    };
    let ready = false;
    const change = (): void => {
      if (!ready) return;
      this.declare();
      this.publish();
    };
    const reads: Record<string, (payload: Payload) => void> = {
      "com.webos.applicationManager/getForegroundAppInfo": ({ appId }) => {
        // Empty between two apps.
        if (typeof appId !== "string" || !appId) return;
        this.appId = appId;
        if (appId !== LIVE_TV) this.leaveChannel();
        else if (!this.stopChannel) this.followChannel(link);
        change();
      },
      "audio/getVolume": (payload) => {
        this.audio = readAudio(payload);
        if (this.audio.volume !== null) this.volumeMax = this.audio.max;
        if (this.audio.mute !== null) this.hasMute = true;
        change();
      },
      "tv/getExternalInputList": (payload) => {
        if (Array.isArray(payload.devices)) this.inputs = payload;
        change();
      },
      "com.webos.applicationManager/listLaunchPoints": (payload) => {
        if (Array.isArray(payload.launchPoints)) this.apps = payload;
        change();
      },
    };
    let missing = Object.keys(reads);
    let keysOpen = false;
    const read = async (): Promise<void> => {
      const given = await Promise.all(missing.map((uri) => follow(uri, reads[uri])));
      missing = missing.filter((_, i) => !given[i]);
      keysOpen ||= await link.openKeys().then(
        () => true,
        () => false,
      );
      if (keysOpen) this.hasKeys = true;
    };
    const readAgain = (tries: number): void => {
      clearTimeout(this.readTimer);
      if (tries === 0 || (missing.length === 0 && keysOpen)) return;
      this.readTimer = setTimeout(() => {
        read().then(
          () => {
            if (this.loadedOn !== link || link.isClosed) return;
            change();
            readAgain(tries - 1);
          },
          // The connection was lost: the next one reads all.
          () => undefined,
        );
      }, READ_RETRY_MS);
    };
    const firstRead = read();
    // Awaited below; until then a lost connection must not count as unhandled.
    firstRead.catch(() => undefined);
    const info = await this.ask(link, "system/getSystemInfo");
    if (typeof info?.modelName === "string") this.model = info.modelName;
    await firstRead;
    if (this.loadedOn !== link || link.isClosed) return;
    ready = true;
    // What was sent before the first description is lost.
    this.sent = {};
    change();
    readAgain(READ_RETRIES);
  }

  private async ask(link: SsapLink, uri: string): Promise<Payload | null> {
    try {
      return await link.request(uri);
    } catch (err) {
      if (link.isClosed) throw err;
      this.options.logger.debug({ tv: this.name, uri, reason: this.describe(err) }, "Not given by this TV");
      return null;
    }
  }

  /** Declares only what this TV has. */
  private declare(): void {
    const given = Boolean(this.inputs.devices ?? this.apps.launchPoints);
    this.sources = given ? readSources(this.inputs, this.apps) : [];
    const data: DataPoint[] = [{ key: "power", type: "boolean", category: "on_off_state" }];
    const orders: OrderPoint[] = [
      { key: "power", type: "boolean", category: "toggle_power", valueOn: true, valueOff: false },
    ];
    if (given) {
      data.push(
        { key: "input_source", type: "text", category: "media_input" },
        { key: "channel", type: "text", category: "media_channel" },
      );
      orders.push({ key: "input_source", type: "enum", category: "set_input", enumValues: this.sources.map((s) => s.name) });
    }
    if (this.volumeMax !== null) {
      data.push({ key: "volume", type: "number", category: "media_volume" });
      orders.push({ key: "volume", type: "number", category: "set_volume", min: 0, max: this.volumeMax, step: 1 });
    }
    if (this.hasMute) {
      data.push({ key: "mute", type: "boolean", category: "media_mute" });
      orders.push({ key: "mute", type: "boolean", category: "toggle_mute", valueOn: true, valueOff: false });
    }
    if (this.hasKeys) orders.push({ key: "key", type: "enum", category: "media_key", enumValues: Object.keys(KEYS) });
    const described = JSON.stringify([this.model, data, orders]);
    if (described === this.described) return;
    if (this.safely(() => this.options.onDescribed(this.model, data, orders))) this.described = described;
  }

  private publish(): void {
    const data: Record<string, unknown> = { power: true, channel: this.appId === LIVE_TV ? this.channel : "" };
    if (this.audio) {
      data.volume = this.audio.volume;
      data.mute = this.audio.mute;
    }
    const source = this.sources.find((s) => this.appId && s.appId === this.appId)?.name ?? "";
    if (this.pending?.name === source) {
      clearTimeout(this.pending.timer);
      this.pending = null;
    }
    if (!this.pending) data.input_source = source;
    this.send(data);
  }

  /** Only what changed, or all of it `again`: to confirm an order that changes nothing. */
  private send(data: Record<string, unknown>, again = false): void {
    const news = Object.entries(data).filter(([key, value]) => again || this.sent[key] !== value);
    if (news.length > 0 && !this.safely(() => this.options.onData(Object.fromEntries(news)))) return;
    Object.assign(this.sent, data);
  }

  private followChannel(link: SsapLink, tries = CHANNEL_TRIES): void {
    this.leaveChannel();
    // Answers of a channel left meanwhile are dropped.
    let left = false;
    let stop = (): void => undefined;
    this.stopChannel = () => {
      left = true;
      stop();
    };
    link
      .subscribe("tv/getCurrentChannel", (payload) => {
        if (left) return;
        this.channel = readChannel(payload);
        this.send({ channel: this.channel });
      })
      .then(
        (given) => {
          stop = given;
          if (left) stop();
        },
        () => {
          // The tuner is not ready yet, or no channel is stored.
          if (left || tries <= 1) return;
          this.channelTimer = setTimeout(() => this.followChannel(link, tries - 1), CHANNEL_RETRY_MS);
        },
      );
  }

  private leaveChannel(): void {
    clearTimeout(this.channelTimer);
    this.stopChannel?.();
    this.stopChannel = null;
    this.channel = "";
  }

  // --- Orders ---------------------------------------------------------------------------------

  private async setPower(on: boolean): Promise<void> {
    if (on) await this.turnOn();
    else {
      await this.waking?.catch(() => undefined);
      const link = this.link;
      if (link && this.on) {
        return void (await link.request("system/turnOff").catch((err: unknown) => {
          // Gone before it answered: the next tries tell whether it is off.
          if (!link.isClosed) throw err;
        }));
      }
      // Never sent to a TV in standby: some take it for a press on the power button.
      if (this.on) throw new Error("the TV does not answer");
    }
    // Already so: the TV will not say it again.
    this.send({ power: on }, true);
  }

  private turnOn(): Promise<void> {
    if (this.link && this.on) return Promise.resolve();
    this.waking ??= this.wakeUp().finally(() => (this.waking = null));
    return this.waking;
  }

  private async wakeUp(): Promise<void> {
    const { host, wake, pairing } = this.options;
    const macs = pairing()?.macs ?? [];
    if (macs.length === 0) throw new Error("the TV did not say how to turn it on from the network");
    const until = Date.now() + WAKE_TIMEOUT_MS;
    for (let n = 0; Date.now() < until; n++) {
      if (n % (WAKE_EVERY_MS / WAKE_CHECK_MS) === 0) {
        await wake(macs, host);
        this.skipWait();
      }
      await new Promise((resolve) => setTimeout(resolve, WAKE_CHECK_MS));
      if (this.stopper.signal.aborted) throw new Error("the integration was stopped");
      if (this.link && this.on) return;
    }
    const hint = broadcastFor(host)
      ? "check its power, and its setting to be turned on from the network"
      : "Sowel is not on the TV's network, so its wake-up signal may not reach it (see the README about Docker)";
    this.wakeFailed = true;
    // Not offline: the on/off button would go away, and with it the way to try again.
    this.setProblem(`it did not turn on: ${hint}`);
    throw new Error(`the TV did not turn on: ${hint}`);
  }

  private async setSource(name: string): Promise<void> {
    await this.turnOn();
    await this.loading;
    const link = this.link;
    const source = this.sources.find((s) => s.name === name);
    if (!link || !this.on) throw new Error("the TV is off or does not answer");
    if (!source) throw new Error(`no source named "${name}"`);
    clearTimeout(this.pending?.timer);
    const timer = setTimeout(() => {
      this.pending = null;
      this.publish();
    }, SOURCE_SETTLE_MS);
    const pending = { name, timer };
    this.pending = pending;
    try {
      if (source.inputId) await link.request("tv/switchInput", { inputId: source.inputId });
      else await link.request("system.launcher/launch", { id: source.appId });
    } catch (err) {
      clearTimeout(timer);
      if (this.pending === pending) {
        this.pending = null;
        // What the TV opened meanwhile was held back.
        this.publish();
      }
      throw err;
    }
    // Already shown: the TV will not say it again.
    if (source.appId === this.appId && this.on) {
      this.publish();
      this.send({ input_source: name }, true);
    }
  }

  private async setVolume(link: SsapLink, value: unknown): Promise<void> {
    const volume = typeof value === "string" && value.trim() ? Number(value) : value;
    const max = this.volumeMax ?? 100;
    if (typeof volume !== "number" || !Number.isInteger(volume) || volume < 0 || volume > max) {
      throw new Error(`Invalid value: a whole number from 0 to ${max} expected`);
    }
    await link.request("audio/setVolume", { volume });
    if (this.audio?.volume === volume) this.send({ volume }, true);
  }

  private async setMute(link: SsapLink, mute: boolean): Promise<void> {
    await link.request("audio/setMute", { mute });
    if (this.audio?.mute === mute) this.send({ mute }, true);
  }

  // --------------------------------------------------------------------------------------------

  private setProblem(problem: string | null): void {
    this.problem = problem;
    this.safely(() => this.options.onChange());
  }

  private setOnline(online: boolean): void {
    this.safely(() => this.options.onOnline(online));
  }

  /** Sowel exits on an error nobody catches, and these calls also come from sockets and timers. */
  private safely(action: () => void): boolean {
    try {
      action();
      return true;
    } catch (err) {
      this.options.logger.warn({ tv: this.name, reason: this.describe(err) }, "Sowel could not record the state of the TV");
      return false;
    }
  }

  private describe(err: unknown): string {
    let pairing: Pairing | undefined;
    try {
      pairing = this.options.pairing();
    } catch {
      // Nothing can be hidden without the secrets.
      return "unknown error";
    }
    return describeError(err, [this.options.host, pairing?.token, ...(pairing?.macs ?? [])]);
  }
}
