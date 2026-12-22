#!/usr/bin/env node

import { installClangdShutdownHook } from "./utils/clangd.js";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { hostHeaderValidation, originValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { McpServer, ResourceTemplate, createMcpHandler } from "@modelcontextprotocol/server";
import type { RegisteredTool, CallToolResult, ToolAnnotations, ServerContext } from "@modelcontextprotocol/server";
import { createServer as createHttpServer, type Server as HttpServer } from "http";
import { randomBytes, timingSafeEqual } from "crypto";
import { z } from "zod";

// v10: response helpers, policy, toolsets and the tool registry. The 30 tools
// below are still registered inline (moving 1 200 lines would have made this
// release unreviewable); registerLegacy() captures them so registerAll() can
// file each into its toolset.
import { jsonResponse, ok, err } from "./response.js";
import { DOCS_TOOLS_URL } from "./docs-links.js";
import { decide, loadPolicy, unsupportedConfirmRules } from "./policy/policy.js";
import { CONFIRMATION_OUTPUT, confirmStateCodec, confirmationUnresolved, requireConfirmation, setServerEra, headline, withHeadline, clip, type ServerEra } from "./policy/confirm.js";
import { streamLines, withLogTail, CACHE_HINT } from "./tool-stream.js";
import type { LegacyRegistrar } from "./registry.js";
import { ToolsetManager, parseToolsets, hasReadOnlyFlag } from "./toolsets.js";
import { registerAll, loadV10Modules, type V10Modules } from "./registry.js";
import { isSimulatorRunning as _isSimRunning } from "./utils/remote-client.js";
import { getRepos as _getRepos } from "./config.js";
import { getHead as _getHead } from "./utils/git.js";
import { mapLimit as _mapLimit, DEFAULT_CONCURRENCY as _DEFAULT_CONCURRENCY } from "./utils/async.js";
import fs from "fs";
import path from "path";
import type { ToolContext } from "./tool-context.js";
import { getHilDaemon, peekHilDaemon, HilError } from "./hil/daemon.js";
import { endSessionWork } from "./session-end.js";
import { benchGate } from "./tools/bench.js";
import { jobs } from "./tasks.js";
import { startUpdateCheck } from "./update-check.js";
import { handles } from "./handles.js";

import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { version } = require("../package.json");

import { crosspadBuild, crosspadRun, crosspadKill } from "./tools/build.js";
import { crosspadBuildCheck } from "./tools/build-check.js";
import { BIN_EXE as _BIN_EXE } from "./config.js";
import { assertOwnPath } from "./utils/paths.js";
import { crosspadLog } from "./tools/log.js";
import { crosspadIdfBuild } from "./tools/idf-build.js";
import { crosspadStmBuild } from "./tools/stm-build.js";
import { crosspadIdfMonitor } from "./tools/idf-monitor.js";
import { listDevices } from "./utils/device.js";
import { crosspadTest } from "./tools/test.js";
import { crosspadReposStatus } from "./tools/repos.js";
import { crosspadDiffCore } from "./tools/diff-core.js";
import { crosspadSubmoduleUpdate, crosspadCommit } from "./tools/repo-actions.js";
import { crosspadSearchSymbols } from "./tools/symbols.js";
import { crosspadInterfaces, crosspadApps } from "./tools/architecture.js";
import { crosspadScreenshot } from "./tools/screenshot.js";
import { crosspadInput } from "./tools/input.js";
import { crosspadStats, crosspadTopBar } from "./tools/stats.js";
import { crosspadSettingsGet, crosspadSettingsSet, settingsCategories } from "./tools/settings.js";
import {
  crosspadAppList,
  crosspadAppInstall,
  crosspadAppRemove,
  crosspadAppUpdate,
  crosspadAppSync,
} from "./tools/app-manager.js";
import { runDoctor, realProbe } from "./tools/trace-doctor.js";
import { setConfigValue, resolveConfigValue, type UserConfig } from "./utils/userConfig.js";
import { listSymbols } from "./tools/trace-symbols.js";
import { getDeviceState } from "./tools/trace-device.js";
import { TraceSession, getActiveSession, setActiveSession, traceWrite, traceCall } from "./tools/trace-session.js";
import { getDashboard, openInBrowser, buildUiUrl } from "./tools/trace-webui.js";
import { writeCsv } from "./tools/trace-export.js";

import type { OnLine } from "./utils/exec.js";
// Server instructions — MCP clients prepend these to the LLM system prompt.
// This is the *primary* mechanism by which a Claude session "knows" to pick
// crosspad_* tools when working inside any CrossPad repo. CLAUDE.md and memory
// alone proved insufficient; these instructions are loaded by the protocol
// itself before the user's first message and survive context compaction.
export const SERVER_INSTRUCTIONS = `
CrossPad MCP server: build, flash, test and inspect the CrossPad ESP32-S3 pad controller and its STM32 co-processor, and drive its PC simulator. For a session with no shell on the bench machine these tools are the only way to reach the board. Start with crosspad_devices (what is connected) and crosspad_doctor (what is wrong). New to a CrossPad repo? Use the crosspad skill first: install, roles, cheat-sheet.

Covers: devices and hardware-in-the-loop tests, the PC simulator, firmware build and flash, SWD trace, code and repos, the apps registry. For a whole procedure call crosspad_workflow (verify a firmware change on the board in one task, make or install an app); unsure which tool fits a task, ask crosspad_guide.

Reach for these before the matching shell commands: crosspad_build and crosspad_flash rather than idf.py, bench.py or ota_flash.py; crosspad_hil_run rather than crosspad-hil or bench.py test (a firmware change is proven by a scenario passing on the board, smoke at least); crosspad_cdc, crosspad_console and crosspad_ui rather than a serial port; crosspad_repo_status and crosspad_search_symbols rather than git status and grep.

Tags at the start of a description: \`[PC]\` the crosspad-pc repo and host toolchain, \`[PC sim]\` a running simulator (crosspad_run first), \`[ESP HW]\` a connected ESP32-S3, \`[STM HW]\` an ST-Link and STM32 board; \`+\` means both at once, \`|\` either depending on a parameter. Untagged tools need none.

Shared bench: several sessions use one board. Call crosspad_bench_claim before any hardware call and crosspad_bench_release when done (crosspad_bench_status shows the holder); while someone else holds it, hardware tools answer BENCH_BUSY.

Confirmation: flash, bootloader/DFU requests and trace write/call ask a person to confirm: a form where the client shows one, otherwise a result with outcome="confirmation_required" and a one-time token for crosspad_confirm. A declined confirmation is CANCELLED_BY_USER; do not retry it.
`.trim();

let traceBrowserOpener: (url: string) => boolean = openInBrowser;
export function setTraceBrowserOpener(fn: (url: string) => boolean): void { traceBrowserOpener = fn; }

/**
 * What outlives one server instance: the tool context (policy, jobs, handles,
 * the HIL daemon accessor — each a process-wide singleton behind it), the
 * v10 modules found in this tree and the startup toolset choice.
 */
export interface SharedState {
  ctx: ToolContext;
  modules: V10Modules;
  enabledToolsets: string[];
}

/** The one-time work: policy, toolset and read-only parsing, the v10 modules. */
export async function loadShared(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<SharedState> {
  const readOnly = hasReadOnlyFlag(argv);
  const policy = loadPolicy({ env, readOnlyFlag: readOnly });
  for (const line of unsupportedConfirmRules(policy)) console.error(line);
  const ctx: ToolContext = { daemon: getHilDaemon, policy, jobs, handles };
  return { ctx, modules: await loadV10Modules(), enabledToolsets: parseToolsets(argv, env) };
}

/** A fresh McpServer with every tool, resource and prompt registered on it. */
export function createServer(shared: SharedState, era: ServerEra = "modern"): McpServer {
  return buildServer(shared, era).server;
}

/** createServer plus the one-line startup summary, which main() prints once per process. */
function buildServer(shared: SharedState, era: ServerEra): { server: McpServer; startupLine: string } {
const toolContext = shared.ctx;
const policy = toolContext.policy;
const server = new McpServer(
  { name: "crosspad", version, websiteUrl: DOCS_TOOLS_URL },
  {
    capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
    instructions: SERVER_INSTRUCTIONS,
    // The confirmation form's requestState comes back from the client: verified before any handler sees it.
    requestState: { verify: confirmStateCodec.verify },
    // Every list is fixed for the life of the process, so a 2026-07-28 client may cache it.
    cacheHints: Object.fromEntries(
      ["tools/list", "prompts/list", "resources/list", "resources/templates/list"].map((m) => [m, CACHE_HINT]),
    ),
  }
);
// Confirmation reads the era from here: elicitInput exists on a 2025 connection only.
setServerEra(server, era);

// Which client this is and what it says it can do: the confirmation path depends
// on it (older Claude Code releases and Antigravity CLI declare elicitation and decline every form
// unseen; Claude Code 2.1.332 and Codex show it), so it is logged once per connection for the diagnosis.
server.server.oninitialized = () => {
  try {
    const info = server.server.getClientVersion();
    const caps = server.server.getClientCapabilities();
    console.error(`crosspad-mcp: client ${JSON.stringify(info)} capabilities ${JSON.stringify(caps)}`);
  } catch { /* diagnosis only */ }
};

// v9 tools are still declared inline below. Capturing them here lets
// registerAll() file each one into its toolset (spec §3.1) without moving
// 1 200 lines, and register them in TOOLSETS order.
const legacyTools = new Map<string, LegacyRegistrar>();
type ZodRawShape = Record<string, z.ZodType>;
function registerLegacy<
  InputArgs extends ZodRawShape,
  OutputArgs extends ZodRawShape,
>(
  name: string,
  config: {
    title?: string;
    description?: string;
    inputSchema?: InputArgs;
    outputSchema?: OutputArgs;
    annotations?: ToolAnnotations;
    _meta?: Record<string, unknown>;
  },
  cb: (args: z.infer<z.ZodObject<InputArgs>>, ctx: ServerContext) => CallToolResult | Promise<CallToolResult>,
): { update: RegisteredTool["update"] } {
  // Deferred: registerAll() registers every tool in one pass, in TOOLSETS order.
  let tool: RegisteredTool | undefined;
  legacyTools.set(name, (srv) => (tool = srv.registerTool<InputArgs, OutputArgs>(name, config, cb as never /* SDK overload type mismatch (LegacyToolCallback is unexported); no runtime effect */)));
  // update() only means something once the tool exists (handlers run after that).
  return { update: (u) => tool?.update(u) };
}

/** Progress notifications when the request carries a token; no log channel (deprecated in 2026-07-28). */
function makeProgressLogger(_logger: string, extra: ServerContext): OnLine {
  return streamLines(extra).onLine;
}

/**
 * Link the simulator's captured stdout/stderr rather than inline the file.
 * A launch that failed already carries its last lines in `log_tail`; the link
 * is there for the rest, which can be thousands of LVGL and SDL lines.
 */
function withSimLog(result: CallToolResult, logPath: string | undefined): CallToolResult {
  if (!logPath) return result;
  (result.content as unknown[]).push({
    type: "resource_link",
    uri: `file://${logPath}`,
    name: logPath.split("/").pop() ?? "sim.log",
    mimeType: "text/plain",
    description: "Everything the simulator wrote to stdout and stderr",
  });
  return result;
}

// ═══════════════════════════════════════════════════════════════════════
// SHARED ZOD SCHEMAS
// ═══════════════════════════════════════════════════════════════════════

const Velocity = z.number().int().min(0).max(127).describe("MIDI velocity 0-127");
const Note = z.number().int().min(0).max(127).describe("MIDI note number 0-127 (60 = middle C)");
const Channel = z.number().int().min(0).max(15).default(0).describe("MIDI channel 0-15");
const PadIndex = z.number().int().min(0).max(15).describe("Pad index 0-15 (4x4 grid)");
const Cc = z.number().int().min(0).max(127).describe("MIDI CC number 0-127");
const Cc7 = z.number().int().min(0).max(127).describe("MIDI value 0-127");
const Program = z.number().int().min(0).max(127).describe("MIDI program number 0-127");
// Port allow-list — must match Linux/macOS device paths or Windows COM ports.
// Prevents shell-injection via crafted port strings flowing into command lines.
const Port = z.string()
  .regex(
    /^(?:\/dev\/(?:tty(?:ACM|USB)\d+|cu\.usb[A-Za-z0-9._-]+|cu\.usbmodem[A-Za-z0-9._-]+|cu\.usbserial[A-Za-z0-9._-]+)|COM\d+)$/,
    "Port must be /dev/ttyACM*, /dev/ttyUSB*, /dev/cu.usb*, or COM*"
  )
  .describe("Serial port path (e.g. /dev/ttyACM0, COM3). Auto-detected if omitted; required when multiple devices connected.");
const TimeoutSec = z.number().int().min(1).max(600).describe("Capture duration in seconds");
const MaxLines = z.number().int().min(1).max(10000).describe("Max output lines to return");

const RepoAlias = z.enum(["idf", "pc", "arduino", "core", "gui", "platform-idf", "crosspad-pc", "ESP32-S3", "crosspad-core", "crosspad-gui"])
  .describe("Repo to target. Aliases: idf=platform-idf, pc=crosspad-pc, arduino=ESP32-S3, core=crosspad-core, gui=crosspad-gui.");

const Submodule = z.enum(["crosspad-core", "crosspad-gui", "crosspad-instructions", "crosspad-sampler"])
  .describe("Which submodule to operate on");

const Platform = z.enum(["idf", "pc", "arduino"]).describe("Platform repo (idf=platform-idf, pc=crosspad-pc, arduino=ESP32-S3)");

// Git refs (branch / tag / commit SHA) — restricted to safe characters so they
// can flow into shell-invoked git commands without injection risk. Matches
// git's own ref-name rules (see git-check-ref-format) loosely.
const GitRef = z.string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._/-]+$/, "Invalid git ref — letters/digits/._/- only")
  .refine((s) => !s.startsWith("-"), "Ref cannot start with '-'")
  .refine((s) => !s.includes(".."), "Ref cannot contain '..'");

// App / submodule names also flow into shell args — keep them strict.
const AppName = z.string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/, "App name must be alphanumeric (with _ or -)");

// ═══════════════════════════════════════════════════════════════════════
// TOOL ANNOTATIONS — hints for MCP clients (used for confirmation gating).
// Per spec these are *hints*, not guarantees — clients trust at their own risk.
// ═══════════════════════════════════════════════════════════════════════

const ANN_READ_ONLY = { readOnlyHint: true } as const;
const ANN_DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true } as const;
const ANN_DESTRUCTIVE_OPEN = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;
const ANN_READ_OPEN = { readOnlyHint: true, openWorldHint: true } as const;
const ANN_SIDE_EFFECT = { readOnlyHint: false, destructiveHint: false } as const;

// ═══════════════════════════════════════════════════════════════════════
// OUTPUT SCHEMAS — typed result shapes per tool, exposed as `outputSchema`
// so clients can validate `structuredContent`. Loose by design (most fields
// optional, no .strict()) — implementations are free to return additional
// keys; the schema documents the *expected* shape, not a tight contract.
// ═══════════════════════════════════════════════════════════════════════

const ErrorField = { error: z.string().optional() };

// Loose union — covers PC build (warnings_count + output_path), IDF build
// (warnings[] + tail[] + auto_reconfigured) and the early-exit error envelope
// ({success:false, error}). Only `success` is required; everything else is
// optional so the MCP outputSchema validator accepts every code path.
const O_Build = {
  success: z.boolean(),
  duration_seconds: z.number().optional(),
  errors: z.array(z.string()).optional(),
  // PC-only
  warnings_count: z.number().int().optional(),
  output_path: z.string().optional(),
  // IDF-only
  warnings: z.array(z.string()).optional(),
  tail: z.array(z.string()).optional(),
  auto_reconfigured: z.boolean().optional(),
  board_rev: z.string().nullable().optional(),
  build_dir: z.string().nullable().optional(),
  ...ErrorField,
};

// Which simulator: its control port (the simulator reads CROSSPAD_REMOTE_PORT, default 19840).
// Two instances — one being played, one under test — are told apart by nothing else.
const SimPort = z.number().int().min(1).max(65535).optional()
  .describe("Simulator control port (default: CROSSPAD_REMOTE_PORT of this server, else 19840). Needed to address a second instance.");

const O_Run = {
  success: z.boolean(),
  pid: z.number().int().nullable().optional(),
  exe_path: z.string(),
  already_running: z.boolean().optional(),
  port: z.number().int().optional(),
  responsive: z.boolean().optional(),
  profile_dir: z.string().optional(),
  log_path: z.string().optional(),
  log_tail: z.array(z.string()).optional(),
  ...ErrorField,
};

const O_Kill = {
  success: z.boolean(),
  killed_pids: z.array(z.number().int()),
  was_running: z.boolean(),
  ...ErrorField,
};

const O_BuildCheck = {
  success: z.boolean(),
  needs_rebuild: z.boolean(),
  reasons: z.array(z.string()),
  exe_exists: z.boolean(),
  exe_path: z.string(),
  needs_reconfigure: z.boolean().describe("CMake must run again (new source files, or a submodule pin moved)."),
  exe_age_seconds: z.number().nullable().describe("Seconds since the simulator binary was built; null when there is none."),
  submodule_changes: z.record(z.string(), z.object({
    pinned: z.string().nullable(),
    current: z.string().nullable(),
    changed: z.boolean(),
  })).describe("crosspad-core / crosspad-gui: the pinned commit against the checked-out one."),
  new_source_files: z.array(z.string()).describe("Source files the CMake cache does not know yet."),
  ...ErrorField,
};

// Log result is target-dependent; keep it permissive.
const O_Log = {
  success: z.boolean(),
  // pc fields
  exe_path: z.string().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  exit_code: z.number().int().nullable().optional(),
  duration_seconds: z.number().optional(),
  truncated: z.boolean().optional(),
  // idf fields
  port: z.string().optional(),
  lines: z.array(z.string()).optional(),
  line_count: z.number().int().optional(),
  ...ErrorField,
};

const O_Devices = {
  success: z.boolean(),
  devices: z.array(z.object({
    port: z.string(),
    description: z.string().optional(),
    vid: z.number().int().optional(),
    pid: z.number().int().optional(),
    is_crosspad: z.boolean(),
    kind: z.enum(["esp-native", "stm-bridge"]).nullable().optional(),
  }).passthrough()),
  crosspad_count: z.number().int().optional(),
  ...ErrorField,
};

const O_Trace = {
  // `write` and `call` are danger tier, so this tool can answer with a
  // confirmation instead of a result (spec §4.2).
  ...CONFIRMATION_OUTPUT,
  success: z.boolean(),
  action: z.string().optional(),
  ok: z.boolean().optional(),
  issues: z.array(z.record(z.string(), z.unknown())).optional(),
  symbols: z.array(z.record(z.string(), z.unknown())).optional(),
  device_state: z.string().optional(),
  actual_fs: z.number().optional(),
  sample_count: z.number().int().optional(),
  signals: z.array(z.string()).optional(),
  series: z.record(z.string(), z.unknown()).optional(),
  stats: z.record(z.string(), z.unknown()).optional(),
  file_path: z.string().optional(),
  ui_url: z.string().optional(),
  key: z.string().optional(),
  results: z.array(z.unknown()).optional().describe("write: one entry per target=value written."),
  r0: z.number().optional().describe("call: the function's return register."),
  decoded: z.unknown().optional().describe("call: r0 decoded as ret_type, when that is not u32."),
  // §11.6: last few daemon stderr lines, surfaced when device_state is an
  // error / probe_lost / exited so the caller sees *why* without a re-run.
  stderr_tail: z.string().optional(),
  ...ErrorField,
};

const O_Test = {
  success: z.boolean(),
  tests_found: z.boolean(),
  build_output: z.string(),
  test_output: z.string(),
  passed: z.number().int(),
  failed: z.number().int(),
  errors: z.array(z.string()),
  duration_seconds: z.number(),
  runner: z.enum(["catch2", "ctest"]).optional(),
  labels: z.array(z.string()).optional(),
  ...ErrorField,
};

const O_Screenshot = {
  success: z.boolean(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  format: z.string().optional(),
  file_path: z.string().optional(),
  size: z.number().int().optional(),
  region: z.enum(["full", "lcd"]).optional(),
  lcd_origin: z.tuple([z.number().int(), z.number().int()]).optional(),
  scale: z.number().optional(),
  ...ErrorField,
};

const O_Input = {
  success: z.boolean(),
  action: z.string().optional(),
  response: z.record(z.string(), z.unknown()).optional(),
  ...ErrorField,
};

const O_Stats = {
  success: z.boolean(),
  stats: z.record(z.string(), z.unknown()).optional(),
  ...ErrorField,
};

const O_SettingsGet = {
  success: z.boolean(),
  category: z.string().optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  ...ErrorField,
};

const O_SettingsSet = {
  success: z.boolean(),
  key: z.string().optional(),
  value: z.union([z.number(), z.boolean()]).optional(),
  ...ErrorField,
};

// Repo-status & repo-diff are loose aggregate structures — only the top
// `success` is guaranteed; every repo and diff entry passes through, but every key of the
// result itself is declared: the advertised schema is closed, and a client refuses an extra one.
const O_RepoStatus = {
  success: z.boolean(),
  repos: z.array(z.record(z.string(), z.unknown())).optional(),
  crosspad_pc_mode: z.enum(["dev-mode", "submodule-mode", "unknown"]).optional()
    .describe("How crosspad-pc holds crosspad-core: dev-mode (a symlink to the sibling checkout), submodule-mode (a real submodule), or unknown (no crosspad-pc, or no such submodule)."),
  submodule_sync: z.record(z.string(), z.object({
    pinned: z.string().nullable().describe("The commit the parent repo pins."),
    local_head: z.string().nullable().describe("HEAD of the local checkout; null when it is not there."),
    in_sync: z.boolean().describe("The local HEAD is the pinned commit."),
  })).optional().describe("Keyed '<parent>/<submodule>' (crosspad-pc and platform-idf, crosspad-core and crosspad-gui)."),
  ...ErrorField,
};

const O_RepoDiff = {
  success: z.boolean(),
  parent_repo: z.string().optional().describe("The parent repo that was inspected."),
  submodules: z.array(z.record(z.string(), z.unknown())).optional(),
  ...ErrorField,
};

const O_SubmoduleUpdate = {
  success: z.boolean(),
  submodule: z.string(),
  repo: z.string(),
  old_sha: z.string().nullable(),
  new_sha: z.string().nullable(),
  commits_pulled: z.number().int(),
  changed_files: z.array(z.string()),
  staged: z.boolean(),
  ...ErrorField,
};

const O_Commit = {
  success: z.boolean(),
  repo: z.string(),
  commit_hash: z.string().nullable(),
  message: z.string(),
  files_committed: z.array(z.string()),
  ...ErrorField,
};

const O_SearchSymbols = {
  success: z.boolean(),
  query: z.string().optional().describe("The search text, as given."),
  kind_filter: z.string().optional().describe("The kind filter, when one was given."),
  results: z.array(z.record(z.string(), z.unknown())).optional().describe("The matches, up to max_results."),
  total_matches: z.number().int().optional().describe("How many matches were found before the cut at max_results."),
  truncated: z.boolean().optional().describe("The list stops at max_results."),
  ...ErrorField,
};

const O_Architecture = {
  success: z.boolean(),
  // which of these arrives depends on the query: list, implementations <name>, capabilities
  interfaces: z.array(z.unknown()).optional(),
  interface: z.string().optional().describe("implementations: the interface asked about."),
  defined_in: z.string().optional().describe("implementations: the header that declares it, or 'not found'."),
  implementations: z.array(z.unknown()).optional(),
  flags: z.array(z.string()).optional().describe("capabilities: the Capability enum flags."),
  platforms: z.record(z.string(), z.unknown()).optional(),
  ...ErrorField,
};

const O_AppsSource = {
  success: z.boolean(),
  apps: z.array(z.record(z.string(), z.unknown())),
  ...ErrorField,
};

const O_AppsList = {
  success: z.boolean(),
  apps: z.array(z.record(z.string(), z.unknown())),
  installed_count: z.number().int(),
  total_count: z.number().int(),
  ...ErrorField,
};

const O_AppAction = {
  success: z.boolean(),
  action: z.string(),
  platform: z.string(),
  app_name: z.string().optional(),
  output: z.string(),
  log_tail: z.array(z.string()).optional(),
  ...ErrorField,
};

// ═══════════════════════════════════════════════════════════════════════
// BUILD — unified across platforms (pc, idf)
// `platform` arg disambiguates. Modes are validated per-platform at runtime.
// ═══════════════════════════════════════════════════════════════════════

const BuildPlatform = z.enum(["pc", "idf", "stm"]).describe("Target platform: 'pc' = host simulator, 'idf' = ESP32-S3 firmware, 'stm' = STM32G0 firmware (CrossPad r20).");
const PlatformPcOnly = z.enum(["pc"]).default("pc").describe("Platform — currently only 'pc' is supported here.");

registerLegacy(
  "crosspad_build",
  {
    description: "[PC | ESP | STM HW] Build CrossPad firmware or the simulator for one platform ('pc', 'idf' or 'stm'), streaming progress and returning parsed errors and warnings. 'pc' = CMake + Ninja host simulator (picks the MSVC env on Windows); 'idf' = idf.py build of the ESP32-S3 firmware (sources the IDF env, auto-fullcleans when new apps appear, passes -B build_<rev> -DSDKCONFIG=sdkconfig.<rev> for the board revision from tools/crosspad_board.py, refuses if no revision is known); 'stm' = CMake + Ninja + arm-none-eabi for the STM32G0 (CrossPad r20) via CMakePresets, output build/<preset>/CrossPad_STM32_r20.elf. Mode support: incremental and clean = all platforms; reconfigure = PC and STM; fullclean = IDF only.",
    inputSchema: {
      platform: BuildPlatform,
      mode: z.enum(["incremental", "clean", "fullclean", "reconfigure"])
        .default("incremental")
        .describe(
          "Build mode. Compatibility: incremental & clean = all platforms; reconfigure = PC & STM; fullclean = IDF only. " +
          "Pick incremental for normal iteration; clean if you suspect stale artifacts; fullclean (IDF) after adding new apps; reconfigure (PC/STM) after editing CMakeLists/presets.",
        ),
      build_type: z.enum(["Debug", "Release", "RelWithDebInfo"])
        .default("Debug")
        .describe("CMake build type — PC & STM (ignored for IDF; ESP32 build type comes from sdkconfig). STM maps to the Debug/Release preset (RelWithDebInfo→Release). Only honored on mode=clean|reconfigure (incremental keeps existing cache)."),
      board: z.enum(["v1", "v2"]).optional()
        .describe("IDF only. Board revision. Default: the connected board (hardware revision from the STM bridge), else the last choice (tools/crosspad_board.py)."),
    },
    outputSchema: O_Build,
    annotations: ANN_DESTRUCTIVE,
  },
  async ({ platform, mode, build_type, board }, extra: ServerContext) => {
    if (platform === "pc") {
      if (mode === "fullclean") return err("mode='fullclean' is IDF-only. PC supports: incremental, clean, reconfigure.");
      const onLine = makeProgressLogger("build-pc", extra);
      return jsonResponse(await crosspadBuild(mode as "incremental" | "clean" | "reconfigure", onLine, build_type, extra.mcpReq.signal));
    }
    if (platform === "stm") {
      if (mode === "fullclean") return err("mode='fullclean' is IDF-only. STM supports: incremental, clean, reconfigure.");
      const onLine = makeProgressLogger("build-stm", extra);
      return jsonResponse(await crosspadStmBuild(mode as "incremental" | "clean" | "reconfigure", onLine, build_type, extra.mcpReq.signal));
    }
    // idf
    if (mode === "reconfigure") return err("mode='reconfigure' is PC/STM-only. IDF supports: incremental, clean, fullclean.");
    const idfMode = mode === "incremental" ? "build" : mode;
    const onLine = makeProgressLogger("build-idf", extra);
    return jsonResponse(await crosspadIdfBuild(idfMode as "build" | "fullclean" | "clean", onLine, extra.mcpReq.signal, board));
  }
);

registerLegacy(
  "crosspad_run",
  {
    description: "[PC] Launch the PC simulator in the background: the crosspad-pc build, else an installed CrossPad (CROSSPAD_BIN picks another). Returns pid, exe_path and port; pass that port to the other sim tools. A plain start is the person's CrossPad: their profile, their sound. For testing use isolated=true. Refuses a duplicate on a taken port (a simulator that cannot bind exits with code 3, and the reply carries its log tail).",
    inputSchema: {
      platform: PlatformPcOnly,
      isolated: z.boolean().default(false)
        .describe("Run beside a person's CrossPad without disturbing it: free port, fresh profile (profile_dir in the reply), sound off, no MIDI, no serial port."),
      view: z.enum(["window", "lcd", "fullscreen"]).default("window")
        .describe("window = the device with its pads and knob; lcd = the panel alone (--lcd); fullscreen = the panel over the monitor, 16:9."),
      hires: z.boolean().default(false).describe("lcd|fullscreen: draw at the window's own pixels (--hires)."),
      resolution: z.string().regex(/^\d{3,4}x\d{3,4}$/).optional().describe("fullscreen: display size WxH (default 480x270, at least 320x240)."),
      follow: z.union([z.boolean(), z.string().min(1).max(100)
        .refine((s) => !s.startsWith("-") && (!s.startsWith("tcp:") || /^tcp:(127\.0\.0\.1|localhost):\d{1,5}$/.test(s)), "a MIDI port name or tcp:127.0.0.1:<port>")]).optional()
        .describe("Show a connected CrossPad live instead of simulating one (--follow): true, or part of its MIDI port's name, or tcp:127.0.0.1:<port> (another simulator)."),
      audio: z.enum(["on", "isolated", "off"]).optional().describe("CROSSPAD_AUDIO. isolated = real sound under suffixed device names."),
      profile_dir: z.string().min(1).optional().describe("Settings and apps folder instead of ~/.crosspad (your own, in the allowed paths); reuse an isolated run's to keep its state."),
      fake_battery: z.string().regex(/^(ac|\d{1,3}\+?)$/).optional().describe("Power reading: ac, 57 (on battery) or 57+ (on mains)."),
      headless: z.boolean().default(false).describe("No window on the desktop; screenshots still work."),
      binary: z.string().min(1).optional().describe("Another CrossPad binary (a kit build, a copy from before a change): your own file, in the allowed paths."),
      force: z.boolean().default(false)
        .describe("Spawn even if something already answers on the port. Only useful together with a different `port`."),
      port: SimPort,
      no_midi: z.boolean().default(false)
        .describe("Open no MIDI port (CROSSPAD_NO_MIDI=1). A scripted run should, or it can play a real CrossPad on USB."),
    },
    outputSchema: O_Run,
    annotations: ANN_SIDE_EFFECT,
  },
  async ({ force, port, no_midi, isolated, view, hires, resolution, follow, audio, profile_dir, fake_battery, headless, binary }) => {
    try {
      binary = assertOwnPath("binary", binary);
      profile_dir = assertOwnPath("profile_dir", profile_dir);
    } catch (e) {
      return err((e as Error).message, { exe_path: binary ?? _BIN_EXE });
    }
    const result = await crosspadRun({
      force, port, noMidi: no_midi, isolated, view, hires, resolution, follow: follow || undefined,
      audio, profileDir: profile_dir, fakeBattery: fake_battery, headless, binary,
    });
    if (result.already_running) {
      return err(result.error ?? "Simulator already running.", { exe_path: result.exe_path, already_running: true });
    }
    if (result.pid === null) {
      return err(result.error ?? `Binary not found: ${result.exe_path}. Run crosspad_build first.`, { exe_path: result.exe_path });
    }
    if (result.responsive === false) {
      const why = result.error ?? `TCP control port did not respond within 3s. Process may have crashed during startup.`;
      return withSimLog(
        err(`Simulator process started (pid=${result.pid}) but ${why}`, {
          pid: result.pid,
          exe_path: result.exe_path,
          responsive: false,
          log_path: result.log_path,
          // The failed probe says nothing about the cause; the sim's own last
          // words usually do, so they ride along instead of only being linked.
          log_tail: result.log_tail,
        }),
        result.log_path,
      );
    }
    return withSimLog(
      ok({ pid: result.pid, exe_path: result.exe_path, port: result.port, responsive: result.responsive, profile_dir: result.profile_dir, log_path: result.log_path }),
      result.log_path,
    );
  }
);

registerLegacy(
  "crosspad_kill",
  {
    description: "[PC sim] Stop one PC simulator: the process listening on the control port (`port`, default 19840 / CROSSPAD_REMOTE_PORT) or the exact `pid`. Never matches by name; a process holding the port that is not a CrossPad binary is reported and left alone, so another instance (the user's own) survives. `all=true` is the explicit sweep over every process running the built binary. SIGTERM, waits up to 3 s, then SIGKILL. Returns the killed PIDs and whether anything still answers on the port.",
    inputSchema: {
      platform: PlatformPcOnly,
      port: SimPort,
      pid: z.number().int().positive().optional()
        .describe("Stop exactly this PID (it must be a CrossPad simulator). For an instance that never got its control port."),
      all: z.boolean().default(false)
        .describe("Stop every process running the built simulator binary, whatever its port. Default false — it takes the user's instance too."),
    },
    outputSchema: O_Kill,
    annotations: ANN_DESTRUCTIVE,
  },
  async ({ port, pid, all }) => jsonResponse(await crosspadKill({ port, pid, all }))
);

registerLegacy(
  "crosspad_check",
  {
    description: "[PC] Check whether the PC simulator build is current: detects a stale exe, new sources missing from the build system and dirty submodules. Use before crosspad_build to decide whether a rebuild is needed.",
    inputSchema: {
      platform: PlatformPcOnly,
    },
    outputSchema: O_BuildCheck,
    annotations: ANN_READ_ONLY,
  },
  async (_args: unknown, extra: ServerContext) => jsonResponse({ success: true, exe_path: _BIN_EXE, ...(await crosspadBuildCheck({ signal: extra.mcpReq.signal })) })
);

registerLegacy(
  "crosspad_log",
  {
    description: "[PC | ESP HW] Capture a log from the PC simulator (target='pc') or from a connected ESP32-S3's serial output (target='idf'), and return the captured lines. target='pc' spawns the built simulator, captures its stdout/stderr and kills it (uses timeout_seconds, max_lines; `port` and `filter` must be omitted); target='idf' reads the serial output of a connected ESP32-S3 via pyserial, no TTY needed (uses port, auto-detected when omitted, timeout_seconds, max_lines, filter as a case-insensitive substring, reset_to_boot). Defaults are on the parameters.",
    inputSchema: {
      target: z.enum(["pc", "idf"]).describe("'pc' = run+capture sim binary (uses timeout_seconds?,max_lines? — port/filter MUST be omitted); 'idf' = read serial from connected ESP device (uses port?,timeout_seconds?,max_lines?,filter?,reset_to_boot?)."),
      port: Port.optional().describe("idf only. Serial port path. Auto-detected if omitted; required when multiple devices connected. MUST be omitted for target=pc."),
      timeout_seconds: TimeoutSec.optional().describe("Capture duration in seconds. Defaults: 5 (pc), 10 (idf)."),
      max_lines: MaxLines.optional().describe("Max output lines. Defaults: 200 (pc), 500 (idf)."),
      filter: z.string().optional()
        .describe("idf only. Case-insensitive substring filter — only matching lines returned. MUST be omitted for target=pc."),
      reset_to_boot: z.boolean().optional()
        .describe("idf only. Pulse the device reset (esptool DTR/RTS sequence, works through the STM bridge) before capturing, so the log starts at boot t=0. Use for boot-time profiling. Default false (passive read of the running device)."),
    },
    outputSchema: O_Log,
    annotations: ANN_READ_ONLY,
  },
  async ({ target, port, timeout_seconds, max_lines, filter, reset_to_boot }, extra: ServerContext) => {
    if (target === "pc") {
      if (port) return err("Field 'port' is not used when target='pc'.");
      if (filter) return err("Field 'filter' is not used when target='pc'.");
      const onLine = makeProgressLogger("log-pc", extra);
      return jsonResponse({
        ...(await crosspadLog(timeout_seconds ?? 5, max_lines ?? 200, onLine, extra.mcpReq.signal)),
      });
    }
    // target === "idf"
    if (decide(toolContext.policy, "crosspad_log", { target, reset_to_boot }) === "hidden") {
      return jsonResponse({ success: false, error: { code: "HIDDEN", message: "crosspad_log reset_to_boot is hidden by policy" } });
    }
    const onLine = makeProgressLogger("log-idf", extra);
    return jsonResponse({
      ...(await crosspadIdfMonitor(port, timeout_seconds ?? 10, max_lines ?? 500, filter, onLine, extra.mcpReq.signal, reset_to_boot ?? false)),
    });
  }
);

registerLegacy(
  "crosspad_devices",
  {
    description: "[ESP HW] List all connected USB serial devices. Identifies CrossPad devices separately and tags each with `kind`: 'esp-native' (rev <2.0, ESP32-S3 native USB, VID 0x303a/PID 0x3456) or 'stm-bridge' (rev 2.0, STM32 composite CDC+MIDI bridge, VID 0x0483/PID 0x5740 — STM programs the ESP over LPUART2).",
    inputSchema: {},
    outputSchema: O_Devices,
    annotations: ANN_READ_ONLY,
  },
  async () => jsonResponse(listDevices())
);

// ═══════════════════════════════════════════════════════════════════════
// SWD TRACER
// ═══════════════════════════════════════════════════════════════════════

// §12.4 injectable browser opener — defaults to the real platform opener but is
// overridable (setTraceBrowserOpener) so a unit test can assert auto-open is
// called/skipped without launching a real browser. Returns true if it spawned.

const TraceAction = z.enum([
  "doctor", "config_set", "symbols", "start", "stop",
  "add", "remove", "status", "read", "save", "device_state", "ui",
  "write", "call",
]);

/**
 * The ST-Link this tool talks through — the "device" a confirmation is bound
 * to, so a token approved against one probe cannot be spent on another.
 */
function traceProbe(): string | null {
  const serial = resolveConfigValue("probe_serial", "CROSSPAD_PROBE_SERIAL", process.env.CROSSPAD_PROBE_SERIAL, "");
  return serial.length > 0 ? serial : null;
}

/** What the human approving a `write`/`call` needs to read to judge it. */
function summarizeTrace(a: Record<string, unknown>): string {
  const action = String(a.action);
  const probe = traceProbe();
  const where = ` on the STM32 over SWD${probe ? ` (probe ${clip(probe, 24)})` : ""}?`;
  if (action === "write") {
    const writes = (a.writes as string[] | undefined) ?? [];
    const count = writes.length > 1 ? ` (${writes.length} writes)` : "";
    return withHeadline(headline("Write ", writes.length === 0 ? "(none)" : writes.join(", "), count + where),
      "Raw memory writes to live SRAM or peripheral registers on a running board.\n" +
      `Writes: ${writes.join(", ") || "(none)"}`);
  }
  if (action === "call") {
    const call = `${String(a.func)}(${((a.args as number[] | undefined) ?? []).join(", ")})`;
    return withHeadline(headline("Call ", call, where),
      `HALTS the STM32 core, calls ${call} in firmware, then resumes.\n` +
      "Anything the function touches happens for real, and the halt itself stops pad scanning and charging.");
  }
  return `crosspad_trace ${action}`;
}

/**
 * Same shape as crosspad_flash's gate (src/tools/flash.ts): policy first, then
 * a confirmation for the danger actions. Written out here rather than reusing
 * `enforce()` because O_Trace's `error` is the v9 string, not the {code,message}
 * object that enforce()'s refusals carry.
 */
/** crosspad_trace actions that attach to the board over SWD. */
const TRACE_BOARD_ACTIONS = new Set(["start", "write", "call", "device_state"]);

async function gateTrace(rawArgs: Record<string, unknown>, extra: ServerContext): Promise<CallToolResult | null> {
  const action = String(rawArgs.action);
  const decision = decide(policy, "crosspad_trace", rawArgs);
  if (decision === "allow") return null;
  if (decision === "hidden") {
    return err(`crosspad_trace ${action} is not permitted under policy mode "${policy.mode}".`, { action });
  }
  const c = await requireConfirmation(
    server, extra, "crosspad_trace", rawArgs, summarizeTrace(rawArgs), traceProbe(),
  );
  if (c.status === "approved") return null;
  if (c.status === "declined") {
    return err(`CANCELLED_BY_USER: crosspad_trace ${action} was declined by the user — do not retry without asking again.`, { action });
  }
  if (c.status === "token" || c.status === "input_required") return c.result;
  return confirmationUnresolved("crosspad_trace");
}

registerLegacy(
  "crosspad_trace",
  {
    description: "[STM HW] Real-time SWD trace of STM32G0B1 firmware variables over ST-Link: non-halting RAM polling of variables resolved from the Debug ELF (like ST-Studio/CubeMonitor). Pick an `action`: doctor (environment precheck -> issues[]; run first, resolve them, then config_set), config_set (persist a path/serial to ~/.config/crosspad-mcp/config.json), symbols (list/search traceable variables, `query` optional), start (begin a background trace: signals[], rate_hz), stop, add/remove (change the live signal set of the active trace), status (device_state running/stop_suspected/exited, sample_count, actual_fs, signals), read (recent samples downsampled with per-signal stats; cheap), save (export the buffer to CSV, returns file_path), device_state (deep low-power/STOP register dump), ui (the localhost dashboard URL), plus write and call, which are danger tier and need confirmation. Signal names accept array indexing, e.g. 's_inputs[0]', 's_adc_raw[3]'.",
    inputSchema: {
      action: TraceAction.describe(
        "Required params per action — doctor/stop/status/device_state/ui: (none); " +
        "config_set: key,value; symbols: query?; start: signals[],rate_hz?; " +
        "add/remove: signals[]; read: window_from?,window_to?,max_points?; save: format?; " +
        "write: writes[]; call: func,args?,confirm,ret_type?,timeout?."
      ),
      signals: z.array(z.string()).optional().describe("start: variable names from `symbols` (e.g. ['s_vbat_mv','s_inputs[0]']). Also accepts raw @address specs that bypass DWARF — '@0x40021000' (u32), '@0x40021000:u16' (u8|u16|u32|i8|i16|i32|f32), '@0x20000000:u8[16]' (16-element block) — for peripheral registers / arbitrary RAM."),
      rate_hz: z.number().int().min(0).max(2000).optional().describe("start: target sample rate (0 = as fast as the probe allows). Actual Fs is reported."),
      swo: z.array(z.string()).optional().describe("start (EXPERIMENTAL): map ITM stimulus ports to signal names, e.g. ['0:phase','1:isr_us']. Requires firmware that emits ITM on the SWO pin (NOT present in current CrossPad firmware — UNTESTED against real ITM). Omit for plain RAM polling. Fails soft: if SWV init fails, polling continues normally."),
      query: z.string().optional().describe("symbols: case-insensitive substring filter."),
      key: z.string().optional().describe("config_set: one of stm_elf_path|pyocd_python|probe_serial|trace_dir|ui_open|stm_programmer_cli. stm_programmer_cli = path to STM32_Programmer_CLI for crosspad_flash target=stm. ui_open ∈ vscode(default: reply with the link → user clicks → opens in the VS Code Simple Browser; system-browser fallback after 30s if unopened)|browser(open system browser immediately)|none(never auto-open)."),
      value: z.string().optional().describe("config_set: the value to persist."),
      window_from: z.number().optional().describe("read: start time (s) of the window."),
      window_to: z.number().optional().describe("read: end time (s) of the window."),
      max_points: z.number().int().min(1).max(5000).optional().describe("read: max points per signal (default 200)."),
      format: z.enum(["csv"]).optional().describe("save: export format (csv)."),
      writes: z.array(z.string()).optional().describe("write: list of 'target=value' specs. target = @0xADDR[:type] (u8|u16|u32|i8|i16|i32|f32, default u32) or a DWARF symbol; value = hex 0x.. or decimal (float for f32). e.g. ['@0x50000414:u16=0xFFFF','s_vbat_mv=4200']. Allowlist: SRAM/peripheral/PPB only — Code/flash region is blocked."),
      func: z.string().optional().describe("call: firmware function symbol to invoke (AAPCS)."),
      args: z.array(z.number().int()).max(4).optional().describe("call: up to 4 integer args → r0-r3."),
      confirm: z.boolean().optional().describe("call: must be true — acknowledges the core is halted for the call."),
      ret_type: z.enum(["u32","i32","u16","i16","u8","i8","f32"]).optional().describe("call: decode r0 as this type (default u32; raw r0 always returned)."),
      timeout: z.number().min(0.1).max(30).optional().describe("call: max seconds to wait for the function to return (default 2)."),
      confirm_token: z.string().optional().describe("write/call: token from a previous confirmation_required result. Re-issue the identical call with it to proceed. Each token is good for exactly one call."),
    },
    outputSchema: O_Trace,
    // Annotations describe the whole tool, and this one contains `write`
    // (arbitrary SRAM/peripheral registers on a live board) and `call` (halts
    // the core to invoke firmware). A client that gates on annotations has to
    // see that, even though most actions here only read.
    annotations: ANN_DESTRUCTIVE_OPEN,
  },
  async (rawTraceArgs: any, extra: ServerContext) => {
    const blocked = await gateTrace(rawTraceArgs as Record<string, unknown>, extra);
    if (blocked) return blocked;
    if (TRACE_BOARD_ACTIONS.has(String(rawTraceArgs.action))) {
      // The ST-Link session is outside the crosspad-hil daemon, so it asks the
      // bench lease itself: another session may be mid-test or mid-DFU.
      try {
        await benchGate(getHilDaemon(), `crosspad_trace ${rawTraceArgs.action}`, undefined, extra.mcpReq.signal);
      } catch (e) {
        if (!(e instanceof HilError)) throw e;
        return err(`${e.code}: ${e.message}${e.hint ? ` — ${e.hint}` : ""}`, { action: rawTraceArgs.action });
      }
    }
    const { action, signals, rate_hz, swo, query, key, value, window_from, window_to, max_points, format, writes, func, args, confirm, ret_type, timeout } =
      rawTraceArgs as { action: z.infer<typeof TraceAction> } & Record<string, any>;
    switch (action) {
      case "doctor": {
        const r = await runDoctor(realProbe());
        return ok({ action, ok: r.ok, issues: r.issues, device_state: r.probe ? "connected" : "no_probe" });
      }
      case "config_set": {
        const allowed = ["stm_elf_path", "pyocd_python", "probe_serial", "trace_dir", "ui_open", "stm_programmer_cli"];
        if (!key || !allowed.includes(key)) return err(`config_set requires key in ${allowed.join("|")}`);
        if (value === undefined) return err("config_set requires `value`.");
        setConfigValue(key as keyof UserConfig, value);
        return ok({ action, key, file_path: "~/.config/crosspad-mcp/config.json" });
      }
      case "symbols": {
        const r = await listSymbols(query, undefined, extra.mcpReq.signal);
        if (!r.success) return err(r.error ?? "symbol resolution failed", { action });
        return ok({ action, symbols: r.symbols });
      }
      case "start": {
        if (!signals || signals.length === 0) return err("start requires non-empty signals[].");
        if (getActiveSession()?.isRunning()) return err("A trace is already running — stop it first.");
        const doc = await runDoctor(realProbe());
        if (!doc.ok) {
          // §11.7: a vanished probe gets a distinct, actionable refusal.
          if (doc.issues.some((i) => i.id === "no_probe_detected")) {
            return err("No ST-Link detected on USB — replug the probe and retry (verify with `pyocd list` / `lsusb`).", { action, issues: doc.issues, device_state: "no_probe" });
          }
          return err("Doctor reported blocking issues — resolve them first.", { action, issues: doc.issues });
        }
        const sess = new TraceSession({ signals, rateHz: rate_hz ?? 0, swo });
        sess.start();
        setActiveSession(sess);
        // §12.1/§12.4: ensure the PERSISTENT dashboard server is up (idempotent —
        // reuses it across traces), auto-open the browser ONLY if no client is
        // already connected (covers an external browser AND a VS Code Simple
        // Browser tab opened on a previous trace), then bind this session so its
        // frames broadcast to the UI (also emits trace_start).
        const dashboard = getDashboard();
        let uiUrl: string | undefined;
        try {
          uiUrl = await dashboard.ensureStarted();
          dashboard.bind(sess);
          // §12.6 open behavior, by ui_open config (default "vscode"):
          //   vscode  → DON'T pop anything now. The agent always replies with the
          //             dashboard link; the user clicks it → it opens in the VS Code
          //             Simple Browser via their workbench.externalUriOpeners. If
          //             nobody opens it within the fallback window, fall back to the
          //             system browser so a first-timer is never left staring at nothing.
          //   browser → open the system browser immediately.
          //   none    → never auto-open (rely on an already-open persistent tab).
          if (uiUrl && !dashboard.hasClients()) {
            const mode = resolveConfigValue("ui_open", "CROSSPAD_TRACE_UI_OPEN", process.env.CROSSPAD_TRACE_UI_OPEN, "vscode");
            if (mode === "browser") {
              traceBrowserOpener(uiUrl);
            } else if (mode === "vscode") {
              const ms = Number(process.env.CROSSPAD_TRACE_OPEN_FALLBACK_MS) || 30000;
              const url = uiUrl;
              setTimeout(() => {
                // Only fall back if THIS trace is still the active one and nobody
                // ever opened the in-editor link.
                if (getActiveSession() === sess && sess.isRunning() && !getDashboard().hasClients()) {
                  traceBrowserOpener(url);
                }
              }, ms);
            }
          }
        } catch { /* UI optional — never block a trace on the dashboard */ }
        // §11.6: don't lie. Wait for the first real frame and report what the
        // daemon actually did (connect can fail fast → error/exit) instead of an
        // optimistic "running" that masks a dead connect.
        const first = await sess.waitForFirstFrame(3000);
        if (first?.type === "error") {
          // Connect failed — the daemon already exited. Clear the active session
          // and surface the daemon's error + stderr tail. Unbind the dashboard
          // (server stays up) so the next trace starts from a clean idle state.
          sess.stop();
          dashboard.unbind();
          setActiveSession(null);
          return err(`Trace connect failed: ${first.error}`, { action, device_state: "error: " + first.error, stderr_tail: sess.stderrTail(5) || undefined });
        }
        if (first && (first.type === "signals" || first.type === "sample")) {
          return ok({ action, device_state: "running", signals, file_path: sess.filePath ?? undefined, ui_url: uiUrl });
        }
        // No frame within the window. If the proc already died, it's a failure;
        // otherwise it's still connecting (honest) — caller can poll status.
        if (!sess.isRunning()) {
          dashboard.unbind();
          setActiveSession(null);
          return err(`Trace daemon exited before producing data (${sess.deviceState}).`, { action, device_state: sess.deviceState, stderr_tail: sess.stderrTail(5) || undefined });
        }
        return ok({ action, device_state: "connecting", signals, file_path: sess.filePath ?? undefined, ui_url: uiUrl });
      }
      case "stop": {
        const s = getActiveSession();
        if (!s) return err("No active trace.");
        const count = s.buffer.count();
        // §11.5/§12.1: initiate teardown, but defer unbinding the dashboard and
        // clearing the active session until the daemon has REALLY exited (the
        // stop→SIGTERM→SIGKILL escalation can take ~4.5s). Clearing early would
        // let a racing `start` spawn a second daemon onto the still-busy probe
        // and make `status` report idle mid-teardown. onStopped fires
        // synchronously if the process is already gone.
        const d = getDashboard();
        s.onStopped(() => {
          d.unbind();
          if (getActiveSession() === s) setActiveSession(null);
        });
        s.stop();
        return ok({ action, sample_count: count, file_path: s.filePath ?? undefined });
      }
      case "status": {
        const s = getActiveSession();
        if (!s) return ok({ action, device_state: "idle", sample_count: 0 });
        const n = s.buffer.count();
        const elapsed = (performance.now() - s.startedAt) / 1000;
        // §11.6: when the daemon is unhealthy, fold in the last stderr lines so
        // the caller sees *why* without re-running.
        const ds = s.deviceState;
        const unhealthy = ds.startsWith("error") || ds === "probe_lost" || ds === "exited" || ds.startsWith("spawn_failed");
        const tail = unhealthy ? (s.stderrTail(5) || undefined) : undefined;
        return ok({ action, device_state: ds, sample_count: n, actual_fs: elapsed > 0 ? n / elapsed : 0, signals: s.buffer.signalNames(), stderr_tail: tail });
      }
      case "read": {
        const s = getActiveSession();
        if (!s) return err("No active trace.");
        const mp = max_points ?? 200;
        const win = (window_from !== undefined || window_to !== undefined) ? { fromT: window_from, toT: window_to } : undefined;
        const series: Record<string, unknown> = {};
        const stats: Record<string, unknown> = {};
        for (const sig of s.buffer.signalNames()) {
          series[sig] = s.buffer.downsample(sig, mp, win);
          stats[sig] = s.buffer.stats(sig);
        }
        return ok({ action, series, stats, device_state: s.deviceState, sample_count: s.buffer.count() });
      }
      case "save": {
        const s = getActiveSession();
        if (!s) return err("No active trace.");
        // `format` is constrained to "csv" by the input schema — no runtime branch needed.
        const csvPath = (s.filePath ?? "/tmp/trace").replace(/\.cptrace$/, "") + ".csv";
        writeCsv(csvPath, s.buffer, s.buffer.signalNames());
        return ok({ action, file_path: csvPath });
      }
      case "device_state": {
        const r = await getDeviceState(extra.mcpReq.signal);
        if (!r.success) return err(r.error ?? "device_state read failed", { action });
        // Pack regs/decoded into `stats` (a schema field) so they survive
        // outputSchema validation — O_Trace has no top-level regs/decoded keys.
        return ok({
          action,
          device_state: r.accessible ? "accessible" : "inaccessible",
          stats: { regs: r.regs, decoded: r.decoded, accessible: r.accessible },
        });
      }
      case "ui": {
        // §12.1: the dashboard is persistent and independent of any trace — just
        // ensure the server is up and hand back the url. Works even when idle
        // (no active trace): the UI shows a "waiting for trace…" state and
        // /symbols falls back to the default ELF for autocomplete.
        const url = await getDashboard().ensureStarted();
        return ok({ action, ui_url: url });
      }
      case "add":
      case "remove": {
        const s = getActiveSession();
        if (!s || !s.isRunning()) return err("No active trace — start one first.", { action });
        if (!signals || signals.length === 0) return err(`${action} requires non-empty signals[].`, { action });
        // §4/§6: await the post-reconcile set (so the response reflects array
        // expansion and dropped `unresolved` specs, not the pre-reconcile guess).
        const reconciled = action === "add" ? await s.addSignals(signals) : await s.removeSignals(signals);
        return ok({ action, signals: reconciled });
      }
      case "write": {
        if (!writes || writes.length === 0) return err("write requires `writes` (['target=value', ...]).");
        try {
          const r = await traceWrite(writes);
          return ok({ action, ok: r.ok, results: r.results, error: r.error });
        } catch (e) {
          return err(`write failed: ${String(e)}`, { action });
        }
      }
      case "call": {
        if (!func) return err("call requires `func` (function symbol).");
        if (!confirm) return err("call requires confirm:true (the core is halted for the call).");
        if (args && args.length > 4) return err("call accepts at most 4 args (r0-r3).");
        try {
          const r = await traceCall(func, args ?? [], true, ret_type ?? "u32", timeout ?? 2);
          return ok({ action, ...r });
        } catch (e) {
          return err(`call failed: ${String(e)}`, { action });
        }
      }
    }
  }
);

// ═══════════════════════════════════════════════════════════════════════
// TEST
// ═══════════════════════════════════════════════════════════════════════

registerLegacy(
  "crosspad_test_run",
  {
    description: "[PC] Build and run the Catch2 test suite of crosspad-pc: configures cmake with BUILD_TESTING=ON, parses the output into passed/failed counts and errors, supports filter and list_only. Pass `labels` to run the GUI harness instead; those cases live in a second executable that only CTest knows how to launch.",
    inputSchema: {
      filter: z.string().default("")
        .describe("Catch2 test filter (e.g. '[core]', 'PadManager*'). Default '' (empty) runs ALL tests — there is no opt-out for 'no tests'. With `labels` it becomes a regex over CTest entry names instead."),
      list_only: z.boolean().default(false)
        .describe("If true, list discovered tests matching `filter` without running them. Default false."),
      labels: z.array(z.enum(["gui", "flaky"])).default([])
        .describe("CTest labels to run instead of the Catch2 binary. 'gui' = the simulator harness ([gui] cases), which excludes the flaky entries unless 'flaky' is listed too. Default [] = the crosspad_tests binary, as before."),
    },
    outputSchema: O_Test,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  async ({ filter, list_only, labels }, extra: ServerContext) => {
    const onLine = makeProgressLogger("test", extra);
    return jsonResponse((await crosspadTest(filter, list_only, onLine, extra.mcpReq.signal, labels)));
  }
);

// ═══════════════════════════════════════════════════════════════════════
// SIM — screenshot
// ═══════════════════════════════════════════════════════════════════════

registerLegacy(
  "crosspad_screenshot",
  {
    description: "[PC sim] Screenshot of the running PC simulator as a PNG: the whole window or the LCD panel, saved to disk or returned inline. The panel is 320x240 in the device window and with --lcd, larger with --fullscreen/--hires. By default it is saved under <crosspad-pc>/screenshots/ and the reply carries metadata and file_path; set `return_inline` to get the image block instead. The reply carries `lcd_origin` [x, y] and `scale`, where the panel sits in the image: a pixel (px, py) is LCD coordinate ((px - x) / scale, (py - y) / scale), what crosspad_input action=click takes by default (a region='lcd' capture has origin [0, 0]).",
    inputSchema: {
      filename: z.string().optional()
        .describe("Custom filename (saved under <crosspad-pc>/screenshots/). Default: screenshot_<timestamp>.png. Ignored when return_inline=true."),
      return_inline: z.boolean().default(false)
        .describe("false (default) = save to disk and return file_path. true = return the PNG as an image block you can see, with the metadata as compact JSON beside it; no file is written."),
      region: z.enum(["full", "lcd"]).default("full")
        .describe("'full' (default) = the whole window. 'lcd' = only the panel."),
      port: SimPort,
    },
    outputSchema: O_Screenshot,
    annotations: ANN_SIDE_EFFECT,
  },
  async ({ filename, return_inline, region, port }) => {
    const result = await crosspadScreenshot(!return_inline, filename, region, port);
    if (!result.success) return jsonResponse({ ...result });

    if (return_inline) {
      // Inline path — simulator returned base64 directly. Include
      // structuredContent so clients honoring outputSchema see metadata
      // alongside the image part.
      if (result.data_base64) {
        const meta = { success: true, width: result.width, height: result.height, format: result.format, region: result.region, lcd_origin: result.lcd_origin, scale: result.scale };
        return {
          content: [
            { type: "image" as const, data: result.data_base64, mimeType: "image/png" },
            { type: "text" as const, text: JSON.stringify(meta) },
          ],
          structuredContent: meta,
        };
      }
    }

    // File path — return metadata only, no base64 dump
    return jsonResponse({
      success: true,
      width: result.width,
      height: result.height,
      format: result.format,
      file_path: result.file_path,
      size: result.size,
      region: result.region,
      lcd_origin: result.lcd_origin,
      scale: result.scale,
    });
  }
);

// ═══════════════════════════════════════════════════════════════════════
// SIM — input events
// ═══════════════════════════════════════════════════════════════════════

registerLegacy(
  "crosspad_input",
  {
    description: "[PC sim] Send one input event to the running PC simulator: pads, encoder, power button, pointer or key. Actions: pad_press / pad_release, encoder_rotate / encoder_press / encoder_release, power_click / power_hold, click, drag, key. `action` picks the event; fields it does not use are ignored. x, y (click) and x1..y2 (drag) are in LCD space by default (the panel's pixels, as crosspad_ui action=tree and a region='lcd' screenshot of an unzoomed window give them); space='window' means pixels of a region='full' capture. A click's reply reports where it landed in both spaces (`window`, `lcd`, `in_lcd`) and `hit`, the LVGL object class and LCD-space rect the press is delivered to (null = nothing under the pointer), so a click on empty background is not mistaken for one on a widget. A drag's reply comes at once, before the drag finishes (it takes ms + rest_ms); swipes (the top bar, the drawer) are drags, read the result with crosspad_stats view=top_bar.",
    inputSchema: {
      action: z.enum([
        "pad_press", "pad_release",
        "encoder_rotate", "encoder_press", "encoder_release",
        "power_click", "power_hold",
        "click", "drag", "key",
      ]).describe("Which input event to dispatch. Required params — pad_press: pad (velocity?); pad_release: pad; encoder_rotate: delta; encoder_press: (hold_ms: hold that long, then release; without it the button stays down); encoder_release, power_click (back), power_hold (the drawer): (none); click: x,y; drag: x1,y1,x2,y2; key: keycode."),
      pad: PadIndex.optional().describe("Required for action=pad_press|pad_release. Pad index 0-15."),
      velocity: Velocity.optional().describe("Optional for action=pad_press (default 127). Ignored for other actions."),
      delta: z.number().int().optional().describe("Required for action=encoder_rotate. Positive=CW (the focus moves on), negative=CCW. Typical range -10..10."),
      x: z.number().int().min(0).optional().describe("Required for action=click. X coordinate (0 = left) in `space`."),
      y: z.number().int().min(0).optional().describe("Required for action=click. Y coordinate (0 = top) in `space`."),
      space: z.enum(["lcd", "window"]).default("lcd")
        .describe("For action=click: which space x,y are in. 'lcd' (default) = the panel, as in a region='lcd' screenshot. 'window' = the whole emulator window, as in a region='full' screenshot."),
      hold_ms: z.number().int().min(0).max(5000).optional()
        .describe("click: how long the button stays down (default 120; the simulator polls every ~30 ms, so 0 is usually not seen). encoder_press: hold the knob this long, then release (500+ is a long press)."),
      x1: z.number().int().min(0).optional().describe("Required for action=drag. Start X in `space`."),
      y1: z.number().int().min(0).optional().describe("Required for action=drag. Start Y in `space`."),
      x2: z.number().int().min(0).optional().describe("Required for action=drag. End X in `space`."),
      y2: z.number().int().min(0).optional().describe("Required for action=drag. End Y in `space`."),
      ms: z.number().int().min(0).max(10000).optional().describe("For action=drag: how long the pointer takes from start to end (simulator default applies when omitted)."),
      steps: z.number().int().min(1).max(200).optional().describe("For action=drag: how many intermediate moves."),
      rest_ms: z.number().int().min(0).max(10000).optional().describe("For action=drag: how long the pointer rests at the end before release. Longer than LVGL's momentum window, it lets go without a flick."),
      port: SimPort,
      keycode: z.number().int().optional().describe("Required for action=key. SDL keycode (e.g. 27=ESC, 32=SPACE, 13=RETURN)."),
    },
    outputSchema: O_Input,
    annotations: ANN_SIDE_EFFECT,
  },
  async ({ action, pad, velocity, delta, x, y, x1, y1, x2, y2, ms, steps, rest_ms, port, keycode, space, hold_ms }) => {
    // Per-action required-field validation. Cleaner than letting the sim reject
    // because the error here cites the missing field by name.
    const need = (field: string, val: unknown): string | null =>
      val === undefined ? `Field '${field}' is required for action='${action}'.` : null;
    let missing: string | null = null;
    switch (action) {
      case "pad_press":
        missing = need("pad", pad); break;
      case "pad_release":
        missing = need("pad", pad); break;
      case "encoder_rotate":
        missing = need("delta", delta); break;
      case "click":
        missing = need("x", x) ?? need("y", y); break;
      case "drag":
        missing = need("x1", x1) ?? need("y1", y1) ?? need("x2", x2) ?? need("y2", y2); break;
      case "key":
        missing = need("keycode", keycode); break;
    }
    if (missing) return err(missing);

    const params: Parameters<typeof crosspadInput>[0] =
      action === "pad_press"
        ? { action, pad: pad!, velocity: velocity ?? 127 }
        : action === "pad_release"
        ? { action, pad: pad! }
        : action === "encoder_rotate"
        ? { action, delta: delta! }
        : action === "click"
        ? { action, x: x!, y: y!, space, hold_ms }
        : action === "drag"
        ? { action, x1: x1!, y1: y1!, x2: x2!, y2: y2!, space, ms, steps, rest_ms }
        : action === "key"
        ? { action, keycode: keycode! }
        : action === "encoder_press"
        ? { action, hold_ms }
        : { action };
    return jsonResponse((await crosspadInput(params, port)));
  }
);

// ═══════════════════════════════════════════════════════════════════════
// SIM — runtime state
// ═══════════════════════════════════════════════════════════════════════

registerLegacy(
  "crosspad_stats",
  {
    description: "[PC sim] Read runtime state from the running PC simulator: pad state, capabilities, heap, apps and active pad logic (view='stats', default), or the top bar (view='top_bar'). view='top_bar' reports which of the transport/status bars is the page, the row's scroll, the drawer, where the encoder's focus is and the last screen-wide swipe; the read-back for crosspad_input action=drag.",
    inputSchema: {
      view: z.enum(["stats", "top_bar"]).default("stats")
        .describe("Which state to read."),
      port: SimPort,
    },
    outputSchema: O_Stats,
    annotations: ANN_READ_ONLY,
  },
  async ({ view, port }) => jsonResponse(view === "top_bar" ? await crosspadTopBar(port) : await crosspadStats(port))
);

// The categories come from CrosspadSettings itself rather than being typed out
// here — but through an mtime-invalidated cache, so the answer *changes while
// the process runs*: a checkout that is not there at startup turns the 4-group
// fallback into the 13 real ones the moment it appears. Freezing that list into
// an enum at registration made the published schema reject categories the
// handler happily accepts, and it rejected them at the protocol edge, where the
// handler's "Known: …" message is never reached. So the handler stays the one
// authority on what is valid, the schema accepts a string, and the description
// carries the live list — re-published (which is a tools/list_changed) the first
// time a call notices it has drifted.
function settingsCategoryParams(cats: string[]) {
  return {
    port: SimPort,
    category: z.string()
      .default("all")
      .describe(`Settings category, one per group CrosspadSettings declares — currently ${cats.join(", ")}. Use 'all' to fetch everything.`),
  };
}
let publishedSettingsCategories = settingsCategories();

const settingsGetTool = registerLegacy(
  "crosspad_settings_get",
  {
    description: "[PC sim] Read settings from the running PC simulator (all, or one category).",
    inputSchema: settingsCategoryParams(publishedSettingsCategories),
    outputSchema: O_SettingsGet,
    annotations: ANN_READ_ONLY,
  },
  async ({ category, port }) => {
    const live = settingsCategories();
    if (live.join(" ") !== publishedSettingsCategories.join(" ")) {
      publishedSettingsCategories = live;
      settingsGetTool.update({ paramsSchema: z.object(settingsCategoryParams(live)) });
    }
    return jsonResponse(await crosspadSettingsGet(category, port));
  }
);

registerLegacy(
  "crosspad_settings_set",
  {
    description: "[PC sim] Write one setting on the running PC simulator by key and return the key and the value it now holds. The key is a flat name or a dotted category.field; use crosspad_settings_get to discover valid keys. It fails when the simulator is not running.",
    inputSchema: {
      key: z.string().min(1)
        .describe("Setting key. Either a flat name ('lcd_brightness') or dotted category.field ('keypad.eco_mode', 'vibration.enable'). Use crosspad_settings_get to discover valid keys."),
      port: SimPort,
      value: z.union([z.number(), z.boolean()])
        .describe("The value, matching the field's type in the CrosspadSettings schema: a number, or true/false for a bool field (encoded as 1/0 on the wire for you)."),
    },
    outputSchema: O_SettingsSet,
    annotations: ANN_DESTRUCTIVE,
  },
  async ({ key, value, port }) => jsonResponse((await crosspadSettingsSet(key, value, port)))
);

// ═══════════════════════════════════════════════════════════════════════
// REPO — read-only
// ═══════════════════════════════════════════════════════════════════════

registerLegacy(
  "crosspad_repo_status",
  {
    description: "Git status across all detected CrossPad repos in one call, returning each repo's branch, HEAD, dirty files and submodule sync state. It covers crosspad-pc, platform-idf, ESP32-S3, crosspad-core, crosspad-gui and the app submodules. Which CrossPad repos exist, which are cloned and how the workspace is set up is crosspad_doctor's `repos` check.",
    inputSchema: {},
    outputSchema: O_RepoStatus,
    annotations: ANN_READ_ONLY,
  },
  async (_args: unknown, extra: ServerContext) => jsonResponse({ success: true, ...(await crosspadReposStatus({ signal: extra.mcpReq.signal })) })
);

registerLegacy(
  "crosspad_repo_diff",
  {
    description: "Show submodule drift in a parent repo (crosspad-pc or platform-idf): commits ahead/behind the pinned one, changed files, uncommitted work. Use to inspect dev-mode work before pinning.",
    inputSchema: {
      submodule: z.enum(["crosspad-core", "crosspad-gui", "both"]).default("both")
        .describe("Which submodule to inspect."),
      parent: z.enum(["crosspad-pc", "platform-idf"]).default("crosspad-pc")
        .describe("Parent repo containing the submodule. Defaults to crosspad-pc."),
    },
    outputSchema: O_RepoDiff,
    annotations: ANN_READ_ONLY,
  },
  async ({ submodule, parent }, extra: ServerContext) =>
    jsonResponse({ success: true, ...(await crosspadDiffCore(submodule, parent, { signal: extra.mcpReq.signal })) })
);

// ═══════════════════════════════════════════════════════════════════════
// REPO — mutations
// ═══════════════════════════════════════════════════════════════════════

registerLegacy(
  "crosspad_submodule_update",
  {
    description: "Update a submodule in a parent repo to the latest commit on a tracking branch (git fetch + checkout origin/<branch> + stage). Destructive: discards local commits in the submodule that are not on the remote branch.",
    inputSchema: {
      submodule: Submodule,
      repo: RepoAlias.describe("Parent repo containing the submodule (idf, pc, arduino, or full name)"),
      branch: GitRef.default("main").describe("Remote branch to track (e.g. main, develop)"),
    },
    outputSchema: O_SubmoduleUpdate,
    annotations: ANN_DESTRUCTIVE_OPEN,
  },
  async ({ submodule, repo, branch }, extra: ServerContext) =>
    jsonResponse(await crosspadSubmoduleUpdate(submodule, repo, branch, { signal: extra.mcpReq.signal }))
);

registerLegacy(
  "crosspad_commit",
  {
    description: "Commit staged changes in one CrossPad repo; repo aliases idf/pc/arduino/core/gui work. Refuses on merge conflicts, writes the message through a 0600 tempfile (quotes, newlines and backticks are safe) and never pushes. Stages files[] first if supplied.",
    inputSchema: {
      repo: RepoAlias,
      message: z.string().min(1).describe("Commit message. Newlines/quotes/backticks are safe — passed via 0600 tempfile, not shell-quoted."),
      files: z.array(z.string()).optional()
        .describe("If supplied: stage exactly these files (repo-relative paths) then commit. If omitted: commit whatever is currently staged in the repo (no auto-stage)."),
    },
    outputSchema: O_Commit,
    annotations: ANN_DESTRUCTIVE,
  },
  async ({ repo, message, files }, extra: ServerContext) =>
    jsonResponse(await crosspadCommit(repo, message, files, { signal: extra.mcpReq.signal }))
);

// ═══════════════════════════════════════════════════════════════════════
// CODE — search and analysis
// ═══════════════════════════════════════════════════════════════════════

registerLegacy(
  "crosspad_search_symbols",
  {
    description: "Search symbol DEFINITIONS (classes, functions, macros, enums, typedefs) across the CrossPad repos via git grep. Filters to definitions only (skips call sites and declarations), classifies the kind and aggregates all repos. Substring match: 'Foo' matches FooBar and MyFoo. Vendored and generated trees (lvgl, managed_components, thorvg, TFT_eSPI, STM Drivers/Middlewares/CMSIS, build, ...) are skipped; pass include_vendored=true to scan them.",
    inputSchema: {
      query: z.string().min(1).describe("Symbol name (substring match, case-insensitive on filter)"),
      kind: z.enum(["class", "function", "macro", "enum", "typedef", "all"]).default("all"),
      repos: z.array(z.string()).default(["all"])
        .describe("Repo names to scan, or ['all']. Names: crosspad-core, crosspad-gui, crosspad-pc, platform-idf, ESP32-S3, stm32-r20, crosspad-hil."),
      max_results: z.number().int().min(1).max(500).default(50),
      context_lines: z.number().int().min(0).max(10).default(0)
        .describe("Surrounding lines per match (like grep -C). 0 = no context."),
      include_vendored: z.boolean().default(false)
        .describe("Scan vendored/generated trees too (lvgl, managed_components, STM Drivers/Middlewares, build, …). Default false — these are almost always noise."),
    },
    outputSchema: O_SearchSymbols,
    annotations: ANN_READ_ONLY,
  },
  async ({ query, kind, repos, max_results, context_lines, include_vendored }, extra: ServerContext) =>
    jsonResponse({ success: true, ...(await crosspadSearchSymbols(query, kind, repos, max_results, context_lines, include_vendored, { signal: extra.mcpReq.signal })) })
);

registerLegacy(
  "crosspad_list_interfaces",
  {
    description: "List the crosspad-core interfaces (I*-prefixed classes in crosspad-core/include/crosspad/).",
    inputSchema: {},
    outputSchema: O_Architecture,
    annotations: ANN_READ_ONLY,
  },
  async (_args: unknown, extra: ServerContext) => jsonResponse({ success: true, ...(await crosspadInterfaces("list", { signal: extra.mcpReq.signal })) })
);

registerLegacy(
  "crosspad_interface_implementations",
  {
    description: "Find the classes implementing a crosspad-core interface across the CrossPad repos: className, file path, platform. Use crosspad_list_interfaces first if you do not know the exact name.",
    inputSchema: {
      interface_name: z.string().min(1)
        .regex(/^I[A-Z][A-Za-z0-9_]*$/, "Interface name must start with 'I' followed by an uppercase letter (e.g. 'IDisplay').")
        .describe("Interface name — MUST start with 'I' and use the exact crosspad-core casing (e.g. 'IDisplay', 'IPadLogicHandler', 'IKeyValueStore'). Not 'Display', not 'iDisplay'."),
    },
    outputSchema: O_Architecture,
    annotations: ANN_READ_ONLY,
  },
  async ({ interface_name }) =>
    jsonResponse({ success: true, ...(await crosspadInterfaces(`implementations ${interface_name}`)) })
);

registerLegacy(
  "crosspad_capabilities",
  {
    description: "List the platform capability flags (Capability enum) and which capabilities each platform sets.",
    inputSchema: {},
    outputSchema: O_Architecture,
    annotations: ANN_READ_ONLY,
  },
  async (_args: unknown, extra: ServerContext) => jsonResponse({ success: true, ...(await crosspadInterfaces("capabilities", { signal: extra.mcpReq.signal })) })
);

registerLegacy(
  "crosspad_list_apps_source",
  {
    description: "List the apps registered in source with the REGISTER_APP() macro, found by scanning the repos. Not the package registry: for that use crosspad_apps_list.",
    inputSchema: {
      platform: z.enum(["pc", "idf", "arduino", "all"]).default("all"),
    },
    outputSchema: O_AppsSource,
    annotations: ANN_READ_ONLY,
  },
  async ({ platform }, extra: ServerContext) =>
    jsonResponse({ success: true, apps: await crosspadApps(platform, { signal: extra.mcpReq.signal }) })
);

// ═══════════════════════════════════════════════════════════════════════
// APPS — package manager (crosspad-apps registry)
// ═══════════════════════════════════════════════════════════════════════

registerLegacy(
  "crosspad_apps_list",
  {
    description: "List apps from the crosspad-apps registry with their installation status across all detected platform repos. Reads JSON, no Python required. Not crosspad_list_apps_source, which scans REGISTER_APP() in source.",
    inputSchema: {
      show_all: z.boolean().default(false)
        .describe("Include apps incompatible with detected platforms."),
    },
    outputSchema: O_AppsList,
    annotations: ANN_READ_OPEN,
  },
  async ({ show_all }) =>
    jsonResponse(crosspadAppList(show_all))
);

registerLegacy(
  "crosspad_apps_install",
  {
    description: "Install an app from the crosspad-apps registry as a git submodule. Needs the gh CLI authenticated. Delegates to <repo>/{tools|scripts}/app_manager.py.",
    inputSchema: {
      platform: Platform,
      app_name: AppName.describe("App ID from registry (e.g. 'metronome')"),
      ref: GitRef.default("main").describe("Git ref (branch, tag, or commit SHA)"),
      force: z.boolean().default(false).describe("Install even if marked incompatible."),
    },
    outputSchema: O_AppAction,
    annotations: ANN_DESTRUCTIVE_OPEN,
  },
  async ({ platform, app_name, ref, force }, extra: ServerContext) => {
    const lines = streamLines(extra);
    return withLogTail(jsonResponse(await crosspadAppInstall(app_name, platform, ref, force, lines.onLine, extra.mcpReq.signal)), lines);
  }
);

registerLegacy(
  "crosspad_apps_remove",
  {
    description: "Remove an installed app submodule from a platform repo and return the app manager's output, with a reminder to fullclean before the next build. Delegates to app_manager.py.",
    inputSchema: {
      platform: Platform,
      app_name: AppName,
    },
    outputSchema: O_AppAction,
    annotations: ANN_DESTRUCTIVE,
  },
  async ({ platform, app_name }, extra: ServerContext) => {
    const lines = streamLines(extra);
    return withLogTail(jsonResponse(await crosspadAppRemove(app_name, platform, lines.onLine, extra.mcpReq.signal)), lines);
  }
);

registerLegacy(
  "crosspad_apps_update",
  {
    description: "Update one installed app, or all installed apps, on a platform and return the app manager's output. Supply exactly one of `app_name` (a single app) or `update_all=true` (every installed app); both or neither is an error.",
    inputSchema: {
      platform: Platform,
      app_name: AppName.optional().describe("App ID (e.g. 'metronome') to update one app. Mutually exclusive with update_all=true."),
      update_all: z.boolean().default(false).describe("If true, update all installed apps on `platform`. Mutually exclusive with app_name."),
    },
    outputSchema: O_AppAction,
    annotations: ANN_DESTRUCTIVE_OPEN,
  },
  async ({ platform, app_name, update_all }, extra: ServerContext) => {
    if (!app_name && !update_all) {
      return err("Specify `app_name` to update a single app, OR set `update_all=true` to update every installed app.");
    }
    if (app_name && update_all) {
      return err("`app_name` and `update_all=true` are mutually exclusive — pick one.");
    }
    const lines = streamLines(extra);
    return withLogTail(jsonResponse(await crosspadAppUpdate(platform, app_name, update_all, lines.onLine, extra.mcpReq.signal)), lines);
  }
);

registerLegacy(
  "crosspad_apps_sync",
  {
    description: "Sync a platform's apps.json manifest with the existing submodules (rebuilds the manifest from disk state).",
    inputSchema: { platform: Platform },
    outputSchema: O_AppAction,
    annotations: ANN_DESTRUCTIVE,
  },
  async ({ platform }, extra: ServerContext) => {
    const lines = streamLines(extra);
    return withLogTail(jsonResponse(await crosspadAppSync(platform, lines.onLine, extra.mcpReq.signal)), lines);
  }
);

// ═══════════════════════════════════════════════════════════════════════
// RESOURCES
// crosspad://workspace — agregat (repos, branches, dirty, sim status).
// Eksponowane jako resource (nie tool) → klient może załadować raz na
// początek sesji bez tool call, dając LLM tani sygnał kontekstowy.
// ═══════════════════════════════════════════════════════════════════════


server.registerResource(
  "crosspad-workspace",
  "crosspad://workspace",
  {
    description: "Detected CrossPad repos with branch, HEAD, dirty count, plus PC simulator running status. Cheap snapshot — load once per session for context.",
    mimeType: "application/json",
  },
  async () => {
    const repos = _getRepos();
    const repoSummary: Record<string, unknown> = {};
    // One repo's three git reads run together, and the repos themselves run
    // DEFAULT_CONCURRENCY at a time — none of it blocks the event loop.
    const { git: _git } = await import("./utils/git.js");
    const summaries = await _mapLimit(
      Object.entries(repos),
      _DEFAULT_CONCURRENCY,
      async ([name, root]) => {
        const [head, branch, dirty] = await Promise.all([
          _getHead(root, { timeoutMs: 5000 }),
          _git("git rev-parse --abbrev-ref HEAD", root, { timeoutMs: 5000 }),
          _git("git status --porcelain", root, { timeoutMs: 5000 }),
        ]);
        const dirtyCount = dirty.success
          ? dirty.stdout.split("\n").filter((l) => l.trim().length > 0).length
          : 0;
        return {
          name,
          value: {
            path: root,
            head: head ?? null,
            branch: branch.success ? branch.stdout.trim() : null,
            dirty_count: dirtyCount,
          },
        };
      },
    );
    for (const { name, value } of summaries) repoSummary[name] = value;
    const simRunning = await _isSimRunning();
    const payload = {
      detected_repos: Object.keys(repos),
      repos: repoSummary,
      pc_simulator: { running: simRunning },
      hint: "If a repo you expected isn't detected, set its path env var (CROSSPAD_PC_ROOT, CROSSPAD_IDF_ROOT, etc.) and restart the MCP server.",
    };
    return {
      contents: [
        {
          uri: "crosspad://workspace",
          mimeType: "application/json",
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  }
);

// ═══════════════════════════════════════════════════════════════════════
// crosspad://trace — live SWD trace session status. Cheap snapshot the LLM
// can read without a tool call to learn whether a trace is running, the
// device state, achieved Fs, signals, and the dashboard URL.
// ═══════════════════════════════════════════════════════════════════════

server.registerResource(
  "crosspad-trace",
  "crosspad://trace",
  {
    description: "Live SWD trace session status: active flag, device_state, sample_count, achieved Fs, traced signals, and the web UI URL. Returns {active:false} when idle.",
    mimeType: "application/json",
  },
  async () => {
    const s = getActiveSession();
    const payload = s
      ? {
          active: true,
          device_state: s.deviceState,
          sample_count: s.buffer.count(),
          actual_fs: (() => {
            const elapsed = (performance.now() - s.startedAt) / 1000;
            return elapsed > 0 ? s.buffer.count() / elapsed : 0;
          })(),
          signals: s.buffer.signalNames(),
          file_path: s.filePath ?? null,
          // §12.1: the dashboard URL is owned by the persistent singleton; it's a
          // stable loopback URL once any trace/ui action has started the server.
          ui_url: getDashboard().port ? buildUiUrl(getDashboard().port) : null,
        }
      : { active: false };
    return {
      contents: [
        {
          uri: "crosspad://trace",
          mimeType: "application/json",
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  }
);

// ═══════════════════════════════════════════════════════════════════════
// RESOURCES — apps registry & installed manifest per platform
// One static resource per file-per-detected-platform. LLM/clients can
// inspect raw JSON without spending a tool call. Resource set updates only
// at server start (registries don't appear/disappear mid-session).
// ═══════════════════════════════════════════════════════════════════════

(() => {
  const repos = _getRepos();
  // Map repo name -> platform label for stable URIs.
  const platformByRepo: Record<string, string> = {
    "platform-idf": "idf",
    "crosspad-pc": "pc",
    "ESP32-S3": "esp32-s3",
  };
  for (const [repoName, root] of Object.entries(repos)) {
    const platform = platformByRepo[repoName];
    if (!platform) continue;

    const registryPath = path.join(root, "app-registry.json");
    if (fs.existsSync(registryPath)) {
      const uri = `crosspad://apps/registry/${platform}`;
      server.registerResource(
        `crosspad-apps-registry-${platform}`,
        uri,
        {
          description: `Raw app-registry.json from ${repoName} — declared apps, versions, platforms, requires.`,
          mimeType: "application/json",
        },
        async () => ({
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: fs.readFileSync(registryPath, "utf-8"),
            },
          ],
        }),
      );
    }

    const manifestPath = path.join(root, "apps.json");
    if (fs.existsSync(manifestPath)) {
      const uri = `crosspad://apps/installed/${platform}`;
      server.registerResource(
        `crosspad-apps-installed-${platform}`,
        uri,
        {
          description: `Raw apps.json (installed manifest) from ${repoName} — what's currently installed, ref, install/update timestamps.`,
          mimeType: "application/json",
        },
        async () => ({
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: fs.readFileSync(manifestPath, "utf-8"),
            },
          ],
        }),
      );
    }
  }
})();

// ═══════════════════════════════════════════════════════════════════════
// RESOURCES — code navigation via URI templates (MCP-native)
// crosspad://symbols/{repo}/{symbol} — resolve a single symbol's definitions
// in a single repo without spending a tool call. Repo "all" searches every
// detected repo. listCallback is undefined (cannot enumerate every symbol);
// clients must construct concrete URIs.
// ═══════════════════════════════════════════════════════════════════════

server.registerResource(
  "crosspad-symbol",
  new ResourceTemplate("crosspad://symbols/{repo}/{symbol}", { list: undefined }),
  {
    description: "Resolve a single symbol by repo+name. URI: crosspad://symbols/<repo>/<symbol>. <repo> is one of: crosspad-core, crosspad-gui, crosspad-pc, platform-idf, ESP32-S3, stm32-r20, or 'all'. Returns JSON with matching definition(s) (class/function/macro/enum/typedef). For substring/wildcard search, use the crosspad_search_symbols tool.",
    mimeType: "application/json",
  },
  async (uri, variables) => {
    const repo = decodeURIComponent(String(Array.isArray(variables.repo) ? variables.repo[0] : variables.repo ?? "")).trim();
    const symbol = decodeURIComponent(String(Array.isArray(variables.symbol) ? variables.symbol[0] : variables.symbol ?? "")).trim();
    if (!repo || !symbol) {
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ error: "URI must be crosspad://symbols/<repo>/<symbol>" }, null, 2) }],
      };
    }
    const reposScope = repo === "all" ? ["all"] : [repo];
    const result = await crosspadSearchSymbols(symbol, "all", reposScope, 50, 0);
    return {
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(result, null, 2) }],
    };
  }
);

// ═══════════════════════════════════════════════════════════════════════
// v10 WIRING — policy, toolsets, registry
//
// Everything above registered eagerly at import time; this block decides what
// the client actually sees. `loadV10Registrars()` picks up the v10 tool modules
// that exist in this tree — one that has not been written yet is skipped rather
// than taking the server down with it.
// ═══════════════════════════════════════════════════════════════════════

const toolsetManager = new ToolsetManager(policy, shared.enabledToolsets);
registerAll(server, toolContext, toolsetManager, legacyTools, shared.modules);
const startupLine =
  `crosspad-mcp v${version}: policy=${policy.mode} toolsets=${toolsetManager.enabled().join(",")}` +
  (toolsetManager.hiddenTools().length ? ` hidden=${toolsetManager.hiddenTools().length}` : "");
return { server, startupLine };
}

// ═══════════════════════════════════════════════════════════════════════
// START — stdio (default) or HTTP (--http <port>)
// HTTP transport is opt-in via CLI flag for remote dev boxes / browsers.
// Stateless: every request is served by a fresh server instance (SDK v2's
// per-request handler), in either protocol era; no session id is ever issued.
//
// Everything below is spec §3.6/§4.3: loopback bind, a bearer token, and the
// transport's Host allowlist. This server hands out crosspad_flash,
// BOOTLOADER_REQUEST and crosspad_commit — on 0.0.0.0 with no token that is
// everyone on the same wifi holding the board's firmware and the git tree.
// ═══════════════════════════════════════════════════════════════════════

/** Never 0.0.0.0. There is no configuration knob for this on purpose. */
export const HTTP_BIND_HOST = "127.0.0.1";

/**
 * The bearer token for `--http`. Taken from CROSSPAD_MCP_TOKEN; generated and
 * printed on stderr when absent, because a server that silently ran without one
 * is exactly the state this is here to prevent.
 */
export function resolveHttpToken(env: NodeJS.ProcessEnv = process.env): { token: string; generated: boolean } {
  const fromEnv = (env.CROSSPAD_MCP_TOKEN ?? "").trim();
  if (fromEnv.length > 0) return { token: fromEnv, generated: false };
  return { token: randomBytes(24).toString("hex"), generated: true };
}

export function bearerMatches(header: string | string[] | undefined, token: string): boolean {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return false;
  const m = /^Bearer +(.+)$/i.exec(raw.trim());
  if (!m) return false;
  const given = Buffer.from(m[1], "utf8");
  const expected = Buffer.from(token, "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * `host`, `host:port`, `[::1]:port` or a URL -> lower-case hostname without the
 * port; "" for anything that cannot be a host name (it would never match).
 */
function bareHostname(value: string): string {
  let v = value.trim().toLowerCase();
  if (v.includes("://")) {
    try { v = new URL(v).host; } catch { return ""; }
  }
  const bracketed = /^(\[[0-9a-f:.]+\])(?::\d+)?$/.exec(v);
  if (bracketed) return bracketed[1];
  v = v.replace(/:\d+$/, "");
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(v) ? v : "";
}

/**
 * Host names accepted on /mcp, without a port (what hostHeaderValidation
 * compares): the loopback names plus `extra`, for a reverse proxy or tunnel
 * that forwards its public name in Host. An entry that is not a host name is
 * dropped with a warning on stderr.
 */
export function httpAllowedHosts(extra: string[]): string[] {
  const out = ["127.0.0.1", "localhost", "[::1]"];
  for (const e of extra) {
    if (e.trim() === "") continue;
    const h = bareHostname(e);
    if (!h) console.error(`crosspad-mcp: ignoring allowed host ${JSON.stringify(e)}: not a host name`);
    else if (!out.includes(h)) out.push(h);
  }
  return out;
}

/** Repeatable `--http-allowed-host <name>` / `=<name>` and comma-separated CROSSPAD_MCP_ALLOWED_HOSTS. A flag with no value throws. */
export function parseAllowedHosts(argv: string[], env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--http-allowed-host") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) throw new Error("--http-allowed-host needs a host name");
      out.push(next);
      i++;
    } else if (a.startsWith("--http-allowed-host=")) {
      const value = a.slice("--http-allowed-host=".length);
      if (value.trim() === "") throw new Error("--http-allowed-host needs a host name");
      out.push(value);
    }
  }
  out.push(...(env.CROSSPAD_MCP_ALLOWED_HOSTS ?? "").split(","));
  return out.map((h) => h.trim()).filter((h) => h.length > 0);
}

/**
 * The /mcp listener: path, then Host, then Origin, then the bearer token, and
 * only then the MCP handler -- which does no checking of its own. No CORS
 * headers anywhere: a browser page on another origin must not be able to reach
 * this, and silence is how that is said.
 *
 * `allowedHosts` are bare hostnames (see httpAllowedHosts). A page on another
 * origin can resolve a name to 127.0.0.1 and POST here; Host tells that apart
 * from a real call. MCP clients send no Origin; a browser always does, so a
 * present Origin must be one of the allowed names too (the SDK's validator
 * compares hostnames, scheme and port are not part of it).
 */
export async function startHttpServer(
  port: number,
  shared: SharedState,
  token: string,
  allowedHosts: string[],
): Promise<HttpServer> {
  const validateHost = hostHeaderValidation(allowedHosts);
  const validateOrigin = originValidation(allowedHosts);
  const handler = createMcpHandler((ctx) => buildServer(shared, ctx.era).server, {
    legacy: "stateless",
    onerror: (e) => console.error("crosspad-mcp: transport error:", e),
  });
  const mcp = toNodeHandler(handler);
  const httpServer = createHttpServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found -- MCP endpoint is at /mcp");
      return;
    }
    if (!validateHost(req, res)) return;
    if (!validateOrigin(req, res)) return;
    if (!bearerMatches(req.headers.authorization, token)) {
      res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="crosspad-mcp"' });
      res.end(JSON.stringify({
        error: "unauthorized",
        message: "Send 'Authorization: Bearer <CROSSPAD_MCP_TOKEN>'. The server prints the token on stderr when it generates one.",
      }));
      return;
    }
    mcp(req, res).catch((e) => {
      console.error("MCP HTTP request failed:", e);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Internal error");
      }
    });
  });
  httpServer.once("close", () => { void handler.close(); });
  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, HTTP_BIND_HOST, () => resolve(httpServer));
  });
}

function parseHttpPort(argv: string[]): number | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--http") {
      const next = argv[i + 1];
      if (!next) return 3000;
      const n = parseInt(next, 10);
      return Number.isFinite(n) && n > 0 && n < 65536 ? n : NaN as unknown as number;
    }
    if (a.startsWith("--http=")) {
      const n = parseInt(a.slice("--http=".length), 10);
      return Number.isFinite(n) && n > 0 && n < 65536 ? n : NaN as unknown as number;
    }
  }
  return null;
}

async function main() {
  // A clangd started for crosspad_symbol is background-indexing ~1950
  // translation units; it must not outlive the server that spawned it.
  installClangdShutdownHook();

  const shared = await loadShared(process.argv.slice(2), process.env);
  startUpdateCheck(process.env); // detached: never awaited, never throws
  const httpPort = parseHttpPort(process.argv.slice(2));
  if (httpPort !== null) {
    if (Number.isNaN(httpPort)) {
      console.error("Invalid --http port (must be 1..65535)");
      process.exit(1);
    }
    const argv = process.argv.slice(2);
    let extraHosts: string[];
    try {
      extraHosts = parseAllowedHosts(argv, process.env);
    } catch (e) {
      console.error(`crosspad-mcp: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    const allowed = httpAllowedHosts(extraHosts);
    const { token, generated } = resolveHttpToken();
    const probe = buildServer(shared, "modern"); // only for the startup line; requests build their own
    console.error(probe.startupLine);
    const httpServer = await startHttpServer(httpPort, shared, token, allowed);
    httpServer.once("close", () => void endSession(async () => {}));
    exitOnSignals(() => new Promise<void>((resolve) => { httpServer.close(() => resolve()); httpServer.closeAllConnections?.(); }));
    console.error(`crosspad-mcp HTTP transport listening on http://${HTTP_BIND_HOST}:${httpPort}/mcp (loopback only, bearer token required, stateless)`);
    if (allowed.length > 3) console.error(`crosspad-mcp: extra allowed Host names: ${allowed.slice(3).join(", ")}`);
    if (generated) {
      console.error(
        `crosspad-mcp: CROSSPAD_MCP_TOKEN was not set — generated one for this run.\n` +
        `  Authorization: Bearer ${token}`,
      );
    }
    return;
  }

  // serveStdio calls the factory lazily and more than once (a discarded discover probe, then the connection).
  let startupPrinted = false;
  const stdio = serveStdio((ctx) => {
    const built = buildServer(shared, ctx.era);
    if (!startupPrinted) {
      startupPrinted = true;
      console.error(built.startupLine);
    }
    return built.server;
  }, {
    legacy: "serve",
    onerror: (e) => console.error("crosspad-mcp: transport error:", e),
  });
  exitWhenStdinEnds(process.stdin, () => void endSession(() => stdio.close()));
  exitOnSignals(() => stdio.close());
}

/**
 * End the process when the client's end of the pipe closes.
 *
 * A stdio MCP server has exactly one client, and when that client goes there is
 * nobody left to answer — but nothing was making it exit, so a client that came
 * and went left a server running, and each of those holds a crosspad-hil daemon
 * open on the board. Sixteen of both were found alive from one evening of
 * testing.
 */
export function exitWhenStdinEnds(stream: NodeJS.ReadableStream, onEnd: () => void): () => void {
  let fired = false;
  const fire = () => {
    if (fired) return;
    fired = true;
    onEnd();
  };
  stream.on("end", fire);
  stream.on("close", fire);
  return () => {
    stream.off("end", fire);
    stream.off("close", fire);
  };
}

let ending = false;

/**
 * The session is over (pipe closed, signal, HTTP server closed): stop what this
 * process started and free the bench lease it holds, bounded to 5 s, then close
 * the transport and exit.
 */
async function endSession(close: () => Promise<void>): Promise<void> {
  if (ending) return;
  ending = true;
  try {
    await endSessionWork({ jobs, daemon: peekHilDaemon });
  } catch {
    // Best effort: nobody is left to report to, and it must not keep the process alive.
  }
  try {
    await close();
  } catch {
    // The pipe is already gone, so a failure here has nobody to be reported to.
  }
  // The clangd hook runs on exit; the daemon child dies with its stdin.
  process.exit(0);
}

function exitOnSignals(close: () => Promise<void>): void {
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      if (ending) process.exit(0); // a second signal means now
      void endSession(close);
    });
  }
}

// Run main() only when this module is the process entry point. Importing the
// module from a test must NOT spin up the stdio transport.
import { isEntryPoint } from "./entry.js";
const isEntry = isEntryPoint(process.argv[1], import.meta.url);

if (isEntry) {
  main().catch((err) => {
    console.error("MCP server failed:", err);
    process.exit(1);
  });
}
