# Cosmic Byte Helios — Protocol Map (reverse-engineering)

**Status: in progress.** Confirmed findings + open questions, updated as we decode.
Companion to [`research.md`](research.md). Everything here was observed on the real
device via WebHID introspection and by sniffing `HIDDevice.sendReport` in Orbit's tab.

---

## Device identity (confirmed)

- **VID `0xa8a4`, PID `0x2255`**
- HID product name: `USB MOUSE` (kernel `HID_NAME`: `YJX-CHIP USB MOUSE` — YJX-CHIP is
  the controller/OEM)
- Tested over **wired USB**. Enumerates as **3 HID interfaces**.

## Config command channel ✅

- Target interface: `usagePage 0xff01`, `usage 0x0010`.
- **Send:** output report, `reportId 0`, 64-byte payload — `device.sendReport(0, data)`.
- **Receive:** input report, `reportId 0`, 64-byte payload — via `device.oninputreport`.
- App tip: filter `requestDevice` to `{ vendorId: 0xa8a4, usagePage: 0xff01 }`.

---

## Packet framing

- Every packet is 64 bytes on `reportId 0`. **Byte 0 = `0x55`** (magic/start), always.
- **Byte 1 = command id.** Pattern: **even = read/status, odd = write.** Each write is
  preceded by its matching read.
  | read | write | purpose |
  |---|---|---|
  | `0x0e` | `0x0f` | mouse settings (DPI table, active stage, polling, scroll dir) |
  | `0x08` | `0x09` | button / key mapping |
  | — | `0x21` | RGB lighting effect |
- **Bytes 2–4 = a fixed per-command header** (`0f`→`ae 0a 2f`, `09`→`a5 22 2c`,
  `08`→`01 0b 2c`, `0e`→`01 0b 30`). Constant for a command regardless of payload.
- **No payload checksum on these writes** (but see macros and reply checksums below). Proven: changing payload bytes (button slot `20 02`→`20 08`,
  scroll `00`→`01`, stage/polling indices) never changed byte 2. **We can build packets
  by editing payload bytes directly — no checksum to recompute.**

---

## Decoded: mouse settings — write `0x0f` (read `0x0e`)

```
55 0f ae 0a 2f 01 01 01 00 01 [PR] 06 [AS] <6× DPI LE16> 00…00 [SD] ff 01 0a ff ff 00…
```
| offset | field | notes |
|---|---|---|
| 0–9 | `55 0f ae 0a 2f 01 01 01 00 01` | fixed header |
| **10** | **[PR] polling rate** | 1–4 → likely 125/250/500/1000 Hz *(confirm)* |
| 11 | `0x06` | DPI stage count (6) |
| **12** | **[AS] active DPI stage** | 1–6 *(confirm — see note)* |
| **13–24** | **6 × DPI, little-endian uint16** | default `800,1600,2400,3200,6400,10000` |
| **48** | **[SD] scroll direction** | `0` = normal, `1` = reversed |
| 49–53 | `ff 01 0a ff ff` | fixed trailer |

> **Disambiguation TODO:** bytes 10 (seen 1–4) and 12 (seen 1–6) are two indices.
> Byte 12's 1–6 range = the 6 DPI stages → active stage. Byte 10's 1–4 range fits the
> 4 polling options. Confirm by changing ONLY one control at a time in Orbit.

## Decoded: RGB effect — write `0x21`

```
55 21 00 00 03 00…00 [FX] 00…
```
| offset | field | notes |
|---|---|---|
| 1 | `0x21` | command = set lighting |
| 4 | `0x03` | constant — likely a fixed brightness/speed Orbit doesn't expose |
| **10** | **[FX] effect id** | `0`=wave, `1`=neon, `2`=touring flash, `3`=yoyo ball, `4`=unidirectional flashing, `5`=circular breathing, `6`=off |

Orbit sends **no color and no brightness** — only the effect id.

**Probe result (2026-08-16): the firmware ignores everything but the effect id.**
Sweeping byte 4 (`00`/`01`/`08`/`ff`) and injecting RGB triples at bytes 5–7 and
11–13 produced **no visible change** — only changing byte 10 changed anything.
Conclusion: **custom color and brightness are NOT supported** by this hardware; the
`0x21` command selects one of the fixed animated presets and nothing more. Do not
ship color/brightness UI for RGB. (Open sub-question: whether effect ids 7–9 expose
any *bonus* presets beyond Orbit's 0–6.)

**Persistence (2026-12-08):** on hardware, an effect set with `0x21` alone was lost after
a replug. The app now follows each `0x21` with: read `0x0e` → write the same block back
with `0x0f` → re-send `0x21` (`setLightEffectPersistent`). The write-back only repeats what
the mouse reported, so it is harmless if the effect isn't stored there. The Developer tools
pane logs which settings bytes changed after the switch plus the raw `0x13` GetLightMode
reply. Orbit's default settings block has `00` (Wave) at byte 50, the likely spot.
*Confirm on hardware.*

## Decoded: button / key mapping — write `0x09` (read `0x08`)

> **Corrected 2026-11-25** from Orbit's own driver (`HeliosDriver.js` v4.6.1, which
> says it was verified on hardware). The earlier reading of `0x21` as "keyboard key"
> was wrong.

```
55 09 a5 22 2c 00 00 00 <11× 4-byte slots starting at offset 8>   (byte 4 = 0x2c = 44-byte payload)
```
Slots 0–5 are the six physical buttons: **Left, Right, Middle, Back, Forward, DPI**.
Slots 6+ hold firmware functions and must be written back unchanged.

| slot bytes | meaning |
|---|---|
| `20 <mask> 00 00` | mouse button: `01` L, `02` R, `04` M, `08` Back, `10` Forward |
| `21 55 00 00` | DPI cycle |
| `21 38 01 00` / `21 38 FF 00` | DPI + / DPI − |
| `10 <mod> <key> 00` | keyboard key — standard HID usage id; mod bitmap `01` Ctrl `02` Shift `04` Alt `08` Win |
| `30 <lo> <hi> 00` | media/consumer key, 16-bit usage (e.g. `30 E9 00` = Volume +) — **implemented** |
| `70 <macro> <repeat> <mode>` | play stored macro; mode `02` hold-to-loop, `03` until other key, `04` until same key, `00` repeat N |
| `00 00 00 00` | disabled |
| `FF FF FF ..` | (in reads) "factory default for this slot" |

Factory table (Orbit's "Restore" frame):
```
20 01 00 00 | 20 02 00 00 | 20 04 00 00 | 20 08 00 00 | 20 10 00 00 | 21 55 00 00
21 38 01 00 | 21 38 ff 00 | 21 aa 00 00 | 00 00 00 00 | 00 00 00 00
```
**Implemented** in `buildButtonMap`: the app edits slots 0–5 (mouse buttons, DPI
functions, keyboard keys, disabled) and preserves slots 6–10.

## Framing, handshake and replies (from Orbit's driver)

```
[0] 55 host→device / AA device→host   [1] CMD   [2] b2   [3] b3 (checksum on replies)
[4] LEN payload bytes   [5-6] ADDR (LE)   [7] PROFILE   [8..63] DATA
```
- **Handshake:** the first frame after `open()` must be InitConfig `55 ED 01 00`; only
  then does the mouse answer reads with `AA <cmd> …`.
- **Checksum:** byte 3 of a *reply* = low byte of the sum of bytes 4..63. The device
  does not check it on most requests (the constant `0x0B` works), **except macro
  writes** — see below.
- Stop-and-wait: one command at a time, ~60 ms gap.
- Read-back is **implemented**: on connect the app sends InitConfig, then GetPerformance
  (`55 0e 01 0b 30`) and GetUseKeyMatrix (`55 08 01 0b 2c`).

## Other commands Orbit uses

**Implemented:** GetInfo, GetSerial and GetBattery (read on connect; `parseInfo`,
`parseSerial`, `parseBattery`), factory reset (`factoryReset`) and media keys in the
button map. Not used: the BT/chip/pair-id reads, GetProfile, GetLightMode.


| cmd | name | notes |
|---|---|---|
| `03` | GetInfo | ASCII "YJX.co.mouse" @8, firmware build date @26 (19 B), SDK build @45 (19 B) |
| `04` | GetVersion | model name, UTF-16LE from byte 10 |
| `52` | GetSerial | len @8, ASCII @9: `<yyyymmddhhmmss>-<model>-<sensor>` |
| `30` | GetBattery | send with len `2E`, addr `0101`, profile `01`; percent @8, byte 9 = `01` on USB/charging |
| `E4` / `E7` / `E8` / `E9` | BT MAC / chip id / mouse & dongle pair ids | info only |
| `25` | GetProfile | active profile @8 (meaning TBC) |
| `13` | GetLightMode | raw, undecoded |
| `0D` + `10` | SetMacro + commit | see Macros |

**Factory reset** has no dedicated command: Orbit writes the default light mode
(`55 21 00 00 03 00 00 00 00 00 00`), default performance block and the factory key
matrix above.

**Polling rate:** Orbit says wired USB is firmware-locked to 1000 Hz; the rate only
changes over the 2.4 GHz dongle. Bluetooth (VID `0x2717` / PID `0x32B0`) has no config
channel at all.

**Performance trailer:** like Orbit, the app now does a read-modify-write of the `0x0f`
block: bytes it doesn't understand (9, 25–47, 49–54) are copied from the mouse's own
`0x0e` reply. It falls back to the fixed `ff 01 0a ff ff` only if no read succeeded.

## Macros — write `0x0D` chunks, then commit `0x10` (implemented, `src/macros.ts`)

The app writes the whole image, waits for a reply to every chunk (stops before the
commit if one is missing), commits, then reads the pointer table back to verify it.
The raw-packet tool refuses GetMacro at a non-zero address.


- A 4096-byte flash region holds up to **32 macros**: bytes 0–63 = pointer table
  (32 × LE16 start address, `0000` = empty), byte 66 = `0x80` marker, action data from
  byte 68.
- Each action = 4 bytes `[delayLo, delayHi, flags, code]`; flags: bits 0–5 type
  (`2` keyboard, `3` mouse button), `0x40` = press (clear = release), `0x80` = last action.
  Orbit also appends `00 00 00 00` after each macro, because playback ran on into the
  next macro without it.
- Write the whole image in 56-byte chunks: `55 0D 00 <b3> <len> <addrLo> <addrHi> 00 <data>`,
  where **b3 = (sum(data) + len + addrLo + addrHi) & 0xFF** (this checksum *is* checked).
- Then commit with `55 10 A5 22 00 00 00 05`.
- Bind a button with slot `70 <index> <repeat> <mode>`.
- ⚠ **Never read GetMacro (`0x0C`) at a non-zero address** — Orbit found it gets no
  reply and leaves the mouse unresponsive until replugged. Only the pointer table
  (address 0) can be read back.

---

## Open questions (next targets)

- ~~Confirm byte 10 = polling, byte 12 = active DPI stage~~ — confirmed by Orbit's
  driver (byte 12 is 1-indexed).
- **Custom RGB (the big one):** does the firmware honor color + brightness bytes the
  `0x21` packet doesn't currently use? Orbit exposes neither. Probe by sending `0x21`
  with candidate color/brightness bytes and watching the LEDs. Also test whether byte 4
  (`0x03`) is a brightness/speed level we can vary. If the firmware only supports the 7
  fixed presets, custom color can't be faked in software.
- **Lift-off distance / debounce** commands (not yet captured).
- Meaning of the `ff 01 0a ff ff` trailer and the fixed per-command header bytes.

## Method (safety first)

1. Sniff Orbit via `HIDDevice.sendReport` wrapper (safe — Orbit does the writing).
2. Change ONE setting at a time; diff packets.
3. For features Orbit lacks (custom color/brightness), probe **from our app** with
   careful single writes and observe. RGB writes are low-risk; never guess firmware
   commands.

## Findings log

- **2026-08-16** — WebHID connect working on NixOS (udev `GROUP="users"` rule; `uaccess`
  from `99-local.rules` too late). Config channel = `0xff01`, 64B in/out at `reportId 0`.
- **2026-08-16** — Sniffed Orbit; decoded **DPI table** (6× LE16), **scroll direction**
  (byte 48), **RGB effect** (cmd `0x21`, byte 10 = effect 0–6), **button map** (cmd
  `0x09`, 4-byte entries; `0x20` mouse / `0x21` key). **Confirmed no payload checksum** —
  byte 2 is a fixed per-command header. Opcode pattern: even=read, odd=write.
  Orbit exposes no RGB color/brightness → candidate for our custom features.
