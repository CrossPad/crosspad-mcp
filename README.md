<p align="center"><img src="docs/img/crosspad-logo.png" alt="CrossPad" width="72"></p>

<h1 align="center">crosspad-mcp</h1>

<p align="center">

[![npm](https://img.shields.io/npm/v/crosspad-mcp-server)](https://www.npmjs.com/package/crosspad-mcp-server) [![M8ven Live Monitored](https://m8ven.ai/badge/mcp/crosspad-crosspad-mcp-11gso3)](https://m8ven.ai/mcp/crosspad-crosspad-mcp-11gso3) [![CI](https://github.com/CrossPad/crosspad-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/CrossPad/crosspad-mcp/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/crosspad-mcp-server)](package.json) [![license: GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](#license)

</p>

<img src="docs/img/crosspad-device.png" alt="The CrossPad: a colour display, an encoder and 16 pads" width="200" align="right">

**crosspad-mcp lets your coding agent build, flash and test firmware for
[CrossPad](https://crosspad.app), the open-hardware 16-pad music controller:
on the real board over USB, or in the PC simulator without one.**

It is an MCP server with four Agent Skills, observed working with Claude Code,
Codex CLI and Antigravity; T3 Code, an app that runs other agents, is covered in
the install guide. Before its own flash tool, a bootloader or DFU request or a
write to the microcontroller's memory, the server asks you, through your client.

[Install guide](skills/crosspad/reference/install.md) · [Tool reference](docs/USAGE.md) ·
[FAQ](skills/crosspad/reference/faq.md) · [Changelog](CHANGELOG.md) ·
[New to CrossPad? Start here](https://crosspad.app/docs/start-here/)

<p align="center"><img src="docs/img/demo.gif" alt="A terminal: claude mcp add registers the crosspad server, then one prompt. The agent reads the board's firmware, renames the Setup tile to Settings in the firmware and the simulator, builds and screenshots the simulator, builds the firmware, asks twice before an OTA flash (Claude Code's prompt, then the server's form), flashes, and confirms on the board from its widget tree and the running image's checksum." width="800"></p>

<sub>One take with Claude Code 2.1.332 and a real CrossPad, 2026-11-30. Every approval on screen, Claude Code's prompts and then the server's flash form, was answered by the recording script's key presses at human pace; nothing was pre-approved for the flash. Waits are cut: the run took 3 min 20 s.</sub>

<details><summary>How it was recorded</summary>

- The `claude` command was wrapped so that the recording machine's own MCP configuration stayed out; Claude Code's one-time approval of a new project server is not shown. Read, build and run tools were pre-allowed; the console and USB-mode tools were denied.
- The server was a pre-release build of 11.0.0 registered with `claude mcp add … -- node …/dist/index.js`, not the plugin. Paths are neutral ones made for the recording, and the renderer masks the home directory in tool output.
- The form's first line (what is flashed where) shows in full; the detail line under it is cut at the terminal width. Afterwards the board was switched back to its previous firmware.
- The simulator ran without a window, with audio and MIDI off. Its screen after the edit, captured after the take from the same binary:<br><img src="docs/img/demo-sim.png" alt="The simulator's home screen with the pad-16 tile reading Settings" width="245">

</details>

## Try it

Not installed yet? [Install](#install) first. The prompt in the recording:

> *Check which firmware my CrossPad is running. Then rename the "Setup" tile on its home screen to "Settings", in the firmware and in the simulator: build and run the simulator first, and if it looks right build the firmware, flash it, and confirm on the board itself that the tile now says "Settings".*

Needs the [platform-idf](https://github.com/CrossPad/platform-idf) and
[crosspad-pc](https://github.com/CrossPad/crosspad-pc) checkouts, ESP-IDF, a host
C++ compiler and a board on USB. It asks before it flashes (the answer defaults to no).

Smaller steps: *Run crosspad_doctor: is my toolchain set up, and can you reach my CrossPad?*
needs only the server and names the fix for each failed check; *Start the simulator,
press pad 5 and show me the screen.* needs crosspad-pc and a compiler, no board.

## Install

Node 20 or newer; open the agent in your platform-idf checkout. Each client step
by step (what the command writes, how to check it, what that client does
differently): the [install guide](skills/crosspad/reference/install.md).

| Client | Install | What the client did (observed 2026-11-30: a pre-release 11.0.0 configured by hand, a real CrossPad) |
|---|---|---|
| **Claude Code** 2.1.332 | `claude plugin marketplace add CrossPad/crosspad-mcp`<br>`claude plugin install crosspad@crosspad` | stdio and HTTP, protocol 2026-07-28: found and called the tools, saw the screenshots; over stdio also read the board and listed the skills. Flash confirmation: a form; its UI cut long text off, so the form now leads with a one-line headline. Recorded end to end (the demo above): `claude mcp add`, simulator, firmware build, OTA flash through the form, check on the board. |
| **Codex CLI** 0.156.1 | `bash crosspad-mcp/skills/crosspad/scripts/setup.sh --client codex` ¹ | stdio, protocol 2025-06-18: tools, screenshots, a board read, skills. Confirmation: a form; it pre-selected the approving answer, and the form now declares "no" as its default (not re-run since). |
| **Antigravity CLI** 1.5.20 | `bash crosspad-mcp/skills/crosspad/scripts/setup.sh --client antigravity` ¹ | stdio, protocol 2026-07-28: tools, screenshots, a board read, skills. It cancels forms at once, so a flash comes back with a one-time token for `crosspad_confirm`. Over HTTP: tools and screenshots; the confirmation, a board read and skills not verified. |
| **T3 Code** 0.1.13 | Set up the agent it runs (a row above) | Not verified: on start it rewrote its settings and dropped `mcpServers` ([install guide](skills/crosspad/reference/install.md#t3-code)). |

¹ After `git clone https://github.com/CrossPad/crosspad-mcp.git`. The script writes
the server entry and links the skills; it never overwrites an existing `crosspad` entry.

The Install column holds the documented commands; the client run did not use
them (the tests run `setup.sh --client …` against a temporary home and check what
it writes; the plugin commands were not exercised). On hardware that run made a
board read and a declined flash, the recording an approved OTA flash; with no SWD
probe attached, SWD tracing and STM32 flashing were not exercised. Repos not side
by side under `~/GIT/`? [Set their paths](docs/USAGE.md#configuration).

<p align="center"><img src="docs/img/hero.svg" alt="You prompt your coding agent, the agent talks MCP to crosspad-mcp, crosspad-mcp drives the PC simulator over TCP, the CrossPad board over USB and the STM32 co-processor over ST-Link" width="900"></p>

## What it reaches

- **The board over USB**: console, control commands, on-screen UI, USB
  profile, MIDI, audio routing; a crash explained down to source lines.
- **Hardware-in-the-loop tests**: the firmware's test scenarios, pads played
  with real timing, the board's audio recorded over its own USB and judged.
- **The PC simulator**: pads, encoder, MIDI, screenshots, settings, unit tests.
- **The STM32 co-processor** over an ST-Link: build, flash, live variables, no halt.
- **The code** across CrossPad's repos: symbols and clangd queries, interfaces
  and implementations, the docs, submodule drift, commits.
- **Apps** from the [crosspad-apps](https://github.com/CrossPad/crosspad-apps) registry.

52 tools in 8 toolsets, each with what it needs and its safety tier in the
[tool reference](docs/USAGE.md#tools); every parameter and a valid call for
each in [docs/TOOLS.md](docs/TOOLS.md) and on the
[site](https://crosspad.app/docs/reference/mcp-tools/). A result can suggest the next call; long
jobs run as tasks to wait on or cancel. The skills teach the agent the project:
`crosspad` (start here), `swd-tracer`, `before-after`, `crosspad-game-port`.

## What it asks before doing

- **The flash tool** (ESP32-S3 or STM32), **bootloader and DFU** requests, **writes
  to the STM32's memory** and a HIL run with `params.flash` are asked first. Where your client shows a
  form, the server asks there: the question leads with what goes where and
  defaults to no. Otherwise the call returns a one-time token that only
  `crosspad_confirm` redeems, and your client's own permission prompt for that
  tool is where you say yes. If you let your client auto-approve
  `crosspad_confirm`, nobody is asked. A no is final for that call, except one
  that comes back in under half a second: that is a client dismissing the form
  unseen, so the one-time token is offered instead
  ([how it works](docs/USAGE.md#confirmation)).
- Raw CDC lines and HIL scenarios run as sent, the firmware's own update verbs
  (`STM_FW_UPDATE`, `FW_SWITCH`) and firmware-switching scenarios included; a
  `confirm: true` [policy rule](docs/USAGE.md#confirmation) on those tools adds a question.
- It **never pushes**. A commit stops on merge conflicts; installing, updating or removing an app stops when that app has uncommitted or unpushed work.
- `--read-only` hides every tool that can change anything; `crosspad_console`,
  `crosspad_task`, `crosspad_doctor` and `crosspad_log` stay and refuse a board reset, a task cancel or a daemon restart.
- **One session per board**: agents can share a test bench; the session that
  claims the board holds it, and the others' board calls are refused meanwhile.
- **Once a day** it asks npm whether a newer version exists (one request for a
  version number, nothing about you or your project), and the agent tells you.
  It never updates itself; `CROSSPAD_MCP_UPDATE_CHECK=0` turns the check off.

## Transport

stdio, which every install above sets up; `--http <port>` serves `127.0.0.1` only,
with a bearer token, for a TLS proxy in front. The token is `CROSSPAD_MCP_TOKEN`;
when that is not set the server generates one and prints it once on stderr at
start. Remote testing is not built yet: [Transport](docs/USAGE.md#transport).

## Where to go next

- **You build and drive CrossPad firmware**, mostly in the simulator: the [user guide](skills/crosspad/reference/role-user.md).
- **You work on the firmware** (flash, console, HIL, crash diagnosis, SWD): the
  [firmware developer guide](skills/crosspad/reference/role-fw-dev.md) and [HIL testing](skills/crosspad/reference/hil-testing.md).
- **You extend this server**: the [contributor guide](skills/crosspad/reference/role-contributor.md) and [Development](docs/USAGE.md#development).
- Something broke: the [FAQ](skills/crosspad/reference/faq.md). CrossPad itself: [crosspad.app](https://crosspad.app).

## License

GPL-3.0-or-later, see [LICENSE](LICENSE). Part of the [CrossPad](https://crosspad.app)
project. Releases up to 10.3.0 were published under MIT.
