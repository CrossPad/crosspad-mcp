import path from "node:path";
import { describe, it, expect } from "vitest";
import { fakeDaemon, type FakeDaemon } from "../testing/fake-daemon.js";
import { HilError } from "../hil/daemon.js";
import type { HolderSlot } from "../tools/bench.js";
import type { FlashPreflight } from "../tools/flash.js";
import {
  runVerifyChange, runNewApp, runInstallApp, verifyPlan, appClassName,
  type VerifyEnv, type AppEnv,
} from "./recipes.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const SHA = "a".repeat(64);
const pfOk = (over: Partial<FlashPreflight> = {}): FlashPreflight => ({
  target: "esp", transport: "ota", device: "dev_1", usb_mode: "default", port: "/dev/ttyACM0", port_role: "cdc", bootloader_pid: false,
  build_dir: "/r/build_v2", firmware_path: "/r/build_v2/CrossPad.bin", firmware_exists: true, firmware_mtime_ms: 1, firmware_version: "v1.2.3",
  newest_source_path: null, newest_source_mtime_ms: null, stale: false, build_board_rev: "v2", device_board_rev: "v2", board_rev_match: true,
  blockers: [], warnings: [], forced: 0, notes: [], ok: true, ...over,
});

interface Rig { d: FakeDaemon & HolderSlot; env: VerifyEnv; flashed: string[]; built: number }

function rig(opts: {
  slots?: string[]; appSha?: string; scenario?: (n: string) => any; build?: Partial<{ success: boolean; throws: boolean }>;
  claim?: any; kit?: number; pf?: FlashPreflight; prior?: string;
} = {}): Rig {
  const slots = [...(opts.slots ?? ["confirmed"])];
  const handlers: Record<string, (a: any) => unknown> = {
    "bench.claim": () => opts.claim ?? { granted: true },
    "bench.release": () => ({ released: true }),
    "cdc.verb": (a) => {
      switch (a.verb) {
        case "fw_slots": { const st = slots.length > 1 ? slots.shift()! : slots[0]; return { slots: [{ slot: "A", running: false, state: "installed" }, { slot: "B", running: true, state: st }], rollback: true }; }
        case "fw_confirm": slots.splice(0, slots.length, "confirmed"); return { ok: true };
        case "app_sha": return { sha256: opts.appSha ?? SHA };
        case "kit_status": return { current: opts.kit ?? 0 };
        case "kit_load": return { current: 0 };
        default: throw new HilError("BAD_ARGS", `verb ${a.verb}`);
      }
    },
    "scenario.run": (a) => ({ task: `daemon:${a.name}` }),
    "task.status": (a) => {
      const name = String(a.task).split(":")[1];
      return { task: a.task, kind: "scenario", status: "completed", result: (opts.scenario ?? (() => ({ passed: true, summary: "all pads answered", exit_code: 0 })))(name) };
    },
  };
  const d = fakeDaemon(handlers) as FakeDaemon & HolderSlot;
  d.benchHolder = opts.prior ?? null;
  const flashed: string[] = [];
  const r: Rig = { d, flashed, built: 0, env: undefined as unknown as VerifyEnv };
  r.env = {
    daemon: d,
    holder: "wf-test",
    build: async () => {
      r.built++;
      if (opts.build?.throws) throw new Error("idf.py vanished");
      return { success: opts.build?.success ?? true, duration_seconds: 41.2, errors: opts.build?.success === false ? ["main.cpp:3: error: x"] : [], warnings: ["w"], tail: [], build_dir: "build_v2", board_rev: "v2" };
    },
    absBuildDir: (rel) => `/r/${rel}`,
    exists: async () => true,
    elfSha: () => SHA,
    getDevice: async () => ({ id: "dev_1" }) as any,
    preflight: async () => opts.pf ?? pfOk(),
    flashOta: async (fw) => { flashed.push(fw); return { ok: true }; },
    gitLabel: async () => "feat/x @ abc1234",
    sleep: async () => {},
    now: (() => { let t = 0; return () => (t += 1); })(),
    timing: { settleMs: 0, pollMs: 0, confirmAfterMs: 3, deadlineMs: 400 },
  };
  return r;
}

const run = (r: Rig, over: Partial<{ scenarios: string[]; board: "v2" }> = {}, signal = new AbortController().signal) =>
  runVerifyChange({ device: "dev_1", scenarios: ["smoke"], ...over }, r.env, signal, () => {});
const names = (res: { steps: Array<{ step: string }> }) => res.steps.map((s) => s.step);

describe("verify_change", () => {
  it("passes through claim, build, flash, trial, scenarios and release, and leaves the lease free", async () => {
    const r = rig();
    const res = await run(r, { scenarios: ["smoke", "app_churn"] });
    expect(names(res)).toEqual(["claim", "build", "flash", "trial", "scenario:smoke", "scenario:app_churn", "release"]);
    expect(res.ok).toBe(true);
    expect(res.failed_step).toBeUndefined();
    expect(res.firmware_left).toMatch(/feat\/x @ abc1234.*APP_SHA aaaaaaaaaaaa confirmed/);
    expect(r.flashed).toEqual([path.join("/r", "build_v2", "CrossPad.bin")]);
    const rel = r.d.calls.find((c) => c.op === "bench.release")!;
    expect(rel.args).toMatchObject({ holder: "wf-test", device: "dev_1" });
    expect(r.d.benchHolder).toBeNull();
    for (const s of res.steps) expect(typeof s.ms).toBe("number");
    expect(res.steps.find((s) => s.step === "trial")!.evidence).toMatch(/APP_SHA aaaaaaaaaaaa = CrossPad\.elf/);
  });

  it("the plan names the same steps the run records", () => {
    expect(verifyPlan(["smoke"]).map((s) => s.step)).toEqual(["claim", "build", "flash", "trial", "scenario:smoke", "release"]);
  });

  it("a failed build stops before the flash and the lease still goes back", async () => {
    const r = rig({ build: { success: false } });
    const res = await run(r);
    expect(names(res)).toEqual(["claim", "build", "release"]);
    expect(res.failed_step).toBe("build");
    expect(r.flashed).toEqual([]);
    expect(res.firmware_left).toMatch(/^unchanged/);
    expect(r.d.calls.some((c) => c.op === "bench.release")).toBe(true);
  });

  it("a throwing build is a failed step, not a leaked lease", async () => {
    const r = rig({ build: { throws: true } });
    const res = await run(r);
    expect(res.failed_step).toBe("build");
    expect(res.steps[1].evidence).toMatch(/idf\.py vanished/);
    expect(r.d.benchHolder).toBeNull();
  });

  it("a preflight blocker fails the flash step and nothing is sent", async () => {
    const r = rig({ pf: pfOk({ ok: false, blockers: [{ code: "BOARD_REV_MISMATCH", message: "v1 vs v2" }] }) });
    const res = await run(r);
    expect(res.failed_step).toBe("flash");
    expect(res.steps.find((s) => s.step === "flash")!.evidence).toMatch(/PREFLIGHT_BLOCKED: BOARD_REV_MISMATCH/);
    expect(r.flashed).toEqual([]);
  });

  it("APP_SHA that differs from the built ELF fails the trial step: the old image came back", async () => {
    const r = rig({ appSha: "b".repeat(64) });
    const res = await run(r);
    expect(res.failed_step).toBe("trial");
    expect(res.steps.find((s) => s.step === "trial")!.evidence).toMatch(/differs from CrossPad\.elf.*rollback/);
    expect(names(res)).not.toContain("scenario:smoke");
    expect(res.firmware_left).toMatch(/not verified/);
    expect(r.d.calls.some((c) => c.op === "scenario.run")).toBe(false);
  });

  it("a slot still on trial is waited on, then confirmed with FW_CONFIRM when the timer does not", async () => {
    const r = rig({ slots: ["trial", "trial", "trial", "trial", "trial", "trial", "trial", "trial", "trial", "trial"] });
    const res = await run(r);
    expect(res.ok).toBe(true);
    expect(r.d.calls.some((c) => c.op === "cdc.verb" && (c.args as any).verb === "fw_confirm")).toBe(true);
    expect(res.steps.find((s) => s.step === "trial")!.evidence).toMatch(/FW_CONFIRM/);
  });

  it("a slot that never leaves trial inside the deadline fails, without a scenario run", async () => {
    const r = rig({ slots: ["trial"] });
    r.env.timing = { settleMs: 0, pollMs: 0, confirmAfterMs: 1e9, deadlineMs: 20 };
    const res = await run(r);
    expect(res.failed_step).toBe("trial");
    expect(res.steps.find((s) => s.step === "trial")!.evidence).toMatch(/still|is trial/);
  });

  it("scenario exit 2 is a setup problem, exit 1 a firmware failure; later scenarios do not run", async () => {
    const a = await run(rig({ scenario: () => ({ passed: false, summary: "no kit", exit_code: 2 }) }), { scenarios: ["smoke", "app_churn"] });
    expect(a.failed_step).toBe("scenario:smoke");
    expect(a.steps.find((s) => s.step === "scenario:smoke")!.evidence).toMatch(/exit 2, a setup problem.*not judged/);
    expect(names(a)).not.toContain("scenario:app_churn");
    const b = await run(rig({ scenario: () => ({ passed: false, summary: "pad 3 silent", exit_code: 1 }) }));
    expect(b.steps.find((s) => s.step === "scenario:smoke")!.evidence).toMatch(/exit 1, the firmware failed.*pad 3 silent/);
    expect(b.next[0]).toMatch(/failed a scenario/);
  });

  it("loads kit 0 first when a reset left none", async () => {
    const r = rig({ kit: -1 });
    const res = await run(r);
    expect(res.ok).toBe(true);
    expect(r.d.calls.some((c) => (c.args as any).verb === "kit_load")).toBe(true);
    expect(res.steps.find((s) => s.step === "scenario:smoke")!.evidence).toMatch(/kit 0 loaded first/);
  });

  it("a lease that is not granted fails the claim, leaves the queue and builds nothing", async () => {
    const r = rig({ claim: { granted: false, message: "held by pidf" } });
    const res = await run(r);
    expect(names(res)).toEqual(["claim", "release"]);
    expect(res.steps[0].evidence).toMatch(/BENCH_BUSY: held by pidf/);
    expect(r.built).toBe(0);
    expect(r.d.calls.filter((c) => c.op === "bench.release")).toHaveLength(1);
    expect(r.d.benchHolder).toBeNull();
  });

  it("a lease this session already held is kept, not released", async () => {
    const r = rig({ prior: "me" });
    const res = await run(r);
    expect(res.ok).toBe(true);
    expect(r.d.calls.some((c) => c.op === "bench.claim" || c.op === "bench.release")).toBe(false);
    expect(r.d.benchHolder).toBe("me");
  });

  it("an aborted run still releases the lease it claimed", async () => {
    const r = rig();
    const ac = new AbortController();
    r.env.build = async () => { ac.abort(); throw new Error("cancelled"); };
    const res = await run(r, {}, ac.signal);
    expect(res.failed_step).toBe("build");
    expect(r.d.calls.some((c) => c.op === "bench.release")).toBe(true);
    expect(r.d.benchHolder).toBeNull();
  });

  it("an image with no FW_SLOTS is judged by APP_SHA alone", async () => {
    const r = rig();
    const orig = (r.d as any).request;
    (r.d as any).request = async (op: string, args: any, o: any) => {
      if (op === "cdc.verb" && args.verb === "fw_slots") throw new HilError("NOT_SUPPORTED", "FW_SLOTS: unparseable");
      return orig(op, args, o);
    };
    const res = await run(r);
    expect(res.ok).toBe(true);
    expect(res.steps.find((s) => s.step === "trial")!.evidence).toMatch(/no FW_SLOTS/);
  });
});

const appEnv = (over: Partial<AppEnv> = {}): AppEnv => ({
  runIdf: async () => ({ success: true, tail: [] }),
  build: async () => ({ success: true, duration_seconds: 90, errors: [], warnings: [], tail: [], build_dir: "build_v2" }),
  appDirExists: () => true,
  registeredName: () => "ToneDemo",
  isInstalled: () => true,
  install: async () => ({ success: true }),
  now: Date.now,
  ...over,
});
const go = <T,>(f: (s: AbortSignal, p: () => void) => Promise<T>) => f(new AbortController().signal, () => {});

describe("new_app", () => {
  const p = { id: "tone-demo", name: "Tone Demo", visibility: "local" as const };
  it("scaffold, name, build", async () => {
    const seen: string[] = [];
    const res = await go((s, pr) => runNewApp(p, appEnv({ runIdf: async (c) => { seen.push(c); return { success: true, tail: [] }; } }), s, pr));
    expect(res.steps.map((x) => x.step)).toEqual(["scaffold", "name", "build"]);
    expect(res.ok).toBe(true);
    expect(seen[0]).toBe('idf.py app-new --app tone-demo --name "Tone Demo"');
  });
  it("private adds the flags", async () => {
    const seen: string[] = [];
    await go((s, pr) => runNewApp({ ...p, visibility: "private", owner: "bot" }, appEnv({ runIdf: async (c) => { seen.push(c); return { success: true, tail: [] }; } }), s, pr));
    expect(seen[0]).toBe('idf.py app-new --app tone-demo --name "Tone Demo" --private --owner bot');
  });
  it("a missing directory fails the scaffold and stops", async () => {
    const res = await go((s, pr) => runNewApp(p, appEnv({ appDirExists: () => false }), s, pr));
    expect(res.failed_step).toBe("scaffold");
    expect(res.steps).toHaveLength(1);
  });
  it("a registered name over 31 characters fails the name step before the build", async () => {
    const res = await go((s, pr) => runNewApp(p, appEnv({ registeredName: () => "A".repeat(32) }), s, pr));
    expect(res.failed_step).toBe("name");
    expect(res.steps[1].evidence).toMatch(/32 characters, over 31/);
  });
  it("31 characters pass; a failed build is reported with its errors", async () => {
    const ok = await go((s, pr) => runNewApp(p, appEnv({ registeredName: () => "A".repeat(31) }), s, pr));
    expect(ok.ok).toBe(true);
    const bad = await go((s, pr) => runNewApp(p, appEnv({ build: async () => ({ success: false, duration_seconds: 1, errors: ["e1"], warnings: [], tail: [] }) }), s, pr));
    expect(bad.failed_step).toBe("build");
    expect(bad.steps[2].evidence).toMatch(/e1/);
  });
  it("the registered name is the capitalised id", () => {
    expect(appClassName("tone-demo")).toBe("ToneDemo");
    expect(appClassName("a1-b2-c")).toBe("A1B2C");
  });
});

describe("install_app", () => {
  it("install, manifest, build", async () => {
    const res = await go((s, pr) => runInstallApp({ app_name: "pong" }, appEnv(), s, pr));
    expect(res.steps.map((x) => x.step)).toEqual(["install", "manifest", "build"]);
    expect(res.ok).toBe(true);
  });
  it("a refused install stops; a manifest without the app fails before the build", async () => {
    const a = await go((s, pr) => runInstallApp({ app_name: "pong" }, appEnv({ install: async () => ({ success: false, error: "LOCAL_WORK" }) }), s, pr));
    expect(a.failed_step).toBe("install");
    expect(a.steps).toHaveLength(1);
    const b = await go((s, pr) => runInstallApp({ app_name: "pong" }, appEnv({ isInstalled: () => false }), s, pr));
    expect(b.failed_step).toBe("manifest");
    expect(b.steps).toHaveLength(2);
  });
});
