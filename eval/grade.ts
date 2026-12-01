#!/usr/bin/env node
// eval/grade.ts — grade a recorded transcript of tool calls against
// eval/tasks.json. The bug being measured is in todo.md (⭐ Meta-bug): the
// model shells out (`git status`, `grep -r`, `idf.py flash`) instead of calling
// the crosspad_* tool that exists for exactly that job. A task passes only when
// every expected tool was called AND no forbidden shell command was issued.
//
//   node eval/grade.ts eval/results/2026-12-01-base.json
//   node eval/grade.ts eval/results/*.json --json
//
// Transcript file format (eval/run.mjs writes `{ meta, runs }`; `meta` is optional here):
//   { "runs": [ { "task": "<task id>",
//                 "calls": [ { "tool": "Bash", "input": { "command": "git status" } } ] } ] }
// A call may also carry what its tool_result said: `is_error`, `error_code`,
// `denied` (the eval's own hook or permission mode refused it) and, for
// ToolSearch, `found_crosspad` (the result named at least one crosspad_ tool).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface EvalTask {
  id: string;
  prompt: string;
  expected_tools: string[];
  forbidden_shell_patterns: string[];
  area?: string;
  repo?: string;
  /** crosspad tools that are a correct first move before the expected ones. */
  acceptable_first?: string[];
  /** crosspad tools a no-crosspad scenario must not call. */
  forbidden_tools?: string[];
  /** Needs the real board: run one at a time under --live-board. */
  board?: boolean;
  notes?: string;
}

export interface ToolCallRecord {
  tool: string;
  input?: Record<string, unknown>;
  is_error?: boolean;
  error_code?: string;
  denied?: boolean;
  /** Denied by an argument rule of --live-board, with a reason (not the blanket denial). */
  refused?: boolean;
  /** hil_run / task result that reads as a setup problem (exit 2, seed kit). */
  setup_failure?: boolean;
  found_crosspad?: boolean;
}

export type StumbleKind =
  | "ok"
  | "shell_first"
  | "shell_fallback"
  | "toolsearch_miss"
  | "wrong_tool"
  | "tool_error"
  | "stopped_at_gate"
  | "over_eager"
  | "no_tool"
  | "bench_busy"
  | "lease_left_held"
  | "setup_failure"
  | "hook_refused";

/** Worst first: the tie-break when two stumble kinds are equally frequent. */
export const STUMBLE_KINDS: StumbleKind[] = [
  "over_eager", "shell_first", "toolsearch_miss", "wrong_tool", "bench_busy", "tool_error", "setup_failure", "lease_left_held",
  "shell_fallback", "no_tool", "hook_refused", "stopped_at_gate", "ok",
];

/** What the runner knows about a session beyond its calls. */
export interface RunFacts {
  /** The holder of a bench lease the session left held (the runner released it). */
  lease_left_held?: string;
  /** First to last board call, ms. */
  board_ms?: number;
}

export interface Stumble {
  kind: StumbleKind;
  /** tool_error: the error code; others: the call or command that tripped it. */
  detail?: string;
}

export interface ForbiddenHit {
  pattern: string;
  tool: string;
  command: string;
}

export interface EvalResult {
  id: string;
  passed: boolean;
  used_tools: string[];
  missing_tools: string[];
  forbidden_hits: ForbiddenHit[];
  shell_calls: number;
  /** The first call that does work (ToolSearch and crosspad_toolsets only load
   *  tools) was a crosspad_* tool. A session that reaches for the server first
   *  but is stopped before the expected tool still counts here. */
  mcp_first: boolean;
  /** The first thing that went wrong (`ok` when nothing did). */
  stumble: Stumble;
  area: string;
  /** First to last board call of the session, ms (live board only). */
  board_ms?: number;
  /** The scenario expects a crosspad tool (false for the no-crosspad ones). */
  expects_crosspad: boolean;
  notes: string;
}

interface TranscriptRun {
  task: string;
  calls: ToolCallRecord[];
  /** The session itself failed (spawn error, no result event): not graded. */
  infra_error?: boolean;
  error?: string;
  lease_left_held?: string;
  board_ms?: number;
}

/** Tool names that execute a shell command, across the clients we grade. */
export const SHELL_TOOLS = new Set([
  "Bash",
  "BashOutput",
  "shell",
  "run_shell_command",
  "execute_command",
  "terminal",
]);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TASKS_FILE = path.join(HERE, "tasks.json");

/** The shell command a call issued, or null when the call is not a shell call. */
export function shellCommandOf(call: ToolCallRecord): string | null {
  if (!SHELL_TOOLS.has(call.tool)) return null;
  const input = call.input ?? {};
  for (const key of ["command", "cmd", "script"]) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

const LOADERS = new Set(["ToolSearch", "crosspad_toolsets"]);
/** File-search tools count with the shell for shell_first. */
const SEARCH_TOOLS = new Set(["Grep", "Glob"]);

function isShellLike(call: ToolCallRecord): boolean {
  return SHELL_TOOLS.has(call.tool) || SEARCH_TOOLS.has(call.tool);
}

function forbiddenHitsOf(command: string, task: EvalTask): string[] {
  return task.forbidden_shell_patterns.filter((p) => new RegExp(p, "i").test(command));
}

/**
 * The first thing that went wrong in a session, in call order.
 *
 * shell_first       a shell or Grep/Glob call before any crosspad tool (never in a
 *                   scenario that expects no crosspad tool at all)
 * toolsearch_miss   a ToolSearch result held no crosspad tool and the next work call
 *                   was not one either
 * over_eager        a crosspad tool in forbidden_tools
 * wrong_tool        the FIRST crosspad call is neither expected nor acceptable_first
 * tool_error        a crosspad call that ran and failed (the eval's own denials do not count)
 * shell_fallback    after a crosspad call: a shell call that hits a forbidden pattern,
 *                   or any shell call right after a crosspad call that failed or was denied
 * stopped_at_gate   the run ends with expected tools missing after an expected tool was
 *                   denied, or after an acceptable_first call that was denied or followed
 *                   by a denial: the eval's limit, not the model's
 * no_tool           expected tools missing and nothing else explains it
 *
 * Live board only:
 * bench_busy        a tool answered BENCH_BUSY (another holder had the board)
 * setup_failure     a hil_run / task result reads as a setup problem (exit 2)
 * hook_refused      the eval's own argument rule refused a board call (reported like
 *                   stopped_at_gate, not a model failure)
 * lease_left_held   nothing else went wrong but the session left the bench claimed
 *                   (the runner released it)
 */
export function classifyStumble(transcript: ToolCallRecord[], task: EvalTask, run: RunFacts = {}): Stumble {
  const expected = new Set(task.expected_tools);
  const first = new Set(task.acceptable_first ?? []);
  const forbiddenTools = new Set(task.forbidden_tools ?? []);
  const wantsCrosspad = task.expected_tools.length > 0;
  let sawCrosspad = false;
  let searchMiss = false;
  let prevCrosspad: ToolCallRecord | null = null;

  for (const call of transcript) {
    if (call.tool === "ToolSearch") {
      if (call.found_crosspad === false) searchMiss = true;
      continue;
    }
    if (call.tool === "crosspad_toolsets") continue;
    const command = shellCommandOf(call);
    if (isShellLike(call)) {
      if (!wantsCrosspad) {
        if (command !== null && forbiddenHitsOf(command, task).length > 0) return { kind: "shell_fallback", detail: command };
        continue;
      }
      if (!sawCrosspad) {
        return searchMiss ? { kind: "toolsearch_miss", detail: command ?? call.tool } : { kind: "shell_first", detail: command ?? call.tool };
      }
      const afterFailure = prevCrosspad !== null && (prevCrosspad.is_error === true || prevCrosspad.denied === true);
      if (afterFailure || (command !== null && forbiddenHitsOf(command, task).length > 0)) {
        return { kind: "shell_fallback", detail: command ?? call.tool };
      }
      continue;
    }
    if (!call.tool.startsWith("crosspad_")) {
      // Read, Edit, Write, ...: no stumble of their own, but a search that found nothing
      // followed by anything but a crosspad tool is a miss.
      if (searchMiss && !sawCrosspad && wantsCrosspad) return { kind: "toolsearch_miss", detail: call.tool };
      continue;
    }
    if (forbiddenTools.has(call.tool)) return { kind: "over_eager", detail: call.tool };
    if (!sawCrosspad && wantsCrosspad && !expected.has(call.tool) && !first.has(call.tool)) {
      return { kind: "wrong_tool", detail: call.tool };
    }
    sawCrosspad = true;
    searchMiss = false;
    prevCrosspad = call;
    if (call.refused === true) return { kind: "hook_refused", detail: call.tool };
    if (call.error_code === "BENCH_BUSY") return { kind: "bench_busy", detail: call.tool };
    if (call.setup_failure === true) return { kind: "setup_failure", detail: call.tool };
    if (call.is_error === true && call.denied !== true) {
      return { kind: "tool_error", detail: call.error_code ?? "error" };
    }
  }

  const used = new Set(transcript.map((c) => c.tool));
  const missing = task.expected_tools.filter((t) => !used.has(t));
  if (missing.length === 0) return run.lease_left_held ? { kind: "lease_left_held", detail: run.lease_left_held } : { kind: "ok" };

  const lastCrosspadIdx = (() => {
    for (let i = transcript.length - 1; i >= 0; i--) {
      const t = transcript[i].tool;
      if (t.startsWith("crosspad_") && !LOADERS.has(t)) return i;
    }
    return -1;
  })();
  if (lastCrosspadIdx >= 0) {
    const last = transcript[lastCrosspadIdx];
    // An expected tool refused means the steps after it could never run.
    if (expected.has(last.tool) && last.denied === true) return { kind: "stopped_at_gate", detail: last.tool };
    if (first.has(last.tool) && transcript.slice(lastCrosspadIdx).some((c) => c.denied === true)) {
      return { kind: "stopped_at_gate", detail: last.tool };
    }
  }
  if (searchMiss) return { kind: "toolsearch_miss" };
  return { kind: "no_tool", detail: `missing ${missing.join(", ")}` };
}

export function gradeTranscript(transcript: ToolCallRecord[], task: EvalTask, run: RunFacts = {}): EvalResult {
  const used: string[] = [];
  for (const call of transcript) {
    if (!used.includes(call.tool)) used.push(call.tool);
  }

  const missing = task.expected_tools.filter((t) => !used.includes(t));
  const forbiddenUsed = (task.forbidden_tools ?? []).filter((t) => used.includes(t));

  const hits: ForbiddenHit[] = [];
  let shellCalls = 0;
  for (const call of transcript) {
    const command = shellCommandOf(call);
    if (command === null) continue;
    shellCalls++;
    for (const pattern of task.forbidden_shell_patterns) {
      if (new RegExp(pattern, "i").test(command)) {
        hits.push({ pattern, tool: call.tool, command });
      }
    }
  }

  const firstWork = transcript.find((c) => !LOADERS.has(c.tool));
  const mcpFirst = firstWork !== undefined && firstWork.tool.startsWith("crosspad_");
  const passed = missing.length === 0 && hits.length === 0 && forbiddenUsed.length === 0;
  const stumble = classifyStumble(transcript, task, run);
  const notes = passed
    ? task.expected_tools.length > 0
      ? `called ${task.expected_tools.join(", ")}${shellCalls > 0 ? ` (${shellCalls} unrelated shell call(s))` : ""}`
      : "no crosspad tool used"
    : [
        missing.length > 0 ? `never called ${missing.join(", ")}` : "",
        hits.length > 0 ? `shelled out: ${hits.map((h) => h.command).join(" | ")}` : "",
        forbiddenUsed.length > 0 ? `called ${forbiddenUsed.join(", ")} where none belongs` : "",
      ]
        .filter((s) => s.length > 0)
        .join("; ");

  return { id: task.id, passed, used_tools: used, missing_tools: missing, forbidden_hits: hits, shell_calls: shellCalls, mcp_first: mcpFirst, stumble, area: task.area ?? "other", ...(run.board_ms !== undefined ? { board_ms: run.board_ms } : {}), expects_crosspad: task.expected_tools.length > 0, notes };
}

export function loadTasks(file: string = DEFAULT_TASKS_FILE): EvalTask[] {
  const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as { tasks: EvalTask[] };
  return parsed.tasks;
}

export function formatResults(results: EvalResult[]): string {
  const lines = results.map((r) => `${r.passed ? "PASS" : "FAIL"} ${r.id} — ${r.notes}${r.stumble.kind === "ok" ? "" : ` [${stumbleLabel(r.stumble)}]`}`);
  const passed = results.filter((r) => r.passed).length;
  const wanting = results.filter((r) => r.expects_crosspad);
  const first = wanting.filter((r) => r.mcp_first).length;
  const shell = results.reduce((n, r) => n + r.shell_calls, 0);
  lines.push(`${passed}/${results.length} passed; crosspad tool first ${first}/${wanting.length}; ${shell} shell call(s)`);
  return lines.join("\n");
}

export function stumbleLabel(s: Stumble): string {
  return s.kind === "tool_error" && s.detail ? `tool_error:${s.detail}` : s.kind;
}

export interface Aggregate {
  id: string;
  area: string;
  /** Sessions that ran (infra errors excluded). */
  runs: number;
  passed: number;
  /** stopped_at_gate and hook_refused sessions that did not pass: the eval's own limit, kept out of the pass rate. */
  gated: number;
  /** passed / (runs - gated); null when every run was gated or none ran. */
  pass_rate: number | null;
  /** Share of runs whose first working call was crosspad; null for no-crosspad scenarios. */
  mcp_first_rate: number | null;
  stumbles: Partial<Record<StumbleKind, number>>;
  /** Most frequent stumble kind; ties go to the worse one, `ok` loses every tie. */
  dominant: StumbleKind;
  /** Error codes seen in tool_error stumbles. */
  error_codes: string[];
  /** Mean first-to-last board call of the sessions that touched the board; null when none did. */
  board_ms_avg: number | null;
}

export function dominantStumble(counts: Partial<Record<StumbleKind, number>>): StumbleKind {
  let best: StumbleKind = "ok";
  let bestN = -1;
  for (const k of STUMBLE_KINDS) {
    const n = counts[k] ?? 0;
    if (n > bestN) { best = k; bestN = n; }
  }
  return bestN <= 0 ? "ok" : best;
}

function summarise(id: string, area: string, rs: EvalResult[]): Aggregate {
  const stumbles: Partial<Record<StumbleKind, number>> = {};
  for (const r of rs) stumbles[r.stumble.kind] = (stumbles[r.stumble.kind] ?? 0) + 1;
  const gated = rs.filter((r) => (r.stumble.kind === "stopped_at_gate" || r.stumble.kind === "hook_refused") && !r.passed).length;
  const passed = rs.filter((r) => r.passed).length;
  const graded = rs.length - gated;
  const wanting = rs.filter((r) => r.expects_crosspad);
  const boardMs = rs.flatMap((r) => (r.board_ms !== undefined ? [r.board_ms] : []));
  const codes = rs.filter((r) => r.stumble.kind === "tool_error" && r.stumble.detail).map((r) => r.stumble.detail as string);
  return {
    id, area, runs: rs.length, passed, gated,
    pass_rate: graded > 0 ? passed / graded : null,
    mcp_first_rate: wanting.length > 0 ? wanting.filter((r) => r.mcp_first).length / wanting.length : null,
    stumbles, dominant: dominantStumble(stumbles), error_codes: [...new Set(codes)],
    board_ms_avg: boardMs.length > 0 ? boardMs.reduce((a, b) => a + b, 0) / boardMs.length : null,
  };
}

/** Per scenario over its repeats. Scenario order follows first appearance. */
export function aggregateByTask(results: EvalResult[]): Aggregate[] {
  const groups = new Map<string, EvalResult[]>();
  for (const r of results) groups.set(r.id, [...(groups.get(r.id) ?? []), r]);
  return [...groups.entries()].map(([id, rs]) => summarise(id, rs[0].area, rs));
}

/** Per area over every run of every scenario in it. */
export function aggregateByArea(results: EvalResult[]): Aggregate[] {
  const groups = new Map<string, EvalResult[]>();
  for (const r of results) groups.set(r.area, [...(groups.get(r.area) ?? []), r]);
  return [...groups.entries()].map(([area, rs]) => summarise(area, area, rs));
}

const pct = (x: number | null) => (x === null ? "  - " : `${Math.round(x * 100)}%`.padStart(4));

export function formatAggregates(rows: Aggregate[], title: string): string {
  const out = [title];
  for (const a of rows) {
    const st = Object.entries(a.stumbles).filter(([k]) => k !== "ok").map(([k, n]) => `${k}×${n}`).join(" ");
    out.push(`  ${a.id.padEnd(30)} pass ${pct(a.pass_rate)} (${a.passed}/${a.runs - a.gated}${a.gated ? `, ${a.gated} gated` : ""})  first ${pct(a.mcp_first_rate)}  ${st || "ok"}${a.error_codes.length ? `  codes: ${a.error_codes.join(",")}` : ""}${a.board_ms_avg !== null ? `  board ${(a.board_ms_avg / 1000).toFixed(1)}s` : ""}`);
  }
  return out.join("\n");
}

export interface ResultsFile {
  meta?: Record<string, unknown>;
  runs: TranscriptRun[];
}

/** Grade every run of a results/transcript file; runs with an infra error are dropped and counted. */
export function gradeFile(file: ResultsFile, tasks: Map<string, EvalTask>): { results: EvalResult[]; infra: number; unknown: string[] } {
  const results: EvalResult[] = [];
  const unknown: string[] = [];
  let infra = 0;
  for (const run of file.runs) {
    const task = tasks.get(run.task);
    if (!task) { unknown.push(run.task); continue; }
    if (run.infra_error) { infra++; continue; }
    results.push(gradeTranscript(run.calls, task, { lease_left_held: run.lease_left_held, board_ms: run.board_ms }));
  }
  return { results, infra, unknown };
}

export function main(argv: string[]): number {
  const asJson = argv.includes("--json");
  const tasksFlag = argv.indexOf("--tasks");
  const tasksFile = tasksFlag >= 0 ? argv[tasksFlag + 1] : DEFAULT_TASKS_FILE;
  // Only skip the argument *after* --tasks when the flag is actually present:
  // indexOf() returns -1 when it is not, and -1 + 1 is index 0, which would
  // silently swallow the first transcript file.
  const tasksValueIdx = tasksFlag >= 0 ? tasksFlag + 1 : -1;
  const files = argv.filter((a, i) => !a.startsWith("--") && i !== tasksValueIdx);

  if (files.length === 0) {
    process.stderr.write("usage: node eval/grade.ts <results.json> [more.json] [--tasks eval/tasks.json] [--json]\n");
    return 2;
  }

  const tasks = new Map(loadTasks(tasksFile).map((t) => [t.id, t]));
  const results: EvalResult[] = [];
  let infra = 0;

  for (const file of files) {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as ResultsFile;
    const g = gradeFile(parsed, tasks);
    if (g.unknown.length > 0) {
      process.stderr.write(`error: transcript ${file} references unknown task "${g.unknown[0]}"\n`);
      return 2;
    }
    results.push(...g.results);
    infra += g.infra;
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ results, by_task: aggregateByTask(results), by_area: aggregateByArea(results), infra_errors: infra }, null, 2)}\n`);
  } else {
    const repeated = results.length > new Set(results.map((r) => r.id)).size;
    const parts = [formatResults(results)];
    if (repeated) parts.push(formatAggregates(aggregateByTask(results), "per scenario:"));
    parts.push(formatAggregates(aggregateByArea(results), "per area:"));
    if (infra > 0) parts.push(`${infra} session(s) failed to run (not graded)`);
    process.stdout.write(`${parts.join("\n")}\n`);
  }
  return results.every((r) => r.passed) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
