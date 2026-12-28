/** Wake-on-LAN: turns on a TV that no longer answers. */

import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

export const MAC = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;

const toInt = (ip: string): number => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
const toIp = (n: number): string => [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join(".");

/** The broadcast address of the network Sowel shares with the TV; null when they share none. */
export function broadcastFor(host: string, interfaces = networkInterfaces()): string | null {
  for (const { family, address, netmask } of Object.values(interfaces).flatMap((list) => list ?? [])) {
    if (family !== "IPv4") continue;
    const mask = toInt(netmask);
    if (((toInt(address) & mask) >>> 0) === ((toInt(host) & mask) >>> 0)) return toIp((toInt(host) | ~mask) >>> 0);
  }
  return null;
}

export function magicPacket(mac: string): Buffer {
  const address = Buffer.from(mac.replace(/[:-]/g, ""), "hex");
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array<Buffer>(16).fill(address)]);
}

/** A packet that cannot leave is not an error: the caller sees that the TV does not answer. */
export function sendWake(macs: string[], host: string): Promise<void> {
  const targets = ["255.255.255.255", broadcastFor(host)].filter((ip) => ip !== null);
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    let left = macs.length * targets.length;
    let ended = false;
    const end = (): void => {
      if (!ended) socket.close();
      ended = true;
      resolve();
    };
    if (left === 0) return end();
    socket.on("error", end);
    socket.bind(() => {
      try {
        socket.setBroadcast(true);
      } catch {
        return end();
      }
      for (const mac of macs) {
        for (const target of targets) socket.send(magicPacket(mac), 9, target, () => --left === 0 && end());
      }
    });
  });
}
