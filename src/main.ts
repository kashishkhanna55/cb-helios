import "./style.css";
import { requestHelios, describeDevice, findConfigCollection } from "./hid";
import {
  LIGHT_EFFECTS,
  setLightEffectPersistent,
  READ_LIGHT,
  POLLING_RATES,
  DEFAULT_SETTINGS,
  applySettings,
  sendRaw,
  parseHexBytes,
  type Settings,
  type ButtonSlot,
  BUTTON_CHOICES,
  BUTTON_SLOT_COUNT,
  SLOT_KEY,
  keySlot,
  INIT_CONFIG,
  EDITABLE_SLOTS,
  DEFAULT_BUTTONS,
  applyButtonMap,
  hasLeftClick,
  request,
  READ_SETTINGS,
  READ_BUTTONS,
  parseSettings,
  parseButtonMap,
  READ_INFO,
  READ_SERIAL,
  READ_BATTERY,
  parseInfo,
  parseSerial,
  parseBattery,
  factoryReset,
} from "./helios";
import { usageFromCode, modsFromEvent, keyLabel } from "./keys";
import { LOOP_MODES, writeMacros, isMacroList, isWedgingFrame } from "./macros";
import { initMacroUI } from "./macro-ui";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const output = $<HTMLPreElement>("#output");
const replies = $<HTMLPreElement>("#replies");
const connectBtn = $<HTMLButtonElement>("#connect");
const effectSelect = $<HTMLSelectElement>("#effect");
const activeStage = $<HTMLSelectElement>("#activeStage");
const polling = $<HTMLSelectElement>("#polling");
const scrollRev = $<HTMLInputElement>("#scrollRev");
const applyBtn = $<HTMLButtonElement>("#applySettings");
const exportBtn = $<HTMLButtonElement>("#exportBtn");
const importFile = $<HTMLInputElement>("#importFile");
const readBtn = $<HTMLButtonElement>("#readSettings");
const buttonRows = $<HTMLDivElement>("#buttonRows");
const applyButtonsBtn = $<HTMLButtonElement>("#applyButtons");
const resetButtonsBtn = $<HTMLButtonElement>("#resetButtons");
const batteryEl = $<HTMLElement>("#battery");
const deviceInfoEl = $<HTMLElement>("#deviceInfo");
const refreshBatteryBtn = $<HTMLButtonElement>("#refreshBattery");
const factoryResetBtn = $<HTMLButtonElement>("#factoryReset");
const raw = $<HTMLInputElement>("#raw");
const sendBtn = $<HTMLButtonElement>("#send");
const fieldsets = [...document.querySelectorAll<HTMLFieldSetElement>("fieldset")];
const dpiInputs = [...document.querySelectorAll<HTMLInputElement>(".dpi")];

let device: HIDDevice | null = null;
/** The mouse's own settings block from the last read — its unknown bytes are kept on write. */
let lastSettingsReply: Uint8Array | null = null;

// ---- Look & feel: theme, connection pill, effect tiles, stage + battery visuals ----

const root = document.documentElement;
const themeBtn = $<HTMLButtonElement>("#themeToggle");
try {
  const saved = localStorage.getItem("helios-theme");
  if (saved === "light" || saved === "dark") root.dataset.theme = saved;
} catch {
  /* storage unavailable — follow the system theme */
}
themeBtn.addEventListener("click", () => {
  const isLight = root.dataset.theme
    ? root.dataset.theme === "light"
    : matchMedia("(prefers-color-scheme: light)").matches;
  root.dataset.theme = isLight ? "dark" : "light";
  try {
    localStorage.setItem("helios-theme", root.dataset.theme);
  } catch {
    /* ignore */
  }
});

const connStatus = $<HTMLSpanElement>("#connStatus");
function setStatus(state: "off" | "on" | "busy" | "err", text: string) {
  connStatus.dataset.state = state;
  connStatus.querySelector("b")!.textContent = text;
  document.body.classList.toggle("connected", state === "on");
  connectBtn.lastChild!.textContent = state === "on" ? " Reconnect" : " Connect mouse";
}

// Effect tiles drive the (visually hidden) #effect select, so all logic stays on the select.
const EFFECT_SWATCHES = [
  "linear-gradient(90deg,#ff3b3b,#ffd23b,#3ad36a,#2fe0e0,#3b7bff,#c64bff,#ff3b3b)",
  "linear-gradient(90deg,#ff2bd6,#22d3ee,#ff2bd6)",
  "repeating-linear-gradient(90deg,#f8fafc 0 7px,#3b7bff 7px 14px)",
  "radial-gradient(circle at 25% 50%,#ffd23b 0 22%,transparent 24%),linear-gradient(90deg,#1e1b4b,#3730a3)",
  "linear-gradient(90deg,#0b1220 0 25%,#22d3ee 50%,#0b1220 75%)",
  "radial-gradient(circle at 50% 50%,#e879f9,#7c3aed 45%,#1e1b4b 80%)",
  "repeating-linear-gradient(45deg,#2a2f3d 0 6px,#1d212c 6px 12px)",
];
const effectTiles = $<HTMLDivElement>("#effectTiles");
const tiles = LIGHT_EFFECTS.map((name, id) => {
  const t = document.createElement("button");
  t.type = "button";
  t.className = "tile";
  t.setAttribute("aria-pressed", "false");
  const sw = document.createElement("span");
  sw.className = "swatch";
  sw.style.background = EFFECT_SWATCHES[id] ?? "var(--border)";
  sw.style.backgroundSize = "200% 100%";
  t.append(sw, name);
  t.addEventListener("click", () => {
    effectSelect.value = String(id);
    effectSelect.dispatchEvent(new Event("change"));
  });
  effectTiles.append(t);
  return t;
});
function syncEffectTiles() {
  tiles.forEach((t, i) => t.setAttribute("aria-pressed", String(String(i) === effectSelect.value)));
}

const stageCards = [...document.querySelectorAll<HTMLLabelElement>(".stage")];
function syncStages() {
  stageCards.forEach((c, i) => c.classList.toggle("active", i + 1 === Number(activeStage.value)));
}

// Populate dropdowns from the protocol data.
LIGHT_EFFECTS.forEach((name, id) => effectSelect.append(new Option(name, String(id))));

// The mouse doesn't report its current effect in any reply we've decoded, so
// the page shows the last effect *this browser* set, and nothing if it never
// set one — rather than pretending the mouse is on Wave.
const EFFECT_KEY = "helios-effect";
const effectNote = document.createElement("p");
effectNote.className = "muted small";
effectTiles.after(effectNote);
function rememberEffect(id: number | null) {
  try {
    if (id === null) localStorage.removeItem(EFFECT_KEY);
    else localStorage.setItem(EFFECT_KEY, String(id));
  } catch {
    /* storage unavailable */
  }
}
function showEffect(id: number | null, note: string) {
  effectSelect.value = id === null ? "" : String(id);
  syncEffectTiles();
  effectNote.textContent = note;
}
{
  let saved: number | null = null;
  try {
    const v = Number(localStorage.getItem(EFFECT_KEY) ?? NaN);
    if (Number.isInteger(v) && v >= 0 && v < LIGHT_EFFECTS.length) saved = v;
  } catch {
    /* ignore */
  }
  showEffect(
    saved,
    saved === null
      ? "The mouse can't report its current effect. Pick one to set it."
      : "Highlighted: the last effect set from this page (the mouse can't report it).",
  );
}
for (let s = 1; s <= 6; s++) activeStage.append(new Option(`Stage ${s}`, String(s)));
POLLING_RATES.forEach((r) => polling.append(new Option(`${r.hz} Hz`, String(r.code))));

writeSettings(DEFAULT_SETTINGS);

const clampDpi = (n: number) => Math.min(10000, Math.max(100, Math.round((n || 0) / 100) * 100));

function writeSettings(s: Settings) {
  dpiInputs.forEach((el, i) => (el.value = String(s.dpi[i] ?? 0)));
  activeStage.value = String(s.activeStage);
  polling.value = String(s.pollingCode);
  scrollRev.checked = s.scrollReversed;
  syncStages();
}
activeStage.addEventListener("change", syncStages);

function readSettings(): Settings {
  return {
    dpi: dpiInputs.map((el) => clampDpi(Number(el.value))),
    activeStage: Number(activeStage.value),
    pollingCode: Number(polling.value),
    scrollReversed: scrollRev.checked,
  };
}

const hexOf = (d: DataView) =>
  [...new Uint8Array(d.buffer, d.byteOffset, d.byteLength)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join(" ");

// ---- Button remapping UI ----

// Full 11-slot key matrix; the UI edits the six physical buttons (slots 0–5)
// and passes the rest through unchanged.
const copySlots = (s: ButtonSlot[]) => s.map((x) => [...x] as ButtonSlot);
let buttons: ButtonSlot[] = copySlots(DEFAULT_BUTTONS);
const KEY_OPTION = "key";
const OTHER_OPTION = "other"; // something we can't edit (unknown slot bytes)
const MACRO_PREFIX = "macro:";
const SLOT_MACRO = 0x70; // [0x70, macroIndex, repeat, loopMode]

const slotSelects: HTMLSelectElement[] = [];
const slotKeycaps: HTMLInputElement[] = [];
const slotMacroGroups: HTMLOptGroupElement[] = [];
const slotBindOpts: { box: HTMLSpanElement; mode: HTMLSelectElement; repeat: HTMLInputElement }[] = [];

const choiceIndex = (s: ButtonSlot) =>
  BUTTON_CHOICES.findIndex((c) => c.slot.every((v, i) => v === s[i]));

function slotLabel(s: ButtonSlot): string {
  const i = choiceIndex(s);
  if (i >= 0) return BUTTON_CHOICES[i].label;
  if (s[0] === SLOT_KEY) return s[2] ? keyLabel(s[2], s[1]) : "(no key)";
  if (s[0] === SLOT_MACRO) {
    const m = macroUI.getMacros()[s[1]];
    const mode = LOOP_MODES.find((l) => l.mode === s[3])?.label ?? `mode ${s[3]}`;
    return `macro "${m?.name ?? "#" + (s[1] + 1)}" (${mode}${s[3] === 0 ? ` ×${s[2]}` : ""})`;
  }
  return "raw " + s.map((b) => b.toString(16).padStart(2, "0")).join(" ");
}

const macroUI = initMacroUI({
  status: (msg) => (output.textContent = msg),
  onListChange: () => renderButtons(),
  // A deleted macro shifts the ones after it down by one; fix button binds to match.
  onDelete: (gone) => {
    buttons = buttons.map((s, i) => {
      if (s[0] !== SLOT_MACRO) return s;
      if (s[1] === gone) return [...DEFAULT_BUTTONS[i]] as ButtonSlot;
      return s[1] > gone ? ([s[0], s[1] - 1, s[2], s[3]] as ButtonSlot) : s;
    });
  },
});

EDITABLE_SLOTS.forEach((name, i) => {
  const row = document.createElement("div");
  row.className = "row btnrow";
  const label = document.createElement("label");
  const num = document.createElement("span");
  num.className = "num";
  num.textContent = String(i + 1);
  label.append(num, name);
  const sel = document.createElement("select");
  sel.id = `slot${i}`;
  label.htmlFor = sel.id;
  const groups = new Map<string, HTMLOptGroupElement>();
  BUTTON_CHOICES.forEach((c, idx) => {
    let g = groups.get(c.group);
    if (!g) {
      g = document.createElement("optgroup");
      g.label = c.group;
      groups.set(c.group, g);
      sel.append(g);
    }
    g.append(new Option(c.label, String(idx)));
  });
  const macroGroup = document.createElement("optgroup");
  macroGroup.label = "Macros";
  sel.append(macroGroup);
  sel.append(new Option("Keyboard key…", KEY_OPTION));
  const other = new Option("Other (keep as is)", OTHER_OPTION);
  other.hidden = true;
  sel.append(other);

  const cap = document.createElement("input");
  cap.className = "keycap";
  cap.readOnly = true;
  cap.placeholder = "press a key";

  // Macro playback options, shown when the button plays a macro.
  const box = document.createElement("span");
  box.className = "bindopts";
  const mode = document.createElement("select");
  LOOP_MODES.forEach((l) => mode.append(new Option(l.label, String(l.mode))));
  const repeat = document.createElement("input");
  repeat.type = "number";
  repeat.min = "1";
  repeat.max = "255";
  repeat.title = "Times to play";
  box.append(mode, " ", repeat);
  const updateBind = () => {
    const s = buttons[i];
    if (s[0] !== SLOT_MACRO) return;
    buttons[i] = [SLOT_MACRO, s[1], Math.max(1, Math.min(255, Number(repeat.value) || 1)), Number(mode.value)];
    renderButtons();
  };
  mode.addEventListener("change", updateBind);
  repeat.addEventListener("change", updateBind);

  sel.addEventListener("change", () => {
    if (sel.value === KEY_OPTION) {
      // Keep an existing key binding; otherwise wait for a key press.
      if (buttons[i][0] !== SLOT_KEY) buttons[i] = keySlot(0, 0);
      renderButtons();
      cap.focus();
    } else if (sel.value.startsWith(MACRO_PREFIX)) {
      const idx = Number(sel.value.slice(MACRO_PREFIX.length));
      const prev = buttons[i];
      // Default: repeat while held (the mode Orbit verified); a quick press plays it once.
      buttons[i] = prev[0] === SLOT_MACRO ? [SLOT_MACRO, idx, prev[2], prev[3]] : [SLOT_MACRO, idx, 1, 0x02];
      renderButtons();
    } else if (sel.value !== OTHER_OPTION) {
      buttons[i] = [...BUTTON_CHOICES[Number(sel.value)].slot] as ButtonSlot;
      renderButtons();
    }
  });
  cap.addEventListener("keydown", (e) => {
    e.preventDefault();
    const usage = usageFromCode(e.code);
    if (usage === undefined) return; // lone modifier or unsupported key
    buttons[i] = keySlot(usage, modsFromEvent(e));
    renderButtons();
  });

  row.append(label, sel, cap, box);
  buttonRows.append(row);
  slotSelects.push(sel);
  slotKeycaps.push(cap);
  slotMacroGroups.push(macroGroup);
  slotBindOpts.push({ box, mode, repeat });
});

function renderButtons() {
  const macros = macroUI.getMacros();
  slotSelects.forEach((sel, i) => {
    const s = buttons[i];
    slotMacroGroups[i].replaceChildren(
      ...macros.map((m, idx) => new Option(m.name || `Macro ${idx + 1}`, MACRO_PREFIX + idx)),
    );
    slotMacroGroups[i].hidden = !macros.length;
    const isKey = s[0] === SLOT_KEY;
    const isMacro = s[0] === SLOT_MACRO && s[1] < macros.length;
    const idx = choiceIndex(s);
    const otherOpt = sel.querySelector<HTMLOptionElement>(`option[value="${OTHER_OPTION}"]`)!;
    otherOpt.hidden = isKey || isMacro || idx >= 0;
    otherOpt.text = `Other: ${slotLabel(s)}`;
    sel.value = isKey ? KEY_OPTION : isMacro ? MACRO_PREFIX + s[1] : idx >= 0 ? String(idx) : OTHER_OPTION;
    slotKeycaps[i].hidden = !isKey;
    slotKeycaps[i].value = isKey && s[2] ? keyLabel(s[2], s[1]) : "";
    const b = slotBindOpts[i];
    b.box.hidden = !isMacro;
    if (isMacro) {
      b.mode.value = String(s[3]);
      b.repeat.value = String(s[2] || 1);
      b.repeat.hidden = s[3] !== 0x00; // count only matters for "Play N times"
    }
  });
}
renderButtons();

function isButtonTable(x: unknown): x is ButtonSlot[] {
  return (
    Array.isArray(x) &&
    x.length === BUTTON_SLOT_COUNT &&
    x.every((s) => Array.isArray(s) && s.length === 4 && s.every((n) => Number.isInteger(n) && n >= 0 && n <= 255))
  );
}

/** Handshake, then read settings and button map and fill the form where valid. */
async function readFromMouse(d: HIDDevice): Promise<string> {
  const notes: string[] = [];
  if (!(await request(d, INIT_CONFIG))) notes.push("no handshake reply");
  const s = await request(d, READ_SETTINGS);
  const parsedS = s && parseSettings(s);
  if (parsedS) lastSettingsReply = s;
  if (parsedS) {
    writeSettings(parsedS);
    notes.push("settings read from mouse");
  } else {
    notes.push(s ? "settings reply not recognised (see raw reply)" : "no settings reply");
  }
  const b = await request(d, READ_BUTTONS);
  const parsedB = b && parseButtonMap(b);
  if (parsedB) {
    buttons = parsedB;
    renderButtons();
    notes.push("buttons read from mouse");
  } else {
    notes.push(b ? "button reply not recognised (see raw reply)" : "no button reply");
  }
  return notes.join("; ");
}

async function readBattery(d: HIDDevice) {
  const r = await request(d, READ_BATTERY);
  const b = r && parseBattery(r);
  batteryEl.textContent = b ? `${b.percent}%${b.usbPower ? " · charging" : ""}` : "not available";
  const bar = $<HTMLDivElement>("#batteryBar");
  bar.style.width = b ? `${b.percent}%` : "0";
  bar.classList.toggle("low", !!b && b.percent <= 20);
}

/** Firmware build, serial and battery. Read-only; failures just show "not available". */
async function readDeviceInfo(d: HIDDevice) {
  const i = await request(d, READ_INFO);
  const info = i && parseInfo(i);
  const s = await request(d, READ_SERIAL);
  const ser = s && parseSerial(s);
  const parts: string[] = [];
  if (info) parts.push(`Firmware built ${info.firmwareBuild || "?"} (SDK ${info.sdkBuild || "?"}), maker ${info.manufacturer || "?"}`);
  if (ser?.sensor) parts.push(`sensor ${ser.sensor}, model ${ser.modelCode}`);
  if (ser?.manufactured) parts.push(`made ${ser.manufactured.toLocaleDateString()}`);
  else if (ser?.raw) parts.push(`serial ${ser.raw}`);
  deviceInfoEl.textContent = parts.length ? parts.join(" · ") : "Device info not available.";
  await readBattery(d);
}

// Run a device action only when connected, with shared error reporting.
function withDevice(fn: (d: HIDDevice) => Promise<void>) {
  if (!device) return;
  fn(device).catch((err) => (output.textContent = `Error: ${(err as Error).message}`));
}

connectBtn.addEventListener("click", async () => {
  if (!("hid" in navigator)) {
    output.textContent = "WebHID not supported. Use desktop Chrome, Edge, or Brave.";
    return;
  }
  try {
    setStatus("busy", "Connecting…");
    device = await requestHelios();
    if (!device) {
      output.textContent = "No device selected.";
      setStatus("off", "Not connected");
      return;
    }
    // The full interface dump goes to Developer tools; the status bar stays short.
    replies.textContent = describeDevice(device);
    const ok = !!findConfigCollection(device);
    fieldsets.forEach((f) => (f.disabled = !ok));
    if (ok) {
      device.addEventListener("inputreport", (e) => {
        replies.textContent = `id=${e.reportId}  ${hexOf(e.data)}`;
      });
      const name = device.productName || "Helios";
      output.textContent = `Connected to ${name}. Reading settings…`;
      output.textContent = `Connected to ${name}. Read-back: ${await readFromMouse(device)}`;
      await readDeviceInfo(device);
      // Raw lighting + settings reads, for decoding where the effect is stored.
      const light = await request(device, READ_LIGHT);
      const perf = await request(device, READ_SETTINGS);
      replies.textContent =
        `On connect — light 0x13: ${light ? hexBytes(light) : "no reply"}\n` +
        `settings 0x0e: ${perf ? hexBytes(perf) : "no reply"}`;
      syncEffectTiles();
      setStatus("on", `Connected · ${device.vendorId === 0xa8a5 ? "2.4 GHz dongle" : "USB cable"}`);
    } else {
      output.textContent =
        "⚠ No 64-byte command channel on this interface. Reconnect and pick another entry (see Developer tools).";
      setStatus("err", "Wrong interface");
    }
  } catch (err) {
    output.textContent = `Error: ${(err as Error).message}`;
    setStatus("err", "Connection failed");
  }
});

// Unplugging the mouse: lock the page again instead of failing on the next click.
navigator.hid?.addEventListener("disconnect", (e) => {
  if (e.device !== device) return;
  device = null;
  fieldsets.forEach((f) => (f.disabled = true));
  setStatus("off", "Disconnected");
  output.textContent = "Mouse disconnected. Plug it back in and press Connect mouse.";
});

const hexBytes = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");

// One effect change at a time: each one is several stop-and-wait requests.
let effectQueue: Promise<void> = Promise.resolve();
effectSelect.addEventListener("change", () => {
  syncEffectTiles();
  const id = Number(effectSelect.value);
  effectQueue = effectQueue.then(async () => {
    const d = device;
    if (!d) return;
    try {
      output.textContent = `Setting effect: ${LIGHT_EFFECTS[id]}…`;
      const r = await setLightEffectPersistent(d, id);
      // Later "Apply to mouse" writes must not put the old effect back.
      if (r.saved && r.settings) lastSettingsReply = r.settings;
      rememberEffect(id);
      effectNote.textContent = "Highlighted: the last effect set from this page (the mouse can't report it).";
      replies.textContent =
        `Effect ${id} (${LIGHT_EFFECTS[id]}) — settings bytes changed: ` +
        `${r.changed.length ? r.changed.join(", ") : "none"}\n` +
        `settings: ${r.settings ? hexBytes(r.settings) : "no reply"}\n` +
        `light 0x13: ${r.light ? hexBytes(r.light) : "no reply"}`;
      output.textContent = r.saved
        ? `Effect set to ${LIGHT_EFFECTS[id]} and saved to the mouse. Unplug and replug to check it sticks.`
        : `Effect set to ${LIGHT_EFFECTS[id]}, but the mouse didn't return its settings, so it may not survive a replug.`;
    } catch (err) {
      output.textContent = `Error: ${(err as Error).message}`;
    }
  });
});

applyBtn.addEventListener("click", () =>
  withDevice(async (d) => {
    const s = readSettings();
    writeSettings(s); // reflect clamped DPI values back into the inputs
    await applySettings(d, s, lastSettingsReply);
    const hz = POLLING_RATES.find((r) => r.code === s.pollingCode)?.hz;
    output.textContent =
      `Applied — DPI ${s.dpi.join("/")}, active stage ${s.activeStage}, ` +
      `${hz} Hz, scroll ${s.scrollReversed ? "reversed" : "normal"}`;
  }),
);

readBtn.addEventListener("click", () =>
  withDevice(async (d) => {
    output.textContent = `Read-back: ${await readFromMouse(d)}`;
  }),
);

/** Problems that must block a button write, or null if the layout is safe to send. */
function buttonProblem(): string | null {
  const physical = buttons.slice(0, EDITABLE_SLOTS.length);
  const unset = physical.findIndex((s) => s[0] === SLOT_KEY && !s[2]);
  if (unset >= 0) return `Press a key for "${EDITABLE_SLOTS[unset]}" first.`;
  if (!hasLeftClick(buttons)) return "Refused: at least one button must stay as Left click.";
  const macros = macroUI.getMacros();
  for (const [i, s] of physical.entries()) {
    if (s[0] !== SLOT_MACRO) continue;
    if (!macros[s[1]]) return `"${EDITABLE_SLOTS[i]}" points at a macro that no longer exists.`;
    if (!macros[s[1]].events.length) return `Macro "${macros[s[1]].name}" on "${EDITABLE_SLOTS[i]}" has no steps.`;
  }
  return null;
}

const usesMacros = () => buttons.slice(0, EDITABLE_SLOTS.length).some((s) => s[0] === SLOT_MACRO);

/** Write buttons; also (re)write the macro region first when needed, so binds
 * never point at stale macro data. */
async function saveButtons(d: HIDDevice, forceMacros: boolean): Promise<string> {
  const problem = buttonProblem();
  if (problem) return problem;
  let macroNote = "";
  if (forceMacros || (usesMacros() && macroUI.isDirty())) {
    macroNote = `Macros: ${await writeMacros(d, macroUI.getMacros())} `;
    macroUI.markSaved();
  }
  await applyButtonMap(d, buttons);
  return (
    macroNote +
    "Applied buttons — " + EDITABLE_SLOTS.map((name, i) => `${name}: ${slotLabel(buttons[i])}`).join(", ")
  );
}

applyButtonsBtn.addEventListener("click", () =>
  withDevice(async (d) => {
    output.textContent = await saveButtons(d, false);
  }),
);

$<HTMLButtonElement>("#macroSave").addEventListener("click", () =>
  withDevice(async (d) => {
    output.textContent = "Writing macros…";
    output.textContent = await saveButtons(d, true);
  }),
);

refreshBatteryBtn.addEventListener("click", () => withDevice(readBattery));

factoryResetBtn.addEventListener("click", () =>
  withDevice(async (d) => {
    const ok = confirm(
      "Restore factory defaults on the mouse?\n\n" +
        "DPI 800/1600/2400/3200/6400/10000 (stage 1), 1000 Hz, normal scroll, Wave lighting, " +
        "and every button back to its default. Your current settings will be lost.",
    );
    if (!ok) return;
    await factoryReset(d);
    rememberEffect(0);
    showEffect(0, "Highlighted: the last effect set from this page (the mouse can't report it).");
    output.textContent = `Factory reset sent. Read-back: ${await readFromMouse(d)}`;
  }),
);

resetButtonsBtn.addEventListener("click", () => {
  buttons = copySlots(DEFAULT_BUTTONS);
  renderButtons();
  output.textContent = 'Defaults restored in the form. Click "Apply buttons" to send them.';
});

exportBtn.addEventListener("click", () => {
  const profile = {
    settings: readSettings(),
    effect: effectSelect.value === "" ? undefined : Number(effectSelect.value),
    buttons,
    macros: macroUI.getMacros(),
  };
  const blob = new Blob([JSON.stringify(profile, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "helios-profile.json";
  a.click();
  URL.revokeObjectURL(a.href);
});

importFile.addEventListener("change", async () => {
  const file = importFile.files?.[0];
  if (!file) return;
  try {
    const profile = JSON.parse(await file.text());
    if (profile.settings) writeSettings(profile.settings);
    if (typeof profile.effect === "number" && profile.effect >= 0 && profile.effect < LIGHT_EFFECTS.length) {
      showEffect(profile.effect, "From the imported profile — pick it again to send it to the mouse.");
    }
    if (isMacroList(profile.macros)) macroUI.setMacros(profile.macros);
    if (isButtonTable(profile.buttons)) {
      buttons = copySlots(profile.buttons);
      renderButtons();
    }
    output.textContent =
      'Profile loaded. Click "Apply to mouse" and "Save macros to mouse" (which also writes the buttons), and re-pick the effect to send it.';
  } catch (err) {
    output.textContent = `Import error: ${(err as Error).message}`;
  } finally {
    importFile.value = ""; // allow re-importing the same file
  }
});

sendBtn.addEventListener("click", () =>
  withDevice(async (d) => {
    const bytes = parseHexBytes(raw.value);
    if (isWedgingFrame(bytes)) {
      output.textContent =
        "Refused: GetMacro (0x0c) at a non-zero address leaves the mouse unresponsive until it's replugged.";
      return;
    }
    await sendRaw(d, bytes);
    output.textContent = `Sent ${bytes.length} bytes.`;
  }),
);
