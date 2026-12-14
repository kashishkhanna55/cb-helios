/**
 * Macros for the Cosmic Byte Helios (write 0x0D in chunks, commit 0x10).
 * Format from Orbit's HeliosDriver.js, which notes it was verified on hardware —
 * see docs/protocol.md.
 *
 * The mouse has one 4096-byte macro region holding up to 32 macros:
 *   [0..63]   pointer table: 32 × LE16 start address (0 = empty slot)
 *   [66]      0x80 marker (replayed as captured)
 *   [68..]    actions, 4 bytes each: [delayLo, delayHi, flags, code]
 *             flags: type in bits 0–5 (2 = keyboard, 3 = mouse button),
 *                    0x40 = press (clear = release), 0x80 = last action.
 * Each macro is followed by a 00 00 00 00 terminator (without it, playback ran on
 * into the next macro). Action data can't be read back — only the pointer table —
 * so the host owns the layout and always rewrites the whole image.
 */

import { request } from "./helios";
import { KEY_ALT, KEY_CTRL, KEY_SHIFT, KEY_WIN, keyForChar } from "./keys";

export interface MacroEvent {
  kind: "key" | "mouse";
  code: number; // key: HID usage (modifiers are 0xE0–0xE7); mouse: 01 L, 02 R, 04 M, 08 Back, 10 Forward
  down: boolean;
  delay: number; // ms, 0–65535
}

export interface Macro {
  name: string;
  events: MacroEvent[];
}

export const MACRO_SLOTS = 32;
export const MACRO_REGION = 4096;
export const MACRO_DATA_START = 68;
const CHUNK = 0x38; // 56 data bytes per frame, as Orbit sends

/** Most actions that fit in the region for `count` macros (each costs a terminator). */
export const macroActionBudget = (count: number) =>
  Math.floor((MACRO_REGION - MACRO_DATA_START) / 4) - Math.max(1, count);

/** How a button plays its macro: key-matrix slot [0x70, index, repeat, mode]. */
export const LOOP_MODES = [
  { label: "Repeat while held", mode: 0x02 }, // verified by Orbit
  { label: "Play N times", mode: 0x00 }, // Orbit: inferred, not verified
  { label: "Toggle: until pressed again", mode: 0x04 },
  { label: "Until another button", mode: 0x03 },
] as const;

export const MOUSE_NAMES: Record<number, string> = { 1: "Left", 2: "Right", 4: "Middle", 8: "Back", 16: "Forward" };

/** Encode one macro's events, plus the zero terminator. */
export function encodeMacroActions(events: MacroEvent[]): number[] {
  const body: number[] = [];
  for (const e of events) {
    const d = Math.max(0, Math.min(0xffff, Math.round(e.delay) || 0));
    const flags = (e.down ? 0x40 : 0x00) | (e.kind === "mouse" ? 0x03 : 0x02);
    body.push(d & 0xff, d >> 8, flags, e.code & 0xff);
  }
  if (!body.length) return body;
  body[body.length - 2] |= 0x80; // end-of-macro flag
  body.push(0, 0, 0, 0); // terminator — this is what actually stops playback
  return body;
}

export interface MacroImage {
  blob: Uint8Array;
  pointers: number[];
  overflow: number[]; // indices that did not fit (not written)
}

/** Build the macro region image. Array index = macro index used by button binds. */
export function encodeMacroSet(macros: Macro[]): MacroImage {
  const pointers = new Array(MACRO_SLOTS).fill(0);
  const overflow: number[] = [];
  const data: number[] = [];
  let cursor = MACRO_DATA_START;
  macros.slice(0, MACRO_SLOTS).forEach((m, i) => {
    if (!m.events.length) return;
    const body = encodeMacroActions(m.events);
    if (cursor + body.length > MACRO_REGION) {
      overflow.push(i);
      return;
    }
    pointers[i] = cursor;
    data.push(...body);
    cursor += body.length;
  });
  const blob = new Uint8Array(cursor);
  pointers.forEach((p, i) => blob.set([p & 0xff, p >> 8], i * 2));
  blob[66] = 0x80;
  blob.set(data, MACRO_DATA_START);
  return { blob, pointers, overflow };
}

/** One 0x0D write frame. b3 = (sum(data) + len + addrLo + addrHi) & 0xFF — the
 * mouse checks this one. */
export function buildMacroChunk(addr: number, data: Uint8Array): number[] {
  const len = data.length;
  const sum = data.reduce((a, b) => a + b, 0);
  const b3 = (sum + len + (addr & 0xff) + (addr >> 8)) & 0xff;
  const f = new Array(64).fill(0);
  f.splice(0, 8, 0x55, 0x0d, 0x00, b3, len, addr & 0xff, addr >> 8, 0x00);
  f.splice(8, len, ...data);
  return f.slice(0, 64);
}

/** Commit ("save 4K flash area"). */
export const MACRO_COMMIT = [0x55, 0x10, 0xa5, 0x22, 0x00, 0x00, 0x00, 0x05];
/** GetMacro at address 0 — returns the pointer table. ⚠ Any other address gets no
 * reply and leaves the mouse unresponsive until it is replugged. */
export const READ_MACRO_POINTERS = [0x55, 0x0c, 0x01, 0x0b, 0x40, 0x00, 0x00, 0x00];

/** True for frames that must never be sent (GetMacro at a non-zero address). */
export const isWedgingFrame = (f: ArrayLike<number>) => f[1] === 0x0c && ((f[5] ?? 0) !== 0 || (f[6] ?? 0) !== 0);

/** Write the whole macro image, commit, and check the pointer table read-back. */
export async function writeMacros(device: HIDDevice, macros: Macro[]): Promise<string> {
  const { blob, pointers, overflow } = encodeMacroSet(macros);
  if (overflow.length) {
    throw new Error(`Not enough macro memory for: ${overflow.map((i) => macros[i].name).join(", ")}. Nothing was written.`);
  }
  for (let off = 0; off < blob.length; off += CHUNK) {
    const reply = await request(device, buildMacroChunk(off, blob.slice(off, off + CHUNK)));
    if (!reply) throw new Error(`No reply to macro chunk at byte ${off}; stopped before committing.`);
  }
  if (!(await request(device, MACRO_COMMIT))) throw new Error("No reply to macro commit.");

  // Verify: only the first 28 pointers fit in one reply.
  const r = await request(device, READ_MACRO_POINTERS);
  if (!r) return `${blob.length} bytes written; pointer read-back got no reply.`;
  const bad = pointers.slice(0, 28).filter((p, i) => (r[8 + i * 2] | (r[9 + i * 2] << 8)) !== p).length;
  return bad
    ? `${blob.length} bytes written, but ${bad} pointer(s) read back differently — macros may not play correctly.`
    : `${blob.length} bytes written and verified.`;
}

// ---- Builders for the editor ----

const tap = (code: number, delay: number): MacroEvent[] => [
  { kind: "key", code, down: true, delay },
  { kind: "key", code, down: false, delay },
];

export function combo(mods: number[], key: number, delay = 30): MacroEvent[] {
  return [
    ...mods.map((m) => ({ kind: "key" as const, code: m, down: true, delay })),
    ...tap(key, delay),
    ...[...mods].reverse().map((m) => ({ kind: "key" as const, code: m, down: false, delay })),
  ];
}

const click = (button: number, delay = 30): MacroEvent[] => [
  { kind: "mouse", code: button, down: true, delay },
  { kind: "mouse", code: button, down: false, delay },
];

/** Events that type `text` (US layout). Returns the characters it had to skip too. */
export function textToEvents(text: string, delay: number): { events: MacroEvent[]; skipped: string[] } {
  const events: MacroEvent[] = [];
  const skipped: string[] = [];
  for (const ch of text) {
    const k = keyForChar(ch);
    if (!k) {
      skipped.push(ch);
      continue;
    }
    events.push(...(k[1] ? combo([KEY_SHIFT], k[0], delay) : tap(k[0], delay)));
  }
  return { events, skipped };
}

const C = 0x06, V = 0x19, X = 0x1b, A = 0x04, Z = 0x1d, S = 0x16, TAB = 0x2b;

export const MACRO_PRESETS: Macro[] = [
  { name: "Copy → Paste", events: [...combo([KEY_CTRL], C), ...combo([KEY_CTRL], V)] },
  { name: "Cut → Paste", events: [...combo([KEY_CTRL], X), ...combo([KEY_CTRL], V)] },
  { name: "Select all & copy", events: [...combo([KEY_CTRL], A), ...combo([KEY_CTRL], C)] },
  { name: "Undo ×3", events: [...combo([KEY_CTRL], Z), ...combo([KEY_CTRL], Z), ...combo([KEY_CTRL], Z)] },
  { name: "Switch window (Alt+Tab)", events: combo([KEY_ALT], TAB) },
  { name: "Screenshot snip (Win+Shift+S)", events: combo([KEY_WIN, KEY_SHIFT], S) },
  { name: "Double click", events: [...click(1), ...click(1)] },
  { name: "Triple click", events: [...click(1), ...click(1), ...click(1)] },
];

/** Validate macros loaded from a file or storage. */
export function isMacroList(x: unknown): x is Macro[] {
  return (
    Array.isArray(x) &&
    x.length <= MACRO_SLOTS &&
    x.every(
      (m) =>
        m && typeof m.name === "string" && Array.isArray(m.events) &&
        m.events.every(
          (e: MacroEvent) =>
            e && (e.kind === "key" || e.kind === "mouse") && typeof e.down === "boolean" &&
            Number.isInteger(e.code) && e.code >= 0 && e.code <= 255 &&
            Number.isFinite(e.delay) && e.delay >= 0 && e.delay <= 0xffff,
        ),
    )
  );
}

// Dev-only self-checks against Orbit's documented encoding.
if ((import.meta as any).env?.DEV) {
  const hex = (a: ArrayLike<number>) => Array.from(a, (b) => b.toString(16).padStart(2, "0")).join(" ");
  // "a" tapped with 50 ms: press 42 04, release with end flag c2 04, then terminator.
  const a = encodeMacroActions(textToEvents("a", 50).events);
  console.assert(hex(a) === "32 00 42 04 32 00 82 04 00 00 00 00", "macros: action encoding mismatch");
  const img = encodeMacroSet([{ name: "a", events: textToEvents("a", 50).events }]);
  console.assert(img.pointers[0] === 68 && img.blob[0] === 0x44 && img.blob[66] === 0x80, "macros: image layout mismatch");
  const f = buildMacroChunk(0x38, new Uint8Array([1, 2, 3]));
  console.assert(hex(f.slice(0, 11)) === "55 0d 00 41 03 38 00 00 01 02 03", "macros: chunk checksum mismatch");
  console.assert(isWedgingFrame([0x55, 0x0c, 1, 0x0b, 0x40, 0x38, 0, 0]) && !isWedgingFrame(READ_MACRO_POINTERS), "macros: wedge guard");
}
