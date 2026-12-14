/**
 * Macro editor: the macro list, step editor, recorder, text/preset builders, and
 * local persistence. Writing to the mouse lives in main.ts (it also has to write
 * the button bindings).
 */

import {
  type Macro,
  type MacroEvent,
  MACRO_SLOTS,
  MACRO_PRESETS,
  MOUSE_NAMES,
  encodeMacroSet,
  isMacroList,
  macroActionBudget,
  textToEvents,
} from "./macros";
import { keyName, macroUsageFromCode } from "./keys";

const STORAGE_KEY = "helios-macros";
const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;

export interface MacroUI {
  getMacros(): Macro[];
  setMacros(m: Macro[]): void;
  /** True if the list changed since it was last written to the mouse. */
  isDirty(): boolean;
  markSaved(): void;
}

export function initMacroUI(opts: {
  onListChange(): void; // names/count changed → rebuild button dropdowns
  onDelete(index: number): void; // macro removed → fix button binds
  status(msg: string): void;
}): MacroUI {
  const list = $<HTMLSelectElement>("#macroList");
  const addBtn = $<HTMLButtonElement>("#macroAdd");
  const delBtn = $<HTMLButtonElement>("#macroDelete");
  const preset = $<HTMLSelectElement>("#macroPreset");
  const editor = $<HTMLDivElement>("#macroEditor");
  const nameInput = $<HTMLInputElement>("#macroName");
  const recordBtn = $<HTMLButtonElement>("#macroRecord");
  const recorder = $<HTMLInputElement>("#macroRecorder");
  const clearBtn = $<HTMLButtonElement>("#macroClear");
  const textInput = $<HTMLInputElement>("#macroText");
  const addTextBtn = $<HTMLButtonElement>("#macroAddText");
  const delayInput = $<HTMLInputElement>("#macroDelay");
  const steps = $<HTMLOListElement>("#macroSteps");
  const usage = $<HTMLElement>("#macroUsage");

  let macros: Macro[] = load();
  let selected = macros.length ? 0 : -1;
  let dirty = false;
  let recording = false;
  let lastEventAt = 0;
  const held = new Set<string>();

  MACRO_PRESETS.forEach((p, i) => preset.append(new Option(p.name, String(i))));

  function load(): Macro[] {
    try {
      const m = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
      return isMacroList(m) ? m : [];
    } catch {
      return [];
    }
  }

  function changed(listChanged = false) {
    dirty = true;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(macros));
    } catch {
      /* storage unavailable — the list still lives in the page and in exports */
    }
    render();
    if (listChanged) opts.onListChange();
  }

  const defaultDelay = () => Math.max(0, Math.min(65535, Number(delayInput.value) || 0));
  const current = () => (selected >= 0 ? macros[selected] : undefined);

  function stepLabel(e: MacroEvent): string {
    const what = e.kind === "mouse" ? `${MOUSE_NAMES[e.code] ?? e.code} mouse button` : keyName(e.code);
    return `${e.down ? "Press" : "Release"} ${what}`;
  }

  function render() {
    // List
    list.replaceChildren(...macros.map((m, i) => new Option(`${i + 1}. ${m.name || "(unnamed)"} — ${m.events.length} steps`, String(i))));
    list.value = String(selected);
    delBtn.disabled = selected < 0;
    addBtn.disabled = macros.length >= MACRO_SLOTS;
    preset.disabled = macros.length >= MACRO_SLOTS;

    // Editor
    const m = current();
    editor.hidden = !m;
    if (m) {
      if (document.activeElement !== nameInput) nameInput.value = m.name;
      steps.replaceChildren(
        ...m.events.map((e, i) => {
          const li = document.createElement("li");
          const delay = document.createElement("input");
          delay.type = "number";
          delay.min = "0";
          delay.max = "65535";
          delay.value = String(e.delay);
          delay.title = "Delay before this step (ms)";
          delay.addEventListener("change", () => {
            e.delay = Math.max(0, Math.min(65535, Math.round(Number(delay.value) || 0)));
            changed();
          });
          const del = document.createElement("button");
          del.textContent = "✕";
          del.title = "Remove step";
          del.addEventListener("click", () => {
            m.events.splice(i, 1);
            changed(true);
          });
          li.append(`${stepLabel(e)} after `, delay, " ms ", del);
          return li;
        }),
      );
      // A press with no matching release would leave a key stuck down on playback.
      const balance = new Map<string, number>();
      for (const e of m.events) {
        const k = e.kind + e.code;
        balance.set(k, (balance.get(k) ?? 0) + (e.down ? 1 : -1));
      }
      const stuck = [...balance.values()].some((v) => v !== 0);
      recorder.placeholder = recording ? "Recording… type or click here" : "Press Record, then type / click here";
      usage.textContent = stuck ? "⚠ A key or button is pressed but never released in this macro. " : "";
    } else {
      usage.textContent = "";
    }

    // Memory usage across all macros
    const used = macros.reduce((n, mm) => n + mm.events.length, 0);
    const { overflow } = encodeMacroSet(macros);
    usage.textContent +=
      `${macros.length}/${MACRO_SLOTS} macros, ${used}/${macroActionBudget(macros.length)} steps of macro memory used.` +
      (overflow.length ? " ⚠ Too many steps — some macros won't fit." : "") +
      (dirty ? " Not saved to the mouse yet." : "");
  }

  function add(m: Macro) {
    if (macros.length >= MACRO_SLOTS) return;
    macros.push(m);
    selected = macros.length - 1;
    changed(true);
  }

  list.addEventListener("change", () => {
    selected = Number(list.value);
    stopRecording();
    render();
  });
  addBtn.addEventListener("click", () => add({ name: `Macro ${macros.length + 1}`, events: [] }));
  preset.addEventListener("change", () => {
    const p = MACRO_PRESETS[Number(preset.value)];
    preset.value = "";
    if (p) add(structuredClone(p));
  });
  delBtn.addEventListener("click", () => {
    if (selected < 0 || !confirm(`Delete macro "${macros[selected].name}"?`)) return;
    const gone = selected;
    macros.splice(gone, 1);
    selected = Math.min(gone, macros.length - 1);
    stopRecording();
    opts.onDelete(gone);
    changed(true);
  });
  nameInput.addEventListener("input", () => {
    const m = current();
    if (!m) return;
    m.name = nameInput.value;
    changed(true);
  });
  clearBtn.addEventListener("click", () => {
    const m = current();
    if (!m) return;
    m.events = [];
    changed(true);
  });
  addTextBtn.addEventListener("click", () => {
    const m = current();
    if (!m || !textInput.value) return;
    const { events, skipped } = textToEvents(textInput.value, defaultDelay());
    m.events.push(...events);
    textInput.value = "";
    if (skipped.length) opts.status(`Skipped characters that can't be typed: ${[...new Set(skipped)].join(" ")}`);
    changed(true);
  });

  // ---- Recorder: real key/mouse timing captured in the recorder box ----
  function stopRecording() {
    if (!recording) return;
    recording = false;
    held.clear();
    recordBtn.textContent = "● Record";
    recorder.classList.remove("recording");
    render();
  }

  function record(e: MacroEvent) {
    const m = current();
    if (!m) return;
    const now = performance.now();
    e.delay = m.events.length && lastEventAt ? Math.min(65535, Math.round(now - lastEventAt)) : defaultDelay();
    lastEventAt = now;
    m.events.push(e);
    changed(true);
  }

  recordBtn.addEventListener("click", () => {
    if (recording) return stopRecording();
    recording = true;
    lastEventAt = 0;
    recordBtn.textContent = "■ Stop";
    recorder.classList.add("recording");
    recorder.focus();
    render();
  });
  recorder.addEventListener("keydown", (e) => {
    if (!recording) return;
    e.preventDefault();
    if (e.repeat || held.has(e.code)) return;
    const code = macroUsageFromCode(e.code);
    if (code === undefined) return;
    held.add(e.code);
    record({ kind: "key", code, down: true, delay: 0 });
  });
  recorder.addEventListener("keyup", (e) => {
    if (!recording) return;
    e.preventDefault();
    if (!held.delete(e.code)) return;
    const code = macroUsageFromCode(e.code);
    if (code !== undefined) record({ kind: "key", code, down: false, delay: 0 });
  });
  const mouseCode = (b: number) => [1, 4, 2, 8, 16][b] ?? 0; // DOM button → Helios mask
  recorder.addEventListener("mousedown", (e) => {
    if (!recording || !mouseCode(e.button)) return;
    e.preventDefault();
    recorder.focus();
    record({ kind: "mouse", code: mouseCode(e.button), down: true, delay: 0 });
  });
  recorder.addEventListener("mouseup", (e) => {
    if (!recording || !mouseCode(e.button)) return;
    e.preventDefault();
    record({ kind: "mouse", code: mouseCode(e.button), down: false, delay: 0 });
  });
  recorder.addEventListener("contextmenu", (e) => recording && e.preventDefault());
  recorder.addEventListener("blur", stopRecording);

  render();

  return {
    getMacros: () => macros,
    setMacros(m) {
      macros = structuredClone(m);
      selected = macros.length ? 0 : -1;
      stopRecording();
      changed(true);
    },
    isDirty: () => dirty,
    markSaved() {
      dirty = false;
      render();
    },
  };
}
