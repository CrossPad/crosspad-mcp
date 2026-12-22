# The simulator side

## The control port

`crosspad-pc` listens on `127.0.0.1:19840` (`CROSSPAD_REMOTE_PORT`) and speaks
newline-delimited JSON, one request and one reply a line;
`src/remote/RemoteControl.cpp` is the list of record. What the scripts use:

| verb | fields | returns |
|---|---|---|
| `ping` | — | `{ok}` |
| `screenshot` | `region` (`full`/`lcd`) | `{ok, data}` base64 PNG, plus `lcd_origin`, `lcd_size`, `scale` |
| `app_list` | — | `{apps, running}` |
| `app_start` | `name` | `{ok}` |
| `kit_list` / `kit_load` / `kit_status` | — / `kit` / — | the card's kits, load one, whether it is loading |

No window coordinates: the window's size and layout vary (device window, its
zoom on small or HiDPI screens, `--lcd`, `--fullscreen`, `--hires`). Open apps
with `app_start`, go back with `power_click`, and place a click in LCD space.

## The scripts

### `sim_tour.py --binary <CrossPad> --out <dir> [--only APP …] [--card DIR] [--kit NAME] [-- flags]`

Saves `00_home.png` and `<App>.png` for every app of `app_list`. Every screen
is a fresh headless instance (scratch profile, free port, sound and MIDI off),
so it needs no display, disturbs no running CrossPad and always shoots the
binary named. A frame is saved once two grabs in a row agree. About 20 screens
take two or three minutes. `--only home Mixer` re-shoots a few; `--card` gives
the apps a card (copied), `--kit` loads a kit first, to prove a text change in
the kit's name. Flags after `--` go to the simulator.

### `compare_shots.py <before-dir> <after-dir> [--out DIR] [--threshold PCT]`

Per-screen changed-pixel percentage and bounding box, plus a `before | after`
composite per screen (magenta divider). `--threshold` makes it exit non-zero
when any screen moved more than that, for a gate.

## Reading the diff

- **Whole-screen bbox, 5–15 %** on a text-heavy screen: lines shifted. Normal
  for a line-height change. Confirm on the composite that nothing is clipped at
  the top or bottom of a fixed-height row.
- **Whole-screen bbox, 30 %+**: usually not a layout change at all — check you
  are not comparing two different screens.
- **Small bbox, low percentage**: a single widget. Look at it.
- **0.0 %**: identical. Rows sized in px and labels centred vertically often
  absorb a font metric change completely.

Screens with live content — a console tail, a test report with measured values,
a level meter — differ every run regardless. List them once as excluded rather
than chasing them.
