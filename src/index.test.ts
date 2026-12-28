import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPairings, readTvs } from "./config.js";
import { FakeTv } from "./fake-tv.js";
import { createPlugin } from "./index.js";
import { LIVE_TV, readAudio, readChannel, readMacs, readOn, readSources } from "./readings.js";
import { describeError } from "./ssap.js";
import { broadcastFor, magicPacket } from "./wake.js";

const TOKENS = "integration.lg_webos.pairing_tokens";
const KEY_1 = ["TEST", "ONLY", "1"].join("-");
const KEY_2 = ["TEST", "ONLY", "2"].join("-");
/** Invented addresses, built here so that no address is ever written in this repository. */
const ip = (...parts: number[]): string => parts.join(".");
const mac = (last: string): string => ["02", "00", "00", "00", "00", last].join(":");
const IP_1 = ip(10, 0, 0, 1);
const IP_2 = ip(10, 0, 0, 2);
const PUBLIC_IP = ip(203, 0, 113, 9);
const MAC_1 = mac("01");
const MAC_2 = mac("02");

describe("settings", () => {
  it("reads several TVs", () => {
    expect(readTvs(` Living room = ${IP_1}, Bed=room = ${IP_2} ,`)).toEqual([
      { name: "Living room", host: IP_1 },
      { name: "Bed=room", host: IP_2 },
    ]);
  });
  it("refuses what is not a TV of the home network, without quoting the address", () => {
    for (const text of [IP_1, "TV =", "TV = example.org", `TV = ${PUBLIC_IP}`]) expect(() => readTvs(text)).toThrow("TV 1");
    expect(() => readTvs(`TV = ${PUBLIC_IP}`)).not.toThrow(PUBLIC_IP);
    expect(() => readTvs(`A = ${IP_1}, a = ${IP_2}`)).toThrow("same name");
    expect(() => readTvs(`A = ${IP_1}, B = ${IP_1}`)).toThrow("same address");
  });
  it("takes unreadable pairing keys as none", () => {
    for (const text of [undefined, "", "x", "[]", "null", '{"TV":null}', '{"TV":{"token":1}}']) expect(readPairings(text).size).toBe(0);
    expect(readPairings('{"TV":{"token":"t"}}').get("TV")).toEqual({ token: "t", macs: [] });
  });
  it("declares the same settings as the manifest, with a hidden key for the secrets", () => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as { settings: { key: string; type: string }[] };
    expect(setup().plugin.getSettingsSchema()).toEqual(manifest.settings);
    expect(manifest.settings.find((s) => s.key.includes("token"))?.type).toBe("password");
  });
});

describe("readings", () => {
  it("names each source once, live TV included", () => {
    const sources = readSources(
      { devices: [{ id: "HDMI_1", label: "Box", appId: "h1" }, { id: "HDMI_2", label: "Box", appId: "h2" }, null] },
      { launchPoints: [{ id: "a", title: "Netflix" }, { title: "" }] },
    );
    expect(sources.map((s) => s.name)).toEqual(["TV", "Box", "Box (2)", "Netflix"]);
    expect(readSources({}, { launchPoints: [{ id: LIVE_TV, title: "Live TV" }] }).map((s) => s.name)).toEqual(["Live TV"]);
  });
  it("reads the state, the sound, the channel and the ports", () => {
    expect(["Active", "Screen Off", "Active Standby", "Suspend"].map((state) => readOn({ state }))).toEqual([true, true, false, false]);
    expect(readOn({})).toBeNull();
    expect(readAudio({ volume: 7, muted: true })).toEqual({ volume: 7, max: 100, mute: true });
    expect(readAudio({ volumeStatus: { volume: -1, maxVolume: 40 } })).toEqual({ volume: null, max: 40, mute: null });
    expect(readChannel({ channelNumber: "5", channelName: "Channel 5" })).toBe("5 Channel 5");
    expect(readChannel({})).toBe("");
    expect(readMacs({ wiredInfo: { macAddress: MAC_1 }, wifiInfo: { macAddress: "none" } })).toEqual([MAC_1]);
  });
  it("strips every secret from an error", () => {
    expect(describeError(new Error(`connect to ${IP_1} with ${KEY_1}`), [IP_1, KEY_1, undefined])).toBe("connect to <redacted> with <redacted>");
  });
  it("finds the broadcast address of the shared network, whatever its size", () => {
    const at = (address: string, netmask: string) => ({ eth0: [{ family: "IPv4", address, netmask }] }) as never;
    expect(broadcastFor(ip(192, 168, 1, 9), at(ip(192, 168, 0, 2), "255.255.254.0"))).toBe(ip(192, 168, 1, 255));
    expect(broadcastFor(ip(192, 168, 1, 9), at(ip(172, 17, 0, 2), "255.255.0.0"))).toBeNull();
    expect(magicPacket(MAC_1).length).toBe(102);
  });
});

function setup(tvs = `Living = ${IP_1}, Bedroom = ${IP_2}`, tokens?: string) {
  const living = new FakeTv(IP_1, KEY_1, MAC_1);
  const bedroom = new FakeTv(IP_2, KEY_2, MAC_2);
  const settings = new Map([["integration.lg_webos.tvs", tvs]]);
  if (tokens) settings.set(TOKENS, tokens);
  const all = [living, bedroom];
  const data: Record<string, Record<string, unknown>> = {};
  const online: Record<string, string> = {};
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const emit = vi.fn();
  const deviceManager = {
    upsertFromDiscovery: vi.fn(),
    updateDeviceData: vi.fn((_: string, name: string, values: Record<string, unknown>) => {
      data[name] = { ...data[name], ...values };
      online[name] = "online"; // As Sowel does.
    }),
    updateDeviceStatus: vi.fn((_: string, name: string, status: string) => void (online[name] = status)),
    getAll: () => [{ integrationId: "lg_webos", sourceDeviceId: "Removed" }, { integrationId: "other", sourceDeviceId: "Lamp" }],
  };
  const wake = vi.fn(async (macs: string[]) => all.filter((tv) => macs.includes(tv.mac)).forEach((tv) => wakes(tv)));
  let wakes = (tv: FakeTv): void => tv.turnOn();
  const plugin = createPlugin(
    { logger, eventBus: { emit }, deviceManager, pluginDir: "/tmp",
      settingsManager: { get: (k) => settings.get(k), set: (k, v) => void settings.set(k, v) } },
    (url) => all.find((tv) => url.includes(`//${tv.host}:`))!.open(url),
    wake,
  );
  const described = (name: string) =>
    deviceManager.upsertFromDiscovery.mock.calls.map((call) => call[2]).findLast((d) => d.friendlyName === name);
  const order = (name: string, key: string, value: unknown) => plugin.executeOrder({ sourceDeviceId: name }, key, value);
  return { living, bedroom, settings, data, online, logger, emit, deviceManager, wake, plugin, described, order,
    noWake: () => (wakes = () => undefined) };
}
const PAIRED = JSON.stringify({ Living: { token: KEY_1, macs: [MAC_1] }, Bedroom: { token: KEY_2, macs: [MAC_2] } });

describe("LG webOS plugin", () => {
  let t: ReturnType<typeof setup>;
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const begin = async (before?: () => void, tokens: string | undefined = PAIRED) => {
    t = setup(undefined, tokens);
    before?.();
    await t.plugin.start();
    await wait(100);
  };
  /** Runs an order that waits, and gives its outcome. */
  const run = async (order: Promise<void>, ms = 100) => {
    const outcome = order.then(() => "done", (err: Error) => err.message);
    await wait(ms);
    return outcome;
  };
  beforeEach(() => void vi.useFakeTimers());
  afterEach(async () => {
    await t.plugin.stop();
    // Nothing keeps running once stopped.
    await wait(5_000);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("pairs each TV once and keeps its key and ports", async () => {
    await begin(undefined, "");
    expect(JSON.parse(t.settings.get(TOKENS)!)).toEqual(JSON.parse(PAIRED));
    expect(t.plugin.getStatus()).toBe("connected");
    expect(t.plugin.getStatusDetail()).toBeNull();
    t.living.lose();
    await wait(10_000);
    expect([t.living.opened, t.living.prompts]).toEqual([2, 1]);
  });

  it("describes two different TVs, each with what it has", async () => {
    await begin(() => {
      for (const uri of ["audio/getVolume", "com.webos.service.networkinput/getPointerInputSocket"]) delete t.bedroom.answers[uri];
    });
    const living = t.described("Living")!;
    expect(living).toMatchObject({ manufacturer: "LG", model: "TEST-55" });
    expect(living.data.map((d) => [d.key, d.type, d.category])).toEqual([
      ["power", "boolean", "on_off_state"], ["input_source", "text", "media_input"], ["channel", "text", "media_channel"],
      ["volume", "number", "media_volume"], ["mute", "boolean", "media_mute"],
    ]);
    expect(living.orders.map((o) => o.category)).toEqual(["toggle_power", "set_input", "set_volume", "toggle_mute", "media_key"]);
    expect(living.orders[1].enumValues).toEqual(["TV", "HDMI 1", "Netflix", "Music"]);
    expect(t.described("Bedroom")!.orders.map((o) => o.key)).toEqual(["power", "input_source"]);
    expect(t.data.Living).toEqual({ power: true, input_source: "Netflix", channel: "", volume: 10, mute: false });
    expect(t.data.Bedroom).toEqual({ power: true, input_source: "Netflix", channel: "" });
  });

  it("follows the changes made with the TV's own remote", async () => {
    await begin();
    t.living.push("audio", { volumeStatus: { volume: 12, muteStatus: true, maxVolume: 100 } });
    t.living.push("app", { appId: LIVE_TV });
    await wait(10);
    expect(t.data.Living).toEqual({ power: true, input_source: "TV", channel: "5 Channel 5", volume: 12, mute: true });
    t.living.push("channel", { channelNumber: "6", channelName: "Six" });
    expect(t.data.Living.channel).toBe("6 Six");
    t.living.push("app", { appId: "something.unknown" });
    expect(t.data.Living).toMatchObject({ input_source: "", channel: "" });
    t.living.push("channel", { channelNumber: "7" });
    expect(t.data.Living.channel).toBe("");
  });

  it("asks again for the channel while the tuner is not ready", async () => {
    await begin();
    const { "tv/getCurrentChannel": channel } = t.living.answers;
    delete t.living.answers["tv/getCurrentChannel"];
    t.living.push("app", { appId: LIVE_TV });
    await wait(1_000);
    expect(t.data.Living.channel).toBe("");
    t.living.answers["tv/getCurrentChannel"] = channel;
    await wait(5_000);
    expect(t.data.Living.channel).toBe("5 Channel 5");
  });

  it("sends the orders, and confirms one that changes nothing", async () => {
    await begin();
    expect(await run(t.order("Living", "volume", 11))).toBe("done");
    expect(await run(t.order("Living", "input_source", "HDMI 1"))).toBe("done");
    expect(t.data.Living).toMatchObject({ volume: 11, input_source: "HDMI 1" });
    expect(await run(t.order("Living", "mute", "ON"))).toBe("done");
    expect(t.data.Living.mute).toBe(true);
    t.deviceManager.updateDeviceData.mockClear();
    await run(t.order("Living", "mute", true));
    await run(t.order("Living", "input_source", "HDMI 1"));
    await run(t.order("Living", "power", true));
    const again = t.deviceManager.updateDeviceData.mock.calls.map((call) => call[2]);
    expect(again).toEqual(expect.arrayContaining([{ mute: true }, { input_source: "HDMI 1" }, { power: true }]));
    expect(t.living.requests.filter(([uri]) => uri.endsWith("turnOff"))).toEqual([]);
  });

  it("presses the keys in order, and none on a TV that is off", async () => {
    await begin();
    const outcomes = ["digit_1", "digit_2", "ok"].map((key) => t.order("Living", "key", key));
    await wait(10);
    await Promise.all(outcomes);
    expect(t.living.presses).toEqual(["1", "2", "ENTER"].map((name) => `type:button\nname:${name}\n\n`));
    expect(await run(t.order("Living", "key", "toString"))).toContain("unknown remote key");
    t.living.turnOff();
    expect(await run(t.order("Living", "key", "ok"))).toContain("off");
    await run(t.order("Living", "volume", 5));
    expect(t.living.presses).toHaveLength(3);
    expect(t.wake).not.toHaveBeenCalled();
  });

  it("refuses values the TV cannot take", async () => {
    await begin();
    for (const value of [101, -1, 1.5, "", null, "loud"]) expect(await run(t.order("Living", "volume", value))).toContain("Invalid value");
    expect(await run(t.order("Living", "power", "maybe"))).toContain("Invalid value");
    expect(await run(t.order("Living", "input_source", "HDMI 9"))).toContain('no source named "HDMI 9"');
    expect(await run(t.order("Kitchen", "power", true))).toContain("not in the list");
  });

  it("does not show the previous source while the ordered one opens", async () => {
    await begin(() => void (t.living.obeys = false));
    await run(t.order("Living", "input_source", "Music"));
    t.deviceManager.updateDeviceData.mockClear();
    t.living.push("app", { appId: "netflix" });
    t.living.push("app", { appId: "com.webos.app.hdmi1" });
    expect(t.deviceManager.updateDeviceData).not.toHaveBeenCalled();
    t.living.push("app", { appId: "music" });
    expect(t.data.Living.input_source).toBe("Music");
    // Never opened: what the TV shows comes back.
    await run(t.order("Living", "input_source", "HDMI 1"));
    await wait(15_000);
    expect(t.data.Living.input_source).toBe("Music");
  });

  it("stays off when it is turned off while a source opens", async () => {
    await begin(() => void (t.living.obeys = false));
    await run(t.order("Living", "input_source", "Music"));
    t.living.turnOff();
    await wait(20_000);
    expect(t.data.Living.power).toBe(false);
  });

  it("shows a TV that is off as off, not offline, and says it once", async () => {
    await begin();
    expect(await run(t.order("Living", "power", false))).toBe("done");
    t.deviceManager.updateDeviceData.mockClear();
    await wait(10 * 60_000);
    expect(t.data.Living.power).toBe(false);
    expect(t.online.Living).toBe("online");
    expect(t.plugin.getStatus()).toBe("connected");
    expect(t.deviceManager.updateDeviceData).not.toHaveBeenCalled();
    // One try every 30 s at most, and someone turning it on is seen within that time.
    expect(t.living.opened).toBeGreaterThan(15);
    expect(t.living.opened).toBeLessThan(30);
    t.living.turnOn();
    await wait(31_000);
    expect(t.data.Living.power).toBe(true);
    // Never sent to a TV already off.
    t.living.turnOff();
    await run(t.order("Living", "power", false));
    expect(t.living.requests.filter(([uri]) => uri.endsWith("turnOff"))).toHaveLength(1);
  });

  it("follows a TV that stays connected in standby", async () => {
    await begin();
    t.living.push("power", { state: "Active Standby" });
    expect(t.data.Living).toMatchObject({ power: false, channel: "" });
    t.living.answers["com.webos.applicationManager/getForegroundAppInfo"] = { appId: "music" };
    t.living.push("power", { state: "Active" });
    await wait(50);
    expect(t.data.Living).toMatchObject({ power: true, input_source: "Music" });
    expect(t.living.opened).toBe(1);
  });

  it("turns on a TV that was already off when Sowel started, then opens the source", async () => {
    await begin(() => void (t.living.silent = true));
    await wait(60_000);
    expect(t.data.Living).toEqual({ power: false, channel: "" });
    expect(await run(t.order("Living", "input_source", "Music"), 5_000)).toBe("done");
    expect(t.wake).toHaveBeenCalledWith([MAC_1], IP_1);
    expect(t.data.Living).toMatchObject({ power: true, input_source: "Music" });
  });

  it("fails the order when the TV does not turn on, and keeps it off, so that it can be tried again", async () => {
    await begin(() => { t.living.silent = true; t.noWake(); });
    expect(await run(t.order("Living", "power", true), 26_000)).toContain("did not turn on");
    await wait(60_000);
    expect(t.online).toMatchObject({ Living: "online", Bedroom: "online" });
    expect(t.data.Living.power).toBe(false);
    expect(t.plugin.getStatusDetail()).toContain("Living: it did not turn on");
    const tries = t.wake.mock.calls.length;
    expect(await run(t.order("Living", "power", true), 26_000)).toContain("did not turn on");
    expect(t.wake.mock.calls.length).toBeGreaterThan(tries);
    t.living.turnOn();
    await wait(31_000);
    expect(t.online.Living).toBe("online");
    expect(t.plugin.getStatusDetail()).toBeNull();
  });

  it("shows offline a TV that cannot be turned on from the network", async () => {
    await begin(() => { delete t.living.answers["com.webos.service.connectionmanager/getinfo"]; }, "");
    t.living.turnOff();
    await wait(30_000);
    expect(t.online.Living).toBe("offline");
    expect(await run(t.order("Living", "power", true))).toContain("did not say how");
  });

  it("does not let one TV stop the others, nor ask again after a refusal", async () => {
    await begin(() => void (t.living.prompt = "refuse"), "");
    await wait(10 * 60_000);
    expect(t.living.prompts).toBe(1);
    expect(t.plugin.getStatus()).toBe("connected");
    expect(t.plugin.getStatusDetail()).toContain("Living: the request on its screen was not accepted");
    expect(await run(t.order("Living", "power", true))).toContain("not paired");
    expect(await run(t.order("Bedroom", "volume", 20))).toBe("done");
    expect(t.data.Bedroom.volume).toBe(20);
    t.living.prompt = "accept";
    await t.plugin.start();
    await wait(100);
    expect(t.data.Living.power).toBe(true);
  });

  it("tells to accept the request, and gives up after two minutes", async () => {
    await begin(() => { t.living.prompt = "ignore"; t.bedroom.silent = true; }, "");
    expect(t.plugin.getStatus()).toBe("disconnected");
    expect(t.plugin.getStatusDetail()).toContain("Living: accept the request on its screen");
    expect(t.plugin.getStatusDetail()).toContain("Bedroom: no answer");
    await wait(121_000);
    expect(t.plugin.getStatus()).toBe("error");
  });

  it("slows down on a TV that accepts the connection, then closes it", async () => {
    await begin(() => void (t.living.drops = true));
    await wait(60 * 60_000);
    // 5 s, doubled up to 5 min: a counter reset at each opening would give 700.
    expect(t.living.opened).toBeLessThan(20);
    expect(t.online).toMatchObject({ Living: "offline", Bedroom: "online" });
    t.living.drops = false;
    await wait(5 * 60_000);
    expect(t.online.Living).toBe("online");
    // Stable again: the next loss is followed at once.
    await wait(61_000);
    const before = t.living.opened;
    t.living.lose();
    await wait(6_000);
    expect(t.living.opened).toBe(before + 1);
  });

  it("keeps the equipments of a TV taken off the list, and says a wrong list", async () => {
    await begin();
    expect(t.online).toMatchObject({ Removed: "offline" });
    expect(t.online.Lamp).toBeUndefined();
    t.settings.set("integration.lg_webos.tvs", "Living");
    await t.plugin.start();
    expect(t.plugin.getStatus()).toBe("error");
    expect(t.plugin.getStatusDetail()).toContain("TV 1 must read");
  });

  it("never tells an address, a key or a MAC", async () => {
    await begin(() => void (t.living.silent = true), "");
    t.living.turnOn();
    await wait(40_000);
    delete t.living.answers["audio/getVolume"];
    t.living.lose();
    t.noWake();
    t.living.silent = true;
    await wait(20_000);
    const errors = [await run(t.order("Living", "power", true), 26_000), await run(t.order("Living", "volume", 1))];
    t.bedroom.answers["system.launcher/launch"] = { returnValue: false, errorText: `refused by ${t.bedroom.host} ${KEY_2} ${MAC_2}` };
    errors.push(await run(t.order("Bedroom", "input_source", "Music")));
    expect(errors[2]).toContain("<redacted>");
    const told = JSON.stringify([errors, t.plugin.getStatusDetail(), t.emit.mock.calls, t.data,
      ...Object.values(t.logger).map((log) => log.mock.calls), t.deviceManager.upsertFromDiscovery.mock.calls]);
    for (const secret of ["10.0.0.", KEY_1, KEY_2, MAC_1, MAC_2]) expect(told).not.toContain(secret);
  });

  const orders = () => t.described("Living")!.orders.map((o) => o.key);
  const locked = () => { throw new Error("database is locked"); };

  it("survives an error of Sowel on a message of the TV, and sends the reading again", async () => {
    await begin();
    t.deviceManager.updateDeviceData.mockImplementationOnce(locked);
    const audio = { volumeStatus: { volume: 33, muteStatus: false, maxVolume: 100 } };
    expect(() => t.living.push("audio", audio)).not.toThrow();
    expect(t.data.Living.volume).toBe(10);
    t.living.push("audio", audio);
    expect(t.data.Living.volume).toBe(33);
    expect(JSON.stringify(t.logger.warn.mock.calls)).toContain("database is locked");
  });

  it("keeps following a TV after an error of Sowel in the connection loop", async () => {
    await begin();
    t.living.silent = true;
    t.living.lose();
    t.deviceManager.updateDeviceData.mockImplementationOnce(locked);
    t.deviceManager.updateDeviceStatus.mockImplementationOnce(locked);
    await wait(60_000);
    expect(t.data.Living.power).toBe(false);
    t.living.turnOn();
    await wait(31_000);
    expect(t.data.Living.power).toBe(true);
  });

  it("survives an error of Sowel when a source order times out", async () => {
    await begin(() => void (t.living.obeys = false));
    await run(t.order("Living", "input_source", "Music"));
    t.living.push("app", { appId: "com.webos.app.hdmi1" });
    t.deviceManager.updateDeviceData.mockImplementationOnce(locked);
    await wait(15_000);
    t.living.push("app", { appId: "com.webos.app.hdmi1" });
    expect(t.data.Living.input_source).toBe("HDMI 1");
  });

  it("asks again for what a busy TV did not give, then stops asking", async () => {
    const lost = ["com.webos.service.networkinput/getPointerInputSocket", "audio/getVolume"];
    let given = {};
    await begin(() => {
      given = { ...t.living.answers };
      for (const uri of lost) delete t.living.answers[uri], delete t.bedroom.answers[uri];
    });
    expect(orders()).toEqual(["power", "input_source"]);
    t.living.answers = given;
    await wait(11_000);
    expect(orders()).toEqual(["power", "input_source", "volume", "mute", "key"]);
    expect(t.data.Living.volume).toBe(10);
    await wait(10 * 60_000);
    expect(t.bedroom.requests.filter(([uri]) => uri === lost[0])).toHaveLength(4);
  });

  it("keeps the volume and mute orders when a sound system hides their state", async () => {
    await begin();
    t.living.push("audio", { volumeStatus: { volume: -1, maxVolume: 100 } });
    // Another change describes the TV again.
    t.living.push("inputs", { devices: [] });
    expect(t.described("Living")!.orders.find((o) => o.key === "input_source")!.enumValues).not.toContain("HDMI 1");
    expect(orders()).toEqual(expect.arrayContaining(["volume", "mute"]));
    expect(t.data.Living.volume).toBeNull();
  });

  it("stays off when it is turned off while a source order waits for its reading", async () => {
    await begin();
    t.living.push("power", { state: "Active Standby" });
    t.living.push("power", { state: "Active" });
    const outcome = run(t.order("Living", "input_source", "Music"), 20_000);
    t.living.push("power", { state: "Active Standby" });
    expect(await outcome).toContain("the TV is off");
    expect(t.data.Living.power).toBe(false);
  });

  it("shows what the TV opened while a source order was failing", async () => {
    await begin(() => void (t.living.answers["system.launcher/launch"] = { returnValue: false, errorText: "no" }));
    const outcome = t.order("Living", "input_source", "Music").catch((err: Error) => err.message);
    await wait(0);
    t.living.push("app", { appId: "com.webos.app.hdmi1" });
    await wait(100);
    expect(await outcome).toContain("no");
    expect(t.data.Living.input_source).toBe("HDMI 1");
  });

  it("drops a key that waited too long, and presses the next one", async () => {
    await begin(() => void (t.living.keysDelay = 3_900));
    expect(await run(t.order("Living", "key", "ok"), 5_000)).toContain("the key was dropped");
    expect(t.living.presses).toEqual([]);
    expect(await run(t.order("Living", "key", "up"))).toBe("done");
    expect(t.living.presses).toHaveLength(1);
  });

  it("ignores what the TV answers after it was turned off", async () => {
    await begin(() => void (t.living.answers["com.webos.applicationManager/getForegroundAppInfo"] = { appId: LIVE_TV }));
    expect(t.data.Living.channel).toBe("5 Channel 5");
    for (const state of ["Active Standby", "Active", "Active Standby"]) t.living.push("power", { state });
    await wait(1_000);
    expect(t.data.Living).toMatchObject({ power: false, channel: "" });
  });
});
