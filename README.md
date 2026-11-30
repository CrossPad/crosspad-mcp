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

It is an MCP server with four Agent Skills, checked with Claude Code, Codex CLI
and Antigravity (T3 Code runs one of those). Anything that cannot be undone
(flashing, bootloader mode, writing to the microcontroller's memory) waits until
a person says yes.

[Install guide](skills/crosspad/reference/install.md) · [Tool reference](docs/USAGE.md) ·
[FAQ](skills/crosspad/reference/faq.md) · [Changelog](CHANGELOG.md) ·
[New to CrossPad? Start here](https://crosspad.app/docs/start-here/)

## Try it

> *Run crosspad_doctor: is my toolchain set up, and can you reach my CrossPad?*

It checks your computer and the way to the board (crosspad-hil, ESP-IDF, the
simulator build, serial-port access, who holds a port) and gives each failed
check the command that fixes it.

> *Build the firmware, flash it and check that it boots.*

It builds with ESP-IDF, shows you what it is about to flash to which board and
waits for your yes (the answer defaults to no), flashes, runs the smoke test on
the board and tells you what it saw.

> *Start the simulator, press pad 5 and show me the screen.*

No board needed: it launches the PC simulator
([crosspad-pc](https://github.com/CrossPad/crosspad-pc)), presses the pad and
looks at the 320×240 display.

## Install

Node 20 or newer; open the agent in your [platform-idf](https://github.com/CrossPad/platform-idf)
checkout. Each client step by step (what the command writes, how to check it,
what that client does differently): the [install guide](skills/crosspad/reference/install.md).

| Client | Install | Observed on 2026-11-30 (pre-release 11.0.0, a real CrossPad) |
|---|---|---|
| **Claude Code** 2.1.332 | `claude plugin marketplace add CrossPad/crosspad-mcp`<br>`claude plugin install crosspad@crosspad` | stdio and HTTP, protocol 2026-07-28: found and called the tools, saw the screenshots; over stdio also read the board and listed the skills. Flash confirmation: a form; its UI cut long text off, so the form now leads with a one-line headline. |
| **Codex CLI** 0.156.1 | `bash crosspad-mcp/skills/crosspad/scripts/setup.sh --client codex` ¹ | stdio, protocol 2025-06-18: tools, screenshots, a board read, skills. Confirmation: a form; it pre-selected the approving answer, and the form now declares "no" as its default (not re-run since). |
| **Antigravity CLI** 1.5.20 | `bash crosspad-mcp/skills/crosspad/scripts/setup.sh --client antigravity` ¹ | stdio, protocol 2026-07-28: tools, screenshots, a board read, skills. It cancels forms at once, so a flash comes back with a one-time token for `crosspad_confirm`. Over HTTP: tools and screenshots; the confirmation, a board read and skills not verified. |
| **T3 Code** 0.1.13 | Set up the agent it runs (a row above) | Not verified: on start it rewrote its settings and dropped `mcpServers` ([install guide](skills/crosspad/reference/install.md#t3-code)). |

¹ After `git clone https://github.com/CrossPad/crosspad-mcp.git`. The script writes
the server entry and links the skills; it never overwrites an existing `crosspad` entry.

The hardware part of that run was a board read and a declined flash. No SWD
probe was attached, so SWD tracing and STM32 flashing were not exercised on
hardware. Repos not side by side under `~/GIT/`? [Set their paths](docs/USAGE.md#configuration).

<p align="center">
  <img src="docs/img/hero.svg" alt="You prompt your coding agent, the agent talks MCP to crosspad-mcp, crosspad-mcp drives the PC simulator over TCP, the CrossPad board over USB and the STM32 co-processor over ST-Link" width="900">
</p>

## What it reaches

- **The board over USB**: console, control commands, on-screen UI, USB
  profile, MIDI, audio routing; a crash explained down to source lines.
- **Hardware-in-the-loop tests**: the firmware's test scenarios, pads played
  with real timing, the board's audio recorded over its own USB and judged.
- **The PC simulator**: pads, encoder, MIDI, screenshots, settings, unit tests.
- **The STM32 co-processor** over an ST-Link: build, flash, live variables
  traced without halting it.
- **The code** across CrossPad's repos: symbols and clangd queries, interfaces
  and implementations, the docs, submodule drift, commits.
- **Apps** from the [crosspad-apps](https://github.com/CrossPad/crosspad-apps) registry.

52 tools in eight groups, each with what it needs and its safety tier in the
[tool reference](docs/USAGE.md#tools). A result can suggest the next call; long
jobs run as tasks to wait on or cancel. The skills teach the agent the project:
`crosspad` (start here), `swd-tracer`, `before-after`, `crosspad-game-port`.

## What it asks before doing

- **Flashing** the ESP32-S3 or the STM32, **bootloader and DFU** requests and
  **writes to the STM32's memory** wait for a person. The question leads with
  what goes where and defaults to no. A client that cannot show it gets a
  one-time token instead, which the agent hands back through your client's own
  permission prompt. A no is final for that call ([how](docs/USAGE.md#confirmation)).
- It **never pushes**. A commit stops on merge conflicts; installing, updating
  or removing an app stops when that app has uncommitted or unpushed work.
- `--read-only` removes every tool that changes anything.
- **One session per board**: agents can share a test bench; the session that
  claims the board holds it, and the others' board calls are refused meanwhile.
- **Once a day** it asks npm whether a newer version exists (one request for a
  version number, nothing about you or your project), and the agent tells you.
  It never updates itself; `CROSSPAD_MCP_UPDATE_CHECK=0` turns the check off.

## Transport

stdio, which every install above sets up. For a TLS proxy in front,
`npx crosspad-mcp-server --http 3000` serves `http://127.0.0.1:3000/mcp`, loopback
only, every request with a bearer token. Remote testing is not built yet:
[Transport](docs/USAGE.md#transport).

## Where to go next

- **You build and drive CrossPad firmware**, mostly in the simulator: the
  [user guide](skills/crosspad/reference/role-user.md).
- **You work on the firmware** (flash, console, HIL, crash diagnosis, SWD): the
  [firmware developer guide](skills/crosspad/reference/role-fw-dev.md) and [HIL testing](skills/crosspad/reference/hil-testing.md).
- **You extend this server**: the [contributor guide](skills/crosspad/reference/role-contributor.md)
  and [Development](docs/USAGE.md#development).
- Something broke: the [FAQ](skills/crosspad/reference/faq.md). CrossPad itself: [crosspad.app](https://crosspad.app).

## License

GPL-3.0-or-later, see [LICENSE](LICENSE). Part of the [CrossPad](https://crosspad.app)
project. Releases up to 10.3.0 were published under MIT.
