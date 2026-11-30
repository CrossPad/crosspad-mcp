# crosspad-mcp

[![npm](https://img.shields.io/npm/v/crosspad-mcp-server)](https://www.npmjs.com/package/crosspad-mcp-server)
[![M8ven Live Monitored](https://m8ven.ai/badge/mcp/crosspad-crosspad-mcp-11gso3)](https://m8ven.ai/mcp/crosspad-crosspad-mcp-11gso3)
[![CI](https://github.com/CrossPad/crosspad-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/CrossPad/crosspad-mcp/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/crosspad-mcp-server)](package.json)
[![license: GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](#license)

**Talk to your CrossPad. Let Claude do the toolchain.**

crosspad-mcp is an [MCP](https://modelcontextprotocol.io) server that teaches
Claude Code (or any MCP client) how to develop for the
[CrossPad](https://github.com/CrossPad) pad controller. You say *"flash the
new build and check that it boots"*; it runs the ESP-IDF build, asks you to
confirm the flash, opens the console, runs the smoke scenario and tells you
what happened — with the hardware traps already built in, so you don't have
to remember which serial port reboots the board when you open it.

<p align="center">
  <img src="docs/img/hero.svg" alt="You prompt Claude Code, Claude Code talks MCP to crosspad-mcp, crosspad-mcp drives the PC simulator over TCP, the CrossPad board over USB and the STM32 co-processor over ST-Link" width="900">
</p>

## What you can do with it

Every card is a real prompt. The tools named underneath are what runs — you
never have to call them yourself.

| Say this… | …and this happens |
|---|---|
| **"Build the firmware and flash it over OTA."** | `crosspad_build platform=idf` streams the build, `crosspad_flash transport=ota` asks for confirmation, then streams the upload. New app directories are detected and the `fullclean` is done for you. |
| **"Show me what's on the simulator screen."** | `crosspad_run` launches the PC sim, `crosspad_screenshot` returns the LCD as an image Claude can actually look at. Then *"press pad 5"*, *"turn the encoder left twice"* — `crosspad_input`. |
| **"Play a drum pattern on the pads and record what comes out."** | `crosspad_stimulus` hits the pads with real timings, `crosspad_capture` records the board through its own USB-audio endpoint, `crosspad_analyze` gives a verdict (onsets, clicks, silence, velocity curve). |
| **"Why did it crash?"** | `crosspad_diagnose_crash` — reset reason, registers, backtrace decoded against the ELF that is *actually* flashed, heap after restart. One call. |
| **"Watch the battery charger state machine while I plug the cable in."** | `crosspad_trace` polls STM32 variables live over ST-Link without halting the core, and plots them. |
| **"Install the sampler app and rebuild."** | `crosspad_apps_install app_name=sampler` adds the submodule from the [crosspad-apps](https://github.com/CrossPad/crosspad-apps) registry, then a clean build. |
| **"Where is `IPadLogicHandler` implemented?"** | `crosspad_interface_implementations` across every repo of the ecosystem, or `crosspad_symbol` for clangd-precise definitions and call hierarchies. |
| **"Is my board even connected?"** | `crosspad_devices` and `crosspad_doctor` — which USB mode it is in, which ports belong to it, what is missing on the host, and how to fix each thing. |

## Quick start

One plugin brings the server and the skills (the ecosystem map, per-role
guides, hardware traps, the game/kit port guide). In a terminal:

```bash
claude plugin marketplace add CrossPad/crosspad-mcp
claude plugin install crosspad@crosspad
```

(or `/plugin marketplace add CrossPad/crosspad-mcp` and
`/plugin install crosspad@crosspad` inside Claude Code). The plugin starts the
server through `plugin/launch.mjs`, which installs the matching
`crosspad-mcp-server` from npm into `~/.local/crosspad-mcp` on first start and
finds your platform-idf checkout itself: the folder you opened Claude in, so a
fork anywhere on disk works. Node.js 20 or newer is all it needs.

Open Claude Code in your platform-idf folder, then ask:

> *is my CrossPad connected, and is the toolchain set up?*

That runs `crosspad_doctor`. Every failed check comes with a `fix`.

Without the plugin: `bash skills/crosspad/scripts/setup.sh`, which registers `node <path-to>/dist/index.js`, not `npx` (an `npx` start can exceed Claude Code's stdio startup window). `claude mcp add crosspad -- npx -y crosspad-mcp-server` is acceptable for a quick try; the first start may download the package.
That server assumes your repos live side by side under `~/GIT/` — if they
don't, [set the paths](docs/USAGE.md#configuration) once. Use one of the two,
never both: they would register the server twice.

**Codex CLI, Antigravity or T3 Code instead of Claude Code?** One command writes
the server entry and links the skills (run it from this checkout, or from the
plugin's `skills/crosspad/scripts/`):

```bash
bash skills/crosspad/scripts/setup.sh --client codex   # or antigravity, or t3
```

[install.md](skills/crosspad/reference/install.md) has one section per client:
the command, the config it writes, how to check it worked, and what that client
does differently (Antigravity has no confirmation form, so the agent confirms
with a one-time token; T3 Code runs another agent, so configure the server once).

## How it is organised

All 52 tools are listed from the first request; the toolsets below are only how
they are grouped. A client with a tool cap, or a setup with many other servers,
can start this one with fewer: `--toolsets device,sim`.

```mermaid
flowchart LR
    core["core<br/>devices · doctor · snapshot<br/>build · flash · repo status · tasks<br/>bench lease"]
    sim["sim<br/>PC simulator: run, screenshot,<br/>input, MIDI, settings, tests"]
    device["device<br/>the board over USB: console,<br/>CDC verbs, UI driving, USB mode"]
    hil["hil<br/>scenarios, pad stimulus,<br/>audio capture + analysis, BLE"]
    code["code<br/>symbols, interfaces,<br/>docs search"]
    git["git<br/>submodule drift,<br/>update, commit"]
    apps["apps<br/>crosspad-apps registry"]
    trace["trace<br/>SWD live variables"]
    core --> sim & device & code & git & apps
    device --> hil
    core --> trace
```

Anything that writes to a device or your host is tiered. Flashing, DFU and
SWD writes come back as *confirmation required* first; `--read-only` removes
every writing tool from the list entirely. Long operations (builds, flashes,
scenarios) run as tasks you can check on, wait for or cancel.

## Who is it for

- **You build and drive CrossPad firmware** — mostly the simulator, sometimes
  the board. Start with the [user guide](skills/crosspad/reference/role-user.md).
- **You work on the firmware itself** — flash, console, HIL scenarios, crash
  diagnosis, SWD. Read the [firmware developer guide](skills/crosspad/reference/role-fw-dev.md)
  and [HIL testing](skills/crosspad/reference/hil-testing.md).
- **You want to extend this server** — the
  [contributor guide](skills/crosspad/reference/role-contributor.md) and the
  [Development section](docs/USAGE.md#development).

## Works with

Observed on 2026-11-30 with a pre-release 11.0.0 build, against a real CrossPad:
what each client did when asked, in its own words, to find and use the tools.
"Revision" is the MCP protocol revision it negotiated.

| Client | Transport | Revision | Finds and calls tools | Sees images | Confirmation | Skills |
|---|---|---|---|---|---|---|
| Claude Code 2.1.332 | stdio, HTTP | 2026-07-28 | yes | yes | form (its UI cut long text off; the first line now carries the essentials) | yes (stdio) |
| Codex CLI 0.156.1 | stdio | 2025-06-18 (served through the 2025 handshake) | yes | yes | form (it pre-selected the approving answer; the form now declares "no" as its default; not re-run since) | yes |
| Antigravity CLI 1.5.20 | stdio | 2026-07-28 | yes | yes | one-time token (it cancels forms instantly) | yes |
| Antigravity CLI 1.5.20 | HTTP | 2026-07-28 | yes | yes | not verified (device read not verified either) | not verified |
| T3 Code 0.1.13 | - | not verified | not verified | not verified | not verified | not verified (see the [install guide](skills/crosspad/reference/install.md#t3-code)) |

The hardware part of the run was a device read and a declined flash on a real
board. No SWD probe was attached, so SWD tracing and STM32 flashing were not
exercised on hardware.

## Transport

The server checks once a day, in the background, whether a newer version is on npm and tells the agent to tell you (it never updates itself; `CROSSPAD_MCP_UPDATE_CHECK=0` turns the check off, see [Updating](docs/USAGE.md#updating)).

**stdio** is the default: the client starts the server and talks over its pipes.

**HTTP** is opt-in: `npx crosspad-mcp-server --http 3000` serves
`http://127.0.0.1:3000/mcp`. These tools build and flash firmware and commit to
repositories on the machine they run on, so the listener is locked down:

- It binds `127.0.0.1` only. There is no option to change that.
- Every request needs `Authorization: Bearer <token>`. The token is
  `CROSSPAD_MCP_TOKEN` when set; otherwise the server generates one and prints it
  on stderr at startup.
- A `Host` header that is not an allowed name is refused with 403, and so is any
  `Origin` header that is not one (MCP clients send none; browsers always do).
- Both protocol eras are served, and there are no HTTP sessions: every request is
  answered by a fresh server instance and no `Mcp-Session-Id` is issued.
  Confirmation of a dangerous action (flash, trace write) depends on the era.
  A 2026-07-28 client that declares elicitation gets the confirmation form: the
  server answers `input_required` and the client's retried request carries the
  answer, so nothing is sent from the server unasked. A 2025 client cannot be
  asked mid-request without a session, so it gets a one-time token for
  `crosspad_confirm` instead.

**HTTPS and remote use.** The server speaks plain HTTP on loopback. For a remote
client, put a TLS-terminating reverse proxy or tunnel in front of the port and
tell the server which public name it will see in `Host`, with
`--http-allowed-host <name>` (repeatable) or `CROSSPAD_MCP_ALLOWED_HOSTS`
(comma-separated). With Caddy, this `Caddyfile` is all the proxy needs:

```
bench.example.org {
    reverse_proxy 127.0.0.1:3000
}
```

```bash
CROSSPAD_MCP_TOKEN=... npx crosspad-mcp-server --http 3000 --http-allowed-host bench.example.org
```

The proxy must pass `Host` through unchanged (Caddy does). Allowing a name
changes nothing else: the token is still required.

**One server process per client.** Every request is served from state that lives
in the process: the bench lease holder, the trace session, pending
confirmations. Two people on one process would share one lease identity and each
other's confirmations. Start one process (and one token) per person.

**Not there yet for remote use:** file results (screenshots, logs, trace files)
come back as paths on the server's machine, not as content the client can open;
there is no per-caller identity; there is no OAuth, only the one bearer token.

Client configuration, each with the token in `CROSSPAD_MCP_TOKEN` and `<url>`
being `http://127.0.0.1:3000/mcp` or `https://bench.example.org/mcp`:

```bash
# Claude Code
claude mcp add --transport http crosspad <url> --header "Authorization: Bearer $CROSSPAD_MCP_TOKEN"
```

```toml
# Codex CLI, ~/.codex/config.toml
[mcp_servers.crosspad]
url = "<url>"
bearer_token_env_var = "CROSSPAD_MCP_TOKEN"
```

```jsonc
// Antigravity, ~/.gemini/config/mcp_config.json
{ "mcpServers": { "crosspad": { "serverUrl": "<url>", "headers": { "Authorization": "Bearer <token>" } } } }
```

```jsonc
// T3 Code, ~/.t3/userdata/settings.json (inside its MCP servers entry)
{ "crosspad": { "url": "<url>", "headers": { "Authorization": "Bearer ${CROSSPAD_MCP_TOKEN}" } } }
```

## Going deeper

- [**Usage reference**](docs/USAGE.md) — every install path, every tool and
  toolset, resources and prompts, configuration, HTTP transport, the v10
  migration table.
- [FAQ](skills/crosspad/reference/faq.md) — the questions that cost people an
  afternoon.
- [CHANGELOG](CHANGELOG.md)

## License

GPL-3.0-or-later — see [LICENSE](LICENSE). Part of the [CrossPad](https://github.com/CrossPad) project.
Releases up to 10.3.0 were published under MIT.
