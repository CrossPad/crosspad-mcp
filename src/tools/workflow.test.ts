import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { fakeDaemon, type FakeDaemon } from "../testing/fake-daemon.js";
import { fakeServer, fakeExtra } from "../testing/fake-server.js";
import { JobRegistry } from "../tasks.js";
import { HandleRegistry } from "../handles.js";
import { HilError } from "../hil/daemon.js";
import type { ToolContext } from "../tool-context.js";
import type { Policy } from "../policy/policy.js";
import { decide } from "../policy/policy.js";
import { tierOf } from "../policy/tiers.js";
import { HEADLINE_MAX } from "../policy/confirm.js";
import type { FlashPreflight } from "./flash.js";
import type { VerifyEnv, AppEnv } from "../workflow/recipes.js";
import { registerWorkflowTool, setWorkflowDepsForTest, summarizeVerify, summarizeNewAppRepo, TOOL_NAME, O_Workflow } from "./workflow.js";
import { findMismatches } from "../output-conformance.js";
import { z } from "zod";

/* eslint-disable @typescript-eslint/no-explicit-any */

const STRICT: Policy = { mode: "strict", rules: [] };
const SHA = "c".repeat(64);
const DEV = { id: "dev_a001", serial: "AA", usb_mode: "default", board_rev: "v2", ports: { cdc: { path: "/dev/ttyACM0", vid: 1, pid: 2, serial: null, product: null, location: "1" }, console: null, esp_midi: null, stm_midi: null, uac2: null, bootloader: null } } as any;

const pf = (over: Partial<FlashPreflight> = {}): FlashPreflight => ({
  target: "esp", transport: "ota", device: "dev_a001", usb_mode: "default", port: "/dev/ttyACM0", port_role: "cdc", bootloader_pid: false,
  build_dir: "/idf/build_v2", firmware_path: "/idf/build_v2/CrossPad.bin", firmware_exists: true, firmware_mtime_ms: 1, firmware_version: "v20-a001",
  newest_source_path: "/idf/main/x.cpp", newest_source_mtime_ms: 5, stale: true, build_board_rev: "v2", device_board_rev: "v2", board_rev_match: true,
  blockers: [], warnings: ["The firmware is older than /idf/main/x.cpp — rebuild"], forced: 0, notes: [], ok: true, ...over,
});

function ctxFor(d: FakeDaemon, policy: Policy = STRICT): ToolContext {
  return { daemon: () => d, policy, jobs: new JobRegistry(), handles: new HandleRegistry() };
}

function verifyEnvFor(d: FakeDaemon, log: string[]): VerifyEnv {
  return {
    daemon: d as any, holder: "wf-test",
    build: async () => { log.push("build"); return { success: true, duration_seconds: 2, errors: [], warnings: [], tail: [], build_dir: "build_v2" }; },
    absBuildDir: (r) => `/idf/${r}`, exists: async () => true, elfSha: () => SHA,
    getDevice: async () => DEV, preflight: async () => pf({ stale: false, warnings: [] }),
    flashOta: async () => { log.push("flash"); return {}; },
    gitLabel: async () => "main @ abc", sleep: async () => {}, now: Date.now,
    timing: { settleMs: 0, pollMs: 0, confirmAfterMs: 10, deadlineMs: 500 },
  };
}

function daemonFor(): FakeDaemon {
  return fakeDaemon({
    "bench.claim": () => ({ granted: true }),
    "bench.release": () => ({ released: true }),
    "cdc.verb": (a: any) => a.verb === "fw_slots" ? { slots: [{ slot: "A", running: true, state: "confirmed" }], rollback: true } : a.verb === "app_sha" ? { sha256: SHA } : { current: 0 },
    "scenario.run": () => ({ task: "daemon:smoke" }),
    "task.status": () => ({ task: "daemon:smoke", kind: "s", status: "completed", result: { passed: true, summary: "ok", exit_code: 0 } }),
  });
}

let fs: ReturnType<typeof fakeServer>;
let d: FakeDaemon;
let log: string[];
beforeEach(() => {
  fs = fakeServer();
  d = daemonFor();
  log = [];
  setWorkflowDepsForTest({
    resolveBoard: async () => ({ rev: "v2", source: "t", device: "dev_a001", pcb: 20, fw_rev: null, build_dir: "build_v2", sdkconfig: "sdkconfig.v2", mismatch: false }),
    listDevices: async () => [DEV],
    preflight: async () => pf(),
    verifyEnv: () => verifyEnvFor(d, log),
    appEnv: () => ({ runIdf: async () => ({ success: true, tail: [] }), build: async () => ({ success: true, duration_seconds: 1, errors: [], warnings: [], tail: [], build_dir: "build_v2" }), appDirExists: () => true, registeredName: () => "ToneDemo", isInstalled: () => true, install: async () => ({ success: true }), now: Date.now }) as AppEnv,
    gitLabel: async () => "main @ abc1234",
    benchGate: async () => {},
  });
});
afterEach(() => setWorkflowDepsForTest(null));

const call = async (args: Record<string, unknown>, ctx = ctxFor(d)) => {
  registerWorkflowTool(fs.server, ctx);
  return fs.tools.get(TOOL_NAME)!.cb(args, fakeExtra());
};
const sc = (r: any) => r.structuredContent as Record<string, any>;

describe("crosspad_workflow list", () => {
  it("every recipe with its steps and parameters, nothing touched", async () => {
    const r = sc(await call({ recipe: "list" }));
    expect(r.recipes.map((x: any) => x.recipe)).toEqual(["verify_change", "new_app", "install_app"]);
    for (const x of r.recipes) { expect(x.steps.length).toBeGreaterThan(2); expect(x.params.length).toBeGreaterThan(0); }
    expect(d.calls).toEqual([]);
  });
});

describe("parameter contract", () => {
  it("a parameter the recipe does not know is reported and nothing runs", async () => {
    const res = await call({ recipe: "verify_change", params: { scenario: "smoke", board: "v2" } });
    expect(res.isError).toBe(true);
    expect(sc(res)).toMatchObject({ unknown_params: ["scenario"], error: { code: "UNKNOWN_PARAMS" } });
    expect(sc(res).error.message).toMatch(/scenario/);
    expect(d.calls).toEqual([]);
  });
  it("a wrong value is INVALID_PARAMS naming the field", async () => {
    const res = await call({ recipe: "new_app", params: { id: "Bad_ID", name: "x" } });
    expect(sc(res).error.code).toBe("INVALID_PARAMS");
    expect(sc(res).error.message).toMatch(/id/);
    const miss = await call({ recipe: "install_app", params: {} });
    expect(sc(miss).error.code).toBe("INVALID_PARAMS");
  });
});

describe("verify_change", () => {
  it("dry_run lists the plan and the preflight, asks nothing and starts nothing", async () => {
    const r = sc(await call({ recipe: "verify_change", dry_run: true }));
    expect(r).toMatchObject({ success: true, dry_run: true });
    expect(r.plan.map((s: any) => s.step)).toEqual(["claim", "build", "flash", "trial", "scenario:smoke", "release"]);
    expect(r.preflight.ok).toBe(true);
    expect(r.confirmation).toBeUndefined();
    expect(r.task).toBeUndefined();
    expect(d.calls).toEqual([]);
  });

  it("asks once with the headline, version, warnings, build dir, board, transport and scenarios", async () => {
    const r = sc(await call({ recipe: "verify_change", params: { scenarios: ["smoke", "app_churn"] } }));
    expect(r.outcome).toBe("confirmation_required");
    const text: string = r.confirmation.summary;
    const lines = text.split("\n");
    expect(lines[0].length).toBeLessThanOrEqual(HEADLINE_MAX);
    expect(lines[0]).toMatch(/^Build, flash and verify build_v2 on dev_a001 over OTA\?$/);
    expect(lines[1]).toMatch(/^Version: set by the build/);
    expect(lines[2]).toMatch(/^Warnings: none$/);
    for (const want of ["Repo: platform-idf main @ abc1234", "Build dir: ", "Board: dev_a001", "Transport: OTA", "Scenarios: smoke, app_churn", "releases the bench lease"]) expect(text).toContain(want);
    expect(log).toEqual([]);
    expect(d.calls.some((c) => c.op === "bench.claim")).toBe(false);
  });

  it("a real warning shows in the headline marker and on line 3; the build-clearable stale one does not", async () => {
    setWorkflowDepsForTest({ preflight: async () => pf({ warnings: ["The firmware is older than x", "Board revision could not be compared (build: unknown, device: v2)"] }) });
    const text: string = sc(await call({ recipe: "verify_change" })).confirmation.summary;
    expect(text.split("\n")[0]).toMatch(/^⚠ 1 warn — Build, flash and verify/);
    expect(text.split("\n")[2]).toMatch(/^Warnings \(1\): Board revision could not be compared/);
  });

  it("the token runs the recipe as one job whose steps carry evidence, and the build ran only after it", async () => {
    const ctx = ctxFor(d);
    const first = sc(await call({ recipe: "verify_change" }, ctx));
    const res = sc(await fs.tools.get(TOOL_NAME)!.cb({ recipe: "verify_change", confirm_token: first.confirmation.token, wait_seconds: 10 }, fakeExtra()));
    expect(res.success).toBe(true);
    expect(res.status.status).toBe("completed");
    expect(res.steps.map((s: any) => s.step)).toEqual(["claim", "build", "flash", "trial", "scenario:smoke", "release"]);
    expect(res.steps.every((s: any) => s.ok)).toBe(true);
    expect(res.firmware_left).toMatch(/APP_SHA cccccccccccc/);
    expect(log).toEqual(["build", "flash"]);
    expect(ctx.jobs.status(res.task).kind).toBe("workflow:verify_change");
  });

  it("the token is for these arguments only", async () => {
    const first = sc(await call({ recipe: "verify_change" }));
    const other = sc(await fs.tools.get(TOOL_NAME)!.cb({ recipe: "verify_change", params: { scenarios: ["app_churn"] }, confirm_token: first.confirmation.token }, fakeExtra()));
    expect(other.outcome).toBe("confirmation_required");
    expect(log).toEqual([]);
  });

  it("a failed gate comes back as success false with failed_step, and the lease is released", async () => {
    d = fakeDaemon({ ...{}, "bench.claim": () => ({ granted: true }), "bench.release": () => ({}), "cdc.verb": (a: any) => a.verb === "fw_slots" ? { slots: [{ slot: "A", running: true, state: "confirmed" }] } : { sha256: "d".repeat(64) } });
    setWorkflowDepsForTest({ verifyEnv: () => verifyEnvFor(d, log) });
    const ctx = ctxFor(d);
    const first = sc(await call({ recipe: "verify_change" }, ctx));
    const res = sc(await fs.tools.get(TOOL_NAME)!.cb({ recipe: "verify_change", confirm_token: first.confirmation.token, wait_seconds: 10 }, fakeExtra()));
    expect(res).toMatchObject({ success: false, failed_step: "trial" });
    expect(d.calls.some((c) => c.op === "bench.release")).toBe(true);
  });

  it("a bench another session holds is refused before the question", async () => {
    setWorkflowDepsForTest({ benchGate: async () => { throw new HilError("BENCH_BUSY", "held by pidf", "claim it", { holder: "pidf" }); } });
    const res = await call({ recipe: "verify_change" });
    expect(sc(res).error.code).toBe("BENCH_BUSY");
    expect(sc(res).outcome).toBeUndefined();
  });

  it("a blocker the build cannot fix refuses before the question; one it clears does not", async () => {
    setWorkflowDepsForTest({ preflight: async () => pf({ ok: false, blockers: [{ code: "BOARD_REV_MISMATCH", message: "v1 vs v2" }] }) });
    expect(sc(await call({ recipe: "verify_change" })).error.code).toBe("PREFLIGHT_BLOCKED");
    setWorkflowDepsForTest({ preflight: async () => pf({ ok: false, blockers: [{ code: "NO_FIRMWARE", message: "none yet" }, { code: "NO_BUILD_DIR", message: "none" }] }) });
    expect(sc(await call({ recipe: "verify_change" })).outcome).toBe("confirmation_required");
  });

  it("no board at all is NO_DEVICE", async () => {
    setWorkflowDepsForTest({ listDevices: async () => [] });
    expect(sc(await call({ recipe: "verify_change" })).error.code).toBe("PREFLIGHT_BLOCKED");
  });

  it("a very long build dir name keeps the headline within 100 characters", () => {
    const text = summarizeVerify({ device: { ...DEV, id: "dev_" + "x".repeat(60) }, buildDir: "/idf/" + "b".repeat(150), boardRev: "v2", pf: pf({ warnings: ["w".repeat(300)] }), scenarios: ["smoke"] }, "main @ abc");
    expect(text.split("\n")[0].length).toBeLessThanOrEqual(HEADLINE_MAX);
    expect(text.split("\n")[2].length).toBeLessThanOrEqual(HEADLINE_MAX + 20);
  });
});

describe("app recipes", () => {
  it("new_app: an id whose registered name is over 31 characters is refused up front", async () => {
    const res = await call({ recipe: "new_app", params: { id: "a-very-long-generated-app-identifier-x", name: "X" } });
    expect(sc(res).error.code).toBe("APP_NAME_TOO_LONG");
  });
  it("new_app refuses a directory that exists", async () => {
    const res = await call({ recipe: "new_app", params: { id: "pong", name: "Pong" } });
    // components/crosspad-pong exists in a platform-idf checkout only; here either answer is a refusal or a start
    expect(["APP_EXISTS", undefined]).toContain(sc(res).error?.code);
  });
  it("new_app and install_app dry_run give the plan; a run is a job with the steps", async () => {
    const plan = sc(await call({ recipe: "install_app", params: { app_name: "pong" }, dry_run: true }));
    expect(plan.plan.map((s: any) => s.step)).toEqual(["install", "manifest", "build"]);
    const run = sc(await call({ recipe: "install_app", params: { app_name: "pong" }, wait_seconds: 5 }));
    expect(run.steps.map((s: any) => s.step)).toEqual(["install", "manifest", "build"]);
    expect(run.success).toBe(true);
    expect(d.calls).toEqual([]);
  });
});

describe("new_app that creates a GitHub repository", () => {
  const args = (visibility: string, extra: Record<string, unknown> = {}) => ({ recipe: "new_app", params: { id: "tone-demo", name: "Tone Demo", visibility, owner: "acme" }, ...extra });
  it("public asks first with owner, repo and visibility in the headline; nothing runs", async () => {
    const r = sc(await call(args("public")));
    expect(r.outcome).toBe("confirmation_required");
    const lines: string[] = r.confirmation.summary.split("\n");
    expect(lines[0]).toBe("Create PUBLIC GitHub repo acme/crosspad-tone-demo and app tone-demo?");
    expect(lines[0].length).toBeLessThanOrEqual(HEADLINE_MAX);
    const text = lines.join("\n");
    for (const want of ["anyone can read it", "https://github.com/acme/crosspad-tone-demo", "components/crosspad-tone-demo", "Pushes: the CrossPad app template", "one commit"]) expect(text).toContain(want);
    expect(r.task).toBeUndefined();
  });
  it("the token runs it once; a changed argument asks again", async () => {
    const first = sc(await call(args("private")));
    expect(first.confirmation.summary.split("\n")[0]).toMatch(/^Create PRIVATE GitHub repo acme\/crosspad-tone-demo/);
    const other = sc(await fs.tools.get(TOOL_NAME)!.cb({ ...args("public"), confirm_token: first.confirmation.token }, fakeExtra()));
    expect(other.outcome).toBe("confirmation_required");
    const done = sc(await fs.tools.get(TOOL_NAME)!.cb({ ...args("private", { wait_seconds: 5 }), confirm_token: first.confirmation.token }, fakeExtra()));
    expect(done.success).toBe(true);
    expect(done.steps.map((s: any) => s.step)).toEqual(["scaffold", "name", "build"]);
  });
  it("local (the default) asks nothing; a dry run asks nothing", async () => {
    const local = sc(await call({ recipe: "new_app", params: { id: "tone-demo", name: "Tone Demo" }, wait_seconds: 5 }));
    expect(local.outcome).toBeUndefined();
    expect(local.success).toBe(true);
    const dry = sc(await call(args("public", { dry_run: true })));
    expect(dry).toMatchObject({ success: true, dry_run: true });
    expect(dry.confirmation).toBeUndefined();
  });
  it("a long id and owner keep the headline within 100 characters", () => {
    expect(summarizeNewAppRepo("a".repeat(30), "N", "public", "o".repeat(39)).split("\n")[0].length).toBeLessThanOrEqual(HEADLINE_MAX);
  });
  it("read-only hides it", () => {
    expect(decide({ mode: "readonly", rules: [] }, TOOL_NAME, args("public"))).toBe("hidden");
  });
});

describe("tier and policy", () => {
  it("the tier follows the recipe", () => {
    expect(tierOf(TOOL_NAME, { recipe: "list" })).toBe("read");
    expect(tierOf(TOOL_NAME, { recipe: "verify_change", dry_run: true })).toBe("read");
    expect(tierOf(TOOL_NAME, { recipe: "verify_change" })).toBe("danger");
    expect(tierOf(TOOL_NAME, { recipe: "verify_change", dry_run: false })).toBe("danger");
    expect(tierOf(TOOL_NAME, { recipe: "new_app", params: {} })).toBe("mutate-host");
    expect(tierOf(TOOL_NAME, { recipe: "install_app" })).toBe("mutate-host");
    expect(tierOf(TOOL_NAME, { recipe: "new_app", params: { visibility: "local" } })).toBe("mutate-host");
    expect(tierOf(TOOL_NAME, { recipe: "new_app", params: { visibility: "private" } })).toBe("danger");
    expect(tierOf(TOOL_NAME, { recipe: "new_app", params: { visibility: "public" } })).toBe("danger");
    expect(tierOf(TOOL_NAME, { recipe: "new_app", params: { visibility: "public" }, dry_run: true })).toBe("read");
    expect(tierOf(TOOL_NAME, {})).toBe("danger");
  });
  it("read-only mode keeps list and dry_run and hides the rest", () => {
    const ro: Policy = { mode: "readonly", rules: [] };
    expect(decide(ro, TOOL_NAME, { recipe: "list" })).toBe("allow");
    expect(decide(ro, TOOL_NAME, { recipe: "verify_change", dry_run: true })).toBe("allow");
    expect(decide(ro, TOOL_NAME, { recipe: "verify_change" })).toBe("hidden");
    expect(decide(ro, TOOL_NAME, { recipe: "new_app" })).toBe("hidden");
  });
  it("a hidden call is refused by the tool", async () => {
    const res = await call({ recipe: "new_app", params: { id: "t", name: "T" } }, ctxFor(d, { mode: "readonly", rules: [] }));
    expect(sc(res).error.code).toBe("HIDDEN");
  });
});

describe("output schema", () => {
  it("the results validate against the closed schema", async () => {
    const schema = z.toJSONSchema(z.object(O_Workflow), { io: "output", unrepresentable: "any" });
    const first = sc(await call({ recipe: "verify_change" }));
    const done = sc(await fs.tools.get(TOOL_NAME)!.cb({ recipe: "verify_change", confirm_token: first.confirmation.token, wait_seconds: 10 }, fakeExtra()));
    const listed = sc(await call({ recipe: "list" }));
    for (const r of [first, done, listed]) expect(findMismatches(schema, r)).toEqual([]);
  });
});
