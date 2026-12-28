/** What the TV's answers mean. Pure. */

import { MAC } from "./wake.js";
import type { Payload } from "./ssap.js";

export const LIVE_TV = "com.webos.app.livetv";

/** An input or an app, under the name a person reads. */
export interface Source {
  name: string;
  /** What the TV reports while it is shown. */
  appId: string;
  /** Set for an input. */
  inputId?: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const list = (value: unknown): Payload[] =>
  Array.isArray(value) ? value.filter((item): item is Payload => typeof item === "object" && item !== null) : [];

/** Live TV, then the inputs, then the apps; each name once. */
export function readSources(inputs: Payload, apps: Payload): Source[] {
  const found: Source[] = [
    ...list(inputs.devices).map((d) => ({ name: text(d.label) || text(d.id), appId: text(d.appId), inputId: text(d.id) })),
    ...list(apps.launchPoints).map((a) => ({ name: text(a.title) || text(a.id), appId: text(a.id) })),
  ];
  // The TV lists every app but this one.
  // shortcut: also offered by a webOS screen without a tuner, ask the TV when someone has one.
  if (!found.some((s) => s.appId === LIVE_TV)) found.unshift({ name: "TV", appId: LIVE_TV });
  const names = new Set<string>();
  const sources: Source[] = [];
  for (const source of found) {
    if (!source.name || !(source.inputId || source.appId)) continue;
    let name = source.name;
    for (let n = 2; names.has(name); n++) name = `${source.name} (${n})`;
    names.add(name);
    sources.push({ ...source, name });
  }
  return sources;
}

const OFF_STATES = new Set(["Active Standby", "Suspend", "Power Off"]);

/** Null when the answer does not say. */
export function readOn({ state }: Payload): boolean | null {
  return typeof state === "string" ? !OFF_STATES.has(state) : null;
}

/** Null: not reported, as when another device makes the sound. */
export function readAudio(payload: Payload): { volume: number | null; max: number; mute: boolean | null } {
  const status = (payload.volumeStatus ?? payload) as Payload;
  const { volume, maxVolume } = status;
  const mute = status.muteStatus ?? status.muted ?? status.mute;
  return {
    volume: typeof volume === "number" && volume >= 0 ? volume : null,
    max: typeof maxVolume === "number" && maxVolume > 0 ? maxVolume : 100,
    mute: typeof mute === "boolean" ? mute : null,
  };
}

/** « 5 Channel 5 ». */
export function readChannel({ channelNumber, channelName }: Payload): string {
  return [channelNumber, channelName].filter((part) => part !== undefined && part !== null && part !== "").join(" ");
}

/** Of the wired and the wireless port: which one the TV uses may change. */
export function readMacs(payload: Payload): string[] {
  return [payload.wiredInfo, payload.wifiInfo]
    .map((port) => text((port as Payload | undefined)?.macAddress))
    .filter((mac) => MAC.test(mac));
}
