# Changelog

All notable changes to crosspad-mcp-server. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [12.1.0] — 2026-12-30

**Upgrading:** no tool is removed or renamed. If a script turns the simulator's
encoder with `crosspad_input action=encoder_rotate`, check the sign of `delta`:
it now turns the way the documentation says (see Changed).

### Security

- Dependencies past their published advisories: `ws` 8.23, `zod` 4.6.6 and
  `hono` 4.13.26 as the minimum, vitest and vite for the tests. With this `zod`
  the listed schemas write several plain types as `"type": ["number", "boolean"]`
  instead of `anyOf`, and a pair states its length; what the tools accept and
  return is the same.
- `crosspad_screenshot` no longer asks the simulator to write the PNG to a path:
  it takes the picture from the reply and writes the file itself (same
  directory, name sanitising and result). The simulator's control port is open
  to every local user, and its `screenshot` `file` option is being removed; this
  version works with simulators before and after that.

### Added

- `crosspad_run`: `isolated`/`instance` (own port and profile, silent, beside a
  person's CrossPad), `view`, `hires`, `resolution`, `follow`, `audio`,
  `fake_battery`, `headless`, `binary` (by name), and installed CrossPad copies.
- `crosspad_ui` and `crosspad_snapshot` work on the simulator (`target=sim`);
  `crosspad_ui action=tree` lists the screen's widgets in LCD pixels.
- `crosspad_input`: `power_click`, `power_hold`, `encoder_press` with `hold_ms`.
- `crosspad_apps platform=runtime`: `list`, `new`, `install`, `remove`.
- `crosspad_doctor`: the simulator's build tools, SDL2, Python and submodules,
  including the worktree that rewrote `core.worktree`.
- `port` on `crosspad_midi` (sim) and `crosspad_snapshot`.

### Changed

- **`crosspad_input action=encoder_rotate`: `delta` > 0 now is clockwise on the
  simulator**, as documented and as on the board; before it turned the other way.
- No fixed window coordinates: a simulator that does not report `lcd_origin`
  gives no `region="lcd"` crop.
- `before-after`: `esp_tour.py` and `esp_tour_diff.py` measure every app on the
  board (screens, opening times, memory, scroll cost, encoder focus) on two
  builds and say what differs.
- The `before-after` skill shoots every screen in its own headless instance
  (`sim_ctl.sh`, `sim_kit_shot.py` are gone) and covers the firmware size.

### Fixed

- `crosspad_build platform=idf` allows 45 min instead of 10: a first build on Windows
  takes about 18 and came back as a failure with no errors. A build that does hit
  the limit now says so in `errors`.
- `crosspad_log target=idf` on Windows: it started the Microsoft Store's
  `python3` placeholder and came back empty; it now runs ESP-IDF's Python, and a
  failed capture says why. `reset_to_boot` there held the board in reset for the
  whole capture; it now shows the boot log from the first line.
- `crosspad_kill` on Windows (`netstat`), and on kit builds holding a port.
- `crosspad_build platform=pc` no longer names a vcpkg toolchain that is not there.

## [12.0.0] — 2026-12-10

**Upgrading.** Plugin users get 12.0.0 when they update the plugin: it installs
the server package of its own version from npm on first start. Manual installs:
update the package or checkout and rebuild; the config entry stays the same.
Prompts, scripts and permission rules that name `crosspad_hil_triage` need that
name removed (see Breaking), and a `TYPESAFE_API_KEY` in the server's
environment can go.

### Breaking

- **`crosspad_hil_triage` is gone**, and `eval/hil-triage-live.mjs` with it. The tool sent a HIL
  report's summary, error, data and console tail to an outside service
  (`api.typesafe.ai`) for an advisory second opinion; the project no longer
  uses that service. Nothing replaces it: the exit code of a HIL run was
  always the verdict (0 passed, 1 firmware, 2 setup). `TYPESAFE_API_KEY` is
  no longer read. 53 tools.

### Security

- `crosspad_search_symbols` and the new text fallback run `git grep` with an
  argv list, not a shell string. The query was escaped for a POSIX shell, but
  `cmd.exe` on Windows does not honour `\"` inside quotes, so a query could
  end the quoted pattern there.

### Added

- `crosspad_doctor` has a `repos` check: which CrossPad repos are cloned, which
  are only checked out as a submodule of a cloned one (crosspad-core,
  crosspad-gui usually) and which are missing, with how to get them. It is
  always ok: most people need only some of the repos. `build_dirs` also names
  the board `crosspad.local.json` remembers. `crosspad_repo_status` stays git
  state and points at this check.
- `crosspad_symbol` answers `definition` and `references` without clangd: it
  falls back to the text index `crosspad_search_symbols` uses (definition hits;
  whole-word occurrences for references) and says so (`engine: "text"`,
  `approximate: true`, a note, the install hint). Other actions still answer
  `CLANGD_MISSING`. With clangd the result carries `engine: "clangd"` and the
  `clangd` path and where it was found.

### Changed

- Eval: scenarios in the repos-git, code-search and architecture areas are
  `shell_ok`: git and grep are a fine way to answer, so they pass on their answer
  checks and outcomes alone, lose their shell patterns, and their expected tools
  only feed the crosspad-first metric. New scenarios `repos-overview` and
  `repos-overview-pl` expect `crosspad_doctor`.

### Fixed

- `crosspad_build platform=pc` configures with `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON`;
  crosspad-pc never exported its own compile database (only a dependency did), so
  every `project=pc` lookup was empty.
- `crosspad_symbol` checks that the compile database holds the project's own
  sources; a database of dependency files only is `NO_COMPILE_COMMANDS` with the
  rebuild as the hint, not a `NOT_FOUND`.
- clangd discovery looks beyond PATH: ESP-IDF's esp-clang, emsdk, Homebrew and
  Xcode LLVM, the Windows LLVM install and the VS Code clangd extension's
  download. The doctor's `clangd` check names the one it found.

## [11.0.0] — 2026-12-02

**Upgrading.** Plugin users get 11.0.0 when they update the plugin once it is
released: the plugin installs the server package of its own version from npm on
first start. Nothing to configure, but Node >= 20 is needed. Manual installs
(Claude Code `claude mcp add`, Codex, Antigravity, T3 Code): update the package
or checkout and rebuild; the config entry stays the same. Anyone who started the
server with `--toolsets` or told an agent to call `crosspad_toolsets`: see the
first item below.

### Breaking
- **`crosspad_toolsets` is gone and every tool is listed from the start (54).**
  There is nothing to enable. `--toolsets a,b` / `CROSSPAD_TOOLSETS` still
  narrow the list, at startup only, and `--read-only` still hides every
  non-read tool. Clients that load tool schemas on demand find every tool.
  Drop any `crosspad_toolsets` call from your prompts
  and scripts.
- **The confirmation field in results is `outcome: "confirmation_required"`**
  (was `resultType`, a name the MCP protocol now uses itself). Anything that
  reads `resultType` must read `outcome`.
- **Node >= 20** (was 18). Install Node 20 or newer; 18 is no longer supported
  by the MCP SDK the server uses.
- **An unknown tool name is answered with a protocol error** instead of an
  `isError` result (behaviour of MCP SDK v2). A client or script that looked
  for `isError` on a misspelled or filtered-out tool name must now handle a
  protocol error (JSON-RPC error, "Tool ... not found"); a tool the startup
  filter left out is reported the same way.
- **The HTTP transport has no sessions any more** (no `Mcp-Session-Id`); every
  request stands alone. A client must not expect or send `Mcp-Session-Id`; a
  2025-era HTTP client that relied on server-initiated messages (a confirmation
  form) gets the one-time token instead.
- **`setup.sh` exits 1 when a `crosspad` server is already registered**, for
  Claude Code too (it used to exit 0). It still changes nothing; remove the
  entry yourself and re-run.
- **`next` in results is always an array of strings.** `crosspad_apps` and the
  legacy `crosspad_apps_install`, `crosspad_apps_remove`, `crosspad_apps_update`
  and `crosspad_apps_sync` returned `next` as one string (the
  `idf.py ... fullclean` reminder after an install, remove or update); it is
  now `["..."]`, the same field the follow-up hints use. A consumer that read `next` as text must read `next[0]`.

### Changed
- **MCP TypeScript SDK v2** (`@modelcontextprotocol/server`), MCP spec
  2026-07-28. Clients that open with the 2025 handshake (Codex CLI today) are
  still served, over stdio and over HTTP.
- **Danger-tier confirmation** (flash, bootloader/DFU, trace write/call): on a
  2026-07-28 connection the person gets a form through the protocol's
  multi-round-trip mechanism where the client shows one, over HTTP too. Observed
  on 2026-11-30: Claude Code (2.1.332) shows the form; Antigravity CLI (1.5.20)
  and headless runs cancel it instantly and get the token. An approval is
  bound to the exact arguments, single-use, and expires after 120 s. A decline
  or cancel that arrives faster than a person can read is not taken as a
  person's answer; the one-time token for `crosspad_confirm` is offered
  instead. On the 2025 handshake the behaviour is as before. `CROSSPAD_MCP_CONFIRM=form|token` is
  documented. The form leads with what is approved, in a first line of at most
  100 characters (the action, the file or address, the board), and the details
  follow; a client that cuts the text no longer cuts the part that says what is
  flashed. The form defaults to "no": its field declares `default: false`, so a
  client that pre-fills from the schema pre-selects the safe answer, and an
  accept without the field is not an approval.
- **Server instructions shortened to fit clients' limits.** Claude Code cuts a
  server's instructions at 4,096 characters (its MCP documentation); 10.3.0's
  were 4,553, so their end, the confirmation/safety paragraph, did not reach
  the model. They are now under 2,000, and one paragraph names the tool to
  reach for instead of each common shell command (idf.py, bench.py,
  crosspad-hil, a serial port, git status, grep). Every tool description now
  leads with what the tool does; `crosspad_devices`, `crosspad_doctor`,
  `crosspad_repo_status`, `crosspad_search_symbols`, `crosspad_architecture` and
  `crosspad_docs_search` ask Claude Code to load them upfront. Measured with the
  tool-choice eval: a deferred tool cannot be called in a session's first turn,
  so sessions ran grep or git beside the search that would have loaded it.
- **Log lines of long-running tools are no longer sent as logging
  notifications** (deprecated in the protocol): the tools send progress
  notifications when the caller asked for progress, and the apps tools return
  the last 40 lines of their log in the result (`log_tail`).
- **List results carry cache hints.**
- **License: GPL-3.0-or-later** (was MIT), like the rest of CrossPad.
  Releases up to 10.3.0 stay MIT.
- **Simulator tools address one instance by its control port.** `crosspad_run`,
  `crosspad_kill`, `crosspad_screenshot`, `crosspad_input`, `crosspad_stats` and
  `crosspad_settings_get/set` take `port` (default `CROSSPAD_REMOTE_PORT`, else
  19840). `crosspad_kill` stops the owner of that port, or an exact `pid`, and
  leaves a port holder that is not a CrossPad binary alone; it no longer sweeps
  every process running the binary (that is `all=true`), which took the user's
  own simulator with a test instance. `crosspad_run` takes `port` and `no_midi`
  and starts the simulator with `CROSSPAD_REMOTE_REQUIRED=1`, so one that cannot
  bind exits instead of running un-drivable.

### Added
- **`crosspad_workflow`: recipes the server executes, as one task.** `verify_change` claims the bench, builds, OTA flashes, waits out the trial boot (the running slot `confirmed` and `APP_SHA` equal to the sha256 of the built `CrossPad.elf`: the trap where a scenario resets the board inside the window and the old image comes back), runs the scenarios (default `smoke`; exit 2 is reported as a setup problem, not a verdict) and releases the bench whatever happened, with `firmware_left`. It asks once, at call time, through the same confirmation as `crosspad_flash` (danger tier; `dry_run` lists the steps and the preflight and is read-only). `new_app {id, name, visibility?}` (with `visibility` private or public it creates a GitHub repository and pushes the template there: danger tier, one confirmation naming owner, repo and visibility; local is the default) runs `idf.py app-new`, checks the registered name is at most 31 characters (`APP_START` reads `%31s`) and does fullclean + build; `install_app {app_name, ref?}` installs a registry app, checks `apps.json` and builds (mutate-host). `recipe=list` shows each recipe's steps and parameters; a parameter a recipe does not know is refused, never dropped. Each step is `{step, ok, evidence, ms}`; the first failed gate stops the run.
- **`crosspad_guide {task}`**: which tool or recipe a task wants, which ones to avoid and why, and what is not possible, from a table in code (platforms, flash transports, the trial boot, deferred tool schemas, the 31-character app name, BLE has no OTA ...), English and Polish phrasings.
- A good idf build now suggests `crosspad_workflow recipe=verify_change` first; an ESP flash points at the trial boot and the recipe. Both new tools load upfront (`anthropic/alwaysLoad`). The eval has `recipe-verify-change`, `recipe-new-app` and `recipe-install-app`; `multi-build-flash-verify` accepts the recipe, and the live-board hook allows `crosspad_workflow` only as `recipe=list` or `dry_run`.
- **A link to the tool's documentation on every tool and every result.** Each tool in `tools/list` carries `_meta["crosspad.app/docs"]` and the server names the reference page as its `websiteUrl`. An ordinary result carries the link in `_meta` only (no tokens spent); an error or a confirmation also carries it as a `docs` field (the text stays pure JSON), the confirmation form ends with a `Docs:` line, and the update notice links the release notes.
- **A per-tool reference**, `docs/TOOLS.md`: each tool's parameters, what it asks first, what it returns and one valid call, generated from the server's own tool list and linked from the catalog.
- **A daily update check.** The server asks npm once a day, in the background,
  whether a newer `crosspad-mcp-server` exists (one GET for the latest version
  number, nothing about you or your project; silent offline). `crosspad_doctor`
  shows `update`, and the first successful tool result of a run carries a
  `notice` telling the agent to tell you, with the command for how this copy was
  installed (plugin, npm prefix or global, git checkout). It never installs
  anything. `CROSSPAD_MCP_UPDATE_CHECK=0` turns it off.
- **`--http-allowed-host <name>` / `CROSSPAD_MCP_ALLOWED_HOSTS`** let the HTTP
  transport sit behind a TLS-terminating proxy or tunnel. Requests with a
  foreign `Origin` are refused. README has a "Transport" section.
- **Install paths for Codex CLI, Antigravity and T3 Code:**
  `setup.sh --client claude|codex|antigravity|t3 [--skills-only]`, skills
  linked into `~/.agents/skills`, and `doctor.sh` reports a server configured
  twice. `skills/crosspad/reference/install.md` has a section per client.
- **`eval/run.mjs`**, a headless runner for the tool-choice eval (every tool
  call is denied by construction).
- **`crosspad-trace`** — the SWD tracer without an MCP client. Runs the trace
  doctor, starts the trace and its dashboard on :7373 and opens the browser;
  Ctrl+C stops the daemon and frees the probe. When a tracer dashboard already
  answers on the port (an MCP session, another `crosspad-trace`) it opens that
  one and starts no second pyOCD. A new trace asks the bench lease first, as
  `crosspad_trace start` does (holder `$CROSSPAD_BENCH_HOLDER`, default
  `crosspad-trace`). `--signals`, `--port`, `--no-open`; exit `0` ok, `1` no
  ST-Link or the trace failed, `2` setup (venv, ELF, port, flag, bench busy).
- **Bench lease: `crosspad_bench_claim`, `crosspad_bench_release`,
  `crosspad_bench_status`** (toolset `core`). Several sessions share one
  CrossPad, and a session opening its CDC port or flashing it broke whoever was
  mid-test. crosspad-hil
  1.6.0 keeps a lease per board — one holder, a queue, the firmware left on the
  board, expiry after a ttl without renewal — and refuses board ops of anyone
  else with `BENCH_BUSY`, naming the holder and their ETA. The holder a session
  claimed with is sent with every daemon op (`HilDaemon.benchHolder`), so the
  hardware tools pass it without new parameters; `crosspad_flash` (uart, STM)
  and `crosspad_trace` (start/write/call/device_state) check the lease
  themselves before touching the board. The server instructions tell a session
  to claim before any hardware call.
- `crosspad_input action=drag` (x1,y1,x2,y2, space, ms, steps, rest_ms) and
  `crosspad_stats view=top_bar` expose the simulator's `drag` and `top_bar` verbs.
- **Results suggest the next call (`next`).** A successful result can now carry
  `next`: at most two one-line suggestions for what to call after it, in the
  structured content and the text block alike. A board in the audio USB profile
  gets the call that brings back the CDC profile, a finished build the flash
  or run that follows it, an ESP flash the smoke run, a running trace
  `crosspad_trace action=read`. They are suggestions, never run for you; errors
  and confirmations carry none. Every tool's output schema declares `next` (and
  a `notice` field later releases use), which adds about 6 kB to `tools/list`.

### Fixed
- **A session that ends mid-run no longer leaves the board busy.** When the server's stdin closes, or it gets SIGTERM/SIGINT or its HTTP server closes, it cancels every job still working (a HIL scenario is stopped through the daemon's `task.cancel`) and releases the bench lease it claimed (`firmware_left: "unchanged (session ended)"`), bounded to 5 s; the eval's board check waits up to 5 min for a busy port.
- **Smaller truths.** The flash confirmation lists its details one fact a line (Version, File, the full SHA-256, Device or Probe, Transport, each warning), so a client that cuts a long line no longer hides the version; an STM32 approval is bound to the ST-Link it named; a `next` hint never names a tool the server does not list; a raw `crosspad_cdc` line with a CR or LF is refused; `crosspad_trace` declines read `CANCELLED_BY_USER`; a trailing `--http-allowed-host` with no value is a start-up error; the `crosspad_test_run` example names a tag that exists; the Codex HTTP example is valid TOML.
- **A confirmation request from `crosspad_flash`, `crosspad_hil_run`, `crosspad_doctor` and `crosspad_apps` is no longer an `isError` result.** It is a
  question, as `crosspad_cdc` already answered it; a model read the flagged one as a failed flash.
- **A `confirm: true` policy rule on a tool that does not ask was silently ignored.** The docs now name the eleven tools that act on one
  (`crosspad_flash`, `crosspad_cdc`, `crosspad_trace`, `crosspad_hil_run`, `crosspad_console`, `crosspad_ui`, `crosspad_midi`,
  `crosspad_usb_mode`, `crosspad_audio_route`, `crosspad_apps`, `crosspad_task`), and start-up prints one stderr line for each such rule that
  matches none of them. `crosspad_task` declares the confirmation fields in its output schema, so a validating client no longer refuses its token result.
- **`crosspad_repo_status` and six other tools no longer return fields missing from their output
  schema, which validating clients refused** (Claude Code, the MCP client library: error -32602, the
  whole result lost). The schemas of `crosspad_repo_status` (`crosspad_pc_mode`, `submodule_sync`),
  `crosspad_repo_diff` (`parent_repo`), `crosspad_search_symbols` (`query`, `kind_filter`, `results`,
  `total_matches`), `crosspad_interface_implementations` (`interface`, `defined_in`),
  `crosspad_capabilities` (`flags`), `crosspad_check` (`needs_reconfigure`, `exe_age_seconds`,
  `submodule_changes`, `new_source_files`) and `crosspad_trace` (`results` for write, `r0` and `decoded` for call) now declare
  what the code returns; a trace call no longer returns the tracer's protocol fields `type` and `id`. A result with a field its schema lacks now loses that field from
  `structuredContent` (the JSON text keeps it, stderr names it once) instead of being refused; the test
  suite sets `CROSSPAD_MCP_STRICT_OUTPUT=1`, where such a result fails the test that produced it.
- **`crosspad_console action=open` with `reset` is a stimulus**, so `--read-only` no longer allows a board reboot; `open` without `reset` stays a read. The same holds for `crosspad_log` with `reset_to_boot` (a stimulus; the passive capture stays a read) and `crosspad_doctor action=restart_daemon` (mutate-host: refused, with or without a confirmation token).
- **The Claude Code plugin starts its server.** Its `.mcp.json` ran
  `dist/index.js` from the plugin's checkout, which has no `dist/` (built
  files are not in git), so the plugin brought skills and no tools.
  `plugin/launch.mjs` now installs the plugin's version of
  `crosspad-mcp-server` from npm into `~/.local/crosspad-mcp` on first start
  (npm's output on stderr, stdout stays the MCP channel) and starts it. It
  fills in `CROSSPAD_IDF_ROOT` from the project Claude was opened in when that
  is a platform-idf checkout (or `idf_root` in the user config), `IDF_PATH`
  from `idf_path`, and crosspad-hil's python from `<idf_root>/.venv` (the
  configured checkout only: an opened project's `.venv` is never run). npm
  runs from its own `npm-cli.js` without a shell, so an `npm.cmd` in the
  project cannot stand in for it on Windows.
- **Danger-tier confirmations work in clients that cancel the form unseen.** Older
  Claude Code releases and the 2025 handshake (Claude Code 2.1.332 shows the form on
  the 2026-07-28 one), and today Antigravity CLI and headless runs, declare MCP
  elicitation and answer every form with `decline` at once, without showing it: `crosspad_flash` and `crosspad_trace write` came back "declined by the
  user" although nobody had seen a thing. A decline faster than a person can
  read (500 ms, `CROSSPAD_MCP_ELICIT_MIN_MS`) is no longer an answer: the call
  returns `confirmation_required` with a one-time token, and the new
  **`crosspad_confirm(token)`** (core toolset, `destructiveHint`) runs exactly
  that call -- through the client's own permission prompt, which is where the
  person approves. Clients that show the form (Codex) are unchanged; a person's
  decline still declines. Tokens stay single-use, 120 s, bound to the exact
  arguments and board. Every `confirmation_required` result says why the form
  was not used (`elicitation: {declared, action, ms, why_token}`), the server
  logs the client's `clientInfo`/capabilities at initialize, and the flash
  summary carries the file's SHA-256 and the ST-Link it goes through.
  `crosspad_confirm` takes the summary too and runs nothing unless it matches
  the token's action, so the permission prompt shows what is approved. A
  flash token is bound to the image's SHA-256, re-checked right before
  writing (`FIRMWARE_CHANGED`). `CROSSPAD_MCP_CONFIRM=form` keeps every decline
  a decline, for a client that pre-approves tools.
- **`crosspad_cdc raw` returns the lines a reply continues on.** The firmware
  sends them starting with a space (`COREDUMP_INFO` ` bt:`/` exc:`, `RESET_LOG`
  ` #n` rows). crosspad-hil#20 collects them into `more_lines`, and the tool now
  passes that field on instead of dropping it. The new optional `follow` asks for
  them on a verb the catalog does not mark `continuation`; it is sent only when
  given, because a daemon older than crosspad-hil#20 does not know it. Against
  such a daemon the reply simply has no `more_lines`.
- The HTTP transport validates the `Host` header itself (the SDK option it
  relied on is deprecated), and its responses carry no CORS headers (pinned by
  a test).
- **The npm package ships `docs/` and `CHANGELOG.md`.** The bundled skills
  link to `docs/USAGE.md`, which an npm install (the plugin's, or the one
  `setup.sh` makes) did not contain, so an agent following the link found
  nothing. The tool reference there is now generated from the server's own
  tool list (`npm run docs:tools`), and a test fails when it drifts or when a
  shipped page links to a file the package does not ship.

### Not in this release
- Remote testing itself: file results (captures, CSV, logs) are still paths on
  the server's machine, there is no per-caller identity and no OAuth, and who
  confirms a danger-tier call made from another machine is undecided.
- The MCP tasks extension; the server's own `crosspad_task` is unchanged.
- T3 Code's own `mcpServers` forwarding was not observed working on 0.1.13;
  configure the agent it runs.

## [10.3.0] — 2026-09-23

### Fixed
- **The server starts when run through its bin** — `npx -y crosspad-mcp-server`,
  a global install, and every MCP client configured with the package name.
  Entry-point detection compared `import.meta.url` with `process.argv[1]` as
  strings; through the `node_modules/.bin` symlink they differ, so `main()`
  never ran: the banner printed and the process exited without answering
  `initialize`. Now compared by real path (`src/entry.ts`), with tests for the
  symlinked start. Found by the CrossPad installer's own MCP check.

### Added
- **`crosspad_hil_triage`** (toolset `hil`, tier read): an advisory second
  opinion on a finished HIL report from TypeSafe's System One model (Jev).
  Takes a `report.json` path, a work directory or a finished `crosspad_hil_run`
  task and returns typed answers, never prose: `cause` ∈ {passed_clean,
  firmware_regression, bench_environment, known_baseline, inconclusive} with
  its probability distribution, `exit_code_consistent` and `board_reset` as
  probabilities. The exit code stays the verdict. The report's summary, error,
  data and the console tail are sent to `api.typesafe.ai` together with the
  bench's known failure signatures; needs `TYPESAFE_API_KEY` in the server's
  environment. `eval/hil-triage-live.mjs` runs the questions against real
  reports.
- **`crosspad_search_symbols` covers `crosspad-hil`**: the Python host repo is
  discovered at `$CROSSPAD_GIT_DIR/crosspad-hil` (`CROSSPAD_HIL_ROOT` to
  override), joins workspace/status/diff, and `*.py` `class`/`def`/`async def`
  definitions are matched; `.venv`, `venv` and `__pycache__` are skipped.
- **STM preflight reads the image's CPFW descriptor** (offset 0x100): reports
  the firmware version, register-map protocol and the PCB revision the image
  was built for, and warns when a `.bin` carries no descriptor. The board
  revision shown for SWD/DFU is now the image's own, not the ESP build dir's.

## [10.2.0] — 2026-09-02

### Added
- **`crosspad_doctor action=restart_daemon`** — stops and restarts the
  crosspad-hil daemon. It is how a newly installed `crosspad-hil`, or a
  scenario added to an editable install, becomes visible without
  restarting this server, and it is the repair for a daemon that has
  accumulated OS resources. Open `console`/`cdc` handles do not survive a
  restart, so the call asks for confirmation when the daemon is holding
  any.
- **`hil_daemon` doctor check** — the daemon reported as a process: pid,
  uptime, ops served, open handles by kind, ALSA sequencer clients and
  open fds, read from the new `serve.stats` op. It fails once the ALSA
  sequencer clients pass the budget, which is the leak shape that used to
  surface only as an unrelated program failing to start.
- **Idle recycling.** A daemon that has been idle and is holding no handle
  is stopped; the next request starts a fresh one. A daemon over the ALSA
  client budget is stopped as soon as it is idle, rather than at the
  15-minute mark.

### Changed
- Requires `crosspad-hil` ≥ 1.1.0 (`package.json` → `hilVersion`), which is
  the first version with `serve.stats` and with the sequencer-client leak
  fixed in both `MidiIO.close()` and device discovery.

## [10.1.2] — 2026-08-31

### Fixed
- **`plugin.json` version was out of sync with `package.json`** in the
  10.1.1 tag — `release.test.ts`'s lockstep guard caught it right after
  the tag went out, but 10.1.1 was already published to npm by then.
  10.1.1 stays as-is (npm doesn't allow overwriting a published version);
  this release carries the fix forward.

## [10.1.1] — 2026-08-31

### Added
- **`LICENSE` file (MIT)**, matching the `license` field already declared
  in `package.json`.

## [10.1.0] — 2026-08-30

Clicks in the simulator land where the screenshot says (#26). Needs a
crosspad-pc built from `b4e22bf` or later for the new fields; an older
simulator is detected and refused rather than clicked in the wrong place.

### Added
- **`crosspad_input action=click` takes LCD coordinates.** `space` is
  `lcd` by default — the 320x240 panel, the space a `region='lcd'`
  screenshot, `ENC_GROUP` labels and the UI code use — or `window` for
  pixels of a full-window capture. The simulator converts; nothing is
  hardcoded on this side.
- **`hold_ms` on `click`** (default 120). The simulator polls the pointer
  every ~30 ms and samples only the button state, so a down and an up pushed
  in the same tick were never a click at all — list rows and buttons, the
  widgets `click` is for, silently did nothing while the tool answered
  `ok`. The release is now a one-shot LVGL timer on the simulator.
- **The click reply says what it hit.** `response.hit` is the LVGL object
  class and LCD-space rect the press is delivered to (`null` = nothing under
  the pointer), with `window`, `lcd` and `in_lcd` for where it landed. A click
  on empty background no longer looks like a click on a widget.
- **`crosspad_screenshot` reports `lcd_origin` and `scale`**: where the panel
  sits in the returned image, so a pixel in a `full` capture converts to an
  LCD coordinate deterministically. The LCD crop uses the geometry the
  simulator reports (zoom-aware) instead of a constant.

### Changed
- Simulator (crosspad-pc): the LCD rectangle has one owner,
  `Stm32EmuWindow::LCD_*`; the remote server's own `region: "lcd"` crop was
  18 rows stale and now reads it too.

## [10.0.1] — 2026-08-28

Docs only. No tool, schema or behaviour change.

### Changed
- **README is an introduction now.** It opens with what you can ask for —
  eight real prompts and what runs underneath — a hero diagram, the one-line
  install, the toolset map and per-role entry points. The full reference
  (every install path, every tool and toolset, resources, configuration,
  transport, the v9 → v10 migration table) moved verbatim to
  `docs/USAGE.md`.
- Removed the last references to the scaffold tool, which no longer exists
  (app generation is `idf.py app-new` in platform-idf).
- Closed the April backlog on GitHub: 13 issues were already implemented,
  three are not planned (#8, #11, #13), one superseded (#12).

## [10.0.0] — 2026-08-28

Breaking. The server stops being a bag of shell wrappers and becomes a thin,
safe front over the [crosspad-hil](https://github.com/CrossPad/crosspad-hil)
daemon (`hilVersion` 1.0.0, spawned as `python -m crosspad_hil.serve`).

### Added
- **Toolsets.** `tools/list` starts with the `core` toolset only (8 tools).
  Everything else is registered disabled and enabled on demand with
  `crosspad_toolsets action=enable toolset=<name>`, `--toolsets a,b` or
  `CROSSPAD_TOOLSETS`. Toolsets: `core`, `device`, `hil`, `sim`, `code`, `git`,
  `apps`, `trace`.
- **Policy tiers and confirmations.** Every tool has a tier
  (`read`/`stimulus`/`mutate-host`/`danger`); annotations are derived from it.
  Danger-tier calls return `resultType="confirmation_required"` with a
  120 s `confirm_token` instead of acting, or ask the client directly when it
  supports elicitation. `--read-only` / `CROSSPAD_MCP_POLICY=readonly` hides
  every non-`read` tool.
- **Device tools over the daemon**: `crosspad_console` (boot log, `expect`,
  parsed snapshot, log file as a `resource_link`), `crosspad_cdc` (typed verbs
  from `verbs.py`), `crosspad_ui` (drive the encoder by snapshot ref),
  `crosspad_snapshot`, `crosspad_doctor`, `crosspad_usb_mode`, `crosspad_task`.
- **Handles and jobs.** `con_N` / `cdc_N` / `snap_N` / `task_N` are explicit;
  long operations (build, flash, scenarios) run as jobs polled through
  `crosspad_task {status|wait|cancel|list}` and keep results for 1 h.
- **Resources**: `crosspad://devices`, `crosspad://device/{id}/state`,
  `crosspad://device/{id}/console/log`, `crosspad://cdc`, `crosspad://sysex`,
  `crosspad://hil/catalog` (the last three cached for 1 h).
- **Eval harness** (`eval/tasks.json`, `eval/grade.ts`) for the meta-bug in
  `todo.md`: 10 recorded-transcript tasks that fail when the model shells out
  instead of calling a `crosspad_*` tool.
- **Safe DFU write order** in `crosspad_flash target=stm method=dfu`: erase
  flash page 0, program the tail, program page 0 last — a flash interrupted
  anywhere before the final 2 KB page re-enters DFU on a plain USB replug via
  the G0 ROM's empty check (verified on hardware). Pairs with STM firmware
  v1.1's post-DFU autorestart and BOOT0-pin backstop.

### Changed
- `crosspad_devices` enumerates through the daemon (`devices.list`): USB mode,
  paired STM32 bridge, MIDI ports and the UAC2 card, not just a serial list.
- `crosspad_flash` always returns a preflight (USB mode, port role, firmware
  mtime vs sources, bin version, board rev) and runs as a job.
- `crosspad_midi` and `crosspad_audio_route` talk to the daemon instead of
  shelling out to `amidi`; `crosspad_midi` gained `target: device|sim`.
- No `execSync`/`spawnSync` on the request path: `crosspad_repo_status` runs its
  per-repo git calls concurrently (limit 4) and every subprocess honours
  cancellation.

### Fixed
- **The HTTP transport was open**: `--http` bound 0.0.0.0 with no token and no
  Host check. Now loopback-only with a bearer token (generated and printed when
  unset) and DNS-rebinding protection.
- `crosspad_trace` `write`/`call` are danger tier with honest annotations —
  they poke SRAM and halt the core, and now confirm like every other danger
  verb.
- The stdio server exits when its only client closes the pipe, instead of
  piling up orphaned servers each holding a live crosspad-hil daemon (and a
  board handle) built from stale code.
- Error results no longer violate the tools' closed output schemas (the
  `details` field every error carried was undeclared, so real clients rejected
  the first error they saw); the test fake now validates input and output the
  way the SDK does, which is what had hidden all of the above.

### Removed
- The v9 inline device enumeration (`listDevices()` on the tool path).
- `logging/message` server logs (deprecated in MCP 2026-07-28); progress goes
  through `notifications/progress`.

### Requires
- `crosspad-hil` ≥ 1.0.0 on the interpreter named by the `hil_python` config
  key / `CROSSPAD_HIL_PYTHON` (falls back to the tracer's python, then
  `python3`). `crosspad_doctor` reports the version mismatch.

## Before 10.0.0

Tool renames in the majors before this changelog started, for a prompt or
script written against one of them.

- **v7 → v8**: platform and transport became arguments. `crosspad_build_pc` /
  `crosspad_build_idf` → `crosspad_build platform=pc|idf`; `crosspad_run_pc`,
  `crosspad_kill_pc`, `crosspad_check_pc` → `crosspad_run`, `crosspad_kill`,
  `crosspad_check` with `platform=pc`; `crosspad_flash_uart` /
  `crosspad_flash_ota` → `crosspad_flash transport=uart|ota`.
- **v6 → v7**: one tool per kind of event. `crosspad_pad_press`,
  `crosspad_pad_release`, `crosspad_encoder_rotate`, `crosspad_encoder_press`,
  `crosspad_encoder_release`, `crosspad_click`, `crosspad_key` →
  `crosspad_input action=…`; `crosspad_midi_note_on`, `crosspad_midi_note_off`,
  `crosspad_midi_cc`, `crosspad_midi_program_change` → `crosspad_midi type=…`;
  `crosspad_log_pc`, `crosspad_log_idf` → `crosspad_log target=…`.
  `crosspad_scaffold_app` and `crosspad_test_scaffold` were removed.
