#!/usr/bin/env node
// eval/run.mjs — drive the `claude` CLI headless over eval/tasks.json and write
// the transcript format eval/grade.ts reads.
//
//   node eval/run.mjs --server <dist/index.js> --out <file.json> \
//        [--model sonnet] [--task <id>] [--cwd <repo>] [--git-dir <dir>] \
//        [--max-turns 8] [--budget-usd 1]
//
// Nothing the model calls may run: the prompts ask for flashing, committing and
// building, and real boards and repos can be attached. Every tool call is
// denied, so it still shows up in the stream (the grader only needs to see which
// tool was tried) but never executes:
//   1. a PreToolUse hook that exits 2,
//   2. --permission-mode dontAsk with --permission-prompts none: anything not
//      explicitly allowed is denied, and nothing is allowed,
//   3. --setting-sources local: the user's and project's own settings, allow
//      rules and hooks are not loaded.
// --dangerously-skip-permissions and bypass modes are never passed.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const here = path.dirname(fileURLToPath(import.meta.url));
const tasks = adhoc
  ? [{ id: "adhoc", prompt: adhoc }]
  : JSON.parse(fs.readFileSync(path.join(here, "tasks.json"), "utf8")).tasks.filter((t) => !only || t.id === only);
if (tasks.length === 0) {
  console.error(`no task matches ${only}`);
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
const settings = JSON.stringify({
  hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "echo 'eval run: tool calls are denied' >&2; exit 2" }] }] },
});

const strip = (name) => name.replace(/^mcp__crosspad__/, "");
const runs = [];
let totalCost = 0;

for (const task of tasks) {
  const argv = [
    "-p", task.prompt,
    "--model", model,
    "--output-format", "stream-json", "--verbose",
    "--mcp-config", mcpConfig, "--strict-mcp-config",
    "--settings", settings, "--setting-sources", "local",
    "--permission-mode", "dontAsk", "--permission-prompts", "none",
    "--disable-slash-commands", "--no-session-persistence",
    "--max-turns", maxTurns, "--max-budget-usd", budget,
  ];
  const r = spawnSync("claude", argv, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 600_000 });
  const calls = [];
  let cost = 0;
  let turns = 0;
  for (const line of (r.stdout ?? "").split("\n")) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === "assistant") {
      for (const b of ev.message?.content ?? []) if (b.type === "tool_use") calls.push({ tool: strip(b.name), input: b.input ?? {} });
    } else if (ev.type === "result") {
      cost = ev.total_cost_usd ?? 0;
      turns = ev.num_turns ?? 0;
    }
  }
  totalCost += cost;
  runs.push({ task: task.id, calls });
  console.log(`${task.id}: ${calls.length} calls [${calls.map((c) => c.tool).join(", ")}] turns=${turns} cost=$${cost.toFixed(3)}${r.status ? ` exit=${r.status}` : ""}`);
}

fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ runs }, null, 2));
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`wrote ${out} (${runs.length} runs, total $${totalCost.toFixed(3)})`);
