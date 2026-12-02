# crosspad-mcp — reference

What the server offers and how to configure it. New here: the [README](../README.md);
installing: the [install guide](../skills/crosspad/reference/install.md); history: the [CHANGELOG](../CHANGELOG.md).

**54 tools in 8 toolsets · resources · 6 prompts · 4 skills · stdio and HTTP** —
[Tools](#tools) · [Results](#results) · [Confirmation](#confirmation) · [Shared bench](#shared-bench) ·
[Resources and prompts](#resources-and-prompts) · [Configuration](#configuration) · [Updating](#updating) ·
[Transport](#transport) · [crosspad-trace](#crosspad-trace) · [Development](#development)

## Tools

Generated from the server's own tool list (`npm run docs:tools`; a test fails
when it differs). Each tool's parameters, what it asks first and one valid call
are in the [tool reference](TOOLS.md). **Needs**: `PC` the crosspad-pc repo and toolchain, `PC sim`
a running simulator, `ESP HW` a board on USB, `STM HW` an ST-Link and the
STM32, `|` either (by argument), `—` only the repos. **Tier**: `read` changes
nothing; `stimulus` drives a board, the simulator or a build; `mutate-host`
changes files or repos on this machine; `danger` rewrites firmware or
microcontroller memory and is [confirmed](#confirmation) first; `by action`
depends on the arguments (a bootloader request through `crosspad_cdc` is
`danger`, a status read `read`). `crosspad_confirm` is listed as `stimulus`, but
it runs the `danger` action its token was issued for: the token is the
confirmation, and the client's permission prompt for it is where a person approves.

Every tool is listed from the first request. Fewer, for a client with a tool
cap: `--toolsets device,code` or `CROSSPAD_TOOLSETS` (`all` is every set;
`core` is always kept); `--read-only` hides every tool whose default call is not a read. A call to a tool
left out is a protocol error.

<!-- tools:begin -->
### `core`
| Tool | Needs | Tier | What it does |
|---|---|---|---|
| [`crosspad_devices`](TOOLS.md#crosspad_devices) | ESP HW | read | List the CrossPad boards connected over USB, via the crosspad-hil daemon, with each board's id, USB mode, port roles and kind. |
| [`crosspad_doctor`](TOOLS.md#crosspad_doctor) | — | by action | Environment doctor: check the CrossPad toolchain, bench and crosspad-hil daemon, and return each check as {name, ok, detail, fix}. |
| [`crosspad_snapshot`](TOOLS.md#crosspad_snapshot) | ESP HW \| PC sim | read | One-call state snapshot of the board or the simulator (~300 tokens): apps, ui, kit, leds, pads, memory (mem), BLE (ble) and console counters. |
| [`crosspad_guide`](TOOLS.md#crosspad_guide) | — | read | Name a task in a sentence (verify a firmware change, flash the STM32, make an app, ...) and get the tools or recipes to use, the ones to avoid and why, and what is not possible. |
| [`crosspad_build`](TOOLS.md#crosspad_build) | PC \| ESP \| STM HW | by action | Build CrossPad firmware or the simulator for one platform ('pc', 'idf' or 'stm'), streaming progress and returning parsed errors and warnings. |
| [`crosspad_flash`](TOOLS.md#crosspad_flash) | ESP HW \| STM HW | danger | Flash firmware to a CrossPad board (ESP over OTA or UART, STM32 over SWD or DFU) after a preflight and a confirmation. |
| [`crosspad_workflow`](TOOLS.md#crosspad_workflow) | ESP HW | by action | Run a whole procedure as one task, each step passing only on a measured fact and the first failure stopping it. |
| [`crosspad_repo_status`](TOOLS.md#crosspad_repo_status) | — | read | Git status across all detected CrossPad repos in one call, returning each repo's branch, HEAD, dirty files and submodule sync state. |
| [`crosspad_task`](TOOLS.md#crosspad_task) | — | by action | Poll, wait on, cancel or list long-running crosspad tasks (build, flash, hil_run, capture, stimulus, submodule_update). |
| [`crosspad_confirm`](TOOLS.md#crosspad_confirm) | — | stimulus | Run the action a crosspad_* tool answered with outcome="confirmation_required" (a flash, an SWD write, a bootloader request), given its token and summary copied from that result. |
| [`crosspad_bench_claim`](TOOLS.md#crosspad_bench_claim) | ESP HW \| STM HW | mutate-host | Claim the shared CrossPad bench before any hardware call; the reply says whether the lease is granted or your place in the queue. |
| [`crosspad_bench_release`](TOOLS.md#crosspad_bench_release) | ESP HW \| STM HW | mutate-host | Give the shared CrossPad bench back after crosspad_bench_claim, recording the firmware you left on it (firmware_left). |
| [`crosspad_bench_status`](TOOLS.md#crosspad_bench_status) | — | read | Who holds the shared CrossPad bench, until when, who is queued, what firmware the last holder left on it, and the recent history (releases, expiries, forced overrides). |

### `device`
| Tool | Needs | Tier | What it does |
|---|---|---|---|
| [`crosspad_cdc`](TOOLS.md#crosspad_cdc) | ESP HW | by action | Send typed CDC control verbs (main/hil_control.cpp) to a CrossPad through the crosspad-hil daemon and return the parsed replies. |
| [`crosspad_console`](TOOLS.md#crosspad_console) | ESP HW | by action | Read the STM32-bridge console of a CrossPad (boot log, panics, PerfMon) through the crosspad-hil daemon. |
| [`crosspad_ui`](TOOLS.md#crosspad_ui) | ESP HW | stimulus | Drive the CrossPad's on-screen UI by snapshot refs and, by default, return a fresh snapshot after each action. |
| [`crosspad_midi`](TOOLS.md#crosspad_midi) | PC sim \| ESP HW | stimulus | Send MIDI to a CrossPad board (target='device', through the crosspad-hil daemon) or to the running PC simulator (target='sim', over its TCP remote control). |
| [`crosspad_usb_mode`](TOOLS.md#crosspad_usb_mode) | ESP HW | by action | Read or switch the CrossPad's USB profile through the crosspad-hil daemon. |
| [`crosspad_audio_route`](TOOLS.md#crosspad_audio_route) | ESP HW | by action | Read or set the runtime audio routing of a CrossPad (the ES8388 codecs' ADC inputs, DAC outputs, volumes and mutes) over USB MIDI SysEx. |
| [`crosspad_diagnose_crash`](TOOLS.md#crosspad_diagnose_crash) | ESP HW | read | Diagnose a CrossPad panic in one call: reset reason, panic registers, decoded backtrace, heap after the restart and the console lines around it. |

### `hil`
| Tool | Needs | Tier | What it does |
|---|---|---|---|
| [`crosspad_hil_run`](TOOLS.md#crosspad_hil_run) | ESP HW | by action | Run a hardware-in-the-loop (HIL) test scenario on a real CrossPad board; these are the firmware test suite (there are no firmware unit tests). |
| [`crosspad_hil_triage`](TOOLS.md#crosspad_hil_triage) | — | read | Advisory second opinion on a finished HIL report: classifies the cause as firmware_regression, bench_environment, known_baseline or inconclusive. |
| [`crosspad_capture`](TOOLS.md#crosspad_capture) | ESP HW | stimulus | Record the audio a CrossPad plays, through its own UAC2 endpoint (one cable, no external interface). |
| [`crosspad_analyze`](TOOLS.md#crosspad_analyze) | — | read | Analyze a recorded WAV offline (no hardware) with the check you pick, and return what it measured. |
| [`crosspad_stimulus`](TOOLS.md#crosspad_stimulus) | ESP HW | stimulus | Play the CrossPad's pads from the host: a rate across a pad set, or a pattern with real timings ({t_ms, pad, vel, gate_ms}) to play something. |
| [`crosspad_ble`](TOOLS.md#crosspad_ble) | ESP HW | stimulus | Talk to the CrossPad's BLE MIDI from this machine's Bluetooth radio: scan, connect, send notes, listen to what the board sends and measure round-trip latency. |

### `sim`
| Tool | Needs | Tier | What it does |
|---|---|---|---|
| [`crosspad_run`](TOOLS.md#crosspad_run) | PC | stimulus | Launch the built PC simulator (crosspad-pc) in the background. |
| [`crosspad_kill`](TOOLS.md#crosspad_kill) | PC sim | stimulus | Stop one PC simulator: the process listening on the control port (`port`, default 19840 / CROSSPAD_REMOTE_PORT) or the exact `pid`. |
| [`crosspad_check`](TOOLS.md#crosspad_check) | PC | read | Check whether the PC simulator build is current: detects a stale exe, new sources missing from the build system and dirty submodules. |
| [`crosspad_screenshot`](TOOLS.md#crosspad_screenshot) | PC sim | read | Screenshot of the running PC simulator as a PNG, of the whole window or the 320x240 LCD, saved to disk or returned inline as an image block. |
| [`crosspad_input`](TOOLS.md#crosspad_input) | PC sim | stimulus | Send one input event to the running PC simulator (crosspad_run first): pad_press / pad_release, encoder_rotate / encoder_press / encoder_release, click, drag, key. |
| [`crosspad_stats`](TOOLS.md#crosspad_stats) | PC sim | read | Read runtime state from the running PC simulator: pad state, capabilities, heap, apps and active pad logic (view='stats', default), or the top bar (view='top_bar'). |
| [`crosspad_settings_get`](TOOLS.md#crosspad_settings_get) | PC sim | read | Read settings from the running PC simulator (all, or one category). |
| [`crosspad_settings_set`](TOOLS.md#crosspad_settings_set) | PC sim | mutate-host | Write one setting on the running PC simulator by key and return the key and the value it now holds. |
| [`crosspad_test_run`](TOOLS.md#crosspad_test_run) | PC | stimulus | Build and run the Catch2 test suite of crosspad-pc: configures cmake with BUILD_TESTING=ON, parses the output into passed/failed counts and errors, supports filter and list_only. |
| [`crosspad_log`](TOOLS.md#crosspad_log) | PC \| ESP HW | by action | Capture a log from the PC simulator (target='pc') or from a connected ESP32-S3's serial output (target='idf'), and return the captured lines. |

### `code`
| Tool | Needs | Tier | What it does |
|---|---|---|---|
| [`crosspad_docs_search`](TOOLS.md#crosspad_docs_search) | — | read | Search the CrossPad prose (crosspad-docs, the BSP guides, the bundled skill pages) and return the matching sections rather than whole pages. |
| [`crosspad_architecture`](TOOLS.md#crosspad_architecture) | — | read | Explore the crosspad-core abstraction layer: list its interfaces, find their implementations across all repos, or list the Capability flags per platform. |
| [`crosspad_symbol`](TOOLS.md#crosspad_symbol) | — | read | Compiler-backed symbol intelligence via clangd: references, implementations, hover, call hierarchy, definition and a file's symbol outline. |
| [`crosspad_search_symbols`](TOOLS.md#crosspad_search_symbols) | — | read | Search symbol DEFINITIONS (classes, functions, macros, enums, typedefs) across the CrossPad repos via git grep. |
| [`crosspad_list_interfaces`](TOOLS.md#crosspad_list_interfaces) | — | read | List the crosspad-core interfaces (I*-prefixed classes in crosspad-core/include/crosspad/). |
| [`crosspad_interface_implementations`](TOOLS.md#crosspad_interface_implementations) | — | read | Find the classes implementing a crosspad-core interface across the CrossPad repos: className, file path, platform. |
| [`crosspad_capabilities`](TOOLS.md#crosspad_capabilities) | — | read | List the platform capability flags (Capability enum) and which capabilities each platform sets. |
| [`crosspad_list_apps_source`](TOOLS.md#crosspad_list_apps_source) | — | read | List the apps registered in source with the REGISTER_APP() macro, found by scanning the repos. |

### `git`
| Tool | Needs | Tier | What it does |
|---|---|---|---|
| [`crosspad_repo_diff`](TOOLS.md#crosspad_repo_diff) | — | read | Show submodule drift in a parent repo (crosspad-pc or platform-idf): commits ahead/behind the pinned one, changed files, uncommitted work. |
| [`crosspad_submodule_update`](TOOLS.md#crosspad_submodule_update) | — | mutate-host | Update a submodule in a parent repo to the latest commit on a tracking branch (git fetch + checkout origin/&lt;branch&gt; + stage). |
| [`crosspad_commit`](TOOLS.md#crosspad_commit) | — | mutate-host | Commit staged changes in one CrossPad repo; repo aliases idf/pc/arduino/core/gui work. |

### `apps`
| Tool | Needs | Tier | What it does |
|---|---|---|---|
| [`crosspad_apps`](TOOLS.md#crosspad_apps) | — | by action | Manage CrossPad apps from the crosspad-apps registry (git submodules under components/). |
| [`crosspad_apps_list`](TOOLS.md#crosspad_apps_list) | — | read | List apps from the crosspad-apps registry with their installation status across all detected platform repos. |
| [`crosspad_apps_install`](TOOLS.md#crosspad_apps_install) | — | mutate-host | Install an app from the crosspad-apps registry as a git submodule. |
| [`crosspad_apps_remove`](TOOLS.md#crosspad_apps_remove) | — | mutate-host | Remove an installed app submodule from a platform repo and return the app manager's output, with a reminder to fullclean before the next build. |
| [`crosspad_apps_update`](TOOLS.md#crosspad_apps_update) | — | mutate-host | Update one installed app, or all installed apps, on a platform and return the app manager's output. |
| [`crosspad_apps_sync`](TOOLS.md#crosspad_apps_sync) | — | mutate-host | Sync a platform's apps.json manifest with the existing submodules (rebuilds the manifest from disk state). |

### `trace`
| Tool | Needs | Tier | What it does |
|---|---|---|---|
| [`crosspad_trace`](TOOLS.md#crosspad_trace) | STM HW | by action | Real-time SWD trace of STM32G0B1 firmware variables over ST-Link: non-halting RAM polling of variables resolved from the Debug ELF (like ST-Studio/CubeMonitor). |
<!-- tools:end -->

## Results

Every tool answers `{ "success": boolean, ...data, "error"?: string }` (structured content and a JSON text block; a failure also sets `isError`); its annotations mirror the tier.
A field the advertised output schema lacks is dropped from the structured content, not refused by the client (the JSON text keeps it; stderr names it once).

- **`next`**: at most two suggested calls (a flash after a firmware build, the
  smoke scenario after an ESP flash, `crosspad_usb_mode` for a board in the
  audio profile, `crosspad_task action=wait` for a flash still running). Never
  run by the server; an error or a confirmation carries none.
- **`notice`**: once per run, on the first successful result, when a newer
  version is out ([Updating](#updating)); the agent should tell you.
- **`docs`**: the tool's reference link. An error or a confirmation carries it as
  a `docs` field (in the JSON text too); an ordinary result only in
  `_meta["crosspad.app/docs"]` (as does each tool in `tools/list`), so it costs no tokens.
- **Long operations** return a task for `crosspad_task` (wait, status, cancel,
  list) and send progress notifications when the request asks for them.
- **Files** (screenshots, captures, logs, traces) are paths on the server's
  machine; `crosspad_screenshot return_inline=true` returns the image. A path
  passed in must lie in a CrossPad repo, the server's work directories or
  `CROSSPAD_MCP_ALLOWED_PATHS` (`PATH_NOT_ALLOWED` otherwise).

## Confirmation

A `danger` call (the flash tool, a bootloader or DFU request, a raw `OTA_BEGIN` or `OTA_DELTA`
line, an SWD write or call, a HIL run with `params.flash`, a `crosspad_workflow` `verify_change` run, a `new_app` with `visibility` `private` or `public`) does nothing until a person approves it.
Raw `crosspad_cdc` lines and HIL scenarios otherwise run as sent, firmware update
verbs (`STM_FW_UPDATE`, `FW_SWITCH`) and firmware-switching scenarios included.

1. **A form**, where the client shows one. Its first line, at most 100
   characters, says what is approved and where (file and board, with `⚠` when
   the flash preflight found a problem); details follow. It defaults to no.
2. **A one-time token** otherwise: the result is
   `outcome: "confirmation_required"` with `confirm_token` and a summary, which
   the agent passes to `crosspad_confirm`; that tool's permission prompt in the
   client is where the person approves. A token works once, within 120 s, for
   exactly those arguments (and, for a flash, that image's SHA-256, checked
   again before writing). Never put `crosspad_confirm` on an auto-approve list.

A decline is `CANCELLED_BY_USER`; the agent must not retry it. A decline
faster than a person can read (`CROSSPAD_MCP_ELICIT_MIN_MS`, 500 ms) is not an
answer: the token is offered instead. `CROSSPAD_MCP_CONFIRM=form` takes every
decline as final, `=token` never shows a form. Over HTTP a 2026-07-28 client
gets the form, a 2025 one the token. What each client did: the [install guide](../skills/crosspad/reference/install.md).

A policy file, `~/.config/crosspad-mcp/policy.json` or
`CROSSPAD_MCP_POLICY_FILE`: `{"mode": "strict"|"lab"|"readonly", "rules":
[{"tool": "…", "when": {…}, "confirm": true|false}]}`. A `confirm: true` rule
adds a confirmation to matching calls of `crosspad_flash`, `crosspad_cdc`,
`crosspad_trace`, `crosspad_hil_run`, `crosspad_console`, `crosspad_ui`,
`crosspad_midi`, `crosspad_usb_mode`, `crosspad_audio_route`, `crosspad_apps`
and `crosspad_task`; every other tool ignores it, and start-up prints a warning
for such a rule. In `lab` mode a `confirm: false` rule lets a matching `danger`
call through. `CROSSPAD_MCP_POLICY` and `--read-only` only make the mode
stricter (lab < strict < readonly).

## Shared bench

Several sessions can share one board: crosspad-hil 1.6.0+ keeps a lease per
board (one holder, a queue, the firmware left on it, expiry unless renewed).

| Tool | Purpose |
|---|---|
| `crosspad_bench_claim` | Take the board (`granted`) or join the queue (`position`, holder, until when). Claiming again renews; `force` takes it from a holder that is gone, logged |
| `crosspad_bench_release` | Give it back with `firmware_left`; the head of the queue has 10 minutes to claim |
| `crosspad_bench_status` | Holder, queue, firmware left on the board, recent history |

After a claim every board call carries the holder's name and renews the lease;
another session's is refused with `BENCH_BUSY`, naming the holder and their
ETA. An unclaimed board is not gated. `CROSSPAD_BENCH_MODE=warn` logs refusals instead, `off` checks nothing.

## Workflow recipes

`crosspad_workflow` runs a procedure the server executes itself, as a task: each
step passes only on a measured fact and the first failure stops it. The result
lists `steps` (`step`, `ok`, `evidence`, `ms`), `failed_step` and `next`;
`recipe=list` shows every recipe's steps and parameters, `dry_run=true` the plan
and the preflight. A parameter a recipe does not know is refused.

| Recipe | Steps and gates |
|---|---|
| `verify_change` | claim the bench; build (exit 0, ELF readable); the flash preflight and OTA; the trial boot (running slot `confirmed` and `APP_SHA` equal to the sha256 of the built `CrossPad.elf`); each scenario (exit 0; exit 2 is a setup problem, not a verdict); release the bench, always, with `firmware_left`. Danger tier: one confirmation at call time |
| `new_app` | `idf.py app-new`; the registered name is at most 31 characters; fullclean + build. Mutate-host; with `visibility` `private` or `public` it also creates the GitHub repository and pushes the template there, so it is danger tier and asks first (owner, repo, visibility) |
| `install_app` | the apps install; `apps.json` lists it; fullclean + build. Mutate-host |

`crosspad_guide {task}` answers "which tool for this" from a table of use / avoid / not-possible entries.

## Resources and prompts

Resources: `crosspad://workspace` (detected repos, branches, dirty counts, whether the simulator runs), `crosspad://devices` and
`crosspad://device/{id}/state|console/log` (boards, a snapshot, the last console log), `crosspad://cdc`, `…/sysex`, `…/hil/catalog` (the board's
command catalogs and scenarios), `crosspad://apps/…` (registry, installed, registered), `crosspad://events`, `…/settings/schema`, `…/features`,
`…/idf/status`, `crosspad://symbols/{repo}/{symbol}`, `crosspad://trace`, and `skill://…` (the skill pages; `skill://index` lists them). A repo that
is not on disk has none.

| Prompt | What it walks through |
|---|---|
| `flash-and-smoke` | Build (optional), flash over OTA, prove the board came back with a complete boot |
| `jam` | Start the Sampler, load a kit, play a pattern, record it back, check the hits are audible |
| `diagnose` | A panic on the console turned into source lines, memory state and a likely cause |
| `audio-capture` | Switch to the USB-audio profile, route, record, switch back |
| `kit-churn-live` | The kit-swap soak that plays during every swap, read honestly |
| `pr-ready` | Test, review the working tree and submodule pins, commit |

## Configuration

| Flag | Effect |
|---|---|
| `--toolsets a,b` | List only these toolsets (plus `core`); `all` is every set |
| `--read-only` | Hide every tool whose default call is not a `read`; four that are (`crosspad_console`, `crosspad_task`, `crosspad_doctor`, `crosspad_log`) stay and refuse their non-read actions |
| `--http <port>` | Serve HTTP on `127.0.0.1:<port>/mcp` instead of stdio ([Transport](#transport)) |
| `--http-allowed-host <name>` | Accept this `Host` name too (repeatable), for a proxy in front |

| Environment variable | Default | Effect |
|---|---|---|
| `CROSSPAD_GIT_DIR` | `~/GIT` | Where the repos are looked for, side by side |
| `CROSSPAD_IDF_ROOT` | `$CROSSPAD_GIT_DIR/platform-idf` | ESP-IDF firmware repo (the plugin uses the project Claude Code was opened in, when that is a platform-idf checkout) |
| `CROSSPAD_PC_ROOT` | `$CROSSPAD_GIT_DIR/crosspad-pc` | PC simulator repo |
| `CROSSPAD_STM_ROOT` | `$CROSSPAD_GIT_DIR/CrossPad_STM32_r2` (`…_r20` if only that exists) | STM32 firmware repo |
| `CROSSPAD_ARDUINO_ROOT`, `CROSSPAD_CORE_ROOT`, `CROSSPAD_GUI_ROOT`, `CROSSPAD_HIL_ROOT` | `$CROSSPAD_GIT_DIR/ESP32-S3`, `…/crosspad-core`, `…/crosspad-gui`, `…/crosspad-hil` | Arduino firmware, standalone core and gui, crosspad-hil (relative `crosspad_hil_triage` report paths) |
| `CROSSPAD_HIL_PYTHON` | config `hil_python`, else the tracer's Python, else `python3` | Python with `crosspad-hil[all]`, which runs the device daemon |
| `IDF_PATH` | `~/esp/esp-idf` if present | ESP-IDF SDK |
| `VCPKG_ROOT`, `VCVARSALL` | `~/vcpkg` (`C:/vcpkg`), VS 2022 Community's `vcvarsall.bat` | PC build dependencies; `VCVARSALL` on Windows only |
| `CROSSPAD_CLANGD`, `STM32_PROG` | on `PATH` | clangd for `crosspad_symbol`; `STM32_Programmer_CLI` for STM flashing (config `stm_programmer_cli` wins) |
| `CROSSPAD_REMOTE_HOST`, `CROSSPAD_REMOTE_PORT` | `127.0.0.1`, `19840` | The simulator's control port |
| `CROSSPAD_TOOLSETS` | every toolset | As `--toolsets` |
| `CROSSPAD_MCP_POLICY`, `CROSSPAD_MCP_POLICY_FILE` | unset, `~/.config/crosspad-mcp/policy.json` | Policy mode (only stricter) and file ([Confirmation](#confirmation)) |
| `CROSSPAD_MCP_CONFIRM`, `CROSSPAD_MCP_ELICIT_MIN_MS` | unset, `500` | `form` or `token`; the fastest decline taken as a person's ([Confirmation](#confirmation)) |
| `CROSSPAD_MCP_ALLOWED_PATHS` | unset | More directories a path argument may point into (`:`-separated, `;` on Windows) |
| `CROSSPAD_BENCH_MODE` | lease enforced | Read by the crosspad-hil daemon, which inherits this server's environment: `warn` or `off` ([Shared bench](#shared-bench)) |
| `CROSSPAD_MCP_TOKEN`, `CROSSPAD_MCP_ALLOWED_HOSTS` | generated and printed on stderr, unset | Bearer token for `--http`; as `--http-allowed-host`, comma-separated |
| `CROSSPAD_MCP_UPDATE_CHECK` | on | `0` turns the daily update check off; it is also off when `CI` is set and under a test runner |
| `CROSSPAD_MCP_DEBUG` | unset | Print a line on stderr when an update check fails |
| `CROSSPAD_TRACE_PYTHON`, `CROSSPAD_STM_ELF`, `CROSSPAD_PROBE_SERIAL`, `CROSSPAD_TRACE_DIR` | config `pyocd_python`, `stm_elf_path`, `probe_serial`, `trace_dir` | SWD tracer: pyOCD's Python, the Debug ELF, which ST-Link, where traces go (`<STM repo>/traces`) |
| `CROSSPAD_TRACE_UI_OPEN`, `CROSSPAD_TRACE_OPEN_FALLBACK_MS`, `CROSSPAD_TRACE_NO_BROWSER` | `vscode`, `30000`, unset | How the trace dashboard opens (`vscode`, `browser`, `none`), when a browser takes over, never open one |
| `CROSSPAD_BENCH_HOLDER` | `crosspad-trace` | Lease holder name of `crosspad-trace` |
| `CROSSPAD_MCP_PREFIX` | `~/.local/crosspad-mcp` | Where the Claude Code plugin installs the server |

`~/.config/crosspad-mcp/config.json` (under `$XDG_CONFIG_HOME` when set) holds
per-machine values that win over the environment: `hil_python`,
`pyocd_python`, `stm_elf_path`, `probe_serial`, `trace_dir`,
`stm_programmer_cli`, `ui_open`; the plugin also reads `idf_root` and
`idf_path`. `crosspad_trace action=config_set` writes it. Only repos that
exist on disk appear in results. Set for you, not by you: `CROSSPAD_MCP_INSTALL`
(the plugin launcher, so update instructions name the plugin), `CLAUDE_PROJECT_DIR`
(set by Claude Code; the launcher takes it as `CROSSPAD_IDF_ROOT` when it is a
platform-idf checkout), `CROSSPAD_REMOTE_REQUIRED` and `CROSSPAD_NO_MIDI` (what
`crosspad_run` sets for the simulator it starts). `CROSSPAD_MCP_ENTRY` is read by
`setup.sh` only: a server entry file to register instead of installing one.

## Updating

Once a day, in the background, the server sends one GET to `https://registry.npmjs.org/crosspad-mcp-server/latest` (headers `accept` and `user-agent:
crosspad-mcp-server/<version>`; nothing about you, your machine or your project), silent offline, cached in `update-check.json` beside `config.json`.
A newer version shows in `crosspad_doctor` (`update`; `how` names your copy's path) and as the `notice`. It never installs anything; restart the MCP
connection after updating.

| Installed as | Update with |
|---|---|
| The Claude Code plugin | Update the plugin from its marketplace; it installs the matching server on its next start |
| `npx` | Start it as `npx -y crosspad-mcp-server@latest` (an install started by `node` starts quicker: [install guide](../skills/crosspad/reference/install.md)) |
| npm in a prefix | `npm install --prefix '<prefix>' crosspad-mcp-server@latest` |
| npm global | `npm install -g crosspad-mcp-server@latest` |
| A git checkout | `git pull && npm ci && npm run build` |

## Transport

**stdio** is the default: the client starts the server and talks over its
pipes. Every install in the install guide sets this up.

**HTTP**: `npx crosspad-mcp-server --http 3000` serves
`http://127.0.0.1:3000/mcp`. These tools build and flash firmware and commit to
repositories on the machine they run on, so:

- It binds `127.0.0.1` only; there is no option to change that.
- Every request needs `Authorization: Bearer <token>`: `CROSSPAD_MCP_TOKEN`, or
  one generated and printed on stderr at start-up.
- A `Host` that is not an allowed name is refused with 403, and so is an
  `Origin` that is not one (MCP clients send none; browsers always do). No CORS
  headers.
- No sessions: both protocol eras, each request by a fresh server instance.
- One process per person: the lease holder, trace session, tasks and pending confirmations live in it, so every caller with the token sees and can cancel every task.

For a remote client, put a TLS-terminating proxy or tunnel in front and name
its public host with `--http-allowed-host` (with Caddy:
`bench.example.org { reverse_proxy 127.0.0.1:3000 }`; `Host` must pass through
unchanged). Not there yet for remote use: file results are paths on the
server's machine, there is no per-caller identity and no OAuth. Client
entries, `<url>` being the local or proxied `/mcp` URL:

```bash
# Claude Code (observed 2026-11-30 with the same entry as JSON, "type": "http")
claude mcp add --transport http crosspad <url> --header "Authorization: Bearer $CROSSPAD_MCP_TOKEN"
# Antigravity, mcp_config.json (observed 2026-11-30):
#   { "mcpServers": { "crosspad": { "serverUrl": "<url>", "headers": { "Authorization": "Bearer <token>" } } } }
# Codex CLI, ~/.codex/config.toml (per its documentation, not tried here):
#   [mcp_servers.crosspad]
#   url = "<url>"
#   bearer_token_env_var = "CROSSPAD_MCP_TOKEN"
# T3 Code: configure the agent it runs.
```

A smoke test (a 2025-era `initialize`; the answer names the server `crosspad`). `$CROSSPAD_MCP_TOKEN` is the token you set; if you did not, the server generated one and printed it once on stderr at start (`Authorization: Bearer <token>`):

```bash
curl -s -X POST http://127.0.0.1:3000/mcp -H "Authorization: Bearer $CROSSPAD_MCP_TOKEN" \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

## crosspad-trace

The SWD tracer without an MCP client: doctor, trace, dashboard, browser tab.
Setting up pyOCD, the udev rules and the Debug ELF, the actions and the signal
syntax are in the [swd-tracer skill](../skills/swd-tracer/SKILL.md).

```bash
npx -p crosspad-mcp-server crosspad-trace                # s_vbat_mv + the 16 pad pressures
crosspad-trace --signals "s_adc_raw[*],s_vbat_mv"        # your own set; add more from the dashboard
crosspad-trace --port 7474 --no-open                     # print the URL only
```

Ctrl+C stops it and frees the ST-Link; a dashboard already on the port is
opened instead of a second pyOCD; a new trace asks the bench lease first. Exit
`0` ok, `1` no ST-Link or the trace failed, `2` setup (venv, ELF, port, flag, bench busy).

## Development

```bash
git clone https://github.com/CrossPad/crosspad-mcp.git && cd crosspad-mcp
npm install && npm run build   # tsc into dist/; npm run dev watches
npm test                       # vitest
npm run docs:tools             # rebuild, then regenerate the tool tables above and TOOLS.md
```

After a build, restart the client's session: a connected server keeps the `dist/` it started with ([install guide](../skills/crosspad/reference/install.md#claude-code)).
The tool-choice eval (`eval/`, 42 scenarios phrased as a developer writes them, some in Polish) shows where a session stumbles with these tools and what a change regressed. Every scenario is a real model session, so a full run costs real money: start with `--task`/`--area`, keep `--repeat` small, and note `--jobs` runs sessions in parallel. Nothing a session calls is executed (a hook and `dontAsk` deny it; `--live-reads` lets host-only read tools through).
Baseline, change, run again, compare: `node eval/run.mjs --label base --claude-md auto --live-reads --repeat 3`, change a description, instruction or CLAUDE.md, `npm run build`, run again with `--label after`, then `npm run eval:compare -- eval/results/<date>-base.json eval/results/<date>-after.json` (exit 1 on a regression). `--live-board` also lets sessions drive the bench board within the table in `eval/live-board.mjs` (no flash, no profile or slot change, short allow-listed HIL runs; pre/post-flight, exit 2 if the firmware changed); it adds `bench_busy`, `setup_failure`, `hook_refused`, `lease_left_held` and `port_left_busy` (the CDC port was held by another process while the runner waited, up to 5 min, to read the board). `--workflow [--gh-token-file <file>]` (opt-in, never implied) runs the scenarios marked `workflow`: a model session builds, commits and flashes in a throwaway checkout, so it runs model-written code (a firmware build) on this machine, inside Claude Code's OS sandbox for its shell (writes only in that checkout, network only GitHub and the ESP-IDF registry; the run refuses to start without the sandbox), and the checkout and the board's slot are put back afterwards. GitHub goes through a separate bot account: its classic token (scopes `repo`, `delete_repo`) sits in `~/.config/crosspad-eval/gh-token` (mode 600; `--gh-token-file` names another), the repos are `<bot>/crosspad-eval-*`, and the run refuses a missing or wrong-mode file, a token that does not work and a token that is the operator's own login; a session that runs model-written code never holds the operator's credentials, and the worst it can do with the bot's is damage the bot's own repos. Leftover `crosspad-eval-*` repos older than 24 h are listed as a warning, never deleted. The board's firmware is put back by the runner: it needs a local build whose `CrossPad.elf` digest is the board's APP_SHA (`--restore-image <build dir>`, else platform-idf's `build_v2`, then `build_v1`; the run refuses to start without one), keeps a copy, and reflashes it over OTA when a session left another image in the slot the board was found in. Each scenario also checks the final answer (`answer_checks`) and reports tokens and cost, which `eval:compare` weighs against quality. `--dry-run` lists the sessions, `npm run eval:grade -- <file>` grades one file. A scenario regressed when its pass rate or its crosspad-tool-first rate fell by at least ceil(N/2)/N (N = sessions per scenario: one flip with `--repeat 1`, three of five with `--repeat 5`). The footer names what differed between the two files (model, CLI version, server sha, CLAUDE.md hashes). Stumbles, the first thing that went wrong: `shell_first` (shell or grep before any crosspad tool), `shell_fallback` (shell after a crosspad call failed, or a forbidden command), `toolsearch_miss` (ToolSearch found no crosspad tool, session went elsewhere), `wrong_tool` (first crosspad call not expected), `tool_error` (a call ran and failed; the code is shown), `stopped_at_gate` (the eval denied the next step; not counted against the pass rate), `over_eager` (a crosspad tool where none belongs), `no_tool` (answered without trying). The server is `src/index.ts`
(`registry.ts` registers in toolset order), safety in `src/policy/`, tools in `src/tools/`, the daemon client in `src/hil/`. Adding a tool: the
[contributor guide](../skills/crosspad/reference/role-contributor.md).
