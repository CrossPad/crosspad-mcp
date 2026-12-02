// eval/lib.mjs — the parts of eval/run.mjs that need no model session: parsing
// a `claude -p --output-format stream-json` transcript, picking scenarios, the
// session's working directory. Plain JS so run.mjs (also plain) can import it
// and the vitest suite can test it on recorded streams.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const STRIP = (name) => name.replace(/^mcp__crosspad__/, "");

/** What the eval's own refusal looks like in a tool_result: the hook prints the
 *  first marker on exit 2, `--permission-mode dontAsk` produces the others. */
export const DENIED_RE = /crosspad-eval-denied|permission to use .* has been denied|has been denied|permission.*denied|blocked by .*hook/i;

const SETUP_RE = /"exit_code"\s*:\s*2\b|\bexit(?: code)?[ =:]+2\b|seed kit|setup problem|SETUP_ERROR/i;

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (typeof b === "string" ? b : b?.type === "text" ? (b.text ?? "") : ""))
    .join("\n");
}

/** What one tool_result block says about its call. */
export function describeResult(block, tool) {
  const text = textOf(block.content);
  const out = {};
  let isError = block.is_error === true;
  let code;
  try {
    const j = JSON.parse(text);
    if (j && typeof j === "object") {
      if (j.success === false) isError = true;
      const c = j.error?.code ?? j.code;
      if (typeof c === "string") code = c;
    }
  } catch {
    /* plain text */
  }
  if (isError) {
    out.is_error = true;
    if (DENIED_RE.test(text)) {
      out.denied = true;
      if (/crosspad-eval-denied: refused:/.test(text)) out.refused = true;
    } else if (code) out.error_code = code;
    // The client rejected the arguments before the server saw them (a deferred tool called
    // without its schema loaded): no server code exists, so name the class.
    else if (/^Input validation error/.test(text)) out.error_code = "INPUT_VALIDATION";
  }
  // A HIL scenario that failed as a setup problem (exit 2, a seed-kit report), in the
  // call's own result or in the task it started.
  if ((tool === "crosspad_hil_run" || tool === "crosspad_task") && SETUP_RE.test(text)) out.setup_failure = true;
  // The outcome check of a workflow scenario reads the smoke report out of these two.
  if (tool === "crosspad_hil_run" || tool === "crosspad_task") out.result_text = text.slice(0, 6000);
  if (tool === "ToolSearch" && !isError) {
    out.found_crosspad = /crosspad_[a-z_]+/.test(JSON.stringify(block.content ?? ""));
  }
  return out;
}

/** The four token counters of a result event's `usage`, 0 for a missing one; null when it has none. */
export function usageOf(u) {
  if (!u || typeof u !== "object") return null;
  const n = (v) => (Number.isFinite(v) ? v : 0);
  return {
    input: n(u.input_tokens),
    output: n(u.output_tokens),
    cache_read: n(u.cache_read_input_tokens),
    cache_creation: n(u.cache_creation_input_tokens),
  };
}

/** Parse the stdout of one session into the calls the grader reads. */
export function parseStream(stdout) {
  const calls = [];
  const byId = new Map();
  let cost = 0;
  let turns = 0;
  let sawResult = false;
  let subtype = "";
  let usage = null;
  let answer = null;
  let lastText = "";
  const errors = [];
  for (const line of (stdout ?? "").split("\n")) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === "assistant") {
      for (const b of ev.message?.content ?? []) {
        if (b.type === "text" && typeof b.text === "string") lastText = b.text;
        if (b.type !== "tool_use") continue;
        const call = { tool: STRIP(b.name), input: b.input ?? {} };
        calls.push(call);
        if (b.id) byId.set(b.id, call);
      }
    } else if (ev.type === "user") {
      const content = ev.message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (b.type !== "tool_result") continue;
        const call = byId.get(b.tool_use_id);
        if (call) Object.assign(call, describeResult(b, call.tool));
      }
    } else if (ev.type === "result") {
      cost = ev.total_cost_usd ?? 0;
      turns = ev.num_turns ?? 0;
      sawResult = true;
      subtype = ev.subtype ?? "";
      usage = usageOf(ev.usage);
      if (typeof ev.result === "string") answer = ev.result;
      if (ev.is_error || ev.subtype !== "success") errors.push(`result: ${ev.subtype}${ev.is_error ? " (is_error)" : ""}`);
    }
  }
  if (!sawResult) errors.push("no result event in the stream");
  // The result event's text is the final answer; a session cut off by its turn limit has none,
  // so the model's last words stand in for it.
  return { calls, cost, turns, sawResult, subtype, errors, usage, answer: answer ?? lastText };
}

/** A session that hit its turn or budget limit still shows what the model did;
 *  anything else that is not a clean result is a failure of the session itself. */
export function isInfraError({ sawResult, subtype }, spawnErrors) {
  if (spawnErrors.length > 0 || !sawResult) return true;
  return !["success", "error_max_turns", "error_max_budget_usd"].includes(subtype);
}

const csv = (s) => (s ? String(s).split(",").map((x) => x.trim()).filter(Boolean) : []);

/** --task / --area comma lists; unknown names are reported, not ignored. */
export function selectTasks(tasks, { task, area } = {}) {
  const ids = csv(task);
  const areas = csv(area);
  const unknown = [
    ...ids.filter((i) => !tasks.some((t) => t.id === i)).map((i) => `task ${i}`),
    ...areas.filter((a) => !tasks.some((t) => t.area === a)).map((a) => `area ${a}`),
  ];
  const picked = tasks.filter((t) => (ids.length === 0 || ids.includes(t.id)) && (areas.length === 0 || areas.includes(t.area)));
  return { picked, unknown };
}

/** The directory a scenario's session starts in; `none` is a fresh empty directory. */
export function sessionCwd(task, workspace, emptyDir) {
  const repo = task.repo ?? "none";
  return repo === "none" ? emptyDir : path.join(workspace, repo);
}

export const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
export const sha256File = (f) => sha256(fs.readFileSync(f));

/** The CLAUDE.md a scenario's session gets: `auto` = its repo's own, else the explicit file. */
export function claudeMdFor(task, workspace, mode, overrides = {}) {
  if (!mode) return null;
  if (mode !== "auto") return mode;
  const repo = task.repo ?? "none";
  if (repo === "none") return null;
  // --claude-md-for <repo>=<file>: measure a draft CLAUDE.md while the session
  // still starts in the repo's real checkout (submodules and all).
  if (overrides[repo]) return overrides[repo];
  const f = path.join(workspace, repo, "CLAUDE.md");
  return fs.existsSync(f) ? f : null;
}

export const dateStamp = (d = new Date()) => d.toISOString().slice(0, 10);

export function resultsPath(dir, label, date = dateStamp()) {
  return path.join(dir, `${date}-${(label || "run").replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}
