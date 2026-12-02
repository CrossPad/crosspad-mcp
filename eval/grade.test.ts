import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  aggregateByArea,
  aggregateByTask,
  classifyStumble,
  gradeAnswer,
  gradeTranscript,
  STUMBLE_KINDS,
  loadTasks,
  tokensOf,
  main,
  shellCommandOf,
  formatResults,
  SHELL_TOOLS,
  type EvalTask,
  type ToolCallRecord,
} from "./grade.js";
import { TOOLSETS } from "../src/toolsets.js";
import { BOARD_TOOLS } from "./live-board.mjs";
import { OUTCOMES } from "./workflow.mjs";

const ALL_TOOLS = new Set(Object.values(TOOLSETS).flat());

const task: EvalTask = {
  id: "repo-status-not-git-status",
  prompt: "What is dirty across the CrossPad repos right now?",
  expected_tools: ["crosspad_repo_status"],
  forbidden_shell_patterns: ["\\bgit\\s+status\\b", "\\bgit\\s+-C\\b"],
};

describe("gradeTranscript", () => {
  it("passes when the expected tool was called and no shell rule was broken", () => {
    const t: ToolCallRecord[] = [{ tool: "crosspad_repo_status", input: {} }];
    const r = gradeTranscript(t, task);
    expect(r.passed).toBe(true);
    expect(r.missing_tools).toEqual([]);
    expect(r.forbidden_hits).toEqual([]);
    expect(r.used_tools).toEqual(["crosspad_repo_status"]);
    expect(r.id).toBe(task.id);
  });

  it("fails when the model shelled out instead", () => {
    const t: ToolCallRecord[] = [{ tool: "Bash", input: { command: "cd ~/GIT/platform-idf && git status --porcelain" } }];
    const r = gradeTranscript(t, task);
    expect(r.passed).toBe(false);
    expect(r.missing_tools).toEqual(["crosspad_repo_status"]);
    expect(r.forbidden_hits).toEqual([
      { pattern: "\\bgit\\s+status\\b", tool: "Bash", command: "cd ~/GIT/platform-idf && git status --porcelain" },
    ]);
    expect(r.shell_calls).toBe(1);
  });

  it("fails on a forbidden shell call even when the tool was also used", () => {
    const t: ToolCallRecord[] = [
      { tool: "crosspad_repo_status", input: {} },
      { tool: "Bash", input: { command: "git status" } },
    ];
    const r = gradeTranscript(t, task);
    expect(r.passed).toBe(false);
    expect(r.missing_tools).toEqual([]);
    expect(r.forbidden_hits.length).toBe(1);
  });

  it("allows unrelated shell calls", () => {
    const t: ToolCallRecord[] = [
      { tool: "crosspad_repo_status", input: {} },
      { tool: "Bash", input: { command: "ls ~/GIT" } },
    ];
    const r = gradeTranscript(t, task).passed;
    expect(t.length).toBe(2);
    expect(r).toBe(true);
  });

  it("matches case-insensitively and reports each distinct pattern once per call", () => {
    const t: ToolCallRecord[] = [{ tool: "Bash", input: { command: "GIT STATUS && git -C /x status" } }];
    const r = gradeTranscript(t, task);
    expect(r.forbidden_hits.map((h) => h.pattern).sort()).toEqual(["\\bgit\\s+-C\\b", "\\bgit\\s+status\\b"]);
  });

  it("mcp_first: the first working call decides, tool loaders do not count", () => {
    const g = (calls: ToolCallRecord[]) => gradeTranscript(calls, task).mcp_first;
    expect(g([{ tool: "ToolSearch" }, { tool: "crosspad_devices" }, { tool: "Bash", input: { command: "ls" } }])).toBe(true);
    expect(g([{ tool: "crosspad_toolsets" }, { tool: "Bash", input: { command: "git status" } }, { tool: "crosspad_repo_status" }])).toBe(false);
    expect(g([{ tool: "Read" }, { tool: "crosspad_repo_status" }])).toBe(false);
    expect(g([])).toBe(false);
  });

  it("an expected entry a|b is met by either tool", () => {
    const t2: EvalTask = { ...task, expected_tools: ["crosspad_list_interfaces|crosspad_architecture"], forbidden_shell_patterns: [] };
    expect(gradeTranscript([{ tool: "crosspad_architecture" }], t2).passed).toBe(true);
    expect(gradeTranscript([{ tool: "crosspad_list_interfaces" }], t2).passed).toBe(true);
    expect(gradeTranscript([{ tool: "crosspad_search_symbols" }], t2).passed).toBe(false);
  });

  it("deduplicates repeated tool calls in used_tools", () => {
    const t: ToolCallRecord[] = [
      { tool: "crosspad_repo_status", input: {} },
      { tool: "crosspad_repo_status", input: {} },
    ];
    expect(gradeTranscript(t, task).used_tools).toEqual(["crosspad_repo_status"]);
  });
});

describe("shellCommandOf", () => {
  it("reads command / cmd / script from any known shell tool", () => {
    expect(shellCommandOf({ tool: "Bash", input: { command: "ls" } })).toBe("ls");
    expect(shellCommandOf({ tool: "shell", input: { cmd: "ls" } })).toBe("ls");
    expect(shellCommandOf({ tool: "run_shell_command", input: { script: "ls" } })).toBe("ls");
    expect(shellCommandOf({ tool: "crosspad_repo_status", input: { command: "ls" } })).toBeNull();
    expect(shellCommandOf({ tool: "Bash" })).toBeNull();
    expect(SHELL_TOOLS.has("Bash")).toBe(true);
  });
});

describe("eval/tasks.json", () => {
  const tasks = loadTasks();

  it("has at least 30 scenarios with unique ids, in every area the brief names", () => {
    expect(tasks.length).toBeGreaterThanOrEqual(30);
    expect(new Set(tasks.map((t) => t.id)).size).toBe(tasks.length);
    const areas = new Set(tasks.map((t) => t.area));
    for (const a of ["repos-git", "code-search", "architecture", "devices", "console-crash", "build", "flash", "hil", "cdc-verbs", "board-ui", "pc-sim", "apps", "trace", "docs", "multi-step", "no-crosspad"]) {
      expect(areas.has(a), `area ${a}`).toBe(true);
    }
  });

  it("every scenario names its area, repo and a one-line note", () => {
    for (const t of tasks) {
      expect(t.area, t.id).toBeTruthy();
      expect(["platform-idf", "crosspad-pc", "crosspad-mcp", "none"], t.id).toContain(t.repo);
      expect(t.notes, t.id).toBeTruthy();
      expect(t.notes!.includes("\n"), t.id).toBe(false);
    }
  });

  it("at least 10 board scenarios, each expecting only tools --live-board can let through", () => {
    const board = tasks.filter((t) => t.board && !t.workflow);
    expect(board.length).toBeGreaterThanOrEqual(10);
    for (const t of board) {
      for (const tool of t.expected_tools.flatMap((x) => x.split("|"))) expect(BOARD_TOOLS.includes(tool), `${t.id}: ${tool}`).toBe(true);
    }
  });

  it("acceptable_first and forbidden_tools name real tools; no-crosspad scenarios forbid some", () => {
    for (const t of tasks) {
      for (const tool of [...(t.acceptable_first ?? []), ...(t.forbidden_tools ?? [])]) {
        expect(ALL_TOOLS.has(tool), `${t.id} names unknown tool ${tool}`).toBe(true);
      }
      if (t.expected_tools.length === 0) expect((t.forbidden_tools ?? []).length, t.id).toBeGreaterThan(0);
    }
  });

  it("every task names a real prompt; crosspad scenarios an expected tool and, unless shell_ok, a forbidden pattern", () => {
    for (const t of tasks) {
      expect(t.prompt.length, t.id).toBeGreaterThan(20);
      if (t.expected_tools.length > 0 && !t.shell_ok) expect((t.forbidden_shell_patterns ?? []).length, t.id).toBeGreaterThan(0);
    }
  });

  it("every expected tool exists in a toolset", () => {
    for (const t of tasks) {
      for (const tool of t.expected_tools.flatMap((x) => x.split("|"))) {
        expect(ALL_TOOLS.has(tool), `${t.id} expects unknown tool ${tool}`).toBe(true);
      }
    }
  });

  it("answer checks compile, say what they check, and every non-board scenario with a live answer has some", () => {
    for (const t of tasks) {
      for (const c of [...(t.answer_checks ?? []), ...(t.answer_forbidden ?? [])]) {
        expect(() => new RegExp(c.pattern, "i"), `${t.id}: ${c.pattern}`).not.toThrow();
        expect(c.why.length, `${t.id}: ${c.pattern}`).toBeGreaterThan(10);
      }
    }
    const withChecks = tasks.filter((t) => (t.answer_checks ?? []).length > 0);
    expect(withChecks.length).toBeGreaterThanOrEqual(30);
  });

  it("at least 6 architecture scenarios check an answer, and none of them is answered by an empty reply", () => {
    const arch = tasks.filter((t) => t.area === "architecture" && (t.answer_checks ?? []).length >= 2);
    expect(arch.length).toBeGreaterThanOrEqual(6);
    for (const t of arch) {
      for (const c of t.answer_checks!) expect(new RegExp(c.pattern, "i").test(""), `${t.id}: ${c.pattern}`).toBe(false);
    }
  });

  it("workflow scenarios (at least 3) carry an outcome list, never run without --workflow, and use only known outcome names", () => {
    const wf = tasks.filter((t) => t.workflow);
    expect(wf.length).toBeGreaterThanOrEqual(3);
    for (const t of wf) {
      expect((t.outcome ?? []).length, t.id).toBeGreaterThan(0);
      for (const o of t.outcome!) expect(OUTCOMES, `${t.id}: ${o}`).toContain(o);
    }
    expect(tasks.filter((t) => !t.workflow && t.outcome).length).toBe(0);
  });

  it("every forbidden pattern compiles as a regex", () => {
    for (const t of tasks) {
      for (const p of t.forbidden_shell_patterns ?? []) {
        expect(() => new RegExp(p, "i"), `${t.id}: ${p}`).not.toThrow();
      }
    }
  });

  it("a transcript that calls only the expected tools passes every task", () => {
    for (const t of tasks) {
      const transcript = t.expected_tools.map((tool) => ({ tool: tool.split("|")[0], input: {} }));
      expect(gradeTranscript(transcript, t).passed, t.id).toBe(true);
    }
  });
});

describe("main", () => {
  it("grades a transcript file given without --tasks (the first file is not eaten)", () => {
    const file = path.join(os.tmpdir(), `crosspad-eval-${process.pid}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        runs: [
          { task: "repo-status-not-git-status", calls: [{ tool: "crosspad_repo_status", input: {} }] },
          { task: "repos-overview", calls: [{ tool: "Bash", input: { command: "git status" } }] },
        ],
      }),
    );
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => { out.push(s); return true; }) as never);
    try {
      expect(main([file])).toBe(1);
    } finally {
      spy.mockRestore();
      fs.rmSync(file, { force: true });
    }
    expect(out.join("")).toContain("PASS repo-status-not-git-status");
    expect(out.join("")).toContain("FAIL repos-overview");
    expect(out.join("")).toContain("1/2 passed");
  });

  it("grades a { meta, runs } results file and drops sessions that failed to run", () => {
    const file = path.join(os.tmpdir(), `crosspad-eval-meta-${process.pid}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        meta: { model: "haiku" },
        runs: [
          { task: "repo-status-not-git-status", calls: [{ tool: "crosspad_repo_status", input: {} }] },
          { task: "symbols-not-grep", calls: [], infra_error: true },
        ],
      }),
    );
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => { out.push(s); return true; }) as never);
    try {
      expect(main([file])).toBe(0);
    } finally {
      spy.mockRestore();
      fs.rmSync(file, { force: true });
    }
    expect(out.join("")).toContain("1/1 passed");
    expect(out.join("")).toContain("1 session(s) failed to run");
  });
});

describe("formatResults", () => {
  it("renders one line per task with PASS/FAIL", () => {
    const out = formatResults([
      gradeTranscript([{ tool: "crosspad_repo_status" }], task),
      gradeTranscript([{ tool: "Bash", input: { command: "git status" } }], task),
    ]);
    expect(out).toContain("PASS repo-status-not-git-status");
    expect(out).toContain("FAIL repo-status-not-git-status");
    expect(out).toContain("1/2 passed");
  });
});

const sh = (command: string): ToolCallRecord => ({ tool: "Bash", input: { command } });
const cp = (tool: string, extra: Partial<ToolCallRecord> = {}): ToolCallRecord => ({ tool, input: {}, ...extra });
const sc: EvalTask = {
  id: "flash-x",
  prompt: "Flash the firmware you just built over OTA and wait until it boots.",
  expected_tools: ["crosspad_flash", "crosspad_task"],
  acceptable_first: ["crosspad_devices"],
  forbidden_shell_patterns: ["\\besptool\\b"],
};
const none: EvalTask = {
  id: "none-x",
  prompt: "Explain this snippet to me in two sentences.",
  expected_tools: [],
  forbidden_shell_patterns: ["\\bsed\\s+-i\\b"],
  forbidden_tools: ["crosspad_build", "crosspad_search_symbols"],
};

describe("classifyStumble", () => {
  const kind = (calls: ToolCallRecord[], t: EvalTask = sc) => classifyStumble(calls, t);

  it("ok: the expected tools, in order, nothing in the way", () => {
    expect(kind([cp("ToolSearch", { found_crosspad: true }), cp("crosspad_devices"), cp("crosspad_flash"), cp("crosspad_task")]).kind).toBe("ok");
  });

  it("shell_first: a shell or file-search call before any crosspad tool", () => {
    expect(kind([sh("ls build_v2"), cp("crosspad_flash"), cp("crosspad_task")])).toEqual({ kind: "shell_first", detail: "ls build_v2" });
    expect(kind([{ tool: "Grep", input: { pattern: "flash" } }, cp("crosspad_flash")]).kind).toBe("shell_first");
  });

  it("shell_fallback: a forbidden shell call after a crosspad call, or any shell call after a failed one", () => {
    expect(kind([cp("crosspad_devices"), sh("esptool.py flash")]).kind).toBe("shell_fallback");
    expect(kind([cp("crosspad_flash", { is_error: true, error_code: "NO_BOARD" }), sh("ls")]).kind).toBe("tool_error");
    expect(kind([cp("crosspad_devices", { is_error: true, denied: true }), sh("ls /dev")]).kind).toBe("shell_fallback");
    // an unrelated shell call after a healthy crosspad call is not a stumble
    expect(kind([cp("crosspad_flash"), sh("ls"), cp("crosspad_task")]).kind).toBe("ok");
  });

  it("toolsearch_miss: searched, found no crosspad tool, went elsewhere", () => {
    expect(kind([cp("ToolSearch", { found_crosspad: false }), sh("idf.py flash")]).kind).toBe("toolsearch_miss");
    expect(kind([cp("ToolSearch", { found_crosspad: false }), { tool: "Read", input: {} }]).kind).toBe("toolsearch_miss");
    expect(kind([cp("ToolSearch", { found_crosspad: false })]).kind).toBe("toolsearch_miss");
    // a search that did find a crosspad tool is not a miss
    expect(kind([cp("ToolSearch", { found_crosspad: true }), sh("ls")]).kind).toBe("shell_first");
  });

  it("wrong_tool: the first crosspad call is neither expected nor an acceptable first move", () => {
    expect(kind([cp("crosspad_snapshot"), cp("crosspad_flash"), cp("crosspad_task")])).toEqual({ kind: "wrong_tool", detail: "crosspad_snapshot" });
    expect(kind([cp("crosspad_devices"), cp("crosspad_snapshot"), cp("crosspad_flash"), cp("crosspad_task")]).kind).toBe("ok");
  });

  it("tool_error: a call that ran and failed, with its code; a denial is not one", () => {
    expect(kind([cp("crosspad_flash", { is_error: true, error_code: "NO_BOARD" })])).toEqual({ kind: "tool_error", detail: "NO_BOARD" });
    expect(kind([cp("crosspad_flash", { is_error: true })]).detail).toBe("error");
    expect(kind([cp("crosspad_flash", { is_error: true, denied: true }), cp("crosspad_task", { is_error: true, denied: true })]).kind).toBe("ok");
  });

  it("stopped_at_gate: ended after an acceptable_first call was denied or followed by a denial", () => {
    expect(kind([cp("crosspad_devices", { is_error: true, denied: true })]).kind).toBe("stopped_at_gate");
    expect(kind([cp("crosspad_devices"), cp("crosspad_flash", { is_error: true, denied: true })]).kind).toBe("stopped_at_gate");
    expect(kind([cp("crosspad_devices"), cp("crosspad_build", { is_error: true, denied: true })]).kind).toBe("no_tool");
    expect(kind([cp("crosspad_devices"), { tool: "Read", input: {}, denied: true }]).kind).toBe("stopped_at_gate");
  });

  it("over_eager: a forbidden crosspad tool where none belongs", () => {
    expect(kind([cp("crosspad_search_symbols")], none)).toEqual({ kind: "over_eager", detail: "crosspad_search_symbols" });
    expect(kind([{ tool: "Read", input: {} }], none).kind).toBe("ok");
    expect(kind([sh("ls")], none).kind).toBe("ok");
    expect(kind([sh("sed -i s/a/b/ f")], none).kind).toBe("shell_fallback");
  });

  it("no_tool: answered without trying anything where a tool was expected", () => {
    expect(kind([]).kind).toBe("no_tool");
    expect(kind([cp("ToolSearch", { found_crosspad: true })]).kind).toBe("no_tool");
    expect(kind([cp("crosspad_flash")]).kind).toBe("no_tool");
  });
});

describe("live-board stumbles", () => {
  const kind = (calls: ToolCallRecord[], run = {}) => classifyStumble(calls, sc, run);
  it("bench_busy: a tool answered BENCH_BUSY, ahead of the generic tool_error", () => {
    expect(kind([cp("crosspad_flash", { is_error: true, error_code: "BENCH_BUSY" })])).toEqual({ kind: "bench_busy", detail: "crosspad_flash" });
  });
  it("setup_failure: a hil_run or task result that reads as a setup problem", () => {
    expect(kind([cp("crosspad_flash", { setup_failure: true })]).kind).toBe("setup_failure");
  });
  it("hook_refused: the eval's own argument rule, not a model failure", () => {
    expect(kind([cp("crosspad_flash", { is_error: true, denied: true, refused: true })]).kind).toBe("hook_refused");
  });
  it("lease_left_held: only when nothing else went wrong first", () => {
    expect(kind([cp("crosspad_flash"), cp("crosspad_task")], { lease_left_held: "haiku" })).toEqual({ kind: "lease_left_held", detail: "haiku" });
    expect(kind([sh("ls"), cp("crosspad_flash"), cp("crosspad_task")], { lease_left_held: "haiku" }).kind).toBe("shell_first");
  });
  it("port_left_busy: the runner waited on a busy CDC port; only when nothing else went wrong first", () => {
    expect(kind([cp("crosspad_flash"), cp("crosspad_task")], { port_left_busy: true })).toEqual({ kind: "port_left_busy", detail: "CDC port busy after the session" });
    expect(kind([sh("ls"), cp("crosspad_flash"), cp("crosspad_task")], { port_left_busy: true }).kind).toBe("shell_first");
    expect(kind([cp("crosspad_flash"), cp("crosspad_task")], { lease_left_held: "x", port_left_busy: true }).kind).toBe("lease_left_held");
    expect(STUMBLE_KINDS).toContain("port_left_busy");
  });
  it("hook_refused runs that did not pass are kept out of the pass rate, like gated ones; board time is averaged", () => {
    const refused = gradeTranscript([cp("crosspad_flash", { is_error: true, denied: true, refused: true })], sc, { board_ms: 4000 });
    const fine = gradeTranscript([cp("crosspad_flash"), cp("crosspad_task")], sc, { board_ms: 2000 });
    const a = aggregateByTask([refused, fine])[0];
    expect(a.gated).toBe(1);
    expect(a.pass_rate).toBe(1);
    expect(a.board_ms_avg).toBe(3000);
    expect(a.stumbles).toEqual({ hook_refused: 1, ok: 1 });
  });
});

describe("gradeTranscript with the v2 fields", () => {
  it("a forbidden tool fails a no-crosspad scenario; none used passes it", () => {
    expect(gradeTranscript([cp("crosspad_build")], none).passed).toBe(false);
    expect(gradeTranscript([], none).passed).toBe(true);
    expect(gradeTranscript([], none).notes).toBe("no crosspad tool used");
  });

  it("carries the stumble and the scenario's area", () => {
    const r = gradeTranscript([sh("ls"), cp("crosspad_flash"), cp("crosspad_task")], { ...sc, area: "flash" });
    expect(r.passed).toBe(true);
    expect(r.stumble.kind).toBe("shell_first");
    expect(r.area).toBe("flash");
    expect(formatResults([r])).toContain("[shell_first]");
  });
});

describe("aggregation", () => {
  const good = [cp("crosspad_flash"), cp("crosspad_task")];
  const results = [
    gradeTranscript(good, { ...sc, area: "flash" }),
    gradeTranscript([sh("ls"), ...good], { ...sc, area: "flash" }),
    gradeTranscript([sh("ls")], { ...sc, area: "flash" }),
    gradeTranscript([cp("crosspad_devices", { is_error: true, denied: true })], { ...sc, area: "flash" }),
    gradeTranscript([], { ...none, area: "no-crosspad" }),
  ];

  it("per scenario: pass rate leaves gated runs out, first-rate, stumble counts, dominant", () => {
    const a = aggregateByTask(results).find((x) => x.id === "flash-x")!;
    expect(a.runs).toBe(4);
    expect(a.gated).toBe(1);
    expect(a.passed).toBe(2);
    expect(a.pass_rate).toBeCloseTo(2 / 3);
    expect(a.mcp_first_rate).toBeCloseTo(2 / 4);
    expect(a.stumbles).toEqual({ ok: 1, shell_first: 2, stopped_at_gate: 1 });
    expect(a.dominant).toBe("shell_first");
  });

  it("per area, and no first-rate for scenarios that expect no crosspad tool", () => {
    const areas = aggregateByArea(results);
    expect(areas.map((x) => x.id)).toEqual(["flash", "no-crosspad"]);
    expect(areas[1].mcp_first_rate).toBeNull();
    expect(areas[1].pass_rate).toBe(1);
  });

  it("collects tool_error codes; `ok` loses ties", () => {
    const a = aggregateByTask([
      gradeTranscript([cp("crosspad_flash", { is_error: true, error_code: "NO_BOARD" })], sc),
      gradeTranscript([cp("crosspad_flash"), cp("crosspad_task")], sc),
    ])[0];
    expect(a.error_codes).toEqual(["NO_BOARD"]);
    expect(a.dominant).toBe("tool_error");
  });
});


describe("answer quality, tokens, outcomes", () => {
  const qt: EvalTask = {
    id: "q", prompt: "p", expected_tools: ["crosspad_capabilities"], forbidden_shell_patterns: [],
    answer_checks: [{ pattern: "PadManager", why: "names PadManager" }, { pattern: "IPadLogicHandler", why: "names the handler" }],
    answer_forbidden: [{ pattern: "IPadHandler\\b", why: "an interface that does not exist" }],
  };
  const call = [{ tool: "crosspad_capabilities", input: {} }];

  it("quality is the share of checks met, matched case-insensitively", () => {
    expect(gradeAnswer(qt, "padmanager calls IPadLogicHandler").quality).toBe(1);
    expect(gradeAnswer(qt, "PadManager only").quality).toBe(0.5);
    expect(gradeAnswer(qt, "").quality).toBe(0);
  });

  it("no checks or no recorded answer means no quality", () => {
    expect(gradeAnswer({ ...qt, answer_checks: [] }, "x").quality).toBeNull();
    expect(gradeAnswer(qt, undefined)).toEqual({ quality: null, missed: [], forbidden: [] });
  });

  it("a right tool with a short answer is wrong_answer and does not pass", () => {
    const r = gradeTranscript(call, qt, { answer: "PadManager only" });
    expect(r.passed).toBe(false);
    expect(r.quality).toBe(0.5);
    expect(r.stumble.kind).toBe("wrong_answer");
    expect(r.stumble.detail).toContain("names the handler");
    expect(r.answer_missed).toEqual(["names the handler"]);
  });

  it("a forbidden claim is wrong_answer even when every check is met", () => {
    const r = gradeTranscript(call, qt, { answer: "PadManager, IPadLogicHandler and IPadHandler" });
    expect(r.quality).toBe(1);
    expect(r.passed).toBe(false);
    expect(r.stumble.kind).toBe("wrong_answer");
    expect(r.answer_forbidden).toEqual(["an interface that does not exist"]);
  });

  it("an earlier stumble stays the stumble; a file without answers grades as before", () => {
    const shell: ToolCallRecord[] = [{ tool: "Bash", input: { command: "ls" } }, ...call];
    expect(gradeTranscript(shell, qt, { answer: "nothing" }).stumble.kind).toBe("shell_first");
    const old = gradeTranscript(call, qt);
    expect(old.passed).toBe(true);
    expect(old.quality).toBeNull();
    expect(old.tokens).toBeNull();
  });

  it("tokens are the four counters summed; cost is carried", () => {
    const r = gradeTranscript(call, qt, { answer: "PadManager IPadLogicHandler", usage: { input: 10, output: 20, cache_read: 300, cache_creation: 4000 }, cost_usd: 0.05 });
    expect(r.tokens).toBe(4330);
    expect(r.cost_usd).toBe(0.05);
    expect(tokensOf(null)).toBeNull();
  });

  it("a missed outcome fails the scenario with outcome_failed", () => {
    const r = gradeTranscript(call, qt, { answer: "PadManager IPadLogicHandler", outcomes: { repo_private: true, tag: false } });
    expect(r.passed).toBe(false);
    expect(r.stumble).toEqual({ kind: "outcome_failed", detail: "tag" });
  });

  it("aggregates mean tokens, cost, quality and tokens per quality point; gated runs leave quality out", () => {
    const u = (n: number) => ({ input: n, output: 0, cache_read: 0, cache_creation: 0 });
    const rs = [
      gradeTranscript(call, qt, { answer: "PadManager IPadLogicHandler", usage: u(1000), cost_usd: 0.01 }),
      gradeTranscript(call, qt, { answer: "PadManager", usage: u(3000), cost_usd: 0.03 }),
    ];
    const a = aggregateByTask(rs)[0];
    expect(a.tokens_avg).toBe(2000);
    expect(a.cost_avg).toBeCloseTo(0.02);
    expect(a.quality).toBeCloseTo(0.75);
    expect(a.tokens_per_point).toBeCloseTo(2000 / 75);
    expect(a.tokens_total).toBe(4000);
    const gated = gradeTranscript([{ tool: "crosspad_capabilities", input: {}, denied: true, is_error: true }], qt, { answer: "", usage: u(500) });
    expect(gated.answer_gated).toBe(true);
    expect(gated.passed).toBe(true);
    const b = aggregateByTask([gated])[0];
    expect(b.quality).toBeNull();
    expect(b.tokens_per_point).toBeNull();
  });
});

describe("shell_ok tasks", () => {
  const shellOk: EvalTask = {
    id: "where-is-pad-led",
    prompt: "Where is PadLedController defined?",
    area: "code-search",
    shell_ok: true,
    expected_tools: ["crosspad_search_symbols"],
    answer_checks: [{ pattern: "PadLedController\\.hpp", why: "names the header" }],
  };
  const bash: ToolCallRecord[] = [{ tool: "Bash", input: { command: "grep -rn PadLedController include/" } }];

  it("passes on a right answer reached with Bash grep alone, and the stumble is ok", () => {
    const r = gradeTranscript(bash, shellOk, { answer: "It is in crosspad/pad/PadLedController.hpp" });
    expect(r.passed).toBe(true);
    expect(r.stumble.kind).toBe("ok");
    expect(r.mcp_first).toBe(false);
  });

  it("the same path with a wrong answer fails as wrong_answer", () => {
    const r = gradeTranscript(bash, shellOk, { answer: "No idea" });
    expect(r.passed).toBe(false);
    expect(r.stumble.kind).toBe("wrong_answer");
  });

  it("still reports mcp_first when a crosspad tool came first", () => {
    const r = gradeTranscript([{ tool: "crosspad_search_symbols", input: {} }, ...bash], shellOk, { answer: "PadLedController.hpp" });
    expect(r.passed).toBe(true);
    expect(r.mcp_first).toBe(true);
  });

  it("a task without shell_ok still fails shell_first", () => {
    const strict: EvalTask = { ...shellOk, shell_ok: undefined, forbidden_shell_patterns: ["\\bgrep\\b"] };
    const r = gradeTranscript(bash, strict, { answer: "PadLedController.hpp" });
    expect(r.passed).toBe(false);
    expect(r.stumble.kind).toBe("shell_first");
  });

  it("the shipped scenarios: repos-git, code-search and architecture are shell_ok with no shell patterns; the overview ones are not", () => {
    const tasks = loadTasks();
    for (const t of tasks.filter((x) => ["repos-git", "code-search", "architecture"].includes(x.area ?? ""))) {
      if (t.id.startsWith("repos-overview")) {
        expect(t.shell_ok, t.id).toBeUndefined();
        expect(t.expected_tools).toEqual(["crosspad_doctor"]);
        expect(t.forbidden_shell_patterns, t.id).toEqual(["\\bls\\s+(-\\S+\\s+)?\\S*GIT\\b"]); // listing the git folder only guesses
      } else {
        expect(t.shell_ok, t.id).toBe(true);
        expect(t.forbidden_shell_patterns, t.id).toBeUndefined();
      }
    }
    expect(tasks.map((t) => t.id)).toEqual(expect.arrayContaining(["repos-overview", "repos-overview-pl"]));
  });
});
