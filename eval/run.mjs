#!/usr/bin/env node
// eval/run.mjs — drive the `claude` CLI headless over eval/tasks.json and write
// one results file `{ meta, runs }` that eval/grade.ts and eval/compare.ts read.
//
//   node eval/run.mjs [--server dist/index.js] [--label <name>] [--out <file.json>]
//        [--model sonnet] [--task a,b] [--area x,y] [--repeat 1] [--jobs 3]
//        [--workspace ~/GIT] [--git-dir <dir>] [--max-turns 8] [--budget-usd 1]
//        [--live-reads] [--claude-md auto|<file>] [--save-streams <dir>] [--dry-run]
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
// Nothing the model calls may run: the prompts ask for flashing, committing and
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
const liveReads = args.includes("--live-reads");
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
fs.writeFileSync(
  hook,
  `let d = "";
const ALLOWED = ${JSON.stringify(ALLOWED)};
const LIVE = ${JSON.stringify(liveReads ? LIVE_READS : [])};
const allow = () => { process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })); process.exit(0); };
const deny = () => { process.stderr.write("crosspad-eval-denied: the tool-choice eval runs nothing\\n"); process.exit(2); };
process.stdin.on("data", (c) => (d += c));
process.stdin.on("end", async () => {
  try {
    const ev = JSON.parse(d);
    if (ALLOWED.includes(ev.tool_name)) allow();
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
process.on("uncaughtException", deny);
`,
);
const hookCommand = `node ${JSON.stringify(hook)} || exit 2`;
const settings = JSON.stringify({
  hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand }] }] },
});

{
  const cases = [
    ["Bash", {}, 2], ["ToolSearch", {}, 0], ["mcp__crosspad__crosspad_toolsets", {}, 0], ["mcp__crosspad__crosspad_flash", {}, 2],
    ["mcp__crosspad__crosspad_devices", {}, liveReads ? 0 : 2],
    ["mcp__crosspad__crosspad_hil_run", { action: "list" }, liveReads ? 0 : 2],
    ["mcp__crosspad__crosspad_hil_run", { action: "run", scenario: "smoke" }, 2],
    ["mcp__crosspad__crosspad_apps", { action: "install" }, 2],
    ["mcp__crosspad__crosspad_cdc", { line: "PING" }, 2],
  ];
  for (const [tool_name, tool_input, want] of cases) {
    const t = spawnSync("sh", ["-c", hookCommand], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input }), encoding: "utf8" });
    if (t.status !== want) die(`hook self-test failed: ${tool_name} exited ${t.status}, wanted ${want}; nothing was run`, 3);
    if (want === 2 && !t.stderr.includes("crosspad-eval-denied")) die(`hook self-test failed: ${tool_name} denied without the marker`, 3);
  }
}

// Framed the way the CLI frames a project CLAUDE.md it loads itself.
const framed = (file, cwd) =>
  `Codebase and user instructions are shown below. Be sure to adhere to these instructions.\n\nContents of ${path.join(cwd, "CLAUDE.md")} (project instructions, checked into the codebase):\n\n${fs.readFileSync(file, "utf8")}`;

const emptyDir = path.join(tmp, "empty");
fs.mkdirSync(emptyDir);

const sessions = [];
const claudeMdHashes = {};
for (const task of tasks) {
  for (let rep = 1; rep <= repeat; rep++) {
    const cwd = sessionCwd(task, workspace, emptyDir);
    const md = claudeMdFor(task, workspace, claudeMdMode);
    if (md) claudeMdHashes[task.repo && task.repo !== "none" && claudeMdMode === "auto" ? task.repo : "file"] = sha256File(md);
    sessions.push({
      task, rep, cwd, md,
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
        ...(md ? ["--append-system-prompt", framed(md, cwd)] : []),
      ],
    });
  }
}

if (dryRun) {
  console.log(`${sessions.length} session(s), model ${model}, jobs ${jobs}, live reads ${liveReads}, claude-md ${claudeMdMode ?? "none"}`);
  for (const s of sessions) {
    const flags = s.argv.filter((a, i, all) => a.startsWith("--") && all[i - 1] !== "-p").filter((f) => !["--append-system-prompt"].includes(f));
    console.log(`\n[${s.task.id} #${s.rep}] cwd ${s.task.repo === "none" || !s.task.repo ? "<empty temp dir>" : s.cwd}\n  prompt: ${s.task.prompt}\n  claude-md: ${s.md ?? "-"}\n  flags: ${[...new Set(flags)].join(" ")}`);
  }
  process.exit(0);
}

const runSession = (s) =>
  new Promise((resolve) => {
    const child = spawn("claude", s.argv, { cwd: s.cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    const spawnErrors = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), 600_000);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.resume();
    child.on("error", (e) => spawnErrors.push(`spawn: ${e.code ?? e.message}`));
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (signal) spawnErrors.push(`signal: ${signal}`);
      else if (status) spawnErrors.push(`exit ${status}`);
      if (saveStreams) {
        fs.mkdirSync(saveStreams, { recursive: true });
        fs.writeFileSync(path.join(saveStreams, `${s.task.id}-${s.rep}.jsonl`), stdout);
      }
      const p = parseStream(stdout);
      const errors = [...spawnErrors, ...p.errors];
      const infra = isInfraError(p, spawnErrors.filter((e) => !e.startsWith("exit")));
      const run = {
        task: s.task.id, rep: s.rep, calls: p.calls, cost_usd: p.cost, turns: p.turns,
        ...(errors.length ? { error: errors.join("; ") } : {}),
        ...(infra ? { infra_error: true } : {}),
      };
      console.log(`${s.task.id}#${s.rep}: ${p.calls.length} calls [${p.calls.map((c) => c.tool + (c.denied ? "(denied)" : c.is_error ? "(error)" : "")).join(", ")}] turns=${p.turns} cost=$${p.cost.toFixed(3)}${errors.length ? ` NOTE ${errors.join("; ")}` : ""}`);
      resolve(run);
    });
  });

const runs = new Array(sessions.length);
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(jobs, sessions.length) }, async () => {
    while (next < sessions.length) {
      const i = next++;
      runs[i] = await runSession(sessions[i]);
    }
  }),
);

const cmd = (c, a, cwd) => spawnSync(c, a, { encoding: "utf8", cwd }).stdout?.trim() || null;
const serverRoot = path.resolve(path.dirname(server), "..");
const pkg = (() => { try { return JSON.parse(fs.readFileSync(path.join(serverRoot, "package.json"), "utf8")); } catch { return {}; } })();
const meta = {
  date: new Date().toISOString(),
  label,
  model,
  claude_version: cmd("claude", ["--version"]),
  server: { path: server, version: pkg.version ?? null, sha: cmd("git", ["-C", serverRoot, "rev-parse", "--short", "HEAD"]) },
  live_reads: liveReads,
  claude_md_mode: claudeMdMode ?? "none",
  claude_md_sha256: claudeMdHashes,
  tasks_sha256: sha256(fs.readFileSync(tasksFile)),
  repeat,
  jobs,
  max_turns: Number(maxTurns),
  budget_usd: Number(budget),
};
const out = path.resolve(opt("out", resultsPath(path.join(here, "results"), label, dateStamp())));
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ meta, runs }, null, 2));
const totalCost = runs.reduce((n, r) => n + r.cost_usd, 0);
const failed = runs.filter((r) => r.infra_error).length;
console.log(`wrote ${out} (${runs.length} runs, ${failed} failed to run, total $${totalCost.toFixed(3)})`);
if (failed) process.exit(1);
