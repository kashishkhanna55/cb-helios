/**
 * Map browser KeyboardEvent.code values to USB HID keyboard usage IDs (HID Usage
 * Tables, page 0x07). The Helios key matrix stores a key as [0x10, modifiers, usage, 0].
 */

const table: Record<string, number> = {
  Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c,
  Minus: 0x2d, Equal: 0x2e, BracketLeft: 0x2f, BracketRight: 0x30, Backslash: 0x31,
  Semicolon: 0x33, Quote: 0x34, Backquote: 0x35, Comma: 0x36, Period: 0x37, Slash: 0x38,
  CapsLock: 0x39, PrintScreen: 0x46, ScrollLock: 0x47, Pause: 0x48,
  Insert: 0x49, Home: 0x4a, PageUp: 0x4b, Delete: 0x4c, End: 0x4d, PageDown: 0x4e,
  ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52,
  NumLock: 0x53, NumpadDivide: 0x54, NumpadMultiply: 0x55, NumpadSubtract: 0x56,
  NumpadAdd: 0x57, NumpadEnter: 0x58, NumpadDecimal: 0x63,
};
for (let i = 0; i < 26; i++) table["Key" + String.fromCharCode(65 + i)] = 0x04 + i;
for (let i = 1; i <= 9; i++) table["Digit" + i] = 0x1d + i;
table.Digit0 = 0x27;
for (let i = 1; i <= 12; i++) table["F" + i] = 0x39 + i;
for (let i = 1; i <= 9; i++) table["Numpad" + i] = 0x58 + i;
table.Numpad0 = 0x62;

/** Modifier keys as key *usages* (0xE0–0xE7) — used inside macros, where Ctrl
 * etc. are pressed and released like any other key. */
const modifierTable: Record<string, number> = {
  ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3,
  ControlRight: 0xe4, ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7,
};

const names = new Map<number, string>();
for (const [code, usage] of Object.entries(table)) {
  names.set(usage, code.replace(/^Key|^Digit/, "").replace(/^Numpad(?=.)/, "Num "));
}
for (const [code, usage] of Object.entries(modifierTable)) {
  names.set(usage, code.replace("Control", "Ctrl ").replace("Meta", "Win ").replace(/(Shift|Alt)/, "$1 "));
}

/** Usage for any key, including modifiers (for macro recording). */
export function macroUsageFromCode(code: string): number | undefined {
  return table[code] ?? modifierTable[code];
}

export const KEY_CTRL = 0xe0;
export const KEY_SHIFT = 0xe1;
export const KEY_ALT = 0xe2;
export const KEY_WIN = 0xe3;

/** Plain name of a key usage, e.g. "A", "Ctrl Left", "Num 5". */
export function keyName(usage: number): string {
  return names.get(usage) ?? "0x" + usage.toString(16).padStart(2, "0");
}

// US-layout characters → [usage, needsShift], for "type this text" macros.
const charTable = new Map<string, [number, boolean]>();
for (let i = 0; i < 26; i++) {
  charTable.set(String.fromCharCode(97 + i), [0x04 + i, false]);
  charTable.set(String.fromCharCode(65 + i), [0x04 + i, true]);
}
"1234567890".split("").forEach((c, i) => charTable.set(c, [0x1e + i, false]));
"!@#$%^&*()".split("").forEach((c, i) => charTable.set(c, [0x1e + i, true]));
const punct: [string, string, number][] = [
  ["-", "_", 0x2d], ["=", "+", 0x2e], ["[", "{", 0x2f], ["]", "}", 0x30], ["\\", "|", 0x31],
  [";", ":", 0x33], ["'", '"', 0x34], ["`", "~", 0x35], [",", "<", 0x36], [".", ">", 0x37], ["/", "?", 0x38],
];
for (const [plain, shifted, usage] of punct) {
  charTable.set(plain, [usage, false]);
  charTable.set(shifted, [usage, true]);
}
charTable.set(" ", [0x2c, false]);
charTable.set("\n", [0x28, false]);
charTable.set("\t", [0x2b, false]);

/** Key usage + shift for a character, or undefined if it can't be typed. */
export function keyForChar(ch: string): [number, boolean] | undefined {
  return charTable.get(ch);
}

/** Standard HID modifier bitmap (left-hand keys). */
export const MOD = { ctrl: 0x01, shift: 0x02, alt: 0x04, win: 0x08 } as const;

export function usageFromCode(code: string): number | undefined {
  return table[code];
}

export function modsFromEvent(e: KeyboardEvent): number {
  return (e.ctrlKey ? MOD.ctrl : 0) | (e.shiftKey ? MOD.shift : 0) |
    (e.altKey ? MOD.alt : 0) | (e.metaKey ? MOD.win : 0);
}

/** Human label, e.g. "Ctrl+Shift+C" or "0x6f" for an unknown usage. */
export function keyLabel(usage: number, mod: number): string {
  const parts: string[] = [];
  if (mod & (MOD.ctrl | 0x10)) parts.push("Ctrl");
  if (mod & (MOD.shift | 0x20)) parts.push("Shift");
  if (mod & (MOD.alt | 0x40)) parts.push("Alt");
  if (mod & (MOD.win | 0x80)) parts.push("Win");
  parts.push(names.get(usage) ?? "0x" + usage.toString(16).padStart(2, "0"));
  return parts.join("+");
}
