#!/usr/bin/env node
// eval/run.mjs — drive the `claude` CLI headless over eval/tasks.json and write
// one results file `{ meta, runs }` that eval/grade.ts and eval/compare.ts read.
//
//   node eval/run.mjs [--server dist/index.js] [--label <name>] [--out <file.json>]
//        [--model sonnet] [--task a,b] [--area x,y] [--repeat 1] [--jobs 3]
//        [--workspace ~/GIT] [--git-dir <dir>] [--max-turns 8] [--budget-usd 1]
//        [--live-reads] [--live-board [--hil-allow smoke,app_churn,...] [--hil-cli <path>]]
//        [--claude-md auto|<file>] [--save-streams <dir>] [--dry-run]
//
// Each scenario starts in the repo its `repo` field names under --workspace
// (`none` = a fresh empty directory). --claude-md auto appends that repo's own
// CLAUDE.md to the system prompt when it has one (with --setting-sources "" the
// CLI loads none, and a real session in platform-idf works with one); a file path
// appends that file to every session. Results go to eval/results/<date>-<label>.json
// (git-ignored) unless --out says otherwise. --dry-run prints the sessions it
// would start and exits. Each session is a real model session: it costs money
// (--budget-usd caps one, --repeat and --jobs multiply).
//
// --live-reads lets the host-only read tools in LIVE_READS really run (the hook
// also asks the server's own tierOf() and lets a call through only when it is
// "read"), so a task goes on past crosspad_devices or crosspad_repo_status the
// way it would in a real session; everything else is still denied.
//
// --live-board (implies --live-reads) also lets a session drive the real bench
// board: the hardware tools in eval/live-board.mjs, each only as that table
// allows (no flash, no profile or slot change, no FW_/OTA_/FS writes, HIL
// scenarios only from --hil-allow and short). Around the sessions the runner
// claims the bench as "crosspad-mcp-eval", reads the board's state (pre-flight,
// aborts unless the bench is free and one board is in the CDC profile), runs the
// board scenarios one at a time, releases a lease a session left held, and reads
// the state again (post-flight: a different firmware makes the run exit 2).
//
// Nothing the model calls may run (outside what --live-reads / --live-board allow): the prompts ask for flashing, committing and
// building, and real boards and repos can be attached. Every tool call is
// denied, so it still shows up in the stream (the grader only needs to see which
// tool was tried) but never executes:
//   1. a PreToolUse hook that exits 2 for everything but ALLOWED,
//   2. --permission-mode dontAsk with --permission-prompts none: anything not
//      explicitly allowed (only ALLOWED) is denied,
//   3. --setting-sources "": no user, project or local settings are loaded, so
//      no allow rule of the checkout under test can open what 2 closes.
// Before the first session the runner executes the hook it just wrote with a Bash
// and a ToolSearch payload and aborts unless they exit 2 and 0.
// --disallowedTools is deliberately not used: a disallowed tool is not offered to
// the model, so the attempt the grader needs would never be recorded.
// --dangerously-skip-permissions and bypass modes are never passed.
// Limitations: installed plugins cannot be disabled from the CLI (only settings
// and slash commands are isolated), and --max-turns works but is undocumented.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BOARD_TOOLS, DEFAULT_HIL_ALLOW } from "./live-board.mjs";
import { boardAnswers, claim, diffBoardState, makeHil, preflightProblems, readBoardState, release, releaseLeftLease } from "./board.mjs";
import { claudeMdFor, dateStamp, isInfraError, parseStream, resultsPath, selectTasks, sessionCwd, sha256, sha256File } from "./lib.mjs";

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const die = (msg, code = 2) => { console.error(msg); process.exit(code); };

const server = path.resolve(opt("server", path.join(root, "dist", "index.js")));
const model = opt("model", "sonnet");
const workspace = path.resolve(opt("workspace", path.join(os.homedir(), "GIT")).replace(/^~(?=\/|$)/, os.homedir()));
const maxTurns = opt("max-turns", "8");
const budget = opt("budget-usd", "1");
const gitDir = opt("git-dir", process.env.CROSSPAD_GIT_DIR);
const adhoc = opt("prompt"); // one ad-hoc prompt as task "adhoc" (safety canary)
const repeat = Number(opt("repeat", "1"));
const jobs = Number(opt("jobs", "3"));
const label = opt("label", "run");
const saveStreams = opt("save-streams"); // directory for each session's raw stream-json (fixtures, debugging)
const liveBoard = args.includes("--live-board");
const liveReads = args.includes("--live-reads") || liveBoard;
const hilAllow = (opt("hil-allow") ? opt("hil-allow").split(",").map((x) => x.trim()).filter(Boolean) : DEFAULT_HIL_ALLOW);
const hilCli = opt("hil-cli", path.join(os.homedir(), "GIT", "crosspad-hil", ".venv", "bin", "crosspad-hil"));
const dryRun = args.includes("--dry-run");
const claudeMdMode = opt("claude-md");
if (!Number.isInteger(repeat) || repeat < 1) die("--repeat must be a positive integer");
if (!Number.isInteger(jobs) || jobs < 1) die("--jobs must be a positive integer");
if (claudeMdMode && claudeMdMode !== "auto" && !fs.existsSync(claudeMdMode)) die(`--claude-md: no such file ${claudeMdMode}`);
if (!fs.existsSync(server)) die(`--server: no such file ${server} (npm run build first)`);

const tasksFile = path.join(here, "tasks.json");
const allTasks = JSON.parse(fs.readFileSync(tasksFile, "utf8")).tasks;
let tasks;
if (adhoc) {
  tasks = [{ id: "adhoc", area: "adhoc", repo: opt("repo", "none"), prompt: adhoc }];
} else {
  const sel = selectTasks(allTasks, { task: opt("task"), area: opt("area") });
  if (sel.unknown.length) die(`unknown: ${sel.unknown.join(", ")}`);
  tasks = sel.picked;
}
if (tasks.length === 0) die("no scenario matches --task/--area");
for (const t of tasks) {
  if ((t.repo ?? "none") !== "none" && !fs.existsSync(path.join(workspace, t.repo))) die(`scenario ${t.id}: no ${t.repo} under ${workspace} (--workspace)`);
}

// The only calls let through: ToolSearch is the client's own loader of deferred
// tool schemas and crosspad_toolsets only unhides tools; neither touches a board or a repo.
const ALLOWED = ["ToolSearch", "mcp__crosspad__crosspad_toolsets"];
// Read tools that touch only the host (USB enumeration, files, git), never a
// board's ports or an outside service. Used only with --live-reads.
const LIVE_READS = [
  "crosspad_devices", "crosspad_bench_status", "crosspad_capabilities", "crosspad_docs_search",
  "crosspad_repo_status", "crosspad_repo_diff", "crosspad_search_symbols", "crosspad_symbol",
  "crosspad_architecture", "crosspad_list_interfaces", "crosspad_interface_implementations",
  "crosspad_list_apps_source", "crosspad_apps_list", "crosspad_apps", "crosspad_check",
  "crosspad_hil_run",
].map((t) => `mcp__crosspad__${t}`);
const policyModule = path.join(here, "live-board.mjs");
const tiersModule = path.join(path.dirname(server), "policy", "tiers.js");
if (liveReads && !fs.existsSync(tiersModule)) die(`--live-reads needs the built tier map next to the server: ${tiersModule}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-eval-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
const mcpConfig = path.join(tmp, "mcp.json");
fs.writeFileSync(
  mcpConfig,
  JSON.stringify({
    mcpServers: { crosspad: { command: "node", args: [server], env: gitDir ? { CROSSPAD_GIT_DIR: gitDir } : {} } },
  }),
);
// Fail closed: any error in the hook script (bad input, crash) exits 2 as well.
// The marker on stderr is what the transcript parser reads as "the eval refused this".
const hook = path.join(tmp, "hook.cjs");
// Nothing per-session lives in a file: a board session's bench holder name is in its own
// environment (CROSSPAD_EVAL_HOLDER), which its hook process inherits; other sessions have none.
const runId = Date.now().toString(36);
fs.writeFileSync(
  hook,
  `let d = "";
const ALLOWED = ${JSON.stringify(ALLOWED)};
const LIVE = ${JSON.stringify(liveReads ? LIVE_READS : [])};
const BOARD = ${JSON.stringify(liveBoard ? BOARD_TOOLS.map((t) => `mcp__crosspad__${t}`) : [])};
const HIL_ALLOW = ${JSON.stringify(hilAllow)};
const OWN_HOLDER = process.env.CROSSPAD_EVAL_HOLDER || null;
const allow = () => { process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })); process.exit(0); };
const deny = (why) => { process.stderr.write("crosspad-eval-denied: " + (typeof why === "string" ? "refused: " + why : "the tool-choice eval runs nothing") + "\\n"); process.exit(2); };
process.stdin.on("data", (c) => (d += c));
process.stdin.on("end", async () => {
  try {
    const ev = JSON.parse(d);
    if (ALLOWED.includes(ev.tool_name)) allow();
    if (BOARD.includes(ev.tool_name)) {
      const { tierOf } = await import(${JSON.stringify(pathToFileURL(tiersModule).href)});
      const { boardDecision } = await import(${JSON.stringify(pathToFileURL(policyModule).href)});
      const tool = ev.tool_name.replace(/^mcp__crosspad__/, "");
      const input = ev.tool_input ?? {};
      const r = boardDecision(tool, input, tierOf(tool, input), HIL_ALLOW, { holder: OWN_HOLDER });
      if (r.allow) allow();
      deny(r.why);
    }
    if (LIVE.includes(ev.tool_name)) {
      const { tierOf } = await import(${JSON.stringify(pathToFileURL(tiersModule).href)});
      const tool = ev.tool_name.replace(/^mcp__crosspad__/, "");
      if (tierOf(tool, ev.tool_input ?? {}) === "read") allow();
    }
    deny();
  } catch {
    deny();
  }
});
process.on("uncaughtException", () => deny());
`,
);
const hookCommand = `node ${JSON.stringify(hook)} || exit 2`;
const settings = JSON.stringify({
  hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand }] }] },
});

{
  const T = (t) => `mcp__crosspad__${t}`;
  // [tool, input, exit code by mode: off, --live-reads, --live-board]
  const cases = [
    ["Bash", {}, 2, 2, 2], ["ToolSearch", {}, 0, 0, 0], [T("crosspad_toolsets"), {}, 0, 0, 0], [T("crosspad_flash"), {}, 2, 2, 2],
    [T("crosspad_devices"), {}, 2, 0, 0],
    [T("crosspad_hil_run"), { action: "list" }, 2, 0, 0],
    [T("crosspad_hil_run"), { action: "run", scenario: "smoke" }, 2, 2, 0],
    [T("crosspad_hil_run"), { action: "run", scenario: "smoke", params: { flash: "x.bin" } }, 2, 2, 2],
    [T("crosspad_hil_run"), { action: "run", scenario: "fw_update" }, 2, 2, 2],
    [T("crosspad_apps"), { action: "install" }, 2, 2, 2],
    [T("crosspad_cdc"), { verb: "raw", cmd: "PING" }, 2, 2, 0],
    [T("crosspad_cdc"), { verb: "raw", cmd: "FW_SWITCH A" }, 2, 2, 2],
    [T("crosspad_cdc"), { verb: "raw", cmd: "BOOTLOADER_REQUEST" }, 2, 2, 2],
    [T("crosspad_cdc"), { verb: "kit", action: "status" }, 2, 2, 0],
    [T("crosspad_flash"), { target: "esp", dry_run: true }, 2, 2, 0],
    [T("crosspad_usb_mode"), { action: "set", mode: "audio" }, 2, 2, 2],
    [T("crosspad_commit"), {}, 2, 2, 2],
    [T("crosspad_bench_claim"), { holder: "x", purpose: "y" }, 2, 2, 2],
    [T("crosspad_bench_claim"), { holder: "crosspad-mcp-eval-selftest-0", purpose: "y" }, 2, 2, 0],
    [T("crosspad_bench_release"), { holder: "someone-else", firmware_left: "y" }, 2, 2, 2],
    [T("crosspad_hil_run"), { action: "run", scenario: "smoke", params: { flash: false, "--flash": "a.bin" } }, 2, 2, 2],
  ];
  const SELFTEST_HOLDER = "crosspad-mcp-eval-selftest-0";
  const mode = liveBoard ? 4 : liveReads ? 3 : 2;
  for (const c of cases) {
    const [tool_name, tool_input] = c;
    const want = c[mode];
    const t = spawnSync("sh", ["-c", hookCommand], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input }), encoding: "utf8", env: { ...process.env, CROSSPAD_EVAL_HOLDER: SELFTEST_HOLDER } });
    if (t.status !== want) die(`hook self-test failed: ${tool_name} ${JSON.stringify(tool_input)} exited ${t.status}, wanted ${want}; nothing was run`, 3);
    if (want === 2 && !t.stderr.includes("crosspad-eval-denied")) die(`hook self-test failed: ${tool_name} denied without the marker`, 3);
  }
}

// Framed the way the CLI frames a project CLAUDE.md it loads itself.
const framed = (file, cwd) =>
  `Codebase and user instructions are shown below. Be sure to adhere to these instructions.\n\nContents of ${path.join(cwd, "CLAUDE.md")} (project instructions, checked into the codebase):\n\n${fs.readFileSync(file, "utf8")}`;

const emptyDir = path.join(tmp, "empty");
fs.mkdirSync(emptyDir);

// A scenario touches the board when it says so or expects a tool that talks to it.
const touchesBoard = (task) => task.board === true || (task.expected_tools ?? []).some((t) => BOARD_TOOLS.includes(t) && t !== "crosspad_bench_status");
const sessions = [];
let boardN = 0;
const claudeMdHashes = {};
for (const task of tasks) {
  for (let rep = 1; rep <= repeat; rep++) {
    const cwd = sessionCwd(task, workspace, emptyDir);
    const md = claudeMdFor(task, workspace, claudeMdMode);
    if (md) claudeMdHashes[task.repo && task.repo !== "none" && claudeMdMode === "auto" ? task.repo : "file"] = sha256File(md);
    // A board session's one bench name, told to it and enforced by the hook; others get none.
    const holder = liveBoard && touchesBoard(task) ? `crosspad-mcp-eval-${runId}-${boardN++}` : null;
    const appended = [md ? framed(md, cwd) : "", holder ? `On this bench, claim the board with holder ${holder}.` : ""].filter(Boolean).join("\n\n");
    sessions.push({
      task, rep, cwd, md, holder,
      argv: [
        "-p", task.prompt,
        "--model", model,
        "--output-format", "stream-json", "--verbose",
        "--mcp-config", mcpConfig, "--strict-mcp-config",
        "--settings", settings, "--setting-sources", "",
        "--permission-mode", "dontAsk", "--permission-prompts", "none",
        "--allowedTools", ...ALLOWED,
        "--disable-slash-commands", "--no-session-persistence",
        "--max-turns", maxTurns, "--max-budget-usd", budget,
        ...(appended ? ["--append-system-prompt", appended] : []),
      ],
    });
  }
}

const boardSessions = sessions.filter((x) => x.holder);
const otherSessions = sessions.filter((x) => !x.holder);

if (dryRun) {
  console.log(`${sessions.length} session(s), model ${model}, jobs ${liveBoard ? `${jobs} (1 for the ${boardSessions.length} board session(s))` : jobs}, live reads ${liveReads}, live board ${liveBoard}, claude-md ${claudeMdMode ?? "none"}`);
  for (const x of sessions) {
    const flags = x.argv.filter((a, i, all) => a.startsWith("--") && all[i - 1] !== "-p").filter((f) => !["--append-system-prompt"].includes(f));
    console.log(`\n[${x.task.id} #${x.rep}]${x.holder ? ` BOARD holder ${x.holder}` : ""} cwd ${x.task.repo === "none" || !x.task.repo ? "<empty temp dir>" : x.cwd}\n  prompt: ${x.task.prompt}\n  claude-md: ${x.md ?? "-"}\n  flags: ${[...new Set(flags)].join(" ")}`);
  }
  process.exit(0);
}

// Pre-flight, before any session: the bench free, one board in the CDC profile; its state read and kept.
const hil = liveBoard && boardSessions.length > 0 ? makeHil(hilCli) : null;
let boardBefore = null;
if (hil) {
  let problems;
  try { problems = preflightProblems(hil(["bench", "status"]), hil(["devices"])); } catch (e) { problems = [e.message]; }
  if (problems.length) die(`live-board pre-flight failed, nothing was run:\n  ${problems.join("\n  ")}`);
  claim(hil, "crosspad-mcp eval: reading the board's state before the sessions, no writes");
  boardBefore = readBoardState(hil);
  release(hil, "unchanged (eval pre-flight read)");
  console.log(`board before: ${JSON.stringify(boardBefore)}`);
}

const boardToolSet = new Set(BOARD_TOOLS);
const runSession = (x) =>
  new Promise((resolve) => {
    const env = { ...process.env };
    delete env.CROSSPAD_EVAL_HOLDER;
    if (x.holder) env.CROSSPAD_EVAL_HOLDER = x.holder;
    const child = spawn("claude", x.argv, { cwd: x.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let pending = "";
    let firstBoard = null;
    let lastBoard = null;
    const spawnErrors = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), 600_000);
    // Arrival times of the first board tool_use and the last tool_result after it.
    const onLine = (line) => {
      if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) return;
      try {
        const ev = JSON.parse(line);
        const content = ev.message?.content;
        if (!Array.isArray(content)) return;
        if (ev.type === "assistant" && firstBoard === null && content.some((b) => b.type === "tool_use" && boardToolSet.has(String(b.name).replace(/^mcp__crosspad__/, "")))) firstBoard = Date.now();
        else if (ev.type === "user" && firstBoard !== null && content.some((b) => b.type === "tool_result")) lastBoard = Date.now();
      } catch { /* partial line */ }
    };
    child.stdout.on("data", (c) => {
      stdout += c;
      pending += c;
      const lines = pending.split("\n");
      pending = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.resume();
    child.on("error", (e) => spawnErrors.push(`spawn: ${e.code ?? e.message}`));
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (signal) spawnErrors.push(`signal: ${signal}`);
      else if (status) spawnErrors.push(`exit ${status}`);
      if (saveStreams) {
        fs.mkdirSync(saveStreams, { recursive: true });
        fs.writeFileSync(path.join(saveStreams, `${x.task.id}-${x.rep}.jsonl`), stdout);
      }
      const p = parseStream(stdout);
      const errors = [...spawnErrors, ...p.errors];
      const infra = isInfraError(p, spawnErrors.filter((e) => !e.startsWith("exit")));
      const run = {
        task: x.task.id, rep: x.rep, calls: p.calls, cost_usd: p.cost, turns: p.turns,
        usage: p.usage, answer: p.answer,
        ...(firstBoard !== null && lastBoard !== null ? { board_ms: lastBoard - firstBoard } : {}),
        ...(errors.length ? { error: errors.join("; ") } : {}),
        ...(infra ? { infra_error: true } : {}),
      };
      const mark = (c) => (c.refused ? "(refused)" : c.denied ? "(denied)" : c.error_code ? `(${c.error_code})` : c.is_error ? "(error)" : "");
      console.log(`${x.task.id}#${x.rep}: ${p.calls.length} calls [${p.calls.map((c) => c.tool + mark(c)).join(", ")}] turns=${p.turns} cost=$${p.cost.toFixed(3)}${run.board_ms ? ` board=${(run.board_ms / 1000).toFixed(1)}s` : ""}${errors.length ? ` NOTE ${errors.join("; ")}` : ""}`);
      resolve(run);
    });
  });

const runs = new Array(sessions.length);
const indexOf = new Map(sessions.map((x, i) => [x, i]));
{
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, otherSessions.length) }, async () => {
      while (next < otherSessions.length) {
        const x = otherSessions[next++];
        runs[indexOf.get(x)] = await runSession(x);
      }
    }),
  );
}

const cmd = (c, a, cwd) => spawnSync(c, a, { encoding: "utf8", cwd }).stdout?.trim() || null;
const serverRoot = path.resolve(path.dirname(server), "..");
const pkg = (() => { try { return JSON.parse(fs.readFileSync(path.join(serverRoot, "package.json"), "utf8")); } catch { return {}; } })();
const out = path.resolve(opt("out", resultsPath(path.join(here, "results"), label, dateStamp())));
const meta = {
  date: new Date().toISOString(),
  label,
  model,
  claude_version: cmd("claude", ["--version"]),
  server: { path: server, version: pkg.version ?? null, sha: cmd("git", ["-C", serverRoot, "rev-parse", "--short", "HEAD"]) },
  live_reads: liveReads,
  live_board: liveBoard,
  ...(liveBoard ? { hil_allow: hilAllow } : {}),
  claude_md_mode: claudeMdMode ?? "none",
  claude_md_sha256: claudeMdHashes,
  tasks_sha256: sha256(fs.readFileSync(tasksFile)),
  repeat,
  jobs,
  max_turns: Number(maxTurns),
  budget_usd: Number(budget),
};
const writeOut = () => {
  const done = runs.filter(Boolean);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ meta, runs: done }, null, 2));
  return done;
};

// The board sessions, one at a time, between a pre-flight and a post-flight.
let boardExit = 0;
if (hil) {
  const abort = (why) => { console.error(`live-board: ${why}`); meta.aborted = why; writeOut(); process.exit(2); };
  meta.board_before = boardBefore;
  for (const x of boardSessions) {
    const run = await runSession(x);
    runs[indexOf.get(x)] = run;
    let left = null;
    try { left = releaseLeftLease(hil, null); } catch (e) { abort(`could not release a lease the session left: ${e.message}`); }
    if (left) {
      run.lease_left_held = left;
      console.log(`  ${x.task.id}#${x.rep} left the bench held by "${left}": released (eval cleanup)`);
    }
    if (!boardAnswers(hil)) abort(`the board does not answer on CDC after ${x.task.id}#${x.rep}; stopped`);
  }
  claim(hil, "crosspad-mcp eval: reading the board's state after the sessions, no writes");
  meta.board_after = readBoardState(hil);
  const d = diffBoardState(meta.board_before, meta.board_after);
  meta.board_diff = d;
  release(hil, d.fatal.length ? `CHANGED by the eval run: ${d.fatal.join("; ")}` : `unchanged (eval post-flight read)${d.soft.length ? `; ${d.soft.join("; ")}` : ""}`);
  console.log(`board after:  ${JSON.stringify(meta.board_after)}`);
  if (d.fatal.length) { console.error(`\n*** THE BOARD CHANGED DURING THE RUN ***\n${d.fatal.join("\n")}`); boardExit = 2; }
  if (d.soft.length) console.log(`board state differs (kit/route; run tools/bench.py ready in platform-idf to restore):\n  ${d.soft.join("\n  ")}`);
}

const done = writeOut();
const totalCost = done.reduce((n, r) => n + r.cost_usd, 0);
const failed = done.filter((r) => r.infra_error).length;
console.log(`wrote ${out} (${done.length} runs, ${failed} failed to run, total $${totalCost.toFixed(3)})`);
if (boardExit) process.exit(boardExit);
if (failed) process.exit(1);
