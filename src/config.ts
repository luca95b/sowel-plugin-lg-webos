/** The two settings. Never logs; errors never hold an address or a key. */

import { isIPv4 } from "node:net";

export interface TvConfig {
  /** The device's id in Sowel. */
  name: string;
  host: string;
}

/** What a TV gave when it was paired. */
export interface Pairing {
  token: string;
  /** Of its network ports, to turn it on. */
  macs: string[];
}

/** The TV's certificate cannot be checked: only addresses of a home network are accepted. */
function isPrivateIPv4(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [a, b] = host.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** "name = address", separated by commas. */
export function readTvs(text: string): TvConfig[] {
  const entries = text.split(",").map((entry) => entry.trim()).filter(Boolean);
  const tvs = entries.map((entry, i) => {
    const at = entry.lastIndexOf("=");
    const name = entry.slice(0, Math.max(at, 0)).trim();
    const host = entry.slice(at + 1).trim();
    if (!name || !host) throw new Error(`TV ${i + 1} must read "name = IP address"`);
    if (!isPrivateIPv4(host)) throw new Error(`TV ${i + 1} (${name}) needs the IPv4 address it has on your home network`);
    return { name, host };
  });
  for (const field of ["name", "host"] as const) {
    if (new Set(tvs.map((tv) => tv[field].toLowerCase())).size < tvs.length) {
      throw new Error(field === "name" ? "Two TVs have the same name" : "Two TVs have the same address");
    }
  }
  return tvs;
}

/** By TV name. Anything unreadable counts as not paired. */
export function readPairings(text: string | undefined): Map<string, Pairing> {
  const pairings = new Map<string, Pairing>();
  try {
    for (const [name, value] of Object.entries(JSON.parse(text || "{}") as Record<string, Partial<Pairing> | null>)) {
      if (typeof value?.token !== "string" || !value.token) continue;
      const macs = Array.isArray(value.macs) ? value.macs.filter((mac) => typeof mac === "string") : [];
      pairings.set(name, { token: value.token, macs });
    }
  } catch {
    // Not ours: the TVs ask again.
  }
  return pairings;
}

export function writePairings(pairings: Map<string, Pairing>): string {
  return JSON.stringify(Object.fromEntries(pairings));
}
