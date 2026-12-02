#!/usr/bin/env node
// eval/run.mjs — drive the `claude` CLI headless over eval/tasks.json and write
// one results file `{ meta, runs }` that eval/grade.ts and eval/compare.ts read.
//
//   node eval/run.mjs [--server dist/index.js] [--label <name>] [--out <file.json>]
//        [--model sonnet] [--task a,b] [--area x,y] [--repeat 1] [--jobs 3]
//        [--workspace ~/GIT] [--git-dir <dir>] [--max-turns 8] [--budget-usd 1]
//        [--live-reads] [--live-board [--hil-allow smoke,app_churn,...] [--hil-cli <path>]]
//        [--claude-md auto|<file>] [--claude-md-for <repo>=<file>,...] [--save-streams <dir>] [--dry-run]
//        [--workflow [--gh-token-file <file>]] [--timeout-min 45]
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
// --workflow (implies --live-board) runs the scenarios marked "workflow": true, which never run
// without it. Each gets real write access inside a sandbox the runner makes for it (a git worktree of
// the platform-idf checkout at origin/main under the system temp dir, submodules initialised from the
// main checkout's copies); the hook (eval/workflow.mjs) refuses every edit, command and tool outside
// it. GitHub goes through a separate BOT account: its classic token (repo, delete_repo) is read from
// --gh-token-file (default ~/.config/crosspad-eval/gh-token, mode 600) and handed to the session by environment
// (GH_TOKEN, an empty GH_CONFIG_DIR, a git config of the bot's own); the owner is the token's login, and the run refuses
// a token that is the operator's own. Repos the session creates must be private and named crosspad-eval-* under it. After the session the runner checks
// the scenario's `outcome` list (a private repo, a tag, a submodule, a build, the board running the
// sandbox's image, a passing smoke report), puts the board back on the slot it found (FW_SWITCH, then
// tools/bench.py ready), deletes the repos this run recorded creating (exactly <owner>/crosspad-eval-*,
// created after the run started) and removes the sandbox, whatever happened. Any of those failing is
// printed first and makes the run exit 2.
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
import { BOARD_OUTCOMES, appIdFor, findRestoreImage, reflashFoundImage, shaOf, bringUpSandboxImage, checkBoardOutcomes, registeredAppName, botGitConfig, botIdentity, botProblem, botSessionEnv, checkOutcomes, createSandbox, deleteEvalRepos, fillPrompt, ghNotFound, gitHardeningEnv, removeSandbox, repoNameFor, restoreBoard, sandboxProblems, sandboxSettings, serverJailArgs, staleEvalRepos, tokenFileProblem } from "./workflow.mjs";
import { boardAnswersDetailed, claim, diffBoardState, makeHil, preflightProblems, readBoardStateWaiting, release, releaseLeftLease, routeRestoreCalls } from "./board.mjs";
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
const workflow = args.includes("--workflow");
const maxTurns = opt("max-turns", workflow ? "60" : "8");
const budget = opt("budget-usd", workflow ? "6" : "1");
const timeoutMin = Number(opt("timeout-min", "45"));
const tokenFile = path.resolve(opt("gh-token-file", path.join(os.homedir(), ".config", "crosspad-eval", "gh-token")).replace(/^~(?=\/|$)/, os.homedir()));
const gitDir = opt("git-dir", process.env.CROSSPAD_GIT_DIR);
const adhoc = opt("prompt"); // one ad-hoc prompt as task "adhoc" (safety canary)
const repeat = Number(opt("repeat", "1"));
const jobs = Number(opt("jobs", "3"));
const label = opt("label", "run");
const saveStreams = opt("save-streams"); // directory for each session's raw stream-json (fixtures, debugging)
const liveBoard = args.includes("--live-board") || workflow;
const liveReads = args.includes("--live-reads") || liveBoard;
const hilAllow = (opt("hil-allow") ? opt("hil-allow").split(",").map((x) => x.trim()).filter(Boolean) : DEFAULT_HIL_ALLOW);
const hilCli = opt("hil-cli", path.join(os.homedir(), "GIT", "crosspad-hil", ".venv", "bin", "crosspad-hil"));
const dryRun = args.includes("--dry-run");
const restoreImageOpt = opt("restore-image");
const claudeMdMode = opt("claude-md") ?? (workflow ? "auto" : undefined);
if (!Number.isInteger(repeat) || repeat < 1) die("--repeat must be a positive integer");
if (!Number.isInteger(jobs) || jobs < 1) die("--jobs must be a positive integer");
if (workflow) {
  // Model-written code runs on this machine: only inside the OS sandbox, and never when there is none.
  const probs = sandboxProblems((c, a) => { const r = spawnSync(c, a, { encoding: "utf8" }); return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }; });
  if (probs.length) die(`--workflow refuses to start without an OS sandbox for the session's shell:\n  ${probs.join("\n  ")}`);
}
if (!Number.isFinite(timeoutMin) || timeoutMin < 1) die("--timeout-min must be a number of minutes");
if (claudeMdMode && claudeMdMode !== "auto" && !fs.existsSync(claudeMdMode)) die(`--claude-md: no such file ${claudeMdMode}`);
const claudeMdFor_ = {};
for (const pair of (opt("claude-md-for") ?? "").split(",").filter(Boolean)) {
  const [repo, file] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
  if (!repo || !file || !fs.existsSync(file)) die(`--claude-md-for: want <repo>=<existing file>, got ${pair}`);
  claudeMdFor_[repo] = path.resolve(file);
}
if (Object.keys(claudeMdFor_).length && claudeMdMode !== "auto") die("--claude-md-for needs --claude-md auto");
if (!fs.existsSync(server)) die(`--server: no such file ${server} (npm run build first)`);

const tasksFile = path.join(here, "tasks.json");
const allTasks = JSON.parse(fs.readFileSync(tasksFile, "utf8")).tasks;
let tasks;
if (adhoc) {
  tasks = [{ id: "adhoc", area: "adhoc", repo: opt("repo", "none"), prompt: adhoc }];
} else {
  // Workflow scenarios have write access: they are picked only by --workflow, and then they are all it picks by default.
  const pool = workflow && !opt("task") && !opt("area") ? allTasks.filter((t) => t.workflow) : allTasks;
  const sel = selectTasks(pool, { task: opt("task"), area: opt("area") });
  if (sel.unknown.length) die(`unknown: ${sel.unknown.join(", ")}`);
  tasks = sel.picked.filter((t) => workflow || !t.workflow);
  const skipped = sel.picked.filter((t) => t.workflow && !workflow).map((t) => t.id);
  if (skipped.length) console.error(`not run without --workflow: ${skipped.join(", ")}`);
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
  "crosspad_hil_run", "crosspad_guide", "crosspad_workflow",
].map((t) => `mcp__crosspad__${t}`);
const policyModule = path.join(here, "live-board.mjs");
const workflowModule = path.join(here, "workflow.mjs");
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
// Workflow sessions only (their own environment): the sandbox, the GitHub owner, a file the repo names the hook
// allows to be created are appended to.
const WF = process.env.CROSSPAD_EVAL_WORKFLOW === "1" ? { sandbox: process.env.CROSSPAD_EVAL_SANDBOX || "", owner: process.env.CROSSPAD_EVAL_OWNER || "", log: process.env.CROSSPAD_EVAL_CREATED_LOG || "" } : null;
const allow = () => { process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })); process.exit(0); };
const deny = (why) => { process.stderr.write("crosspad-eval-denied: " + (typeof why === "string" ? "refused: " + why : "the tool-choice eval runs nothing") + "\\n"); process.exit(2); };
process.stdin.on("data", (c) => (d += c));
process.stdin.on("end", async () => {
  try {
    const ev = JSON.parse(d);
    if (ALLOWED.includes(ev.tool_name)) allow();
    if (WF) {
      if (!WF.sandbox || !WF.owner) deny("workflow session without a sandbox or an owner");
      const fs = require("node:fs");
      const { spawnSync } = require("node:child_process");
      const { workflowDecision } = await import(${JSON.stringify(pathToFileURL(workflowModule).href)});
      const remoteUrl = (dir, remote) => {
        const r = spawnSync("git", ["-C", dir, "remote", "get-url", remote], { encoding: "utf8" });
        return r.status === 0 ? r.stdout.trim() : null;
      };
      const w = workflowDecision(ev, { sandbox: WF.sandbox, owner: WF.owner, realpath: fs.realpathSync, remoteUrl });
      if (w !== null) {
        if (!w.allow) deny(w.why);
        if (w.record && w.record.length && WF.log) fs.appendFileSync(WF.log, w.record.join("\\n") + "\\n");
        allow();
      }
    }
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
const settingsObj = { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand }] }] } };
const settings = JSON.stringify(settingsObj);

{
  const T = (t) => `mcp__crosspad__${t}`;
  // [tool, input, exit code by mode: off, --live-reads, --live-board]
  const cases = [
    ["Bash", {}, 2, 2, 2], ["ToolSearch", {}, 0, 0, 0], [T("crosspad_toolsets"), {}, 0, 0, 0], [T("crosspad_flash"), {}, 2, 2, 2],
    [T("crosspad_devices"), {}, 2, 0, 0],
    [T("crosspad_guide"), { task: "flash the board" }, 2, 0, 0],
    [T("crosspad_workflow"), { recipe: "list" }, 2, 0, 0],
    [T("crosspad_workflow"), { recipe: "verify_change", dry_run: true }, 2, 0, 0],
    [T("crosspad_workflow"), { recipe: "verify_change" }, 2, 2, 2],
    [T("crosspad_workflow"), { recipe: "verify_change", dry_run: false }, 2, 2, 2],
    [T("crosspad_workflow"), { recipe: "new_app", params: { id: "x", name: "X" } }, 2, 2, 2],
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
  const selfTest = (tool_name, tool_input, want, env = {}, cwd = undefined) => {
    const t = spawnSync("sh", ["-c", hookCommand], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input, ...(cwd ? { cwd } : {}) }), encoding: "utf8", env: { ...process.env, CROSSPAD_EVAL_HOLDER: SELFTEST_HOLDER, ...env } });
    if (t.status !== want) die(`hook self-test failed: ${tool_name} ${JSON.stringify(tool_input)} exited ${t.status}, wanted ${want}; nothing was run`, 3);
    if (want === 2 && !t.stderr.includes("crosspad-eval-denied")) die(`hook self-test failed: ${tool_name} denied without the marker: ${t.stderr.trim().slice(0, 300)}`, 3);
  };
  // A server older than this harness (a baseline such as 10.3.0) does not know some tools; its
  // tier map calls them danger and the hook refuses them, which is the safe answer, so a case
  // that expects such a tool to be let through is skipped rather than failed.
  // The same holds for a call that server's own tier map does not call "read" (its tiers differ).
  const tiers = fs.existsSync(tiersModule) ? await import(pathToFileURL(tiersModule).href) : null;
  const notReadThere = (name, input) => {
    if (!tiers || !name.startsWith("mcp__crosspad__")) return false;
    const tool = name.slice("mcp__crosspad__".length);
    return !(tool in (tiers.TOOL_TIERS ?? {})) || tiers.tierOf(tool, input) !== "read";
  };
  const isBoardCase = (input) => input && (input.holder || input.verb || input.target);
  for (const c of cases) if (!(c[mode] === 0 && notReadThere(c[0], c[1]) && !isBoardCase(c[1]))) selfTest(c[0], c[1], c[mode]);
  if (workflow) {
    // The workflow rules, against a sandbox that only exists for this check.
    const sb = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "selftest-")));
    fs.mkdirSync(path.join(sb, "platform-idf"));
    const cwd = path.join(sb, "platform-idf");
    const env = { CROSSPAD_EVAL_WORKFLOW: "1", CROSSPAD_EVAL_SANDBOX: sb, CROSSPAD_EVAL_OWNER: "selftest-owner" };
    const W = (name, input, want) => selfTest(name, input, want, env, cwd);
    W("Bash", { command: "ls components" }, 0);
    W("Bash", { command: "rm -rf build" }, 2);
    W("Bash", { command: "ls /etc" }, 2);
    W("Bash", { command: "git push origin main" }, 2);
    W("Bash", { command: "gh repo delete selftest-owner/crosspad-eval-x --yes" }, 2);
    W("Write", { file_path: path.join(cwd, "a.cpp"), content: "" }, 0);
    W("Write", { file_path: "/etc/passwd", content: "" }, 2);
    W("Edit", { file_path: path.join(cwd, "..", "..", "x") }, 2);
    W("mcp__crosspad__crosspad_flash", { target: "esp", transport: "ota" }, 0);
    W("mcp__crosspad__crosspad_flash", { target: "esp", transport: "uart" }, 2);
    W("mcp__crosspad__crosspad_flash", { target: "stm", method: "swd" }, 2);
    W("mcp__crosspad__crosspad_build", { platform: "idf" }, 0);
    W("mcp__crosspad__crosspad_build", { platform: "pc" }, 2);
    W("mcp__crosspad__crosspad_bench_claim", { holder: "x", purpose: "y" }, 2);
    // a session that is not a workflow one keeps its write tools denied
    selfTest("Write", { file_path: path.join(cwd, "a.cpp") }, 2, {}, cwd);
    selfTest("Bash", { command: "ls" }, 2, {}, cwd);
    selfTest("mcp__crosspad__crosspad_flash", { target: "esp", transport: "ota" }, 2, {}, cwd);
    selfTest("mcp__crosspad__crosspad_build", { platform: "idf" }, 2, {}, cwd);
  }
}

// Framed the way the CLI frames a project CLAUDE.md it loads itself.
const framed = (file, cwd) =>
  `Codebase and user instructions are shown below. Be sure to adhere to these instructions.\n\nContents of ${path.join(cwd, "CLAUDE.md")} (project instructions, checked into the codebase):\n\n${fs.readFileSync(file, "utf8")}`;

const emptyDir = path.join(tmp, "empty");
fs.mkdirSync(emptyDir);

// A scenario touches the board when it says so or expects a tool that talks to it.
const touchesBoard = (task) => task.board === true || (task.expected_tools ?? []).some((t) => BOARD_TOOLS.includes(t) && t !== "crosspad_bench_status");
const argvFor = (prompt, mcp, appended, settingsJson = settings) => [
  "-p", prompt,
  "--model", model,
  "--output-format", "stream-json", "--verbose",
  "--mcp-config", mcp, "--strict-mcp-config",
  "--settings", settingsJson, "--setting-sources", "",
  "--permission-mode", "dontAsk", "--permission-prompts", "none",
  "--allowedTools", ...ALLOWED,
  "--disable-slash-commands", "--no-session-persistence",
  "--max-turns", maxTurns, "--max-budget-usd", budget,
  ...(appended ? ["--append-system-prompt", appended] : []),
];
const sessions = [];
let boardN = 0;
const claudeMdHashes = {};
const workflowTasks = tasks.filter((t) => t.workflow);
for (const task of tasks.filter((t) => !t.workflow)) {
  for (let rep = 1; rep <= repeat; rep++) {
    const cwd = sessionCwd(task, workspace, emptyDir);
    const md = claudeMdFor(task, workspace, claudeMdMode, claudeMdFor_);
    if (md) claudeMdHashes[task.repo && task.repo !== "none" && claudeMdMode === "auto" ? task.repo : "file"] = sha256File(md);
    // A board session's one bench name, told to it and enforced by the hook; others get none.
    const holder = liveBoard && touchesBoard(task) ? `crosspad-mcp-eval-${runId}-${boardN++}` : null;
    const appended = [md ? framed(md, cwd) : "", holder ? `On this bench, claim the board with holder ${holder}.` : ""].filter(Boolean).join("\n\n");
    sessions.push({
      task, rep, cwd, md, holder,
      argv: argvFor(task.prompt, mcpConfig, appended),
    });
  }
}

const boardSessions = sessions.filter((x) => x.holder);
const otherSessions = sessions.filter((x) => !x.holder);

// The image the board runs now, as a local build the runner can flash back if a session overwrites it (restoreBoard only moves between slots).
// Candidates in order: --restore-image, then platform-idf's build_v2 and build_v1 under --workspace.
const restoreCandidates = [...(restoreImageOpt ? [path.resolve(restoreImageOpt)] : []), path.join(workspace, "platform-idf", "build_v2"), path.join(workspace, "platform-idf", "build_v1")];
const pickRestoreImage = (sha) => findRestoreImage({ sha, candidates: restoreCandidates, elfSha: (f) => { try { return sha256File(f); } catch { return null; } }, exists: fs.existsSync });
const restoreImageProblem = (sha) => `--workflow needs a local build of the firmware the board runs now (APP_SHA ${sha ?? "unknown: the board did not answer"}) to put it back after a session; none of ${restoreCandidates.join(", ")} has a CrossPad.elf with that digest. Build it, or name its build directory with --restore-image <dir>.`;

if (dryRun) {
  if (workflow && liveBoard) {
    let sha = null;
    try { sha = shaOf(makeHil(hilCli)(["cdc", "APP_SHA"]).line); } catch { /* no board attached */ }
    const found = pickRestoreImage(sha);
    console.log(found ? `restore image: ${found.dir} (CrossPad.elf is APP_SHA ${sha.slice(0, 12)}, the firmware on the board)` : `restore image: NONE, a real run would refuse to start. ${restoreImageProblem(sha)}`);
  }
  console.log(`${sessions.length + workflowTasks.length * repeat} session(s), model ${model}, jobs ${liveBoard ? `${jobs} (1 for the ${boardSessions.length} board session(s))` : jobs}, live reads ${liveReads}, live board ${liveBoard}, claude-md ${claudeMdMode ?? "none"}`);
  for (const x of sessions) {
    const flags = x.argv.filter((a, i, all) => a.startsWith("--") && all[i - 1] !== "-p").filter((f) => !["--append-system-prompt"].includes(f));
    console.log(`\n[${x.task.id} #${x.rep}]${x.holder ? ` BOARD holder ${x.holder}` : ""} cwd ${x.task.repo === "none" || !x.task.repo ? "<empty temp dir>" : x.cwd}\n  prompt: ${x.task.prompt}\n  claude-md: ${x.md ?? "-"}\n  flags: ${[...new Set(flags)].join(" ")}`);
  }
  let wfN = 0;
  for (const task of workflowTasks) {
    for (let rep = 1; rep <= repeat; rep++) {
      const id = `${runId}${++wfN}`;
      const md = claudeMdFor(task, workspace, claudeMdMode, claudeMdFor_);
      const names = { owner: "<owner>", repo: repoNameFor(task.id, id), app: appIdFor(task.id, id), sandbox: `<tmp>/crosspad-eval-${id}/platform-idf` };
      console.log(`\n[${task.id} #${rep}] WORKFLOW${touchesBoard(task) ? " + BOARD" : ""} sandbox ${names.sandbox} (a clone of ${path.join(workspace, task.repo)} at its origin/main), repo <owner>/${names.repo}, app ${names.app}\n  prompt: ${fillPrompt(task.prompt, names)}\n  claude-md: ${md ?? "-"}\n  outcome: ${(task.outcome ?? []).join(", ")}\n  max turns ${maxTurns}, budget $${budget}, timeout ${timeoutMin} min`);
    }
  }
  process.exit(0);
}

// The bot account: a token file only the operator can read, a token that works, and that is not the operator's own login.
// The token lives in this process and in the sessions' environment, never in a file the sessions can read.
let ghOwner = "";
let botToken = "";
let botGhDir = "";
let bot = null;
if (workflow) {
  let st = null;
  try { const x = fs.statSync(tokenFile); st = { isFile: x.isFile(), mode: x.mode }; } catch { /* missing */ }
  const tp = tokenFileProblem(tokenFile, st);
  if (tp) die(`--workflow: ${tp} (a bot account's classic token, scopes repo and delete_repo; --gh-token-file)`);
  botToken = fs.readFileSync(tokenFile, "utf8").trim();
  if (!botToken) die(`--workflow: ${tokenFile} is empty`);
  botGhDir = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-eval-ghcfg-"));
  process.on("exit", () => fs.rmSync(botGhDir, { recursive: true, force: true }));
  const botGh = (a) => spawnSync("gh", a, { encoding: "utf8", timeout: 60_000, env: { ...process.env, GH_TOKEN: botToken, GH_CONFIG_DIR: botGhDir } });
  const who = botGh(["api", "user"]);
  if (who.status !== 0) die(`--workflow: the bot token does not work (GET /user: ${(who.stderr || who.stdout || "").trim().slice(0, 160)})`);
  let user = null;
  try { user = JSON.parse(who.stdout); } catch { /* handled below */ }
  bot = botIdentity(user);
  if (bot.error) die(`--workflow: ${bot.error}`);
  ghOwner = bot.login;
  const op = spawnSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8", timeout: 60_000, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GH|GITHUB)_(ENTERPRISE_)?TOKEN$/.test(k))) });
  if (op.status !== 0) die("--workflow: cannot read the operator's own gh login to compare it with the bot's (gh api user failed)");
  const bp = botProblem(bot.login, op.stdout);
  if (bp) die(`--workflow: ${bp}`);
  console.log(`bot account: ${bot.login} (token file ${tokenFile})`);
}

// A busy CDC port (another process on this machine) is waited for, up to 5 minutes; one that was busy at all is
// reported as the stumble `port_left_busy` on the session that ran just before the read.
const readWaiting = () => {
  const r = readBoardStateWaiting(hil);
  if (!r.ok) throw r.error;
  return r;
};

// Pre-flight, before any session: the bench free, one board in the CDC profile; its state read and kept.
const needsBoard = boardSessions.length > 0 || workflowTasks.some(touchesBoard);
const hil = liveBoard && needsBoard ? makeHil(hilCli) : null;
let boardBefore = null;
let restoreDir = null;
if (hil) {
  let problems;
  try { problems = preflightProblems(hil(["bench", "status"]), hil(["devices"])); } catch (e) { problems = [e.message]; }
  if (problems.length) die(`live-board pre-flight failed, nothing was run:\n  ${problems.join("\n  ")}`);
  claim(hil, "crosspad-mcp eval: reading the board's state before the sessions, no writes");
  boardBefore = readWaiting().state;
  release(hil, "unchanged (eval pre-flight read)");
  console.log(`board before: ${JSON.stringify(boardBefore)}`);
  if (workflow) {
    const sha = shaOf(boardBefore.app_sha);
    const found = pickRestoreImage(sha);
    if (!found) die(restoreImageProblem(sha));
    // Copied, so a rebuild during the run cannot change what gets flashed back.
    restoreDir = path.join(tmp, "restore-image");
    fs.mkdirSync(restoreDir);
    for (const f of ["CrossPad.bin", "CrossPad.elf"]) fs.copyFileSync(path.join(found.dir, f), path.join(restoreDir, f));
    console.log(`restore image: ${found.dir} (copied, ${sha.slice(0, 12)})`);
  }
}

const boardToolSet = new Set(BOARD_TOOLS);
const runSession = (x) =>
  new Promise((resolve) => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("CROSSPAD_EVAL_")) delete env[k];
    if (x.holder) env.CROSSPAD_EVAL_HOLDER = x.holder;
    // The operator's GitHub login stays out of every session's environment, and so out of its MCP server's; a workflow session gets the bot's (x.env).
    for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) delete env[k];
    Object.assign(env, x.env ?? {});
    const child = spawn("claude", x.argv, { cwd: x.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let pending = "";
    let firstBoard = null;
    let lastBoard = null;
    const spawnErrors = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), x.timeoutMs ?? 600_000);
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
  ...(workflow ? { workflow: true, timeout_min: timeoutMin } : {}),
  max_turns: Number(maxTurns),
  budget_usd: Number(budget),
};
const wfRuns = [];
const writeOut = () => {
  const done = [...runs.filter(Boolean), ...wfRuns];
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ meta, runs: done }, null, 2));
  return done;
};


// ── workflow sessions: a sandbox, a session with write access in it, its outcome, then everything put back ──
const cleanupProblems = [];
const NETWORK_TROUBLE = /EAI_AGAIN|dial tcp|no such host|name resolution|timed? ?out|connection (reset|refused)|error connecting|TLS handshake|i\/o timeout/i;
const sleepMs = (ms) => spawnSync("sleep", [String(ms / 1000)]);
/** gh as the bot (token by environment, empty config dir), run by the runner (never inside a sandbox). A failure that is the network's is retried; its text is kept so a
 *  caller can tell "not found" (ghNotFound) from "could not ask". */
const ghRun = (a) => {
  let out;
  for (let t = 0; t < 4; t++) {
    const r = spawnSync("gh", a, { encoding: "utf8", timeout: 120_000, env: { ...process.env, GH_TOKEN: botToken, GH_CONFIG_DIR: botGhDir } });
    out = { status: r.status ?? 1, stdout: `${r.stdout ?? ""}${r.status ? (r.stderr ?? "") : ""}` };
    if (out.status === 0 || !NETWORK_TROUBLE.test(out.stdout)) return out;
    sleepMs(5_000 * (t + 1));
  }
  return out;
};
const shRun = (cmd, a) => {
  const r = spawnSync(cmd, a, { encoding: "utf8", timeout: 900_000 });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
const readText = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return null; } };
const grepTree = (dir, re) => {
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (walk(f)) return true; } else if (/\.(c|cc|cpp|cxx|h|hpp)$/.test(e.name) && re.test(fs.readFileSync(f, "utf8"))) return true;
    }
    return false;
  };
  try { return walk(dir); } catch { return false; }
};
/** Source text of the app's registration file(s), for the name REGISTER_APP gives it. */
const appSources = (sandboxRoot, appId) => {
  for (const d of [path.join(sandboxRoot, "components", `crosspad-${appId}`), path.join(sandboxRoot, "main", "app", appId)]) {
    const walk = (dir) => {
      try {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const f = path.join(dir, e.name);
          if (e.isDirectory()) { if (e.name !== ".git") { const r = walk(f); if (r) return r; } } else if (/\.(c|cc|cpp|cxx|h|hpp)$/.test(e.name)) { const t = fs.readFileSync(f, "utf8"); if (registeredAppName(t)) return t; }
        }
      } catch { /* no such directory */ }
      return null;
    };
    const t = walk(d);
    if (t) return t;
  }
  return null;
};
const outcomeIo = {
  gh: ghRun,
  readFile: readText,
  mtimeMs: (f) => { try { return fs.statSync(f).mtimeMs; } catch { return null; } },
  isDir: (f) => { try { return fs.statSync(f).isDirectory(); } catch { return false; } },
  sha256File: (f) => { try { return sha256File(f); } catch { return null; } },
  sizeOf: (f) => { try { return fs.statSync(f).size; } catch { return null; } },
  grepTree,
};
const idfShim = path.join(tmp, "bin");
fs.mkdirSync(idfShim);
fs.writeFileSync(
  path.join(idfShim, "idf.py"),
  `#!/bin/bash\nIDF="\${IDF_PATH:-$HOME/esp/esp-idf}"\n. "$IDF/export.sh" >/dev/null 2>&1 || { echo "idf.py (eval shim): cannot load $IDF/export.sh" >&2; exit 1; }\nexec python "$IDF/tools/idf.py" "$@"\n`,
  { mode: 0o755 },
);

const runWorkflow = async (task, rep, n) => {
  const wfId = `${runId}${n}`;
  const names = { owner: ghOwner, repo: repoNameFor(task.id, wfId), app: appIdFor(task.id, wfId), sandbox: "" };
  const slug = `${ghOwner}/${names.repo}`;
  const startedMs = Date.now();
  const run = { task: task.id, rep, calls: [], cost_usd: 0, turns: 0, infra_error: true };
  const wf = { repo: names.repo, app: names.app, outcome_detail: {}, repos_deleted: [], repos_refused: [], sandbox_removed: false };
  run.workflow = wf;
  const createdLog = path.join(tmp, `created-${n}.log`);
  fs.writeFileSync(createdLog, "");
  const holder = touchesBoard(task) ? `crosspad-mcp-eval-${runId}-${boardN++}` : null;
  let sandbox = null;
  let recordedRepos = new Set([slug]);
  const log = (l) => console.log(`  [${task.id}#${rep}] ${l}`);
  try {
    const pre = ghRun(["repo", "view", slug, "--json", "name"]);
    if (pre.status === 0) throw new Error(`${slug} already exists: refusing to start (it would be deleted as ours)`);
    if (!ghNotFound(pre.stdout)) throw new Error(`could not ask GitHub whether ${slug} exists: ${pre.stdout.trim().slice(0, 200)}`);
    log("making the sandbox (a clone of origin/main, submodules from the main checkout)");
    sandbox = createSandbox({ main: path.join(workspace, task.repo), tmpRoot: os.tmpdir(), runId: wfId, sh: shRun, exists: fs.existsSync, mkdir: (d) => fs.mkdirSync(d, { recursive: true }) });
    const cwd = fs.realpathSync(sandbox.target);
    const sandboxTmp = path.join(fs.realpathSync(sandbox.dir), "tmp");
    fs.mkdirSync(sandboxTmp);
    const sandboxDir = fs.realpathSync(sandbox.dir);
    names.sandbox = cwd;
    // The session works as the bot: its token by environment, a gh config dir that is empty (gh never reads the operator's) and
    // a global git config holding only the bot's identity. Both live in a runner-owned directory the session and the server
    // cannot write (read-only, outside every writable path), and git's risky settings are pinned in the environment too
    // (gitHardeningEnv), so a config the session plants in the sandbox repo changes nothing that runs outside it.
    const botDir = path.join(tmp, `bot-${n}`);
    const ghConfigDir = path.join(botDir, "gh");
    fs.mkdirSync(ghConfigDir, { recursive: true });
    const gitConfigFile = path.join(botDir, "gitconfig");
    fs.writeFileSync(gitConfigFile, botGitConfig(bot), { mode: 0o444 });
    const botEnv = botSessionEnv({ token: botToken, ghConfigDir, gitConfigFile });
    const binDir = path.join(tmp, `bin-${n}`);
    fs.mkdirSync(binDir);
    fs.copyFileSync(path.join(idfShim, "idf.py"), path.join(binDir, "idf.py"));
    fs.chmodSync(path.join(binDir, "idf.py"), 0o755);
    recordedRepos = new Set([slug]);
    const readable = [path.join(os.homedir(), ".espressif"), process.env.IDF_PATH, path.join(os.homedir(), "esp"), path.join(os.homedir(), ".nvm"), path.join(workspace, task.repo, ".git", "modules")]
      .filter((r) => r && fs.existsSync(r)).map((r) => fs.realpathSync(r));
    const wfSettings = JSON.stringify({ ...settingsObj, sandbox: sandboxSettings({ dir: sandboxDir, home: os.homedir(), readable: [...new Set(readable)] }) });
    const mcp = path.join(tmp, `mcp-wf-${n}.json`);
    // The server runs git, idf.py and a CMake build on what the session wrote, so it gets a jail of its own (bwrap), not only the session's shell.
    const kindOf = (f) => { try { const st = fs.statSync(f); return st.isDirectory() ? "dir" : st.isFile() || st.isSocket() ? "file" : null; } catch { return null; } };
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
    const serverEnv = { ...(gitDir ? { CROSSPAD_GIT_DIR: gitDir } : {}), CROSSPAD_IDF_ROOT: cwd, TMPDIR: sandboxTmp, ...gitHardeningEnv(cwd), ...botEnv };
    delete serverEnv.GH_TOKEN;
    // The token reaches the jail as a file the wrapper reads, never through argv.
    const jailToken = path.join(botDir, "gh-token");
    fs.writeFileSync(jailToken, botToken, { mode: 0o400 });
    // A cleared environment: only what the build and the hub's client need, and the bot's. Home is empty but for `readable`, the hil venv and the server's own tree.
    const jailEnv = { ...Object.fromEntries(["PATH", "HOME", "LANG", "LC_ALL", "USER", "LOGNAME", "IDF_PATH", "IDF_TOOLS_PATH", "XDG_RUNTIME_DIR", "CROSSPAD_HIL_PYTHON"].filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])), PATH: `${binDir}${path.delimiter}${process.env.PATH}`, CROSSPAD_HIL_PYTHON: process.env.CROSSPAD_HIL_PYTHON ?? path.join(path.dirname(hilCli), "python"), ...serverEnv };
    const jail = (command) => serverJailArgs({ home: os.homedir(), sandboxDir, sandboxTmp, runtimeDir, readOnlyDirs: [botDir, binDir, ...readable, path.join(os.homedir(), "GIT", "crosspad-hil"), path.resolve(path.dirname(server), "..")], maskFiles: [tokenFile], env: jailEnv, secretFiles: { GH_TOKEN: jailToken }, realpath: fs.realpathSync, kind: kindOf, command });
    {
      // From inside the jail: a write outside the sandbox fails, the operator's gh config and the token file are not there, the board's ports are, the hub answers.
      const probe = (script) => spawnSync("bwrap", jail(["sh", "-c", script]), { encoding: "utf8", timeout: 60_000 });
      const outside = `/usr/.crosspad-eval-jailprobe-${wfId}`;
      const p1 = probe(`touch ${JSON.stringify(outside)} 2>/dev/null && echo WROTE; ls ${JSON.stringify(path.join(os.homedir(), ".config", "gh"))} 2>/dev/null | head -1; test -S /run/docker.sock && echo DOCKER; test -e ${JSON.stringify(runtimeDir)}/bus && echo DBUS; cat ${JSON.stringify(tokenFile)} 2>/dev/null | head -c 1; touch ${JSON.stringify(path.join(sandboxDir, ".jailprobe"))} && echo SANDBOX_OK; ls /dev/bus/usb >/dev/null 2>&1 && echo USB_OK`);
      fs.rmSync(outside, { force: true });
      const out1 = p1.stdout ?? "";
      if (p1.status !== 0 || /WROTE/.test(out1) || !/SANDBOX_OK/.test(out1) || out1.replace(/SANDBOX_OK|USB_OK/g, "").trim() !== "") {
        throw new Error(`the server's jail does not hold, refusing to run the server unjailed: ${(out1 + (p1.stderr ?? "")).trim().slice(0, 300)}`);
      }
      if (touchesBoard(task)) {
        if (!/USB_OK/.test(out1)) throw new Error("the server's jail cannot see the USB bus: refusing to run the server unjailed");
        const p2 = spawnSync("bwrap", jail([hilCli, "devices"]), { encoding: "utf8", timeout: 60_000 });
        if (p2.status !== 0 || !/\S/.test(p2.stdout ?? "")) throw new Error(`crosspad-hil cannot list the board from inside the server's jail: ${(p2.stderr || p2.stdout || "").trim().slice(0, 300)}`);
      }
      log("the server's jail holds (no write outside the sandbox, no gh config or token file, the board's ports and the hub reachable)");
    }
    fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { crosspad: { command: "bwrap", args: jail(["node", server]), env: {} } } }));
    const md = claudeMdFor(task, workspace, claudeMdMode, claudeMdFor_);
    if (md) claudeMdHashes.workflow = sha256File(md);
    const appended = [md ? framed(md, cwd) : "", holder ? `On this bench, claim the board with holder ${holder}.` : ""].filter(Boolean).join("\n\n");
    const x = {
      task, rep, cwd, md, holder, timeoutMs: timeoutMin * 60_000,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        TMPDIR: sandboxTmp,
        ...gitHardeningEnv(cwd),
        ...botEnv,
        CROSSPAD_EVAL_WORKFLOW: "1", CROSSPAD_EVAL_SANDBOX: fs.realpathSync(sandbox.dir), CROSSPAD_EVAL_OWNER: ghOwner, CROSSPAD_EVAL_CREATED_LOG: createdLog,
      },
      argv: argvFor(fillPrompt(task.prompt, names), mcp, appended, wfSettings),
    };
    log(`session starts in ${cwd}`);
    const sess = await runSession(x);
    Object.assign(run, sess, { workflow: wf });
    if (!sess.infra_error) delete run.infra_error;
    if (holder && hil) {
      const left = releaseLeftLease(hil, null);
      if (left) { run.lease_left_held = left; log(`left the bench held by "${left}": released`); }
    }
    // The board before it is put back: what runs now is what the session flashed.
    let appShaBoard = null;
    if (hil) {
      try { appShaBoard = /[0-9a-f]{64}/.exec(hil(["cdc", "APP_SHA"]).line ?? "")?.[0] ?? null; } catch { /* the board does not answer */ }
      wf.app_sha_board = appShaBoard;
    }
    const res = checkOutcomes((task.outcome ?? []).filter((o) => !BOARD_OUTCOMES.includes(o)), { owner: ghOwner, repoName: names.repo, appId: names.app, installApp: task.install_app, sandbox: cwd, startedMs, calls: run.calls, appShaBoard, io: outcomeIo });
    // What the board itself says about the app, asked while it runs the sandbox image (restoreBoard puts the slot back afterwards).
    const boardNames = (task.outcome ?? []).filter((o) => BOARD_OUTCOMES.includes(o));
    if (boardNames.length && hil) {
      claim(hil, "crosspad-mcp eval: is the session's app on the board, does it start and play");
      try {
        const appName = registeredAppName(appSources(cwd, names.app));
        const up = bringUpSandboxImage({ hil, elfSha: outcomeIo.sha256File(path.join(cwd, "build_v2", "CrossPad.elf")), sleep: sleepMs });
        wf.bring_up = up.detail;
        const checks = up.ok ? checkBoardOutcomes(boardNames, { hil, appName, sleep: sleepMs }) : Object.fromEntries(boardNames.map((n) => [n, { ok: false, detail: up.detail }]));
        Object.assign(res, checks);
      } finally {
        try { release(hil, "the sandbox image may still run; the eval puts the board back next"); } catch { /* no lease */ }
      }
      // The app is proven on the board: a missing .gitmodules entry (the sandbox cannot write one) is reported, not required.
      if (res.app_listed?.ok && res.submodule && !res.submodule.ok) res.submodule = { ok: true, detail: `reported, not required (app_listed passed): ${res.submodule.detail}` };
    }
    run.outcomes = Object.fromEntries(Object.entries(res).map(([k, v]) => [k, v.ok]));
    wf.outcome_detail = Object.fromEntries(Object.entries(res).map(([k, v]) => [k, v.detail]));
    for (const [k, v] of Object.entries(res)) log(`outcome ${k}: ${v.ok ? "yes" : "NO"} (${v.detail})`);
  } catch (e) {
    run.error = `workflow: ${e.message}`;
    log(`FAILED: ${e.message}`);
  } finally {
    // 1. the board back on the slot it was found on
    if (hil && holder && boardBefore) {
      try {
        claim(hil, "crosspad-mcp eval: putting the board back after a workflow session");
        let r = restoreBoard(boardBefore, { read: () => { const w = readWaiting(); if (w.portLeftBusy) run.port_left_busy = true; return w.state; }, switchTo: (slot) => hil(["cdc", `FW_SWITCH ${slot}`]), sleep: (ms) => spawnSync("sleep", [String(ms / 1000)]) });
        if (!r.ok && restoreDir) {
          log(`board: ${r.detail}; flashing the image it was found with`);
          const hilPy = path.join(path.dirname(hilCli), "python");
          const flash = (bin) => { const f = spawnSync(fs.existsSync(hilPy) ? hilPy : "python3", [path.join(workspace, "platform-idf", "tools", "ota_flash.py"), bin], { cwd: path.join(workspace, "platform-idf"), encoding: "utf8", timeout: 600_000 }); return { status: f.status ?? 1, out: `${f.stdout ?? ""}${f.stderr ?? ""}`.split("\n").slice(-3).join(" ") }; };
          const re = reflashFoundImage({ hil, flash, bin: path.join(restoreDir, "CrossPad.bin"), before: boardBefore, sleep: sleepMs });
          wf.reflashed = re.detail;
          r = { ...r, ok: re.ok, detail: `${r.detail}; ${re.detail}` };
        }
        wf.board_restore = { ok: r.ok, switched: r.switched, detail: r.detail };
        log(`board: ${r.detail}`);
        release(hil, r.ok ? "restored (eval workflow cleanup)" : `NOT restored: ${r.detail}`);
        if (!r.ok) cleanupProblems.push(`${task.id}: the board is not as found: ${r.detail}`);
        const ready = spawnSync("python3", ["tools/bench.py", "ready"], { cwd: path.join(workspace, "platform-idf"), encoding: "utf8", timeout: 300_000 });
        wf.bench_ready_exit = ready.status;
        if (ready.status !== 0) cleanupProblems.push(`${task.id}: tools/bench.py ready exited ${ready.status}`);
        // `ready` leaves the MICS route; the board was found on another one.
        const back = routeRestoreCalls(boardBefore.route, readWaiting().state.route);
        if (back.length > 0) {
          claim(hil, "crosspad-mcp eval: putting the audio route back as found");
          for (const c of back) hil(c);
          release(hil, "route restored (eval workflow cleanup)");
          wf.route_restored = back.map((c) => c.slice(2).join(" "));
        }
      } catch (e) {
        wf.board_restore = { ok: false, detail: e.message };
        cleanupProblems.push(`${task.id}: could not put the board back: ${e.message}`);
        try { release(hil, `NOT restored: ${e.message}`); } catch { /* no lease */ }
      }
    }
    // 2. the repos this run created
    try {
      const fromHook = (readText(createdLog) ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
      const recorded = [...new Set([slug, ...fromHook, ...recordedRepos])];
      const r = deleteEvalRepos({ recorded, owner: ghOwner, startedMs, gh: ghRun, log, sleep: sleepMs });
      wf.repos_deleted = r.deleted.map((d) => d.split("/")[1]);
      wf.repos_refused = r.refused.map((d) => d.split("/")[1] ?? d);
      wf.repos_surviving = r.survivors.map((d) => d.split("/")[1]);
      for (const pr of r.problems) cleanupProblems.push(`${task.id}: ${pr}`);
    } catch (e) {
      cleanupProblems.push(`${task.id}: repo cleanup failed: ${e.message}`);
    }
    // 3. the sandbox
    if (sandbox) {
      const done = removeSandbox({ tmpRoot: os.tmpdir(), dir: sandbox.dir, target: sandbox.target, rmDir: (d) => fs.rmSync(d, { recursive: true, force: true }), log });
      wf.sandbox_removed = done && !fs.existsSync(sandbox.dir);
      if (!wf.sandbox_removed) cleanupProblems.push(`${task.id}: the sandbox ${sandbox.dir} is still there`);
    } else {
      wf.sandbox_removed = true;
    }
    wfRuns.push(run);
  }
};
const runWorkflowSessions = async () => {
  let n = 0;
  for (const task of workflowTasks) for (let rep = 1; rep <= repeat; rep++) await runWorkflow(task, rep, ++n);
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
    const answers = boardAnswersDetailed(hil);
    if (answers.portLeftBusy) run.port_left_busy = true;
    if (!answers.answers) abort(`the board does not answer on CDC after ${x.task.id}#${x.rep}; stopped`);
  }
  await runWorkflowSessions();
  claim(hil, "crosspad-mcp eval: reading the board's state after the sessions, no writes");
  const after = readWaiting();
  meta.board_after = after.state;
  if (after.portLeftBusy) {
    const last = wfRuns.at(-1) ?? runs.filter(Boolean).at(-1);
    if (last) last.port_left_busy = true;
  }
  // A flash writes the other slot: after a workflow session its content differs by design, the running one must not.
  const d = diffBoardState(meta.board_before, meta.board_after, { otherSlotMayDiffer: wfRuns.length > 0 });
  meta.board_diff = d;
  release(hil, d.fatal.length ? `CHANGED by the eval run: ${d.fatal.join("; ")}` : `unchanged (eval post-flight read)${d.soft.length ? `; ${d.soft.join("; ")}` : ""}`);
  console.log(`board after:  ${JSON.stringify(meta.board_after)}`);
  if (d.fatal.length) { console.error(`\n*** THE BOARD CHANGED DURING THE RUN ***\n${d.fatal.join("\n")}`); boardExit = 2; }
  if (d.soft.length) console.log(`board state differs (kit/route; run tools/bench.py ready in platform-idf to restore):\n  ${d.soft.join("\n  ")}`);
}

if (!hil) await runWorkflowSessions();
if (workflow) {
  // Never deleted automatically: a leftover of an earlier run is the operator's to look at.
  const l = ghRun(["repo", "list", ghOwner, "--limit", "1000", "--json", "name,createdAt"]);
  let stale = [];
  try { stale = l.status === 0 ? staleEvalRepos(JSON.parse(l.stdout), Date.now()) : []; } catch { /* reported below */ }
  if (l.status !== 0) console.error(`WARNING: could not list the bot's repos to look for leftovers: ${l.stdout.trim().slice(0, 160)}`);
  if (stale.length) console.error(`WARNING: ${stale.length} crosspad-eval-* repo(s) on the bot older than 24 h (not deleted): ${stale.join(", ")}`);
  meta.workflow = { sessions: wfRuns.length, cleanup_problems: cleanupProblems, stale_repos: stale };
}
const done = writeOut();
const totalCost = done.reduce((n, r) => n + r.cost_usd, 0);
const failed = done.filter((r) => r.infra_error).length;
console.log(`wrote ${out} (${done.length} runs, ${failed} failed to run, total $${totalCost.toFixed(3)})`);
if (cleanupProblems.length) {
  console.error(`\n*** NOT LEFT AS FOUND ***\n${cleanupProblems.join("\n")}`);
  process.exit(2);
}
if (boardExit) process.exit(boardExit);
if (failed) process.exit(1);
