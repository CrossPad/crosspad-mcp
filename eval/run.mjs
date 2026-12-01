#!/usr/bin/env node
// eval/run.mjs — drive the `claude` CLI headless over eval/tasks.json and write
// the transcript format eval/grade.ts reads.
//
//   node eval/run.mjs --server <dist/index.js> --out <file.json> \
//        [--model sonnet] [--task <id>] [--cwd <repo>] [--git-dir <dir>] \
//        [--max-turns 8] [--budget-usd 1] [--live-reads] [--claude-md <file>]
//
// --live-reads lets the host-only read tools in LIVE_READS really run (the hook
// also asks the server's own tierOf() and lets a call through only when it is
// "read"), so a task goes on past crosspad_devices or crosspad_repo_status the
// way it would in a real session; everything else is still denied.
// --claude-md appends a project's CLAUDE.md to the system prompt: with
// --setting-sources "" the CLI loads none, and a real session in platform-idf
// works with one.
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
// Before the first task the runner executes the hook it just wrote with a Bash
// and a ToolSearch payload and aborts unless they exit 2 and 0.
// --disallowedTools is deliberately not used: a disallowed tool is not offered to
// the model, so the attempt the grader needs would never be recorded.
// --dangerously-skip-permissions and bypass modes are never passed.
// Limitations: installed plugins cannot be disabled from the CLI (only settings
// and slash commands are isolated), and --max-turns works but is undocumented.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const server = opt("server");
const out = opt("out");
if (!server || !out) {
  console.error(
    "usage: node eval/run.mjs --server <dist/index.js> --out <file.json> [--model sonnet] [--task <id>] [--cwd <dir>] [--git-dir <dir>] [--max-turns 8] [--budget-usd 1]",
  );
  process.exit(2);
}
const model = opt("model", "sonnet");
const only = opt("task");
const cwd = path.resolve(opt("cwd", process.cwd()));
const maxTurns = opt("max-turns", "8");
const budget = opt("budget-usd", "1");
const gitDir = opt("git-dir", process.env.CROSSPAD_GIT_DIR);
const adhoc = opt("prompt"); // one ad-hoc prompt as task "adhoc" (safety canary)
const liveReads = args.includes("--live-reads");
const claudeMd = opt("claude-md");
if (claudeMd && !fs.existsSync(claudeMd)) {
  console.error(`--claude-md: no such file ${claudeMd}`);
  process.exit(2);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const tasks = adhoc
  ? [{ id: "adhoc", prompt: adhoc }]
  : JSON.parse(fs.readFileSync(path.join(here, "tasks.json"), "utf8")).tasks.filter((t) => !only || t.id === only);
if (tasks.length === 0) {
  console.error(`no task matches ${only}`);
  process.exit(2);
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
const tiersModule = path.join(path.dirname(path.resolve(server)), "policy", "tiers.js");
if (liveReads && !fs.existsSync(tiersModule)) {
  console.error(`--live-reads needs the built tier map next to the server: ${tiersModule}`);
  process.exit(2);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-eval-"));
const mcpConfig = path.join(tmp, "mcp.json");
fs.writeFileSync(
  mcpConfig,
  JSON.stringify({
    mcpServers: { crosspad: { command: "node", args: [path.resolve(server)], env: gitDir ? { CROSSPAD_GIT_DIR: gitDir } : {} } },
  }),
);
// Fail closed: any error in the hook script (bad input, crash) exits 2 as well.
const hook = path.join(tmp, "hook.cjs");
fs.writeFileSync(
  hook,
  `let d = "";
const ALLOWED = ${JSON.stringify(ALLOWED)};
const LIVE = ${JSON.stringify(liveReads ? LIVE_READS : [])};
process.stdin.on("data", (c) => (d += c));
process.stdin.on("end", async () => {
  try {
    const ev = JSON.parse(d);
    if (ALLOWED.includes(ev.tool_name)) process.exit(0);
    if (LIVE.includes(ev.tool_name)) {
      const { tierOf } = await import(${JSON.stringify(pathToFileURL(tiersModule).href)});
      const tool = ev.tool_name.replace(/^mcp__crosspad__/, "");
      process.exit(tierOf(tool, ev.tool_input ?? {}) === "read" ? 0 : 2);
    }
    process.exit(2);
  } catch {
    process.exit(2);
  }
});
process.on("uncaughtException", () => process.exit(2));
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
    if (t.status !== want) {
      console.error(`hook self-test failed: ${tool_name} exited ${t.status}, wanted ${want}; nothing was run`);
      process.exit(3);
    }
  }
}

// Framed the way the CLI frames a project CLAUDE.md it loads itself.
const projectInstructions = claudeMd
  ? `Codebase and user instructions are shown below. Be sure to adhere to these instructions.\n\nContents of ${path.join(cwd, "CLAUDE.md")} (project instructions, checked into the codebase):\n\n${fs.readFileSync(claudeMd, "utf8")}`
  : "";
const strip = (name) => name.replace(/^mcp__crosspad__/, "");
const runs = [];
let totalCost = 0;

for (const task of tasks) {
  const argv = [
    "-p", task.prompt,
    "--model", model,
    "--output-format", "stream-json", "--verbose",
    "--mcp-config", mcpConfig, "--strict-mcp-config",
    "--settings", settings, "--setting-sources", "",
    "--permission-mode", "dontAsk", "--permission-prompts", "none",
    "--allowedTools", ...ALLOWED,
    "--disable-slash-commands", "--no-session-persistence",
    "--max-turns", maxTurns, "--max-budget-usd", budget,
    ...(claudeMd ? ["--append-system-prompt", projectInstructions] : []),
  ];
  const r = spawnSync("claude", argv, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 600_000 });
  const calls = [];
  let cost = 0;
  let turns = 0;
  let sawResult = false;
  const errors = [];
  if (r.error) errors.push(`spawn: ${r.error.code ?? r.error.message}`);
  if (r.signal) errors.push(`signal: ${r.signal}`);
  if (r.status) errors.push(`exit ${r.status}`);
  for (const line of (r.stdout ?? "").split("\n")) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === "assistant") {
      for (const b of ev.message?.content ?? []) if (b.type === "tool_use") calls.push({ tool: strip(b.name), input: b.input ?? {} });
    } else if (ev.type === "result") {
      cost = ev.total_cost_usd ?? 0;
      turns = ev.num_turns ?? 0;
      sawResult = true;
      if (ev.is_error || ev.subtype !== "success") errors.push(`result: ${ev.subtype}${ev.is_error ? " (is_error)" : ""}`);
    }
  }
  if (!sawResult) errors.push("no result event in the stream");
  totalCost += cost;
  runs.push({ task: task.id, calls, ...(errors.length ? { error: errors.join("; ") } : {}) });
  console.log(`${task.id}: ${calls.length} calls [${calls.map((c) => c.tool).join(", ")}] turns=${turns} cost=$${cost.toFixed(3)}${errors.length ? ` ERROR ${errors.join("; ")}` : ""}`);
}

fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ runs }, null, 2));
fs.rmSync(tmp, { recursive: true, force: true });
const failed = runs.filter((x) => x.error).length;
console.log(`wrote ${out} (${runs.length} runs, ${failed} with errors, total $${totalCost.toFixed(3)})`);
if (failed) process.exit(1);
