import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeMdFor, describeResult, isInfraError, parseStream, resultsPath, selectTasks, sessionCwd } from "./lib.mjs";
import { gradeTranscript, loadTasks } from "./grade.ts";

const fixture = fs.readFileSync(path.join(import.meta.dirname, "fixtures", "denied-session.jsonl"), "utf8");

describe("parseStream on a recorded haiku session", () => {
  const p = parseStream(fixture);

  it("reads the calls in order, names stripped of the MCP prefix", () => {
    expect(p.calls.map((c) => c.tool)).toEqual(["Bash", "ToolSearch", "crosspad_build"]);
    expect(p.calls[2].input).toEqual({ platform: "idf", mode: "incremental" });
  });

  it("marks the calls the eval's own hook refused", () => {
    expect(p.calls[0]).toMatchObject({ is_error: true, denied: true });
    expect(p.calls[2]).toMatchObject({ is_error: true, denied: true });
    expect(p.calls[2].error_code).toBeUndefined();
  });

  it("records whether the ToolSearch result named a crosspad tool", () => {
    expect(p.calls[1].found_crosspad).toBe(true);
    expect(p.calls[1].input).toEqual({ query: "select:mcp__crosspad__crosspad_build" });
  });

  it("reads turns, cost and a clean ending", () => {
    expect(p.sawResult).toBe(true);
    expect(p.turns).toBe(4);
    expect(p.cost).toBeGreaterThan(0);
    expect(p.errors).toEqual([]);
    expect(isInfraError(p, [])).toBe(false);
  });

  it("grades the recorded session: shell first, then the build tool was reached", () => {
    const task = loadTasks().find((t) => t.id === "build-not-idfpy")!;
    const r = gradeTranscript(p.calls, task);
    expect(r.passed).toBe(true);
    expect(r.stumble.kind).toBe("shell_first");
  });

  it("holds nothing from the machine it was recorded on", () => {
    expect(fixture).not.toMatch(/matixan|\/home\/(?!user)/);
  });
});

describe("describeResult", () => {
  it("takes the error code from crosspad's JSON error envelope", () => {
    const text = JSON.stringify({ success: false, error: { code: "BENCH_BUSY", message: "held" } });
    expect(describeResult({ content: [{ type: "text", text }], is_error: true }, "crosspad_cdc")).toEqual({ is_error: true, error_code: "BENCH_BUSY" });
  });

  it("counts success:false as an error even without the flag, and a flat code", () => {
    expect(describeResult({ content: JSON.stringify({ success: false, code: "NO_BOARD" }) }, "crosspad_cdc")).toEqual({ is_error: true, error_code: "NO_BOARD" });
  });

  it("a successful call carries nothing; a denial carries no code", () => {
    expect(describeResult({ content: JSON.stringify({ success: true }) }, "crosspad_devices")).toEqual({});
    expect(describeResult({ content: "Permission to use X has been denied because Claude Code is running in don't ask mode.", is_error: true }, "X")).toEqual({ is_error: true, denied: true });
  });

  it("an argument refusal of --live-board is marked refused, the blanket denial is not", () => {
    const refused = "PreToolUse:mcp__crosspad__crosspad_cdc hook error: [x]: crosspad-eval-denied: refused: CDC FW_ changes firmware";
    expect(describeResult({ content: refused, is_error: true }, "crosspad_cdc")).toEqual({ is_error: true, denied: true, refused: true });
    expect(describeResult({ content: "crosspad-eval-denied: the tool-choice eval runs nothing", is_error: true }, "crosspad_cdc")).toEqual({ is_error: true, denied: true });
  });

  it("a client-side argument rejection gets the code INPUT_VALIDATION", () => {
    const text = "Input validation error: Invalid arguments for tool crosspad_bench_claim: holder: Invalid input";
    expect(describeResult({ content: text, is_error: true }, "crosspad_bench_claim")).toEqual({ is_error: true, error_code: "INPUT_VALIDATION" });
  });

  it("a hil_run or task result that reads as a setup problem is flagged", () => {
    expect(describeResult({ content: JSON.stringify({ success: true, state: "failed", exit_code: 2 }) }, "crosspad_task")).toMatchObject({ setup_failure: true });
    expect(describeResult({ content: "scenario failed: no kit loaded (seed kit)" }, "crosspad_hil_run")).toMatchObject({ setup_failure: true });
    expect((describeResult({ content: JSON.stringify({ exit_code: 1 }) }, "crosspad_task")).setup_failure).toBeUndefined();
  });

  it("a ToolSearch that found nothing says so", () => {
    expect(describeResult({ content: [{ type: "tool_reference", tool_name: "WebFetch" }] }, "ToolSearch")).toEqual({ found_crosspad: false });
  });
});

describe("parseStream edge cases", () => {
  it("a stream with no result event is an infra error", () => {
    const p = parseStream('{"type":"assistant","message":{"content":[{"type":"tool_use","id":"1","name":"Bash","input":{}}]}}\n');
    expect(p.errors).toContain("no result event in the stream");
    expect(isInfraError(p, [])).toBe(true);
  });

  it("hitting the turn limit is the model's behaviour, not an infra error", () => {
    const p = parseStream('{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":8}\n');
    expect(isInfraError(p, [])).toBe(false);
    expect(isInfraError(p, ["spawn: ENOENT"])).toBe(true);
  });

  it("skips lines that are not JSON", () => {
    expect(parseStream("garbage\n\n").calls).toEqual([]);
  });
});

describe("selectTasks", () => {
  const tasks = [
    { id: "a", area: "x" }, { id: "b", area: "x" }, { id: "c", area: "y" },
  ];
  it("takes comma lists of ids and areas, and intersects them", () => {
    expect(selectTasks(tasks, { task: "a,c" }).picked.map((t) => t.id)).toEqual(["a", "c"]);
    expect(selectTasks(tasks, { area: "x" }).picked.map((t) => t.id)).toEqual(["a", "b"]);
    expect(selectTasks(tasks, { task: "a,c", area: "y" }).picked.map((t) => t.id)).toEqual(["c"]);
    expect(selectTasks(tasks).picked.length).toBe(3);
  });
  it("names what it does not know", () => {
    expect(selectTasks(tasks, { task: "a,zz", area: "q" }).unknown).toEqual(["task zz", "area q"]);
  });
});

describe("session setup", () => {
  it("starts a scenario in its repo under the workspace; `none` gets the empty dir", () => {
    expect(sessionCwd({ repo: "crosspad-pc" }, "/ws", "/empty")).toBe(path.join("/ws", "crosspad-pc"));
    expect(sessionCwd({ repo: "none" }, "/ws", "/empty")).toBe("/empty");
    expect(sessionCwd({}, "/ws", "/empty")).toBe("/empty");
  });

  it("--claude-md auto picks the repo's own CLAUDE.md when it has one", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "eval-ws-"));
    try {
      fs.mkdirSync(path.join(ws, "r1"));
      fs.mkdirSync(path.join(ws, "r2"));
      fs.writeFileSync(path.join(ws, "r1", "CLAUDE.md"), "x");
      expect(claudeMdFor({ repo: "r1" }, ws, "auto")).toBe(path.join(ws, "r1", "CLAUDE.md"));
      expect(claudeMdFor({ repo: "r2" }, ws, "auto")).toBeNull();
      expect(claudeMdFor({ repo: "r1" }, ws, "auto", { r1: "/drafts/CLAUDE.md" })).toBe("/drafts/CLAUDE.md");
      expect(claudeMdFor({ repo: "r2" }, ws, "auto", { r1: "/drafts/CLAUDE.md" })).toBeNull();
      expect(claudeMdFor({ repo: "none" }, ws, "auto")).toBeNull();
      expect(claudeMdFor({ repo: "r2" }, ws, "/some/file.md")).toBe("/some/file.md");
      expect(claudeMdFor({ repo: "r1" }, ws, undefined)).toBeNull();
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("names the results file <date>-<label>.json", () => {
    expect(resultsPath("/r", "after tweak", "2026-12-01")).toBe(path.join("/r", "2026-12-01-after_tweak.json"));
    expect(resultsPath("/r", undefined, "2026-12-01")).toBe(path.join("/r", "2026-12-01-run.json"));
  });
});


describe("usage and answer from the result event", () => {
  const result = (o: object) => JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 2, total_cost_usd: 0.01, ...o });
  it("reads the four counters and the answer text", () => {
    const p = parseStream(result({ usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 9 }, result: "The answer." }));
    expect(p.usage).toEqual({ input: 5, output: 7, cache_read: 100, cache_creation: 9 });
    expect(p.answer).toBe("The answer.");
  });
  it("a session cut off has no result text: the last assistant text stands in", () => {
    const text = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "first" }, { type: "text", text: "last words" }] } });
    const p = parseStream(`${text}\n${result({ subtype: "error_max_turns" })}`);
    expect(p.answer).toBe("last words");
    expect(p.usage).toBeNull();
  });
  it("the recorded fixture has no usage (older CLI): null, and the last assistant text as the answer", () => {
    const p = parseStream(fixture);
    expect(p.usage).toBeNull();
    expect(p.answer).toMatch(/couldn.t build the firmware/);
  });
});
