/** Sowel's remote keys (spec 256) → the names LG gives them. */
export const KEYS: Readonly<Record<string, string>> = {
  up: "UP",
  down: "DOWN",
  left: "LEFT",
  right: "RIGHT",
  ok: "ENTER",
  back: "BACK",
  home: "HOME",
  play: "PLAY",
  pause: "PAUSE",
  rewind: "REWIND",
  fast_forward: "FASTFORWARD",
  channel_up: "CHANNELUP",
  channel_down: "CHANNELDOWN",
  volume_up: "VOLUMEUP",
  volume_down: "VOLUMEDOWN",
  ...Object.fromEntries([..."0123456789"].map((digit) => [`digit_${digit}`, digit])),
};
