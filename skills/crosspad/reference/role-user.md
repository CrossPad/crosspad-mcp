# Role: MCP / firmware user

You build and drive CrossPad firmware (mostly the desktop CrossPad, the PC
simulator) and manage apps. You are not editing the crosspad-mcp server itself.

## Typical loop (desktop CrossPad)

```
crosspad_check  platform=pc      # stale exe? new sources? submodule drift?
crosspad_build  platform=pc      # mode: incremental | clean | reconfigure
crosspad_run    isolated=true    # pid, port, instance; pass that port to the tools below
... interact ...
crosspad_kill   port=<port>
```

## Ways to run it

| Want | `crosspad_run` with |
|---|---|
| The person's own CrossPad: their settings, their sound | nothing |
| A test beside it, disturbing nothing | `isolated=true` (own port and profile, silent, no MIDI, no serial port); `instance=<name>` keeps that profile for next time |
| No window on the desktop | `headless=true` |
| The panel alone, or full screen (16:9) | `view=lcd` / `view=fullscreen`, with `hires=true` for the screen's own pixels, `resolution=WxH` for fullscreen |
| The connected CrossPad, live, on the computer | `follow=true` (needs firmware v1.1.1 or newer) |
| Another build | `binary=installed`, `binary=build`, or `binary=<name>` for `bin/CrossPad-<name>` (a firmware kit, a copy kept from before a change) |
| A power reading | `fake_battery=ac\|57\|57+` |

With no checkout the tools find an installed CrossPad (macOS
`/Applications/CrossPad.app`, Windows `%LOCALAPPDATA%\Programs\CrossPad`, Linux
`/usr/bin/CrossPad`); `CROSSPAD_BIN` names any other.

## Driving it

| Want | Tool |
|------|------|
| See the screen | `crosspad_screenshot` (`region=lcd` for the panel alone; `return_inline` to look at it) |
| What is on the screen, and where | `crosspad_ui target=sim action=tree` (boxes in LCD pixels, what `click` takes) |
| Drive by the encoder, as on the board | `crosspad_ui target=sim`: `focus ref=e<i>`, `press`, `rotate` (+ = clockwise), `back`, `start_app`, `stop_app` |
| Pads, knob, power button, pointer | `crosspad_input` (pad_press/release, encoder_rotate, encoder_press `hold_ms`, power_click, power_hold, click, drag, key) |
| Send MIDI | `crosspad_midi target=sim type=note_on\|note_off` |
| State | `crosspad_snapshot target=sim`, `crosspad_stats` (`view=top_bar`) |
| Settings | `crosspad_settings_get` / `crosspad_settings_set` |

## An app without a board, from zero

**A runtime app in Python** (no compiler, installs into a running CrossPad;
crosspad-pc `docs/runtime-apps.md` has the widgets, the canvas and the
messages). Needs Python 3 and a CrossPad build or install.

```
crosspad_run  isolated=true                                    # note port and instance
crosspad_apps platform=runtime action=new app_name=my-pads path=<crosspad-pc>/my-pads
  ... edit <crosspad-pc>/my-pads/main.py ...
crosspad_apps platform=runtime action=install path=<crosspad-pc>/my-pads instance=<instance>
crosspad_ui   target=sim port=<port> action=start_app name="My Pads"
crosspad_input port=<port> action=pad_press pad=2
crosspad_screenshot port=<port> region=lcd
```

Install again after an edit (the running app keeps the old files until it is
opened anew). Without `instance` it goes into the person's CrossPad. The
folder must be in a CrossPad repo or a path named in
`CROSSPAD_MCP_ALLOWED_PATHS`. An installed app is a program with your rights.
`action=list` shows each app and its last output lines (give the `port`),
`action=remove app_name=my-pads` takes it out.

**A compiled app** (C++ against crosspad-core, crosspad-gui and LVGL; the same
source runs on the board):

```bash
cd <crosspad-pc>
python3 scripts/app_manager.py new my-app --name "My App"   # src/apps/crosspad-my-app, from the template
cmake -B build -G Ninja && cmake --build build              # CMake picks the new app up
```

then `crosspad_run isolated=true` and `crosspad_ui target=sim action=start_app`.
`crosspad_workflow recipe=new_app` does the same for the firmware
(platform-idf).

Before calling an app done: everything a finger can do has to work with the
encoder or the pads too (crosspad-pc `scripts/encoder_walk.py --apps <Name>`,
see the `before-after` skill).

## Flashing hardware

```
crosspad_build platform=idf            # build ESP-IDF firmware
crosspad_flash target=esp              # transport: uart or ota
crosspad_log   target=idf              # read serial logs
crosspad_devices                       # list the boards
```

## Managing apps (crosspad-apps registry)

`crosspad_apps` with `platform=idf|pc|arduino`: `action=list`, `install`
(`app_name`, `ref`, `force`), `remove`, `update` (`app_name` or `update_all`),
`sync`. Use it instead of manual `git submodule` operations. Never run
`git submodule update|sync|init` in a git worktree whose submodules are
themselves worktrees: it breaks the main checkout (`crosspad_doctor` says so).

## If something breaks

See `reference/faq.md` (repo not detected, sim won't start, build deps, …).
