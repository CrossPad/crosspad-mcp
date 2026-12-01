#!/usr/bin/env node
// eval/compare.ts — compare two eval results files (a = before, b = after).
//
//   npm run eval:compare -- eval/results/a.json eval/results/b.json [--tasks eval/tasks.json]
//
// One row per scenario: pass rate a -> b, crosspad-tool-first rate a -> b, the
// dominant stumble a -> b. A row is REGRESSION when b is worse than a by more
// than noise, FIXED when it is better by the same margin.
//
// The noise rule: with N = the smaller number of graded sessions of the scenario
// in the two files, a change counts when a rate moved by at least ceil(N/2)/N.
// N=1: any flip. N=2: half. N=3: two thirds. N=5: three fifths. So a scenario
// that fails one session of five is noise, one that fails three is not. A drop
// in the pass rate or in the crosspad-first rate is a regression; if one fell and
// the other rose it is neither (the table shows both). stopped_at_gate sessions
// are not graded (they are the eval's limit), so they do not enter N or the rates.
//
// Exit 1 when any scenario regressed, 0 otherwise, 2 on bad input.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  aggregateByTask,
  gradeFile,
  loadTasks,
  type Aggregate,
  type EvalTask,
  type ResultsFile,
  type StumbleKind,
} from "./grade.ts";

export type Verdict = "REGRESSION" | "FIXED" | "";

export interface Row {
  id: string;
  area: string;
  a: Aggregate | null;
  b: Aggregate | null;
  verdict: Verdict;
  /** Which rate moved, for the table. */
  reason: string;
}

/** The smallest change in a rate that is more than noise for N sessions. */
export function noiseThreshold(n: number): number {
  return Math.ceil(n / 2) / n;
}

function moved(a: number | null, b: number | null, n: number): -1 | 0 | 1 {
  if (a === null || b === null) return 0;
  const t = noiseThreshold(n);
  const d = b - a;
  // Rates are k/N for small N; the epsilon keeps 2/3 - 0 style differences from falling a hair short.
  if (d <= -t + 1e-9) return -1;
  if (d >= t - 1e-9) return 1;
  return 0;
}

export function compareAggregates(a: Aggregate | null, b: Aggregate | null): { verdict: Verdict; reason: string } {
  if (!a || !b) return { verdict: "", reason: a ? "only in a" : "only in b" };
  const n = Math.min(a.runs - a.gated, b.runs - b.gated);
  if (n <= 0) return { verdict: "", reason: "gated" };
  const pass = moved(a.pass_rate, b.pass_rate, n);
  const first = moved(a.mcp_first_rate, b.mcp_first_rate, n);
  if (pass < 0 || first < 0) {
    if (pass > 0 || first > 0) return { verdict: "", reason: "mixed" };
    return { verdict: "REGRESSION", reason: pass < 0 && first < 0 ? "pass, first" : pass < 0 ? "pass" : "first" };
  }
  if (pass > 0 || first > 0) return { verdict: "FIXED", reason: pass > 0 && first > 0 ? "pass, first" : pass > 0 ? "pass" : "first" };
  return { verdict: "", reason: "" };
}

export function compareResults(a: Aggregate[], b: Aggregate[], order: string[] = []): Row[] {
  const am = new Map(a.map((x) => [x.id, x]));
  const bm = new Map(b.map((x) => [x.id, x]));
  const ids = [...new Set([...order.filter((id) => am.has(id) || bm.has(id)), ...am.keys(), ...bm.keys()])];
  return ids.map((id) => {
    const x = am.get(id) ?? null;
    const y = bm.get(id) ?? null;
    return { id, area: (x ?? y)!.area, a: x, b: y, ...compareAggregates(x, y) };
  });
}

const META_KEYS: [string, (m: Record<string, any>) => unknown][] = [
  ["date", (m) => m.date],
  ["model", (m) => m.model],
  ["claude CLI", (m) => m.claude_version],
  ["server version", (m) => m.server?.version],
  ["server sha", (m) => m.server?.sha],
  ["live reads", (m) => m.live_reads],
  ["CLAUDE.md mode", (m) => m.claude_md_mode],
  ["CLAUDE.md hashes", (m) => m.claude_md_sha256],
  ["tasks file sha256", (m) => m.tasks_sha256],
  ["repeat", (m) => m.repeat],
];

/** Lines naming what differs between the two runs' setups; empty when nothing does. */
export function metaDiff(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): string[] {
  if (!a || !b) return [`meta missing in ${!a && !b ? "both files" : !a ? "a" : "b"}: cannot say what changed`];
  const out: string[] = [];
  for (const [label, get] of META_KEYS) {
    const x = JSON.stringify(get(a) ?? null);
    const y = JSON.stringify(get(b) ?? null);
    if (x !== y) out.push(`${label}: ${x} -> ${y}`);
  }
  return out;
}

const pct = (x: number | null) => (x === null ? "-" : `${Math.round(x * 100)}%`);
const arrow = (x: number | null, y: number | null) => `${pct(x)} -> ${pct(y)}`;
const dom = (x: Aggregate | null): StumbleKind | "-" => (x ? x.dominant : "-");

export function formatCompare(rows: Row[], diff: string[], totals: { a: Totals; b: Totals }): string {
  const w = Math.max(8, ...rows.map((r) => r.id.length));
  const lines = [`${"scenario".padEnd(w)}  ${"pass".padEnd(13)}  ${"crosspad first".padEnd(13)}  stumble                              `];
  for (const r of rows) {
    const mark = r.verdict ? `${r.verdict} (${r.reason})` : r.reason;
    lines.push(
      `${r.id.padEnd(w)}  ${arrow(r.a?.pass_rate ?? null, r.b?.pass_rate ?? null).padEnd(13)}  ${arrow(r.a?.mcp_first_rate ?? null, r.b?.mcp_first_rate ?? null).padEnd(13)}  ${`${dom(r.a)} -> ${dom(r.b)}`.padEnd(36)} ${mark}`.trimEnd(),
    );
  }
  const reg = rows.filter((r) => r.verdict === "REGRESSION").length;
  const fix = rows.filter((r) => r.verdict === "FIXED").length;
  lines.push("");
  lines.push(`totals: pass ${totals.a.passed}/${totals.a.graded} -> ${totals.b.passed}/${totals.b.graded}; crosspad first ${totals.a.first}/${totals.a.wanting} -> ${totals.b.first}/${totals.b.wanting}`);
  lines.push(`${reg} regression(s), ${fix} fixed, ${rows.length} scenario(s)`);
  lines.push(diff.length === 0 ? "setup: identical in everything the meta records" : `what changed in the setup:\n${diff.map((d) => `  ${d}`).join("\n")}`);
  return lines.join("\n");
}

export interface Totals { passed: number; graded: number; first: number; wanting: number }

export function totalsOf(rows: Aggregate[]): Totals {
  const t: Totals = { passed: 0, graded: 0, first: 0, wanting: 0 };
  for (const r of rows) {
    t.passed += r.passed;
    t.graded += r.runs - r.gated;
    if (r.mcp_first_rate !== null) {
      t.wanting += r.runs;
      t.first += Math.round(r.mcp_first_rate * r.runs);
    }
  }
  return t;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function main(argv: string[]): number {
  const tasksFlag = argv.indexOf("--tasks");
  const tasksFile = tasksFlag >= 0 ? argv[tasksFlag + 1] : path.join(HERE, "tasks.json");
  const files = argv.filter((x, i) => !x.startsWith("--") && i !== (tasksFlag >= 0 ? tasksFlag + 1 : -1));
  if (files.length !== 2) {
    process.stderr.write("usage: npm run eval:compare -- <a.json> <b.json> [--tasks eval/tasks.json]\n");
    return 2;
  }
  const tasksList: EvalTask[] = loadTasks(tasksFile);
  const tasks = new Map(tasksList.map((t) => [t.id, t]));
  const load = (f: string): ResultsFile => JSON.parse(fs.readFileSync(f, "utf-8")) as ResultsFile;
  const [fa, fb] = [load(files[0]), load(files[1])];
  const ga = gradeFile(fa, tasks);
  const gb = gradeFile(fb, tasks);
  const unknown = [...ga.unknown, ...gb.unknown];
  if (unknown.length > 0) {
    process.stderr.write(`error: unknown task "${unknown[0]}" (is --tasks the file the runs came from?)\n`);
    return 2;
  }
  const aa = aggregateByTask(ga.results);
  const ab = aggregateByTask(gb.results);
  const rows = compareResults(aa, ab, tasksList.map((t) => t.id));
  process.stdout.write(`${formatCompare(rows, metaDiff(fa.meta, fb.meta), { a: totalsOf(aa), b: totalsOf(ab) })}\n`);
  if (ga.infra + gb.infra > 0) process.stdout.write(`${ga.infra} (a) and ${gb.infra} (b) session(s) failed to run and are not compared\n`);
  return rows.some((r) => r.verdict === "REGRESSION") ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
