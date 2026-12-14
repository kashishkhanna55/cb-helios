# cb-helios

An open-source, browser-based configurator for the **Cosmic Byte Helios** tri-mode
wireless gaming mouse — built with WebHID. A custom alternative to the official Orbit
app, with deeper RGB/effect control, an advanced macro engine, and profile
import/export.

> ⚠️ Early WIP. Not affiliated with Cosmic Byte. For hardware you own.

## Features

- **RGB effect** — pick any of the 7 firmware presets. (The firmware has no custom
  colour/brightness — [proven](docs/protocol.md), not a limitation of this app.)
- **DPI** — six fully editable stage values (100–10,000), plus the active stage.
- **Polling rate** — 125 / 250 / 500 / 1000 Hz (over the 2.4 GHz dongle; wired is fixed at 1000 Hz).
- **Scroll direction** — normal / reversed.
- **Profiles** — export the current config to JSON and import it back.
- **Developer tools** — a raw 64-byte packet sender + reply viewer for further
  reverse-engineering.
- **Button remapping (experimental)** — set each of the 6 buttons (incl. the DPI
  button) to a mouse button, DPI cycle/+/−, a keyboard key/combo (e.g. Ctrl+C), a
  media key, a macro, or disabled. One button must stay as left click.
- **Read from mouse** — loads current settings and buttons on connect.
- **Media keys** on any button — play/pause, volume, mute, tracks, brightness, browser
  and app keys.
- **Device panel** — battery level and charging, firmware build, sensor, manufacture date.
- **Factory reset** — restores DPI, polling, scroll, lighting and all buttons (asks first).

- **Macros (experimental)** — up to 32 macros stored on the mouse: record keys and
  mouse clicks with real timing, type text, or start from presets; edit step delays;
  assign to any button with repeat-while-held, play N times, or toggle modes.

**Not decoded:** lift-off distance, debounce. See
[`docs/protocol.md`](docs/protocol.md).

See [`docs/research.md`](docs/research.md) for background and
[`docs/protocol.md`](docs/protocol.md) for the byte-level protocol map.

## Requirements

- A Cosmic Byte Helios mouse (wired or 2.4GHz dongle)
- A WebHID-capable desktop browser: **Chrome, Edge, Brave, Opera, or Vivaldi**
  (Firefox and Safari are not supported)

## Development

```bash
npm install
npm run dev
```

Then open the local URL in a supported browser and click **Connect**.

## License

[MIT](LICENSE) © Rahul Gotrekiya
