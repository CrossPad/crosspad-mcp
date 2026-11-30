# Install & configure crosspad-mcp

crosspad-mcp is one MCP server (52 tools, all listed from the start) plus four
skills. It works with four AI coding clients. Pick yours, run the one command in
its section, ask the agent to run `crosspad_doctor`, done.

| Client | One command | Where the server entry goes |
|---|---|---|
| [Claude Code](#claude-code) | `claude plugin install crosspad@crosspad` | the plugin's `.mcp.json` |
| [Codex](#codex) | `bash scripts/setup.sh --client codex` | `~/.codex/config.toml` |
| [Antigravity](#antigravity) | `bash scripts/setup.sh --client antigravity` | `~/.gemini/config/mcp_config.json` |
| [T3 Code](#t3-code) | `bash scripts/setup.sh --client t3` | `~/.t3/userdata/settings.json` |

**How to read the client notes below.** Statements marked "observed" were seen on
real installs on 2026-11-30 (Claude Code 2.1.332, Codex CLI 0.156.1, Antigravity
CLI `agy` 1.5.20, T3 Code 0.1.13) and may be stale for a newer version; "per its
documentation" means taken from the client's docs, not tried here.

`scripts/` is this skill's folder: `<path-to>/crosspad-mcp/skills/crosspad/scripts/`
in a checkout of the repo. `setup.sh` can be run again safely: it never overwrites
a `crosspad` entry that exists (it prints what is there and exits 1, for Claude Code
too), exits 2 when it cannot edit a config file without risking it (and prints the
snippet to paste),
leaves a skill folder that is not its own alone, and appends to your config
instead of rewriting it. It never needs more than `bash` and `node`. Add
`--skills-only` to link the skills and skip the server, `--yes` to accept the
repo paths it proposes without asking.

## Before you start (every client)

1. **Node 20 or newer.** `node --version` must say `v20` or higher (nvm users:
   `nvm install 22 && nvm use 22`).
2. **The server on disk.** `setup.sh` points the client at a file, not at `npx`:
   a stdio server that takes longer than a few seconds to start is better
   launched from where it is installed, and `npx` has been seen to crash Claude
   Code's MCP client outright (see the next box). In a checkout of this repo
   run `npm install && npm run build` first and the script uses
   `<checkout>/dist/index.js`. Anywhere else it installs `crosspad-mcp-server`
   into `~/.local/crosspad-mcp` once (`CROSSPAD_MCP_ENTRY=<file>` names another
   entry file).
3. **Your repos.** The server assumes they live side by side under `~/GIT/`.
   If they do not, see "Environment variables" below.

> **If `crosspad_*` tools crash or never appear, skip npx.**
> `npx -y crosspad-mcp-server` works for most setups, but has been observed on
> at least one dev machine in this ecosystem to crash Claude Code's MCP client
> within about a second (`MCP error -32000: Connection closed`): npx's own
> startup chatter pollutes the stdio channel, which has to carry clean JSON-RPC
> only. The server is fine; only the launch wrapper is the problem. Use the
> direct `node <file>` form that `setup.sh` writes.

**Check that it worked** (same in every client): start a new session in your
platform-idf folder and ask

> run crosspad_doctor

You should get a list of checks (Python, the crosspad-hil version, the ESP-IDF
export, the simulator binary, USB ports), each either fine or with a `fix` line.
Failing checks for a toolchain you have not installed yet are normal on a fresh
machine; the point is that the tool answered. For a read-only check from a
shell, `bash scripts/doctor.sh` lists repos, Node, and, per client, a server
configured in two places.

## Claude Code

**Prerequisites:** Claude Code, Node 20+.

**The one command (the plugin: server and skills together):**

```bash
claude plugin marketplace add CrossPad/crosspad-mcp
claude plugin install crosspad@crosspad
```

`plugin/launch.mjs` installs the `crosspad-mcp-server` version of the plugin into
`~/.local/crosspad-mcp` (npm's output on stderr, so the npx problem above cannot
happen), takes the platform-idf checkout Claude was opened in
(`CLAUDE_PROJECT_DIR`) or `idf_root` from `~/.config/crosspad-mcp/config.json`,
`IDF_PATH` from `idf_path` there, and `<idf_root>/.venv`'s python for crosspad-hil
(only the configured checkout's: an opened project's `.venv` is never run). The
CrossPad installer (crosspad-apps `install/`) installs the plugin and writes that
file.

**Without the plugin** (`bash scripts/setup.sh`, or by hand):

```bash
npm i --prefix ~/.local/crosspad-mcp crosspad-mcp-server@latest
claude mcp add crosspad -- node ~/.local/crosspad-mcp/node_modules/crosspad-mcp-server/dist/index.js
```

or in a project's `.mcp.json` (the form the CrossPad repos track):

```json
{
  "mcpServers": {
    "crosspad": {
      "type": "stdio",
      "command": "node",
      "args": ["${HOME}/.local/crosspad-mcp/node_modules/crosspad-mcp-server/dist/index.js"]
    }
  }
}
```

A tracked `.mcp.json` must never carry one person's absolute path: it is shared
with everyone who clones the repo. Claude Code expands `${VAR}` and
`${VAR:-default}` in `command`, `args` and `env`, but **not nested**
(`${A:-${B}/x}` comes out mangled), so keep it flat and put per-machine choices
in local scope, which wins over the file. Re-run the `npm i --prefix` command to
pick up a new release. To point the server at repos that are not under `~/GIT/`,
add `--env CROSSPAD_IDF_ROOT=<path>` (and the other `CROSSPAD_*_ROOT`) to
`claude mcp add`; the variables are in "Environment variables" below.

**Check it:** restart Claude Code, then ask it to run `crosspad_doctor`.

**Quirks you will meet:**

- **Plugin and a manual entry together register the server twice** (a real
  collision in this project's history). Pick one. `bash scripts/doctor.sh` prints
  a `DUPLICATE:` line when it sees both. If you only want the skills without a
  second registration, link them: `bash scripts/setup.sh --client claude --skills-only`
  puts them in `~/.claude/skills`.
- A flash or a bootloader request opens a form (accept / decline) in the
  session. Observed on 2.1.332: `claude -p` (headless) cancels forms, so there the
  agent falls back to the token and `crosspad_confirm`. A decline is `CANCELLED_BY_USER`, and the
  agent must not retry it.
- Observed on 2.1.332: speaks the 2026-07-28 protocol with this server.
- `crosspad_devices` and `crosspad_doctor` carry the "always load" hint, which
  Claude Code honoured when observed: they are in context from the first message.
- **Developing crosspad-mcp itself:** register the checkout in local scope, so
  nothing user-specific lands in git:

  ```bash
  cd <path-to>/some-crosspad-repo
  claude mcp add -s local crosspad --env CROSSPAD_GIT_DIR=$HOME/GIT -- node <path-to>/crosspad-mcp/dist/index.js
  ```

  **After every `npm run build`, restart the Claude Code session** before
  assuming a fix landed. The server process loads `dist/` once; a rebuilt `dist/`
  does not hot-reload into a connected session. This is the single most common
  false alarm in this project: check whether the session predates the last build
  before looking anywhere else.
- Claude Desktop: put the same `mcpServers.crosspad` block (without `"type"`) in
  `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or
  `%APPDATA%\Claude\claude_desktop_config.json` (Windows).

## Codex

**Prerequisites:** Codex CLI (`codex --version`), Node 20+. Measured on Codex CLI 0.156.1.

**The one command:**

```bash
bash scripts/setup.sh --client codex
```

It appends this to `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`), leaving
the rest of the file as it is, and links the four skills into `~/.agents/skills/`:

```toml
[mcp_servers.crosspad]
command = "node"
args = ["<path-to>/crosspad-mcp/dist/index.js"]
```

(Repo paths it finds are added as a `[mcp_servers.crosspad.env]` table,
`CROSSPAD_IDF_ROOT = "..."` and so on. `codex mcp add crosspad -- node <file>`
writes the same table.)

**Check it:** `codex mcp list` shows `crosspad`. Start `codex`, ask it to run
`crosspad_doctor`. Skills: Codex reads `~/.agents/skills` (checked on 0.156.1:
`codex debug prompt-input` lists a skill placed there), so asking "how do I set
up the CrossPad toolchain" should bring in the `crosspad` skill.

**Quirks you will meet:**

- Observed on 0.156.1: Codex opens the session with the 2025 handshake. The
  server serves it, so nothing to do, but it is the older path.
- Observed: a flash or bootloader request shows a form (`true` / `false`).
  Decline it and the agent is told `CANCELLED_BY_USER` and does not retry.
- Observed: Codex did not honour the "always load" hint, so `crosspad_doctor` may
  not be in the first tool list it shows: name it in the prompt.
- Observed: a headless `codex exec` run needed
  `-c mcp_servers.crosspad.default_tools_approval_mode="approve"` to run a tool.

## Antigravity

**Prerequisites:** the Antigravity CLI `agy` (or the Antigravity app), Node 20+.
Measured on `agy` 1.5.20.

**The one command:**

```bash
bash scripts/setup.sh --client antigravity
```

It adds this to `~/.gemini/config/mcp_config.json` (an empty file, which `agy`
leaves behind, is fine; any other server in the file is kept) and links the four
skills into `~/.agents/skills/`:

```json
{
  "mcpServers": {
    "crosspad": {
      "command": "node",
      "args": ["<path-to>/crosspad-mcp/dist/index.js"]
    }
  }
}
```

`<workspace>/.agents/mcp_config.json` takes the same shape for one project only
(`env` and `cwd` are optional keys on the entry). By hand, `agy mcp add crosspad node <path-to>/crosspad-mcp/dist/index.js`
writes the same entry; `agy mcp list` shows it.

**Check it:** restart `agy`, then ask it to run `crosspad_doctor`. Skills:
Antigravity discovers `~/.agents/skills` from 1.5.16 on (its changelog; checked on
1.5.20, where `/skills` listed a skill placed there). On an older `agy`, link the
folders into `~/.gemini/config/skills/` too: `ln -s <path-to>/crosspad-mcp/skills/crosspad ~/.gemini/config/skills/crosspad`
for each of the four.

**Quirks you will meet:**

- **No confirmation form** (observed on 1.5.20). Antigravity cancels a form the moment it is shown, so
  a flash or bootloader request comes back as
  `outcome: "confirmation_required"` with a one-time token. The agent then calls
  `crosspad_confirm` with it (once, within 120 s, for exactly that call). That is
  expected, not an error. The `CROSSPAD_MCP_CONFIRM` setting forces this path
  everywhere (see [Configuration](../../../docs/USAGE.md#configuration)).
- **Tools are lazy** (observed on 1.5.20). Antigravity loads a server's tools on demand, so
  `crosspad_doctor` may not be in front of the agent until it asks. Per its
  documentation a tool can be made eager with `tools.<name>.eager` in its config.
- **A tool cap with many servers.** A user report on Google's AI developer forum
  mentions a cap of about 100 tools; Antigravity's documentation does not state
  one and it was not measured here. All 52 of ours would count towards any cap.
  If you run many servers, narrow ours: start the server with `--toolsets core,sim` (add
  `"--toolsets", "core,sim"` to `args`; `core` is always kept), or list the tools
  you want with `enabledTools` on the server entry (per its documentation; check
  the key against your version). `--read-only` removes every tool that writes.
- Observed on 1.5.20: a headless `agy -p` run needed
  `--settings '{"permissions":{"allow":["mcp(crosspad)"]}}'` to run a tool.
- Older versions failed to load a skill whose frontmatter had an unquoted `: `
  in a value. The skills here are quoted; keep that if you write your own.

## T3 Code

**Prerequisites:** T3 Code (measured on 0.1.13) and **the agent it runs**: Claude
Code, Codex or Antigravity, set up first with the sections above. Node 20+.

T3 Code is a front end: it starts another coding agent for each thread. It hands
that agent its own `mcpServers` **in addition to** the agent's own config
(per its documentation, `docs/user/tools.md`). So the same server in both places
loads twice.

**Configure the server in one place: the agent T3 Code runs.** On 0.1.13 that is
also the path that was seen to work. Observed 2026-11-30 on T3 Code 0.1.13: on
start it rewrote `settings.json` and the `mcpServers` key was no longer there, so
the server was never started through T3's own settings (checked with its own data
directory and with the default one). Its documentation says changes reach agent sessions
"when they next start", so a thread that was already open is a reason to try
again in a new one.

```bash
bash scripts/setup.sh --client codex          # or claude, or antigravity: the agent under T3 Code
```

To use T3 Code's own `mcpServers` anyway, `setup.sh --client t3` writes this into
`~/.t3/userdata/settings.json` (`$T3CODE_HOME/userdata/settings.json`; a server
name is lowercase letters, digits, `-`, `_`, at most 48 characters, per its documentation, `docs/user/tools.md`), refuses a file
it cannot edit without changing other lines, and links the skills:

```json
{
  "mcpServers": {
    "crosspad": { "command": "node", "args": ["<path-to>/crosspad-mcp/dist/index.js"] }
  }
}
```

If you do that, remove the entry from the agent's config, or the other way
round. `bash scripts/doctor.sh` prints
`DUPLICATE: crosspad-mcp is configured twice for T3 Code (...); remove the T3 Code entry`
when it finds both. That check follows T3 Code's documentation (its servers come on
top of the agent's own); layering was not measured here, since T3's own entry was
not seen working on 0.1.13.

**Check it:** in a T3 Code thread, ask the agent to run `crosspad_doctor`. If the
tool is missing, the server is not reaching that agent: configure the agent
itself. Without the GUI, observed on 0.1.13: `t3 serve`, `t3 project add` and
`t3 thread start --provider claudeAgent|codex --wait` run a prompt headless.

**Quirks you will meet:** the protocol, the confirmation form, what the agent sees
of an image a tool returns and the "always load" hint are all those of the agent
under it (its row above), not of T3 Code.

## Environment variables

Each repo path is individually configurable; unset paths fall back to
`$CROSSPAD_GIT_DIR/<repo-name>` (flat layout). Only repos that exist on disk
appear in tool results.

| Variable | Default | Purpose |
|----------|---------|---------|
| `CROSSPAD_GIT_DIR` | `~/GIT` | Base dir for the flat-layout fallback |
| `CROSSPAD_PC_ROOT` | `$GIT_DIR/crosspad-pc` | PC simulator repo |
| `CROSSPAD_IDF_ROOT` | `$GIT_DIR/platform-idf` | ESP-IDF platform repo |
| `CROSSPAD_ARDUINO_ROOT` | `$GIT_DIR/ESP32-S3` | Arduino platform repo |
| `CROSSPAD_CORE_ROOT` | `$GIT_DIR/crosspad-core` | crosspad-core (standalone) |
| `CROSSPAD_GUI_ROOT` | `$GIT_DIR/crosspad-gui` | crosspad-gui (standalone) |
| `CROSSPAD_STM_ROOT` | `$GIT_DIR/CrossPad_STM32_r2` (falls back to `$GIT_DIR/CrossPad_STM32_r20` if only that exists) | STM32 r20 firmware (build/flash/trace/symbol-search) |
| `IDF_PATH` | auto (`~/esp/esp-idf`) | ESP-IDF SDK path |
| `VCPKG_ROOT` | `~/vcpkg` / `C:/vcpkg` | vcpkg install (PC build deps) |
| `VCVARSALL` | VS2022 default | MSVC vcvarsall.bat (Windows only) |
| `CROSSPAD_REMOTE_PORT` | `19840` | Simulator remote-control TCP port |
| `CROSSPAD_REMOTE_HOST` | `127.0.0.1` | Simulator remote-control TCP host |

## Node version

The server requires Node >= 20 (`package.json` `engines`). If `npm test`/tooling
fails with errors like `styleText is not exported from node:util`, the system
Node is too old: use Node 22 (e.g. via nvm: `nvm use 22`).

## Transports

- **stdio** (default): the client starts the server. This is what every section
  above sets up.
- **HTTP**: `npx crosspad-mcp-server --http 3000` serves `http://127.0.0.1:3000/mcp`
  (loopback only, bearer token, no sessions). The README's "Transport" section
  and `docs/USAGE.md` explain it, with the per-client lines.

## Verify

```bash
bash scripts/doctor.sh         # repos/env resolve, server built, a server configured twice
```

Or read the `crosspad://workspace` MCP resource: detected repos, branches, dirty
counts and simulator status without a tool call.
