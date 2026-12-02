// src/workflow/recipes.ts — the recipes of crosspad_workflow: a fixed sequence of
// steps, each passing only on a measured fact, stopping at the first one that does
// not. Pure of the MCP layer: everything that touches the machine arrives through
// an environment object, so the sequences are tested without a board.
import path from "path";
import { HilError } from "../hil/daemon.js";
import type { Device } from "../hil/schemas.js";
import type { DaemonRequester } from "../hil/select.js";
import { pumpDaemonTask, type ProgressFn } from "../tasks.js";
import type { FlashPreflight } from "../tools/flash.js";
import type { HolderSlot } from "../tools/bench.js";
import type { IdfBuildResult } from "../tools/idf-build.js";
import type { OnLine } from "../utils/exec.js";

export interface StepRecord {
  step: string;
  ok: boolean;
  evidence: string;
  ms: number;
  data?: Record<string, unknown>;
}

export interface RecipeResult {
  recipe: string;
  ok: boolean;
  steps: StepRecord[];
  failed_step?: string;
  /** verify_change: what the board runs now, as written into the bench lease. */
  firmware_left?: string;
  next: string[];
}

interface StepOutcome { ok: boolean; evidence: string; data?: Record<string, unknown> }

const errText = (e: unknown): string => {
  if (e instanceof HilError) return `${e.code}: ${e.message}${e.hint ? ` (${e.hint})` : ""}`;
  return e instanceof Error ? e.message : String(e);
};

/** Runs steps in order, records each with its evidence and timing, and reports progress. */
export class StepRunner {
  readonly steps: StepRecord[] = [];
  constructor(
    private readonly total: number,
    private readonly progress: ProgressFn,
    private readonly now: () => number,
  ) {}

  /** An OnLine that shows the build's output as the current step's progress message. */
  lines(label: string, then: OnLine): OnLine {
    return (stream, line) => {
      this.progress(this.steps.length, this.total, `step ${this.steps.length + 1}/${this.total} ${label}: ${line.slice(0, 160)}`);
      then(stream, line);
    };
  }

  get failed(): StepRecord | undefined { return this.steps.find((s) => !s.ok); }

  async step(name: string, fn: () => Promise<StepOutcome>): Promise<boolean> {
    const t0 = this.now();
    this.progress(this.steps.length, this.total, `step ${this.steps.length + 1}/${this.total} ${name}: running`);
    let out: StepOutcome;
    try { out = await fn(); } catch (e) { out = { ok: false, evidence: errText(e) }; }
    const rec: StepRecord = { step: name, ok: out.ok, evidence: out.evidence, ms: this.now() - t0, ...(out.data ? { data: out.data } : {}) };
    this.steps.push(rec);
    this.progress(this.steps.length, this.total, `step ${this.steps.length}/${this.total} ${name}: ${out.ok ? "ok" : "FAILED"} — ${out.evidence}`.slice(0, 300));
    return out.ok;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// verify_change
// ═══════════════════════════════════════════════════════════════════════

export interface VerifyParams {
  device: string;
  board?: "v1" | "v2";
  scenarios: string[];
}

export interface VerifyEnv {
  daemon: DaemonRequester & HolderSlot;
  holder: string;
  build(board: "v1" | "v2" | undefined, onLine: OnLine, signal: AbortSignal): Promise<IdfBuildResult>;
  absBuildDir(rel: string): string;
  exists(p: string): Promise<boolean>;
  elfSha(p: string): string | null;
  getDevice(id: string, signal: AbortSignal): Promise<Device | null>;
  preflight(device: Device | null, buildDirAbs: string): Promise<FlashPreflight>;
  flashOta(firmware: string, deviceId: string, signal: AbortSignal, progress: ProgressFn): Promise<unknown>;
  gitLabel(): Promise<string>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
  timing: { settleMs: number; pollMs: number; confirmAfterMs: number; deadlineMs: number };
}

export const DEFAULT_TIMING = { settleMs: 8_000, pollMs: 2_000, confirmAfterMs: 25_000, deadlineMs: 120_000 };

/** The recipe's step names, in order (scenarios expand to scenario:<name>). */
export function verifyPlan(scenarios: string[]): Array<{ step: string; what: string }> {
  return [
    { step: "claim", what: "claim the bench lease (passes when granted)" },
    { step: "build", what: "idf.py build for the board's revision, as crosspad_build does (passes on exit 0 and an image with a readable ELF)" },
    { step: "flash", what: "the preflight of crosspad_flash against the fresh build, then OTA over USB CDC (passes when no blocker stands and the upload ends)" },
    { step: "trial", what: "wait out the trial boot: the running slot is confirmed and APP_SHA equals the sha256 of the built CrossPad.elf" },
    ...scenarios.map((s) => ({ step: `scenario:${s}`, what: `HIL scenario ${s} through the daemon (passes on exit 0; exit 2 is reported as a setup problem)` })),
    { step: "release", what: "give the bench back, recording what runs on the board (always, also after a failure)" },
  ];
}

type Slots = { slots: Array<{ slot: string; running: boolean; state: string }> };

export async function runVerifyChange(
  p: VerifyParams,
  env: VerifyEnv,
  signal: AbortSignal,
  progress: ProgressFn,
  onLine: OnLine = () => {},
): Promise<RecipeResult> {
  const total = verifyPlan(p.scenarios).length;
  const run = new StepRunner(total, progress, () => env.now());
  const prior = env.daemon.benchHolder ?? null;
  let claimed = false;
  let buildDir = "";
  let buildRel = "";
  let elf: string | null = null;
  let flashAttempted = false;
  let verified = false;
  let appSha = "";

  const cdc = <T,>(verb: string, args: Record<string, unknown> = {}): Promise<T> =>
    env.daemon.request<T>("cdc.verb", { device: p.device, verb, args }, { signal, timeoutMs: 25_000 });

  try {
    // 1. the lease
    if (!(await run.step("claim", async () => {
      if (prior) return { ok: true, evidence: `this session already holds the bench as ${prior}; it is kept, not released` };
      const r = await env.daemon.request<{ granted?: boolean; message?: string }>(
        "bench.claim",
        { holder: env.holder, purpose: `crosspad_workflow verify_change on ${p.device}: build, OTA flash, ${p.scenarios.join(", ")}`, ttl_s: 3600, device: p.device },
        { signal },
      );
      if (r.granted) {
        env.daemon.benchHolder = env.holder;
        claimed = true;
        return { ok: true, evidence: `bench lease granted to ${env.holder}` };
      }
      await env.daemon.request("bench.release", { holder: env.holder, firmware_left: "unchanged (queued, never held)", device: p.device }).catch(() => {});
      return { ok: false, evidence: `BENCH_BUSY: ${r.message ?? "another session holds the bench"}` };
    }))) return finishVerify();

    // 2. the build
    if (!(await run.step("build", async () => {
      const r = await env.build(p.board, run.lines("build", onLine), signal);
      if (!r.success || !r.build_dir) {
        return { ok: false, evidence: `build failed${r.errors.length ? `: ${r.errors.slice(0, 3).join(" | ")}` : ""}`, data: { errors: r.errors.slice(0, 10), tail: r.tail.slice(-10) } };
      }
      buildRel = r.build_dir;
      buildDir = env.absBuildDir(r.build_dir);
      elf = env.elfSha(path.join(buildDir, "CrossPad.elf"));
      const bin = path.join(buildDir, "CrossPad.bin");
      if (!(await env.exists(bin))) return { ok: false, evidence: `exit 0 but no image at ${bin}` };
      if (!elf) return { ok: false, evidence: `exit 0 but ${path.join(buildDir, "CrossPad.elf")} is unreadable, so APP_SHA could not be checked` };
      return { ok: true, evidence: `${r.build_dir} built in ${r.duration_seconds.toFixed(1)} s (${r.warnings.length} warnings); CrossPad.elf sha256 ${elf.slice(0, 12)}`, data: { build_dir: r.build_dir, elf_sha256: elf } };
    }))) return finishVerify();

    // 3. the flash
    if (!(await run.step("flash", async () => {
      const device = await env.getDevice(p.device, signal);
      const pf = await env.preflight(device, buildDir);
      if (!pf.ok) return { ok: false, evidence: `PREFLIGHT_BLOCKED: ${pf.blockers.map((b) => `${b.code}: ${b.message}`).join(" ")}`, data: { blockers: pf.blockers.map((b) => b.code) } };
      flashAttempted = true;
      await env.flashOta(path.join(buildDir, "CrossPad.bin"), p.device, signal, progress);
      return { ok: true, evidence: `OTA of ${pf.firmware_version ?? "CrossPad.bin"} to ${p.device} done, preflight clean (${pf.warnings.length} warnings)` };
    }))) return finishVerify();

    // 4. the trial boot: the trap a real session hit was running smoke inside the window
    if (!(await run.step("trial", async () => {
      await env.sleep(env.timing.settleMs, signal);
      const t0 = env.now();
      let firstTrial: number | null = null;
      let state: string | null = null;
      let slotName = "?";
      let how = "the board's own timer";
      let noSlots = false;
      let last = "";
      while (env.now() - t0 < env.timing.deadlineMs) {
        try {
          const s = await cdc<Slots>("fw_slots");
          const running = s.slots.find((x) => x.running);
          state = running?.state ?? null;
          slotName = running?.slot ?? "?";
          if (state === "confirmed") break;
          if (state === "trial") {
            firstTrial ??= env.now();
            if (env.now() - firstTrial >= env.timing.confirmAfterMs) {
              await cdc("fw_confirm");
              how = "FW_CONFIRM after the timer did not";
              firstTrial = env.now();
            }
          } else if (state !== null) break;
        } catch (e) {
          if (e instanceof HilError && e.code === "NOT_SUPPORTED") { noSlots = true; break; }
          last = errText(e);
        }
        await env.sleep(env.timing.pollMs, signal);
      }
      const waited = ((env.now() - t0) / 1000).toFixed(0);
      if (!noSlots && state !== "confirmed") {
        return { ok: false, evidence: `the running slot is ${state ?? "unreadable"} after ${waited} s${last ? ` (last error ${last})` : ""}: a reset now would roll the image back` };
      }
      let sha = "";
      for (let i = 0; i < 2 && !sha; i++) {
        try { sha = (await cdc<{ sha256: string }>("app_sha")).sha256; } catch (e) { last = errText(e); await env.sleep(env.timing.pollMs, signal); }
      }
      if (!sha) return { ok: false, evidence: `APP_SHA gave no answer (${last || "no reply"}): cannot prove which build runs` };
      appSha = sha;
      if (sha !== elf) return { ok: false, evidence: `APP_SHA ${sha.slice(0, 12)} differs from CrossPad.elf ${String(elf).slice(0, 12)}: the board runs another build (a rollback inside the trial window looks like this)`, data: { app_sha: sha, elf_sha256: elf } };
      verified = true;
      return { ok: true, evidence: `${noSlots ? "no FW_SLOTS on this image, APP_SHA only" : `slot ${slotName} confirmed (${how}, ${waited} s)`}; APP_SHA ${sha.slice(0, 12)} = CrossPad.elf`, data: { app_sha: sha } };
    }))) return finishVerify();

    // 5. the scenarios
    for (const name of p.scenarios) {
      const good = await run.step(`scenario:${name}`, async () => {
        const note = await prepareKit();
        const started = await env.daemon.request<{ task: string }>("scenario.run", { name, params: {}, device: p.device }, { signal, timeoutMs: 30_000 });
        const rep = (await pumpDaemonTask(env.daemon, started.task, signal, progress)) as { passed?: boolean; summary?: string; exit_code?: number } | null;
        const code = typeof rep?.exit_code === "number" ? rep.exit_code : rep?.passed ? 0 : 1;
        const summary = String(rep?.summary ?? "").slice(0, 300);
        if (code === 0) return { ok: true, evidence: `exit 0: ${summary}${note}`, data: { exit_code: 0 } };
        if (code === 2) return { ok: false, evidence: `exit 2, a setup problem (bench, cable, board state), the firmware was not judged: ${summary}`, data: { exit_code: 2 } };
        return { ok: false, evidence: `exit ${code}, the firmware failed the scenario: ${summary}`, data: { exit_code: code } };
      });
      if (!good) break;
    }
  } catch (e) {
    run.steps.push({ step: "recipe", ok: false, evidence: errText(e), ms: 0 });
  }
  return finishVerify();

  /** A scenario that resets the board leaves no kit loaded; the next one fails as a setup problem unless one is. */
  async function prepareKit(): Promise<string> {
    try {
      const k = await cdc<{ current: number }>("kit_status");
      if (k.current >= 0) return "";
      await cdc("kit_load", { kit_id: 0, wait_s: 15 });
      return " (kit 0 loaded first: none was)";
    } catch { return ""; }
  }

  async function finishVerify(): Promise<RecipeResult> {
    const failed = run.failed;
    let left: string;
    const git = await env.gitLabel().catch(() => "unknown commit");
    if (!flashAttempted) left = `unchanged (the recipe stopped at ${failed?.step ?? "the start"} before the flash)`;
    else if (verified) left = `ESP: platform-idf ${git}, ${buildRel} CrossPad.elf, APP_SHA ${appSha.slice(0, 12)} confirmed; STM unchanged`;
    else left = `ESP: image of ${buildRel || "the build"} (platform-idf ${git}) sent over OTA but not verified (${failed?.step ?? "?"}); check APP_SHA`;
    // The release runs whatever happened: a lease left held blocks every other session.
    await run.step("release", async () => {
      if (!claimed) return { ok: true, evidence: prior ? `the bench stays with ${prior} (claimed before the recipe)` : "nothing was claimed" };
      try {
        await env.daemon.request("bench.release", { holder: env.holder, firmware_left: left, device: p.device });
        return { ok: true, evidence: `bench released; firmware_left: ${left}` };
      } catch (e) {
        return { ok: false, evidence: `the lease was not released (${errText(e)}); it expires on its own ttl` };
      } finally {
        env.daemon.benchHolder = prior;
      }
    });
    const bad = run.failed;
    return {
      recipe: "verify_change",
      ok: bad === undefined,
      steps: run.steps,
      ...(bad ? { failed_step: bad.step } : {}),
      firmware_left: left,
      next: bad === undefined
        ? ["Verified on the board and the bench is free: the change is safe to commit."]
        : bad.step.startsWith("scenario:") && /exit 1/.test(bad.evidence)
          ? ["The firmware failed a scenario: read the step's evidence, fix, and call crosspad_workflow verify_change again."]
          : ["Fix what the failed step names, then call crosspad_workflow verify_change again (nothing is left claimed)."],
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════
// new_app
// ═══════════════════════════════════════════════════════════════════════

/** `app-new` names the registered class by capitalising the id's dash-separated parts. */
export function appClassName(id: string): string {
  return id.split("-").filter(Boolean).map((s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()).join("");
}

export const APP_NAME_MAX = 31;

export interface AppEnv {
  /** Runs a shell line (idf.py ...) in the platform-idf checkout. */
  runIdf(cmd: string, onLine: OnLine, signal: AbortSignal): Promise<{ success: boolean; tail: string[] }>;
  build(mode: "fullclean", board: "v1" | "v2" | undefined, onLine: OnLine, signal: AbortSignal): Promise<IdfBuildResult>;
  appDirExists(id: string): boolean;
  /** The first REGISTER_APP / REGISTER_APP_PL name found under the app's directory. */
  registeredName(id: string): string | null;
  isInstalled(app: string): boolean;
  install(app: string, ref: string | undefined, onLine: OnLine, signal: AbortSignal): Promise<{ success: boolean; error?: string; output?: string }>;
  now(): number;
}

export interface NewAppParams { id: string; name: string; visibility: "local" | "private" | "public"; owner?: string; board?: "v1" | "v2" }

export function newAppPlan(p: Pick<NewAppParams, "visibility">): Array<{ step: string; what: string }> {
  return [
    { step: "scaffold", what: `idf.py app-new from the CrossPad template (${p.visibility === "local" ? "a plain directory, no GitHub repo" : `also creates a ${p.visibility} GitHub repo and installs it back as a submodule`}); passes when components/crosspad-<id> exists` },
    { step: "name", what: `the REGISTER_APP name is at most ${APP_NAME_MAX} characters (APP_START reads %31s)` },
    { step: "build", what: "idf.py fullclean + build for the board's revision (a new app directory is only found by a fresh configure); passes on exit 0" },
  ];
}

export async function runNewApp(p: NewAppParams, env: AppEnv, signal: AbortSignal, progress: ProgressFn, onLine: OnLine = () => {}): Promise<RecipeResult> {
  const plan = newAppPlan(p);
  const run = new StepRunner(plan.length, progress, () => env.now());
  const flags = p.visibility === "private" ? " --private" : p.visibility === "public" ? " --public" : "";
  const owner = p.owner ? ` --owner ${p.owner}` : "";
  const ok =
    (await run.step("scaffold", async () => {
      const r = await env.runIdf(`idf.py app-new --app ${p.id} --name "${p.name}"${flags}${owner}`, onLine, signal);
      if (!r.success) return { ok: false, evidence: `idf.py app-new failed: ${r.tail.slice(-3).join(" | ")}` };
      if (!env.appDirExists(p.id)) return { ok: false, evidence: `app-new exited 0 but components/crosspad-${p.id} does not exist` };
      return { ok: true, evidence: `components/crosspad-${p.id} created (${p.visibility})` };
    })) &&
    (await run.step("name", async () => {
      const n = env.registeredName(p.id);
      if (!n) return { ok: false, evidence: `no REGISTER_APP found under components/crosspad-${p.id}` };
      if (n.length > APP_NAME_MAX) return { ok: false, evidence: `the registered name ${n} has ${n.length} characters, over ${APP_NAME_MAX}: APP_START can never start it; use a shorter id` };
      return { ok: true, evidence: `registered as ${n} (${n.length} characters)` };
    })) &&
    (await run.step("build", async () => {
      const r = await env.build("fullclean", p.board, run.lines("build", onLine), signal);
      return r.success
        ? { ok: true, evidence: `${r.build_dir} fullclean + build in ${r.duration_seconds.toFixed(0)} s`, data: { build_dir: r.build_dir ?? "" } }
        : { ok: false, evidence: `build failed: ${r.errors.slice(0, 3).join(" | ") || "no error line parsed"}`, data: { errors: r.errors.slice(0, 10) } };
    }));
  const failed = run.failed;
  return {
    recipe: "new_app",
    ok,
    steps: run.steps,
    ...(failed ? { failed_step: failed.step } : {}),
    next: ok
      ? ["The app is in the build: flash it (crosspad_flash target=esp transport=ota), then crosspad_ui action=start_app name=<its registered name>; the icon needs fs_transfer.py assets."]
      : ["Fix what the failed step names and call the recipe again with the same id (remove components/crosspad-<id> first if it was created)."],
  };
}

// ═══════════════════════════════════════════════════════════════════════
// install_app
// ═══════════════════════════════════════════════════════════════════════

export interface InstallAppParams { app_name: string; ref?: string; board?: "v1" | "v2" }

export const installAppPlan: Array<{ step: string; what: string }> = [
  { step: "install", what: "crosspad_apps install for platform idf (refuses over local work); passes when the app manager succeeds" },
  { step: "manifest", what: "apps.json lists the app as installed on idf" },
  { step: "build", what: "idf.py fullclean + build for the board's revision; passes on exit 0" },
];

export async function runInstallApp(p: InstallAppParams, env: AppEnv, signal: AbortSignal, progress: ProgressFn, onLine: OnLine = () => {}): Promise<RecipeResult> {
  const run = new StepRunner(installAppPlan.length, progress, () => env.now());
  const ok =
    (await run.step("install", async () => {
      const r = await env.install(p.app_name, p.ref, onLine, signal);
      return r.success ? { ok: true, evidence: `${p.app_name} installed${p.ref ? ` at ${p.ref}` : ""}` } : { ok: false, evidence: `install failed: ${(r.error ?? r.output ?? "").slice(0, 300)}` };
    })) &&
    (await run.step("manifest", async () =>
      env.isInstalled(p.app_name)
        ? { ok: true, evidence: `apps.json lists ${p.app_name} on idf` }
        : { ok: false, evidence: `apps.json does not list ${p.app_name} as installed on idf` })) &&
    (await run.step("build", async () => {
      const r = await env.build("fullclean", p.board, run.lines("build", onLine), signal);
      return r.success
        ? { ok: true, evidence: `${r.build_dir} fullclean + build in ${r.duration_seconds.toFixed(0)} s`, data: { build_dir: r.build_dir ?? "" } }
        : { ok: false, evidence: `build failed: ${r.errors.slice(0, 3).join(" | ") || "no error line parsed"}`, data: { errors: r.errors.slice(0, 10) } };
    }));
  const failed = run.failed;
  return {
    recipe: "install_app",
    ok,
    steps: run.steps,
    ...(failed ? { failed_step: failed.step } : {}),
    next: ok ? ["Installed and built: flash it (crosspad_flash target=esp transport=ota)."] : ["Fix what the failed step names and call the recipe again."],
  };
}
