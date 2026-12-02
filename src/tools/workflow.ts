// src/tools/workflow.ts — crosspad_workflow: server-executed recipes. One call runs
// a fixed sequence as a task (verify a firmware change end to end, make an app,
// install an app); each step passes only on a measured fact and the first failure
// stops it. The sequences live in src/workflow/recipes.ts; this file is the tool:
// the parameter contract, the call-time preflight, the one confirmation and the job.
import fs from "fs";
import path from "path";
import { z } from "zod";
import type { McpServer, RegisteredTool, ServerContext } from "@modelcontextprotocol/server";
import { HilError, type HilDaemon } from "../hil/daemon.js";
import { listHilDevices, pickDevice } from "../hil/select.js";
import type { Device } from "../hil/schemas.js";
import type { ToolContext } from "../tool-context.js";
import { decide } from "../policy/policy.js";
import { annotationsFor, tierOf } from "../policy/tiers.js";
import {
  CONFIRMATION_OUTPUT, requireConfirmation, confirmationWith, confirmationUnresolved, headline, withHeadline, clip, HEADLINE_MAX,
} from "../policy/confirm.js";
import { jsonResponse, toolError, ErrorSchema, type ToolResult } from "../tool-result.js";
import { CROSSPAD_IDF_ROOT } from "../config.js";
import { git } from "../utils/git.js";
import { resolveBoard } from "../utils/board.js";
import { crosspadIdfBuild } from "./idf-build.js";
import { espPreflight, flashRiskMarker, fileSha, getFlashProbe, runOtaFlash, type FlashPreflight } from "./flash.js";
import { benchGate } from "./bench.js";
import { runApps } from "./apps.js";
import { crosspadAppList } from "./app-manager.js";
import { runIdfStream } from "../utils/exec.js";
import {
  APP_NAME_MAX, DEFAULT_TIMING, appClassName, installAppPlan, newAppPlan, runInstallApp, runNewApp, runVerifyChange, verifyPlan,
  type AppEnv, type RecipeResult, type VerifyEnv,
} from "../workflow/recipes.js";

export const TOOL_NAME = "crosspad_workflow";

// ── the recipe table: what `recipe: "list"` answers and what validates `params` ──

interface ParamDoc { name: string; type: string; required: boolean; description: string }
interface RecipeDoc { recipe: string; summary: string; tier: string; params: ParamDoc[]; steps: Array<{ step: string; what: string }> }

const SCENARIO = z.string().regex(/^[a-z][a-z0-9_]*$/, "scenario names are lower_snake_case");
const APP_ID = z.string().max(40).regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "an app id is lowercase letters, digits and single dashes, starting with a letter");
const APP_NAME = z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/, "an app name from the registry is letters, digits, _ and -");
const GIT_REF = z.string().min(1).max(200).regex(/^[A-Za-z0-9._/-]+$/).refine((s) => !s.startsWith("-") && !s.includes(".."), "not a plain git ref");
const BOARD = z.enum(["v1", "v2"]);

const SCHEMAS = {
  verify_change: z.object({
    platform: z.literal("idf").optional(),
    board: BOARD.optional(),
    device: z.string().min(1).optional(),
    scenarios: z.array(SCENARIO).min(1).max(6).optional(),
  }),
  new_app: z.object({
    id: APP_ID,
    name: z.string().min(1).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/, "a display name is letters, digits, spaces and _ . -"),
    visibility: z.enum(["local", "private", "public"]).optional(),
    owner: z.string().regex(/^[A-Za-z0-9-]{1,39}$/).optional(),
    board: BOARD.optional(),
  }),
  install_app: z.object({ app_name: APP_NAME, ref: GIT_REF.optional(), board: BOARD.optional() }),
} as const;

type RecipeName = keyof typeof SCHEMAS;

const DOCS: RecipeDoc[] = [
  {
    recipe: "verify_change",
    summary: "Prove a firmware change on the board: claim the bench, build, OTA flash, wait out the trial boot and check the running image is the built one, run the scenarios, release the bench.",
    tier: "danger (one confirmation at call time; dry_run is read)",
    params: [
      { name: "platform", type: '"idf"', required: false, description: "Only idf (the ESP32-S3 firmware) is supported." },
      { name: "board", type: '"v1" | "v2"', required: false, description: "Board revision; default is the connected board's." },
      { name: "device", type: "string", required: false, description: "Device id (dev_xxxx); omit when one CrossPad is connected." },
      { name: "scenarios", type: "string[]", required: false, description: 'HIL scenarios to run after the flash, in order (default ["smoke"]).' },
    ],
    steps: verifyPlan(["<scenario>"]),
  },
  {
    recipe: "new_app",
    summary: "Create an app from the CrossPad template and build it into the firmware.",
    tier: "mutate-host",
    params: [
      { name: "id", type: "string", required: true, description: `Lowercase id with single dashes; its capitalised form is the registered name, at most ${APP_NAME_MAX} characters.` },
      { name: "name", type: "string", required: true, description: "Display name." },
      { name: "visibility", type: '"local" | "private" | "public"', required: false, description: "local (default): a directory only. private/public also create the GitHub repo and add it as a submodule." },
      { name: "owner", type: "string", required: false, description: "GitHub owner for private/public (default: the gh account)." },
      { name: "board", type: '"v1" | "v2"', required: false, description: "Board revision for the build." },
    ],
    steps: newAppPlan({ visibility: "local" }),
  },
  {
    recipe: "install_app",
    summary: "Install an app of the crosspad-apps registry into the firmware and build it.",
    tier: "mutate-host",
    params: [
      { name: "app_name", type: "string", required: true, description: "App id from the registry, e.g. pong." },
      { name: "ref", type: "string", required: false, description: "Git ref to check out (default main)." },
      { name: "board", type: '"v1" | "v2"', required: false, description: "Board revision for the build." },
    ],
    steps: installAppPlan,
  },
];

// ── output schema ──

const StepOut = z.object({ step: z.string(), ok: z.boolean(), evidence: z.string(), ms: z.number(), data: z.record(z.string(), z.unknown()).optional() });
const DocOut = z.object({
  recipe: z.string(), summary: z.string(), tier: z.string(),
  params: z.array(z.object({ name: z.string(), type: z.string(), required: z.boolean(), description: z.string() })),
  steps: z.array(z.object({ step: z.string(), what: z.string() })),
});

export const O_Workflow = {
  ...CONFIRMATION_OUTPUT,
  success: z.boolean(),
  recipe: z.string().optional(),
  recipes: z.array(DocOut).optional(),
  dry_run: z.boolean().optional(),
  plan: z.array(z.object({ step: z.string(), what: z.string() })).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  preflight: z.record(z.string(), z.unknown()).optional(),
  task: z.string().optional(),
  status: z.record(z.string(), z.unknown()).optional(),
  steps: z.array(StepOut).optional(),
  failed_step: z.string().optional(),
  firmware_left: z.string().optional(),
  unknown_params: z.array(z.string()).optional(),
  ts: z.number().optional(),
  error: ErrorSchema.optional(),
  details: z.record(z.string(), z.unknown()).optional(),
};

const InputShape = {
  recipe: z.enum(["list", "verify_change", "new_app", "install_app"])
    .describe("list: every recipe with its steps and parameters; verify_change: build, flash and test a firmware change on the board; new_app: create and build an app; install_app: install a registry app and build."),
  params: z.record(z.string(), z.unknown()).optional()
    .describe("The recipe's parameters (recipe=list shows each one's contract); a name it does not know is refused, never dropped."),
  dry_run: z.boolean().optional()
    .describe("Plan and preflight only: nothing is built, written, claimed or asked about."),
  wait_seconds: z.number().min(0).max(900).optional()
    .describe("0 (default) returns the task handle at once, poll it with crosspad_task. >0 waits that long and inlines the steps so far; a timeout is not an error."),
  confirm_token: z.string().optional()
    .describe("Token from a confirmation_required result; re-issue the identical call with it."),
};

// ── what the tool reaches the machine with, replaceable in tests ──

export interface WorkflowDeps {
  resolveBoard: typeof resolveBoard;
  listDevices(ctx: ToolContext, signal: AbortSignal): Promise<Device[]>;
  preflight(device: Device | null, buildDirAbs: string | null, deviceError?: HilError): Promise<FlashPreflight>;
  verifyEnv(ctx: ToolContext): VerifyEnv;
  appEnv(ctx: ToolContext): AppEnv;
  gitLabel(): Promise<string>;
  benchGate: typeof benchGate;
  imageSha(p: string): string | null;
}

async function realGitLabel(): Promise<string> {
  const b = await git("git rev-parse --abbrev-ref HEAD", CROSSPAD_IDF_ROOT);
  const h = await git("git rev-parse --short HEAD", CROSSPAD_IDF_ROOT);
  return `${b.success ? b.stdout.trim() : "?"} @ ${h.success ? h.stdout.trim() : "?"}`;
}

function realVerifyEnv(ctx: ToolContext): VerifyEnv {
  const daemon = ctx.daemon() as HilDaemon;
  return {
    daemon,
    holder: `crosspad-mcp-workflow-${process.pid}`,
    build: (board, onLine, signal) => crosspadIdfBuild("build", onLine, signal, board),
    absBuildDir: (rel) => path.join(CROSSPAD_IDF_ROOT, rel),
    exists: async (p) => { try { await fs.promises.access(p); return true; } catch { return false; } },
    elfSha: fileSha,
    getDevice: async (id, signal) => { try { return pickDevice(await listHilDevices(daemon, signal), id); } catch { return null; } },
    preflight: (device, buildDir) => espPreflight(getFlashProbe(), device, { transport: "ota", build_dir: buildDir }),
    flashOta: (firmware, deviceId, signal, progress) => runOtaFlash(daemon, firmware, deviceId, undefined, signal, progress),
    gitLabel: realGitLabel,
    sleep: (ms, signal) => new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
    }),
    now: Date.now,
    timing: DEFAULT_TIMING,
  };
}

function registeredNameIn(dir: string): string | null {
  const re = /REGISTER_APP(?:_PL|_\w+)?\s*\(\s*([A-Za-z0-9_]+)/;
  const walk = (d: string): string | null => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== ".git") { const r = walk(full); if (r) return r; } continue; }
      if (!/\.(cpp|cc|c|hpp|h)$/.test(e.name)) continue;
      const m = re.exec(fs.readFileSync(full, "utf-8"));
      if (m) return m[1];
    }
    return null;
  };
  return walk(dir);
}

function realAppEnv(): AppEnv {
  const appDir = (id: string) => path.join(CROSSPAD_IDF_ROOT, "components", `crosspad-${id}`);
  return {
    runIdf: async (cmd, onLine, signal) => {
      const r = await runIdfStream(cmd, CROSSPAD_IDF_ROOT, onLine, 300_000, signal);
      return { success: r.success, tail: (r.stdout + "\n" + r.stderr).split("\n").filter((l) => l.trim()).slice(-10) };
    },
    build: (mode, board, onLine, signal) => crosspadIdfBuild(mode, onLine, signal, board),
    appDirExists: (id) => fs.existsSync(appDir(id)),
    registeredName: (id) => registeredNameIn(appDir(id)),
    isInstalled: (app) => crosspadAppList(true).apps.some((a) => a.id === app && a.installed_in.some((i) => i.platform === "idf")),
    install: async (app, ref, onLine, signal) => {
      const r = await runApps({ action: "install", platform: "idf", app_name: app, ...(ref ? { ref } : {}) }, undefined, onLine, signal);
      const err = r.error as { message?: string } | undefined;
      return { success: r.success === true, error: err?.message, output: (r.result as { output?: string } | undefined)?.output };
    },
    now: Date.now,
  };
}

const defaultDeps: WorkflowDeps = {
  resolveBoard,
  listDevices: (ctx, signal) => listHilDevices(ctx.daemon(), signal),
  preflight: (device, buildDir, deviceError) =>
    espPreflight(getFlashProbe(), device, { transport: "ota", ...(buildDir ? { build_dir: buildDir } : {}) }, deviceError),
  verifyEnv: realVerifyEnv,
  appEnv: realAppEnv,
  gitLabel: realGitLabel,
  benchGate,
  imageSha: fileSha,
};
let deps: WorkflowDeps = defaultDeps;
/** @internal vitest only */
export function setWorkflowDepsForTest(d: Partial<WorkflowDeps> | null): void { deps = d ? { ...deps, ...d } : defaultDeps; }

// ── verify_change: the call-time preflight and the confirmation text ──

export interface VerifyPlan {
  device: Device;
  buildDir: string;
  boardRev: string | null;
  pf: FlashPreflight;
  scenarios: string[];
}

/** Blockers the build clears itself; the others (no device, revision mismatch, port role) stand. */
const CLEARED_BY_BUILD = new Set(["NO_BUILD_DIR", "NO_FIRMWARE"]);

export async function verifyPreflight(ctx: ToolContext, p: z.infer<typeof SCHEMAS.verify_change>, signal: AbortSignal): Promise<{ plan?: VerifyPlan; pf: FlashPreflight; error?: HilError }> {
  let device: Device | null = null;
  let deviceError: HilError | undefined;
  try { device = pickDevice(await deps.listDevices(ctx, signal), p.device); }
  catch (e) { deviceError = e instanceof HilError ? e : new HilError("NO_DEVICE", e instanceof Error ? e.message : String(e)); }
  let buildDir: string | null = null;
  let rev: string | null = null;
  try {
    const d = await deps.resolveBoard(p.board, device?.id);
    rev = d.rev;
    buildDir = d.build_dir ? path.join(CROSSPAD_IDF_ROOT, d.build_dir) : null;
  } catch { /* espPreflight reports NO_BOARD */ }
  const raw = await deps.preflight(device, buildDir, deviceError);
  // The build runs first: a missing or older image is what the recipe is about to fix.
  const blockers = raw.blockers.filter((b) => !CLEARED_BY_BUILD.has(b.code));
  const pf: FlashPreflight = {
    ...raw, blockers, stale: false,
    warnings: raw.warnings.filter((w) => !w.startsWith("The firmware is older than")),
    ok: blockers.length === 0,
  };
  if (!pf.ok || !device || !buildDir) return { pf };
  return { pf, plan: { device, buildDir, boardRev: rev, pf, scenarios: p.scenarios ?? ["smoke"] } };
}

/** The confirmation: a headline within 100 characters (risk marker, object, target), then one fact a line. */
export function summarizeVerify(plan: VerifyPlan, git: string): string {
  const { pf } = plan;
  const target = clip(plan.device.id, 24);
  const head = headline(flashRiskMarker(pf) + "Build, flash and verify ", path.basename(plan.buildDir), ` on ${target} over OTA?`);
  const count = pf.warnings.length;
  const warnLine = count === 0 ? "Warnings: none" : `Warnings (${count}): ${clip(pf.warnings[0], Math.max(8, HEADLINE_MAX - 14))}`;
  return withHeadline(head, [
    `Version: set by the build (the image in the build dir now: ${pf.firmware_version ?? "none"})`,
    warnLine,
    `Repo: platform-idf ${git}`,
    `Build dir: ${plan.buildDir}`,
    `Board: ${plan.device.id}${pf.port ? ` (${pf.port}, role ${pf.port_role})` : ""}${plan.boardRev ? `, revision ${plan.boardRev}` : ""}`,
    "Transport: OTA",
    `Scenarios: ${plan.scenarios.join(", ")}`,
    ...pf.warnings.map((w) => `Warning: ${w}`),
    "This builds the tree as it is now, overwrites the running firmware, runs the scenarios on the board and releases the bench lease it claims.",
  ].join("\n"));
}

// ── the tool ──

function refuse(code: string, message: string, hint?: string, extra: Record<string, unknown> = {}): ToolResult {
  return jsonResponse({ success: false, ...extra, error: { code, message, ...(hint ? { hint } : {}) } });
}

function stepsOf(result: unknown): Record<string, unknown> {
  const r = result as RecipeResult | undefined;
  if (!r || typeof r !== "object" || !Array.isArray(r.steps)) return {};
  return { recipe: r.recipe, steps: r.steps, ...(r.failed_step ? { failed_step: r.failed_step } : {}), ...(r.firmware_left ? { firmware_left: r.firmware_left } : {}) };
}

/** The confirmation of a new_app that creates a GitHub repository: headline names the action, owner and visibility. */
export function summarizeNewAppRepo(id: string, name: string, visibility: "private" | "public" | "local", owner?: string): string {
  const who = owner ?? "<the gh account>";
  const slug = `${who}/crosspad-${id}`;
  const vis = visibility.toUpperCase();
  return withHeadline(
    headline(`Create ${vis} GitHub repo `, slug, ` and app ${id}?`),
    [
      `Visibility: ${vis}${visibility === "public" ? " (anyone can read it)" : ""}`,
      `Repo: https://github.com/${slug}`,
      `App path: components/crosspad-${id} in ${CROSSPAD_IDF_ROOT} (added as a submodule)`,
      `Pushes: the CrossPad app template rendered as "${name}", one commit, to the new repository's default branch`,
      `Then: fullclean and build of the firmware with the app (idf.py app-new --${visibility}, run through gh)`,
    ].join("\n"),
  );
}

export function registerWorkflowTool(server: McpServer, ctx: ToolContext): RegisteredTool {
  return server.registerTool(
    TOOL_NAME,
    {
      title: "Run a CrossPad workflow recipe",
      description: "[ESP HW] Run a whole procedure as one task, each step passing only on a measured fact and the first failure stopping it. recipe=verify_change: claim the bench, build the firmware, OTA flash it, wait out the trial boot until the running slot is confirmed and APP_SHA equals the built ELF, run the HIL scenarios (default smoke), release the bench whatever happened. It flashes, so it asks once before it starts (dry_run=true lists the steps and the preflight, read-only). recipe=new_app {id, name, visibility?}: idf.py app-new, check the registered name is at most 31 characters, fullclean + build. recipe=install_app {app_name, ref?}: install a registry app, check apps.json, fullclean + build. recipe=list shows every recipe with its steps and parameters. A parameter a recipe does not know is refused. It returns a task handle (poll with crosspad_task; the result carries steps [{step, ok, evidence, ms}], failed_step and, for verify_change, firmware_left). Tier: danger for a verify_change run and for a new_app that creates a GitHub repo (visibility private or public: it asks once), mutate-host for the other app runs, read for list and dry_run; annotations are advertised at the worst case.",
      inputSchema: InputShape,
      outputSchema: O_Workflow,
      annotations: annotationsFor(tierOf(TOOL_NAME, { recipe: "verify_change" })),
    },
    async (rawArgs, extra): Promise<ToolResult> => {
      const args = rawArgs as { recipe: "list" | RecipeName; params?: Record<string, unknown>; dry_run?: boolean; wait_seconds?: number; confirm_token?: string };
      const argsRec = args as unknown as Record<string, unknown>;
      const signal = extra.mcpReq.signal;
      try {
        if (args.recipe === "list") return jsonResponse({ success: true, recipe: "list", recipes: DOCS, ts: Date.now() });
        if (decide(ctx.policy, TOOL_NAME, argsRec) === "hidden") return refuse("HIDDEN", `${TOOL_NAME} with these arguments is hidden by policy`);

        // ── the parameter contract: unknown names are reported, never dropped ──
        const schema = SCHEMAS[args.recipe];
        const given = args.params ?? {};
        const unknown = Object.keys(given).filter((k) => !(k in schema.shape));
        if (unknown.length > 0) {
          return refuse("UNKNOWN_PARAMS", `${args.recipe} does not take: ${unknown.join(", ")}. Nothing was run.`,
            `it takes: ${Object.keys(schema.shape).join(", ")} (recipe=list has each one's contract)`, { recipe: args.recipe, unknown_params: unknown });
        }
        const parsed = schema.safeParse(given);
        if (!parsed.success) {
          return refuse("INVALID_PARAMS", parsed.error.issues.map((i) => `${i.path.join(".") || "(params)"}: ${i.message}`).join("; "),
            "recipe=list has each parameter's contract", { recipe: args.recipe });
        }
        const params = parsed.data as Record<string, unknown>;

        if (args.recipe === "verify_change") return await verifyChange(ctx, server, extra, args, params as z.infer<typeof SCHEMAS.verify_change>);
        if (args.recipe === "new_app") {
          const p = params as z.infer<typeof SCHEMAS.new_app>;
          const cls = appClassName(p.id);
          if (cls.length > APP_NAME_MAX) {
            return refuse("APP_NAME_TOO_LONG", `id ${p.id} registers as ${cls} (${cls.length} characters); APP_START reads 31, so the app could never be started by name.`, "use a shorter id", { recipe: "new_app" });
          }
          if (fs.existsSync(path.join(CROSSPAD_IDF_ROOT, "components", `crosspad-${p.id}`))) {
            return refuse("APP_EXISTS", `components/crosspad-${p.id} already exists.`, "pick another id", { recipe: "new_app" });
          }
          const visibility = p.visibility ?? "local";
          if (args.dry_run) return jsonResponse({ success: true, recipe: "new_app", dry_run: true, plan: newAppPlan({ visibility }), params: { ...params, visibility }, ts: Date.now() });
          if (visibility !== "local") {
            // The repository is the server's own outward act: one question, as for a flash, before anything is created.
            const confirmArgs: Record<string, unknown> = { ...(args as Record<string, unknown>) };
            delete confirmArgs.wait_seconds;
            const c = await requireConfirmation(server, extra, TOOL_NAME, confirmArgs, summarizeNewAppRepo(p.id, p.name, visibility, p.owner), `new_app#${p.id}#${visibility}#${p.owner ?? ""}`);
            if (c.status === "input_required") return c.result as ToolResult;
            if (c.status === "token") return confirmationWith(c.result) as ToolResult;
            if (c.status === "declined") return refuse("CANCELLED_BY_USER", `${TOOL_NAME} was declined by the user.`, "Do not retry automatically; ask before issuing this call again.");
            if (c.status !== "approved") return confirmationUnresolved(TOOL_NAME) as ToolResult;
          }
          return startJob(ctx, args, "new_app", (sig, progress) => runNewApp({ ...p, visibility }, deps.appEnv(ctx), sig, progress));
        }
        const p = params as z.infer<typeof SCHEMAS.install_app>;
        if (args.dry_run) return jsonResponse({ success: true, recipe: "install_app", dry_run: true, plan: installAppPlan, params, ts: Date.now() });
        return startJob(ctx, args, "install_app", (sig, progress) => runInstallApp(p, deps.appEnv(ctx), sig, progress));
      } catch (e) {
        return toolError(e);
      }
    },
  );
}

async function verifyChange(
  ctx: ToolContext, server: McpServer, extra: ServerContext,
  args: { dry_run?: boolean; wait_seconds?: number; recipe: string; params?: Record<string, unknown> },
  p: z.infer<typeof SCHEMAS.verify_change>,
): Promise<ToolResult> {
  const signal = extra.mcpReq.signal;
  const scenarios = p.scenarios ?? ["smoke"];
  const { pf, plan } = await verifyPreflight(ctx, p, signal);
  if (args.dry_run) {
    return jsonResponse({ success: true, recipe: "verify_change", dry_run: true, plan: verifyPlan(scenarios), params: { ...p, scenarios }, preflight: pf as unknown as Record<string, unknown>, ts: Date.now() });
  }
  if (!plan) {
    return refuse("PREFLIGHT_BLOCKED", pf.blockers.map((b) => `${b.code}: ${b.message}`).join(" "), "Fix the cause (recipe verify_change dry_run=true shows the preflight), then call again.", { recipe: "verify_change", preflight: pf as unknown as Record<string, unknown> });
  }
  // Before the question: a bench another session holds must not ask the person first.
  try { await deps.benchGate(ctx.daemon(), "crosspad_workflow verify_change", plan.device.id, signal); }
  catch (e) { if (!(e instanceof HilError)) throw e; return jsonResponse({ success: false, preflight: pf, error: e.toJSON() }); }

  const confirmArgs: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  delete confirmArgs.wait_seconds;
  const gitLabel = await deps.gitLabel().catch(() => "unknown commit");
  const c = await requireConfirmation(server, extra, TOOL_NAME, confirmArgs, summarizeVerify(plan, gitLabel), `${plan.device.id}#verify_change#${plan.buildDir}`);
  if (c.status === "input_required") return c.result as ToolResult;
  if (c.status === "token") return confirmationWith(c.result, { preflight: pf as unknown as Record<string, unknown> }) as ToolResult;
  if (c.status === "declined") return refuse("CANCELLED_BY_USER", `${TOOL_NAME} was declined by the user.`, "Do not retry automatically; ask before issuing this call again.");
  if (c.status !== "approved") return confirmationUnresolved(TOOL_NAME) as ToolResult;

  return startJob(ctx, args, "verify_change", (sig, progress) =>
    runVerifyChange({ device: plan.device.id, board: p.board, scenarios }, deps.verifyEnv(ctx), sig, progress), { preflight: pf as unknown as Record<string, unknown> });
}

async function startJob(
  ctx: ToolContext,
  args: { wait_seconds?: number },
  recipe: string,
  run: (signal: AbortSignal, progress: (p: number, t: number | undefined, m: string) => void) => Promise<RecipeResult>,
  extraOut: Record<string, unknown> = {},
): Promise<ToolResult> {
  const task = ctx.jobs.create(`workflow:${recipe}`, run);
  ctx.handles.register(task, { kind: "task" });
  if ((args.wait_seconds ?? 0) > 0) {
    const status = await ctx.jobs.wait(task, (args.wait_seconds ?? 0) * 1000);
    const done = (status.result as RecipeResult | undefined)?.ok;
    return jsonResponse({ success: status.status !== "failed" && done !== false, recipe, task, status, ...stepsOf(status.result), ...extraOut, ts: Date.now() });
  }
  return jsonResponse({
    success: true, recipe, task, ...extraOut,
    hint: `Running in the background. Poll it with crosspad_task action='wait' task='${task}'; the result carries steps [{step, ok, evidence, ms}] and failed_step.`,
    ts: Date.now(),
  });
}
