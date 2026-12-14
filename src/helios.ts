/**
 * Protocol encoder for the Cosmic Byte Helios config channel.
 * All packets are 64 bytes, sent on reportId 0 over the 0xff01 interface.
 * Byte maps are documented in docs/protocol.md.
 */

const PACKET_SIZE = 64;

/** RGB effects, indexed by the effect id the firmware expects (byte 10). */
export const LIGHT_EFFECTS = [
  "Wave", // 0
  "Neon", // 1
  "Touring Flash", // 2
  "Yo-yo Ball", // 3
  "Unidirectional Flashing", // 4
  "Circular Breathing", // 5
  "Off", // 6
] as const;

/**
 * Build the "set RGB effect" packet (command 0x21).
 * Layout (docs/protocol.md): 55 21 00 00 03 …zeros… [effectId@10] …zeros…
 * Byte 4 = 0x03 fixed (probed: it, and all other bytes, are ignored by the
 * firmware — only the effect id has any effect).
 */
export function buildLightEffect(effectId: number): Uint8Array<ArrayBuffer> {
  const p = new Uint8Array(PACKET_SIZE);
  p[0] = 0x55; // magic / start byte
  p[1] = 0x21; // command: set lighting
  p[4] = 0x03; // fixed, as Orbit sends
  p[10] = effectId; // 0..6, see LIGHT_EFFECTS
  return p;
}

/** Send the selected RGB effect over the config channel. */
export async function setLightEffect(device: HIDDevice, effectId: number): Promise<void> {
  await device.sendReport(0, buildLightEffect(effectId));
}

/**
 * Send an arbitrary packet (padded/truncated to 64 bytes) on the config channel.
 * This is the probe tool for experimenting with commands Orbit doesn't expose —
 * e.g. hunting for where custom RGB colour bytes go.
 */
export async function sendRaw(device: HIDDevice, bytes: ArrayLike<number>): Promise<void> {
  const p = new Uint8Array(PACKET_SIZE);
  p.set(Array.from(bytes).slice(0, PACKET_SIZE));
  await device.sendReport(0, p);
}

/**
 * TODO(human): parse a hex string like "55 21 00 0a ff" into [0x55,0x21,0x00,0x0a,0xff].
 * - Split on whitespace and/or commas; ignore empty tokens.
 * - parseInt(token, 16) for each token.
 * - throw new Error(`bad byte: "${token}"`) if the result is NaN or > 255, so the
 *   UI can show a clear message instead of sending garbage.
 */
export function parseHexBytes(text: string): number[] {
  return text
  .split(/[\s,]+/)
  .filter((t) => t.length)
  .map((t) => {
    const n = parseInt(t, 16);
    if (Number.isNaN(n) || n > 255) throw new Error(`bad byte: "${t}"`);
    return n;
  });
}

// ---- Mouse settings: DPI stages, active stage, polling, scroll (command 0x0f) ----

/** Polling rates, mapping the firmware code (byte 10) to Hz. */
export const POLLING_RATES = [
  { hz: 125, code: 1 },
  { hz: 250, code: 2 },
  { hz: 500, code: 3 },
  { hz: 1000, code: 4 },
] as const;

export interface Settings {
  dpi: number[]; // 6 stage values, e.g. [800, 1600, ...]
  activeStage: number; // 1..6 — which stage is current
  pollingCode: number; // 1..4 — see POLLING_RATES
  scrollReversed: boolean; // byte 48
}

/** Factory defaults, captured from the device. */
export const DEFAULT_SETTINGS: Settings = {
  dpi: [800, 1600, 2400, 3200, 6400, 10000],
  activeStage: 6,
  pollingCode: 4,
  scrollReversed: false,
};

/**
 * Build the mouse-settings packet (command 0x0f). Header/trailer are the fixed
 * bytes captured from Orbit (no checksum, so replaying them is safe); we only
 * fill the fields we control. See docs/protocol.md.
 *
 * NOTE: byte 10 (polling) vs byte 12 (active stage) is our best read of the
 * captures — verify on-device and swap if reversed.
 */
export function buildSettings(s: Settings, baseline?: Uint8Array | null): Uint8Array<ArrayBuffer> {
  const p = new Uint8Array(PACKET_SIZE);
  p.set([0x55, 0x0f, 0xae, 0x0a, 0x2f, 0x01, 0x01, 0x01, 0x00, 0x01], 0); // fixed header
  // Like Orbit: when we have the mouse's own settings block (AA 0E reply), keep
  // every byte we don't understand exactly as the mouse reported it.
  const hasBaseline = !!baseline && baseline.length >= 55 && baseline[0] === 0xaa && baseline[1] === 0x0e;
  if (hasBaseline) p.set(baseline!.slice(8, 55), 8);
  p[10] = s.pollingCode; // 1..4
  p[11] = 0x06; // stage count (6)
  p[12] = s.activeStage; // 1..6
  for (let i = 0; i < 6; i++) {
    const dpi = s.dpi[i] ?? 0;
    p[13 + i * 2] = dpi & 0xff; // low byte (little-endian)
    p[14 + i * 2] = (dpi >> 8) & 0xff; // high byte
  }
  p[48] = s.scrollReversed ? 1 : 0;
  if (!hasBaseline) p.set([0xff, 0x01, 0x0a, 0xff, 0xff], 49); // trailer captured from Orbit
  return p;
}

/** Write DPI / polling / active-stage / scroll to the mouse in one packet. */
export async function applySettings(device: HIDDevice, s: Settings, baseline?: Uint8Array | null): Promise<void> {
  await device.sendReport(0, buildSettings(s, baseline));
}

// ---- Button / key mapping (write 0x09, read 0x08) ----
//
// The key matrix is 11 slots × 4 bytes (44 bytes from offset 8). Slots 0–5 are
// the six physical buttons: Left, Right, Middle, Back, Forward, DPI. Slots 6+
// hold firmware functions (DPI +/−, etc.) and are passed through unchanged.
// Slot encodings (verified by Orbit's driver on hardware):
//   20 <mask> 00 00     mouse button   (01 L, 02 R, 04 M, 08 Back, 10 Forward)
//   21 <fn> <arg> 00    mouse function (21 55 = DPI loop, 21 38 01 = DPI +, 21 38 FF = DPI −)
//   10 <mod> <key> 00   keyboard key   (HID usage id + modifier bitmap)
//   30 <lo> <hi> 00     media / consumer key (16-bit usage)
//   70 <idx> <rep> <mode>  macro bind
//   00 00 00 00         disabled
//   FF FF FF ..         "factory default for this slot" (seen in reads)

/** One 4-byte slot of the key matrix, as stored on the mouse. */
export type ButtonSlot = [number, number, number, number];

export const SLOT_MOUSE = 0x20;
export const SLOT_MOUSE_FN = 0x21;
export const SLOT_KEY = 0x10;
export const SLOT_DISABLED = 0x00;

export const SLOT_CONSUMER = 0x30;

/** Media / consumer-control key: [0x30, usageLo, usageHi, 0]. */
const media = (label: string, usage: number) => ({
  group: "Media & system",
  label,
  slot: [SLOT_CONSUMER, usage & 0xff, (usage >> 8) & 0xff, 0] as ButtonSlot,
});

/** Fixed (non-keyboard) choices offered in the UI, with their exact slot bytes. */
export const BUTTON_CHOICES: { group: string; label: string; slot: ButtonSlot }[] = [
  { group: "Mouse", label: "Left click", slot: [0x20, 0x01, 0x00, 0x00] },
  { group: "Mouse", label: "Right click", slot: [0x20, 0x02, 0x00, 0x00] },
  { group: "Mouse", label: "Middle click", slot: [0x20, 0x04, 0x00, 0x00] },
  { group: "Mouse", label: "Back", slot: [0x20, 0x08, 0x00, 0x00] },
  { group: "Mouse", label: "Forward", slot: [0x20, 0x10, 0x00, 0x00] },
  { group: "Mouse", label: "DPI cycle", slot: [0x21, 0x55, 0x00, 0x00] },
  { group: "Mouse", label: "DPI +", slot: [0x21, 0x38, 0x01, 0x00] },
  { group: "Mouse", label: "DPI −", slot: [0x21, 0x38, 0xff, 0x00] },
  // HID consumer-page usages, as used by Orbit's button catalog.
  media("Play / Pause", 0x00cd),
  media("Next track", 0x00b5),
  media("Previous track", 0x00b6),
  media("Stop", 0x00b7),
  media("Volume +", 0x00e9),
  media("Volume −", 0x00ea),
  media("Mute", 0x00e2),
  media("Media player", 0x0183),
  media("Brightness +", 0x006f),
  media("Brightness −", 0x0070),
  media("Calculator", 0x0192),
  media("My Computer", 0x0194),
  media("Browser home", 0x0223),
  media("Browser back", 0x0224),
  media("Browser forward", 0x0225),
  media("Browser refresh", 0x0227),
  media("Browser search", 0x0221),
  { group: "Other", label: "Disabled", slot: [0x00, 0x00, 0x00, 0x00] },
];

export const keySlot = (usage: number, mod: number): ButtonSlot => [SLOT_KEY, mod & 0xff, usage & 0xff, 0];

/** 11 slots × 4 bytes. */
export const BUTTON_SLOT_COUNT = 11;
/** The six physical buttons, in slot order. */
export const EDITABLE_SLOTS = ["Left button", "Right button", "Middle (wheel) button", "Back side button", "Forward side button", "DPI button"];

/** Factory key matrix, exactly as Orbit's "Restore" writes it. */
export const DEFAULT_BUTTONS: ButtonSlot[] = [
  [0x20, 0x01, 0x00, 0x00],
  [0x20, 0x02, 0x00, 0x00],
  [0x20, 0x04, 0x00, 0x00],
  [0x20, 0x08, 0x00, 0x00],
  [0x20, 0x10, 0x00, 0x00],
  [0x21, 0x55, 0x00, 0x00],
  [0x21, 0x38, 0x01, 0x00],
  [0x21, 0x38, 0xff, 0x00],
  [0x21, 0xaa, 0x00, 0x00],
  [0x00, 0x00, 0x00, 0x00],
  [0x00, 0x00, 0x00, 0x00],
];

const BUTTON_OFFSET = 8;
const sameSlot = (a: ButtonSlot, b: ButtonSlot) => a.every((v, i) => v === b[i]);

/** Build the "write key matrix" packet (command 0x09, 44-byte payload). */
export function buildButtonMap(slots: ButtonSlot[]): Uint8Array<ArrayBuffer> {
  const p = new Uint8Array(PACKET_SIZE);
  p.set([0x55, 0x09, 0xa5, 0x22, 0x2c], 0); // magic, command, fixed header, length 0x2c
  for (let i = 0; i < BUTTON_SLOT_COUNT; i++) {
    p.set(slots[i] ?? DEFAULT_BUTTONS[i], BUTTON_OFFSET + i * 4);
  }
  return p;
}

/** True if at least one physical button is still a left click — otherwise the
 * user could lock themselves out of clicking (keyboard navigation still works). */
export function hasLeftClick(slots: ButtonSlot[]): boolean {
  return slots.slice(0, EDITABLE_SLOTS.length).some((s) => sameSlot(s, BUTTON_CHOICES[0].slot));
}

export async function applyButtonMap(device: HIDDevice, slots: ButtonSlot[]): Promise<void> {
  await device.sendReport(0, buildButtonMap(slots));
}

// ---- Reading current state back ----
//
// Host→device frames start 0x55; device→host replies start 0xAA and echo the
// command byte. The mouse only replies after the InitConfig (0xED) handshake.

export const INIT_CONFIG = [0x55, 0xed, 0x01, 0x00];
export const READ_SETTINGS = [0x55, 0x0e, 0x01, 0x0b, 0x30];
export const READ_BUTTONS = [0x55, 0x08, 0x01, 0x0b, 0x2c];

/**
 * Send a request and resolve with the matching reply (AA <cmd> …), or null on
 * timeout. The protocol is stop-and-wait, so callers must await one at a time.
 */
export function request(device: HIDDevice, bytes: number[], timeoutMs = 600): Promise<Uint8Array | null> {
  const cmd = bytes[1];
  return new Promise((resolve) => {
    const onReport = (e: HIDInputReportEvent) => {
      const r = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
      if (r[0] !== 0xaa || r[1] !== cmd) return;
      cleanup();
      resolve(r);
    };
    const timer = setTimeout(() => (cleanup(), resolve(null)), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      device.removeEventListener("inputreport", onReport);
    };
    device.addEventListener("inputreport", onReport);
    sendRaw(device, bytes).catch(() => (cleanup(), resolve(null)));
  });
}

/** GetLightMode (0x13) — read-only, layout not decoded; logged for diagnosis. */
export const READ_LIGHT = [0x55, 0x13, 0x01, 0x0b, 0x10];

export interface LightSaveResult {
  /** True when the settings block was read back and written to the mouse's memory. */
  saved: boolean;
  /** Settings-block byte offsets that changed when the effect was switched. */
  changed: number[];
  settings: Uint8Array | null;
  light: Uint8Array | null;
}

/**
 * Switch the RGB effect and try to make it survive a power cycle.
 *
 * `0x21` changes the effect live, but on hardware the mouse forgot it after a
 * replug. The settings block (0x0e/0x0f) is what the mouse keeps, so after the
 * switch we read that block back and write it back verbatim with 0x0f. That
 * changes nothing the mouse didn't already report — if the effect lives in the
 * block it now gets saved; if not, the write is a no-op. `0x21` is re-sent last
 * so the chosen effect stays on screen either way. Byte offsets that changed
 * are returned so the storage location can be confirmed on hardware.
 */
export async function setLightEffectPersistent(device: HIDDevice, effectId: number): Promise<LightSaveResult> {
  const before = await request(device, READ_SETTINGS);
  await request(device, Array.from(buildLightEffect(effectId)));
  const after = await request(device, READ_SETTINGS);
  const light = await request(device, READ_LIGHT);
  const s = after && parseSettings(after);
  const changed: number[] = [];
  if (before && after) for (let i = 8; i < 55; i++) if (before[i] !== after[i]) changed.push(i);
  if (!s) return { saved: false, changed, settings: after, light };
  await request(device, Array.from(buildSettings(s, after)));
  await request(device, Array.from(buildLightEffect(effectId)));
  return { saved: true, changed, settings: after, light };
}

/** Parse a GetPerformance (0x0e) reply; same byte map as the 0x0f write. */
export function parseSettings(r: Uint8Array): Settings | null {
  if (r.length < 49 || r[0] !== 0xaa || r[1] !== 0x0e) return null;
  if (r[11] !== 6 || r[12] < 1 || r[12] > 6 || r[48] > 1) return null;
  const dpi: number[] = [];
  for (let i = 0; i < 6; i++) {
    const v = r[13 + i * 2] | (r[14 + i * 2] << 8);
    if (v < 50 || v > 26000) return null;
    dpi.push(v);
  }
  const pollingCode = r[10] >= 1 && r[10] <= 4 ? r[10] : 4;
  return { dpi, activeStage: r[12], pollingCode, scrollReversed: r[48] === 1 };
}

/** Parse a GetUseKeyMatrix (0x08) reply. FF-typed slots mean "factory default". */
export function parseButtonMap(r: Uint8Array): ButtonSlot[] | null {
  if (r.length < BUTTON_OFFSET + BUTTON_SLOT_COUNT * 4 || r[0] !== 0xaa || r[1] !== 0x08) return null;
  const out: ButtonSlot[] = [];
  for (let i = 0; i < BUTTON_SLOT_COUNT; i++) {
    const o = BUTTON_OFFSET + i * 4;
    const s: ButtonSlot = [r[o], r[o + 1], r[o + 2], r[o + 3]];
    out.push(s[0] === 0xff ? [...DEFAULT_BUTTONS[i]] as ButtonSlot : s);
  }
  return out;
}

// ---- Device info & battery (read-only) ----

export const READ_INFO = [0x55, 0x03, 0x00, 0x00];
export const READ_SERIAL = [0x55, 0x52, 0x00, 0x00];
/** GetBattery needs Orbit's exact parameters: len 0x2e, addr 0x0101, profile 1. */
export const READ_BATTERY = [0x55, 0x30, 0x01, 0x0b, 0x2e, 0x01, 0x01, 0x01];

function readAscii(r: Uint8Array, offset: number, maxLen: number): string {
  let s = "";
  for (let i = offset; i < offset + maxLen && i < r.length && r[i] !== 0; i++) s += String.fromCharCode(r[i]);
  return s.trim();
}

export interface DeviceInfo {
  manufacturer: string;
  firmwareBuild: string;
  sdkBuild: string;
}

/** "Jan  7 202614:20:46" (C __DATE__ + __TIME__ run together) → "Jan 7 2026 14:20:46". */
const tidyBuildDate = (s: string) => s.replace(/(\d{4})(\d{2}:)/, "$1 $2").replace(/\s+/g, " ");

/** GetInfo (0x03): "YJX.co.mouse" @8, firmware build date @26, SDK build date @45. */
export function parseInfo(r: Uint8Array): DeviceInfo | null {
  if (r[0] !== 0xaa || r[1] !== 0x03) return null;
  return {
    manufacturer: readAscii(r, 8, 12),
    firmwareBuild: tidyBuildDate(readAscii(r, 26, 19)),
    sdkBuild: tidyBuildDate(readAscii(r, 45, 19)),
  };
}

export interface SerialInfo {
  raw: string;
  manufactured: Date | null;
  modelCode: string | null;
  sensor: string | null;
}

/** GetSerial (0x52): length @8, ASCII @9 like "20260105111012-M123-S203". */
export function parseSerial(r: Uint8Array): SerialInfo | null {
  if (r[0] !== 0xaa || r[1] !== 0x52) return null;
  const raw = readAscii(r, 9, Math.min(r[8], 55));
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-([A-Z]\d+)-([A-Z]\d+)/);
  return {
    raw,
    manufactured: m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null,
    modelCode: m ? m[7] : null,
    sensor: m ? m[8] : null,
  };
}

export interface Battery {
  percent: number;
  usbPower: boolean; // byte 9 = 0x01 when on USB / charging
}

/** GetBattery (0x30): percent @8, USB/charging flag @9. */
export function parseBattery(r: Uint8Array): Battery | null {
  if (r[0] !== 0xaa || r[1] !== 0x30 || r[8] > 100) return null;
  return { percent: r[8], usbPower: r[9] === 0x01 };
}

// ---- Factory reset ----
//
// There is no reset command: Orbit's "Restore" writes the defaults for lighting,
// performance and the key matrix. These are its captured frames.

/** Orbit's captured default performance block (0x0f): 1000 Hz, stage 1,
 * 800/1600/2400/3200/6400/10000 DPI, normal scroll. */
export function buildFactoryPerformance(): Uint8Array<ArrayBuffer> {
  const p = new Uint8Array(PACKET_SIZE);
  p.set([0x55, 0x0f, 0xae, 0x0a, 0x2f, 0x01, 0x01, 0x01], 0);
  p.set([0x00, 0x00, 0x04, 0x06, 0x01], 8); // -, -, 1000 Hz, 6 stages, active stage 1
  DEFAULT_SETTINGS.dpi.forEach((v, i) => p.set([v & 0xff, v >> 8], 13 + i * 2));
  p.set([0x01, 0x00, 0x08, 0x0a, 0x00, 0x00], 49); // trailer as captured
  return p;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Restore lighting (Wave), performance and buttons to factory defaults. */
export async function factoryReset(device: HIDDevice): Promise<void> {
  for (const frame of [buildLightEffect(0), buildFactoryPerformance(), buildButtonMap(DEFAULT_BUTTONS)]) {
    await device.sendReport(0, frame);
    await pause(80); // the protocol is stop-and-wait; Orbit leaves ~60 ms between commands
  }
}

// Dev-only self-checks: encoders/parsers must match known-good values. These fire
// a console.assert in the browser dev console if the logic ever drifts.
if ((import.meta as any).env?.DEV) {
  const hex = (u: Uint8Array) => [...u].map((b) => b.toString(16).padStart(2, "0")).join(" ");
  const expected = "55 21 00 00 03 00 00 00 00 00 03" + " 00".repeat(53);
  console.assert(hex(buildLightEffect(3)) === expected, "helios: buildLightEffect mismatch");
  console.assert(
    JSON.stringify(parseHexBytes("55 21 0a ff")) === JSON.stringify([0x55, 0x21, 0x0a, 0xff]),
    "helios: parseHexBytes not implemented yet (see TODO)",
  );
  const capSettings =
    "55 0f ae 0a 2f 01 01 01 00 01 04 06 06 20 03 40 06 60 09 80 0c 00 19 10 27" +
    " 00".repeat(24) +
    " ff 01 0a ff ff" +
    " 00".repeat(10);
  console.assert(hex(buildSettings(DEFAULT_SETTINGS)) === capSettings, "helios: buildSettings mismatch");
  // With a baseline reply, unknown bytes (9, 25–47, 49–54) come from the mouse.
  const base = new Uint8Array(64); base.set([0xaa, 0x0e]); base[9] = 0x07; base[30] = 0x5a; base.set([0xff, 1, 7, 0xff, 0xff, 0], 49);
  const withBase = buildSettings(DEFAULT_SETTINGS, base);
  console.assert(withBase[9] === 7 && withBase[30] === 0x5a && withBase[51] === 7 && withBase[12] === 6 && withBase[13] === 0x20,
    "helios: buildSettings baseline mismatch");
  // Orbit's captured "Restore defaults" key-matrix frame (44-byte payload).
  const capButtons =
    "55 09 a5 22 2c 00 00 00 20 01 00 00 20 02 00 00 20 04 00 00 20 08 00 00 20 10 00 00" +
    " 21 55 00 00 21 38 01 00 21 38 ff 00 21 aa 00 00" + " 00".repeat(8) + " 00".repeat(12);
  console.assert(hex(buildButtonMap(DEFAULT_BUTTONS)) === capButtons, "helios: buildButtonMap mismatch");
  console.assert(
    hex(buildButtonMap([...DEFAULT_BUTTONS.slice(0, 3), keySlot(0x06, 0x01), ...DEFAULT_BUTTONS.slice(4)])).slice(60, 71) ===
      "10 01 06 00",
    "helios: keySlot (Ctrl+C) mismatch",
  );
  // Replies are the same layout with AA and the read command id.
  const asReply = (p: Uint8Array, cmd: number) => Object.assign(new Uint8Array(p), { 0: 0xaa, 1: cmd });
  console.assert(
    JSON.stringify(parseSettings(asReply(buildSettings(DEFAULT_SETTINGS), 0x0e))) === JSON.stringify(DEFAULT_SETTINGS),
    "helios: parseSettings round-trip mismatch",
  );
  console.assert(
    JSON.stringify(parseButtonMap(asReply(buildButtonMap(DEFAULT_BUTTONS), 0x08))) === JSON.stringify(DEFAULT_BUTTONS),
    "helios: parseButtonMap round-trip mismatch",
  );
  console.assert(!parseSettings(buildSettings(DEFAULT_SETTINGS)), "helios: parseSettings accepted a 0x55 frame");
  // Orbit's captured factory-reset performance frame.
  const capPerf =
    "55 0f ae 0a 2f 01 01 01 00 00 04 06 01 20 03 40 06 60 09 80 0c 00 19 10 27" +
    " 00".repeat(24) + " 01 00 08 0a 00 00" + " 00".repeat(9);
  console.assert(hex(buildFactoryPerformance()) === capPerf, "helios: buildFactoryPerformance mismatch");
  const volUp = BUTTON_CHOICES.find((c) => c.label === "Volume +")!.slot;
  console.assert(hex(new Uint8Array(volUp)) === "30 e9 00 00", "helios: media key encoding mismatch");
  const fake = new Uint8Array(64);
  fake.set([0xaa, 0x52, 0, 0, 0, 0, 0, 0, 24]);
  fake.set([..."20260105111012-M123-S203"].map((c) => c.charCodeAt(0)), 9);
  const ser = parseSerial(fake);
  console.assert(ser?.sensor === "S203" && ser.manufactured?.getFullYear() === 2026, "helios: parseSerial mismatch");
}
