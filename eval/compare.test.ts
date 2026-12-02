import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareAggregates, compareResults, formatCompare, main, metaDiff, noiseThreshold, totalsOf } from "./compare.ts";
import type { Aggregate } from "./grade.ts";

const agg = (over: Partial<Aggregate> & { runs: number; passed: number }): Aggregate => ({
  id: "s", area: "x", gated: 0,
  pass_rate: over.passed / (over.runs - (over.gated ?? 0)),
  mcp_first_rate: over.passed / over.runs,
  stumbles: {}, dominant: "ok", error_codes: [], board_ms_avg: null,
  tokens_avg: null, cost_avg: null, quality: null, tokens_per_point: null, tokens_total: null, cost_total: null, quality_sum: 0, quality_n: 0, ...over,
});

describe("noiseThreshold", () => {
  it("is ceil(N/2)/N", () => {
    expect([1, 2, 3, 4, 5].map(noiseThreshold)).toEqual([1, 0.5, 2 / 3, 0.5, 0.6]);
  });
});

describe("compareAggregates", () => {
  it("one repeat: any pass -> fail is a regression, fail -> pass is fixed", () => {
    expect(compareAggregates(agg({ runs: 1, passed: 1 }), agg({ runs: 1, passed: 0 })).verdict).toBe("REGRESSION");
    expect(compareAggregates(agg({ runs: 1, passed: 0 }), agg({ runs: 1, passed: 1 })).verdict).toBe("FIXED");
    expect(compareAggregates(agg({ runs: 1, passed: 1 }), agg({ runs: 1, passed: 1 })).verdict).toBe("");
  });

  it("five repeats: one lost session is noise, three are not", () => {
    expect(compareAggregates(agg({ runs: 5, passed: 5 }), agg({ runs: 5, passed: 4 })).verdict).toBe("");
    expect(compareAggregates(agg({ runs: 5, passed: 5 }), agg({ runs: 5, passed: 3 })).verdict).toBe("");
    expect(compareAggregates(agg({ runs: 5, passed: 5 }), agg({ runs: 5, passed: 2 })).verdict).toBe("REGRESSION");
    expect(compareAggregates(agg({ runs: 5, passed: 1 }), agg({ runs: 5, passed: 4 })).verdict).toBe("FIXED");
  });

  it("a drop in the crosspad-first rate alone is a regression", () => {
    const a = agg({ runs: 1, passed: 1, mcp_first_rate: 1 });
    const b = agg({ runs: 1, passed: 1, mcp_first_rate: 0 });
    expect(compareAggregates(a, b)).toEqual({ verdict: "REGRESSION", reason: "first" });
  });

  it("a fall in one rate and a rise in the other is neither", () => {
    const a = agg({ runs: 1, passed: 0, pass_rate: 0, mcp_first_rate: 1 });
    const b = agg({ runs: 1, passed: 1, pass_rate: 1, mcp_first_rate: 0 });
    expect(compareAggregates(a, b).verdict).toBe("");
  });

  it("gated sessions are not graded; a scenario gated in one file has no verdict", () => {
    const a = agg({ runs: 2, passed: 2 });
    const b = agg({ runs: 2, passed: 0, gated: 2, pass_rate: null });
    expect(compareAggregates(a, b).verdict).toBe("");
    // one of two gated: N = 1 graded session
    expect(compareAggregates(agg({ runs: 2, passed: 2 }), agg({ runs: 2, passed: 0, gated: 1 })).verdict).toBe("REGRESSION");
  });

  it("uses the smaller repeat count for N", () => {
    expect(compareAggregates(agg({ runs: 5, passed: 5 }), agg({ runs: 1, passed: 0 })).verdict).toBe("REGRESSION");
  });

  it("a scenario in one file only has no verdict", () => {
    expect(compareAggregates(null, agg({ runs: 1, passed: 1 }))).toEqual({ verdict: "", reason: "only in b" });
  });
});

describe("metaDiff", () => {
  const base = { model: "sonnet", claude_version: "2.1.0", server: { sha: "aaa", version: "11.0.0" }, claude_md_sha256: { "platform-idf": "h1" }, tasks_sha256: "t", repeat: 1, live_reads: false, claude_md_mode: "auto" };
  it("names only what differs", () => {
    expect(metaDiff(base, base)).toEqual([]);
    const d = metaDiff(base, { ...base, model: "haiku", server: { sha: "bbb", version: "11.0.0" }, claude_md_sha256: { "platform-idf": "h2" } });
    expect(d).toEqual([
      'model: "sonnet" -> "haiku"',
      'server sha: "aaa" -> "bbb"',
      'CLAUDE.md hashes: {"platform-idf":"h1"} -> {"platform-idf":"h2"}',
    ]);
  });
  it("says so when a file has no meta", () => {
    expect(metaDiff(undefined, base)[0]).toMatch(/meta missing in a/);
  });
});

describe("formatCompare / main", () => {
  it("renders arrows, verdicts and the footer; exit code follows regressions", () => {
    const rows = compareResults(
      [agg({ id: "s1", runs: 1, passed: 1 }), agg({ id: "s2", runs: 1, passed: 0, dominant: "shell_first" })],
      [agg({ id: "s1", runs: 1, passed: 0, dominant: "tool_error" }), agg({ id: "s2", runs: 1, passed: 1 })],
    );
    const text = formatCompare(rows, ["model: a -> b"], { a: totalsOf([agg({ runs: 2, passed: 1 })]), b: totalsOf([agg({ runs: 2, passed: 1 })]) });
    expect(text).toContain("100% -> 0%");
    expect(text).toMatch(/s1 .*REGRESSION/);
    expect(text).toMatch(/s2 .*FIXED/);
    expect(text).toContain("1 regression(s), 1 fixed, 0 fixed-cheaper, 2 scenario(s)");
    expect(text).toContain("model: a -> b");
  });

  it("main: exit 1 on a regression between two results files, 0 on identical ones, 2 on bad usage", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eval-cmp-"));
    const run = (calls: unknown[]) => ({ meta: { model: "m" }, runs: [{ task: "repo-status-not-git-status", calls }] });
    const good = path.join(dir, "a.json");
    const bad = path.join(dir, "b.json");
    fs.writeFileSync(good, JSON.stringify(run([{ tool: "crosspad_repo_status", input: {} }])));
    fs.writeFileSync(bad, JSON.stringify(run([{ tool: "Bash", input: { command: "git status" } }])));
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => { out.push(s); return true; }) as never);
    const err = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      expect(main([good, bad])).toBe(1);
      expect(out.join("")).toContain("REGRESSION");
      expect(main([bad, good])).toBe(0);
      expect(main([good, good])).toBe(0);
      expect(main([good])).toBe(2);
    } finally {
      spy.mockRestore();
      err.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("tokens and quality in the comparison", () => {
  const t = (tokens: number, quality: number | null) => agg({ runs: 2, passed: 2, tokens_avg: tokens, tokens_total: tokens * 2, quality });
  it("fewer tokens at equal quality is FIXED-cheaper", () => {
    expect(compareAggregates(t(10000, 1), t(8000, 1))).toEqual({ verdict: "FIXED-cheaper", reason: "tokens" });
    expect(compareAggregates(t(10000, null), t(5000, null)).verdict).toBe("FIXED-cheaper");
  });
  it("a drop below 10 percent is noise", () => {
    expect(compareAggregates(t(10000, 1), t(9500, 1)).verdict).toBe("");
  });
  it("fewer tokens with any quality lost is a REGRESSION, also below the noise line", () => {
    expect(compareAggregates(t(10000, 1), t(6000, 0.9))).toEqual({ verdict: "REGRESSION", reason: "tokens down, quality down" });
    expect(compareAggregates(t(10000, 1), t(6000, 0)).verdict).toBe("REGRESSION");
    expect(compareAggregates(t(10000, 1), t(6000, 0)).reason).toContain("tokens down");
  });
  it("a quality rise is FIXED whatever the tokens do", () => {
    expect(compareAggregates(t(10000, 0), t(20000, 1))).toEqual({ verdict: "FIXED", reason: "quality" });
  });
  it("more tokens at equal quality has no verdict; the table shows tokens, cost and totals", () => {
    expect(compareAggregates(t(10000, 1), t(20000, 1)).verdict).toBe("");
    const a = [{ ...t(10000, 1), id: "s1", cost_avg: 0.1, cost_total: 0.2 }];
    const b = [{ ...t(8000, 1), id: "s1", cost_avg: 0.08, cost_total: 0.16 }];
    const text = formatCompare(compareResults(a, b), [], { a: totalsOf(a), b: totalsOf(b) });
    expect(text).toContain("10.0k -> 8.0k");
    expect(text).toContain("$0.100 -> $0.080");
    expect(text).toMatch(/tokens 20\.0k -> 16\.0k; cost \$0\.200 -> \$0\.160/);
    expect(text).toContain("1 fixed-cheaper");
  });
});
