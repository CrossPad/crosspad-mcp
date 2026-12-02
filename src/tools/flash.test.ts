import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeDaemon } from "../testing/fake-daemon.js";
import { fakeServer, fakeExtra, modernExtra } from "../testing/fake-server.js";
import { confirmStateCodec, setServerEra } from "../policy/confirm.js";
import { summarizeFlash, type FlashPreflight, registerFlashTool, TOOL_NAME, setFlashProbeForTest, type FlashProbe } from "./flash.js";
import { JobRegistry } from "../tasks.js";
import { HandleRegistry } from "../handles.js";
import type { ToolContext } from "../tool-context.js";
import type { Policy } from "../policy/policy.js";
import { HilError } from "../hil/daemon.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const STRICT: Policy = { mode: "strict", rules: [] };

const port = (path: string, vid = 0x303a, pid = 0x3456) => ({ path, vid, pid, serial: null, product: null, location: "1-1.2" });
const DEV = {
  id: "dev_a001", serial: "AABB", usb_mode: "default", board_rev: "v2",
  ports: { cdc: port("/dev/ttyACM0"), console: port("/dev/ttyACM1", 0x0483, 0x5740), esp_midi: null, stm_midi: null, uac2: null, bootloader: null },
};

function goodProbe(over: Partial<FlashProbe> = {}): FlashProbe {
  return {
    async exists() { return true; },
    async mtimeMs() { return 9_000; },
    async binVersion() { return "v20-a001"; },
    async stmDescriptor() { return { version: "1.4", proto: 0x000F, pcb: 20 }; },
    async newestSource() { return { path: "/idf/main/main.cpp", mtimeMs: 1_000 }; },
    async buildBoardRev() { return "v2"; },
    async defaultBuildDir() { return "/idf/build"; },
    ...over,
  };
}

function ctxFor(daemon: ReturnType<typeof fakeDaemon>): ToolContext & { jobs: JobRegistry; handles: HandleRegistry } {
  return { daemon: () => daemon, policy: STRICT, jobs: new JobRegistry(), handles: new HandleRegistry() };
}

describe("crosspad_flash", () => {
  let fs: ReturnType<typeof fakeServer>;
  beforeEach(() => { fs = fakeServer(); setFlashProbeForTest(goodProbe()); });

  it("without a token it returns the confirmation AND the preflight, and writes nothing", async () => {
    const d = fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) });
    registerFlashTool(fs.server, ctxFor(d));
    const r = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota" }, fakeExtra());
    const sc = r.structuredContent as Record<string, any>;
    expect(sc.outcome).toBe("confirmation_required");
    expect(sc.confirmation.token).toMatch(/^cfm_/);
    expect(sc.preflight).toMatchObject({ ok: true, device: "dev_a001", firmware_version: "v20-a001", board_rev_match: true });
    expect(d.calls.map((c) => c.op)).toEqual(["devices.list", "bench.check"]);
  });

  it("a board another session has claimed is refused before the confirmation", async () => {
    const d = fakeDaemon({
      "devices.list": () => ({ devices: [DEV] }),
      "bench.check": () => {
        throw new HilError("BENCH_BUSY", "dev_a001 is claimed by pidf (firmware_app) since 23:45; the lease runs to 00:40 (in 25 min) unless renewed",
          "claim it to join the queue", { holder: "pidf", device: "dev_a001" });
      },
    });
    registerFlashTool(fs.server, ctxFor(d));
    const r = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "uart" }, fakeExtra());
    const sc = r.structuredContent as Record<string, any>;
    expect(r.isError).toBe(true);
    expect(sc.error.code).toBe("BENCH_BUSY");
    expect(sc.error.details.holder).toBe("pidf");
    expect(sc.preflight.ok).toBe(true);
    expect(sc.outcome).toBeUndefined();
    expect(d.calls.find((c) => c.op === "bench.check")!.args).toEqual({ op: "crosspad_flash esp uart", device: "dev_a001" });
  });

  it("a blocked preflight refuses before the confirmation and still returns the preflight", async () => {
    setFlashProbeForTest(goodProbe({ async buildBoardRev() { return "v1"; } }));
    const d = fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) });
    registerFlashTool(fs.server, ctxFor(d));
    const r = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota" }, fakeExtra());
    const sc = r.structuredContent as Record<string, any>;
    expect(r.isError).toBe(true);
    expect(sc.error.code).toBe("PREFLIGHT_BLOCKED");
    expect(sc.preflight.blockers.map((b: { code: string }) => b.code)).toEqual(["BOARD_REV_MISMATCH"]);
    expect(sc.outcome).toBeUndefined();
  });

  it("dry_run returns the preflight without minting a token", async () => {
    const d = fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) });
    registerFlashTool(fs.server, ctxFor(d));
    const r = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota", dry_run: true }, fakeExtra());
    const sc = r.structuredContent as Record<string, any>;
    expect(sc).toMatchObject({ success: true, dry_run: true });
    expect(sc.preflight.ok).toBe(true);
    expect(sc.confirmation).toBeUndefined();
    expect(sc.task).toBeUndefined();
  });

  it("the console port is refused by name and role, and force cannot clear it", async () => {
    const d = fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) });
    registerFlashTool(fs.server, ctxFor(d));
    const r = await fs.tools.get(TOOL_NAME)!.cb(
      { target: "esp", transport: "uart", port: "/dev/ttyACM1", force: true, dry_run: true },
      fakeExtra(),
    );
    const sc = r.structuredContent as Record<string, any>;
    expect(sc.preflight.ok).toBe(false);
    expect(sc.preflight.blockers[0].code).toBe("PORT_ROLE");
    expect(sc.preflight.blockers[0].message).toContain("console");
  });

  it("an approved OTA starts ota.flash, polls it as a job and returns the handle", async () => {
    const d = fakeDaemon({
      "devices.list": () => ({ devices: [DEV] }),
      "ota.flash": () => ({ task: "task_9" }),
      "task.status": () => ({ task: "task_9", status: "completed", result: { bytes: 1_200_000, seconds: 9.4, kbps: 128, version: "v20-a001", mode: "full" } }),
    });
    registerFlashTool(fs.server, ctxFor(d));
    const first = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota" }, fakeExtra());
    const token = (first.structuredContent as Record<string, any>).confirmation.token as string;

    const r = await fs.tools.get(TOOL_NAME)!.cb(
      { target: "esp", transport: "ota", confirm_token: token, wait_seconds: 5 },
      fakeExtra(),
    );
    const sc = r.structuredContent as Record<string, any>;
    expect(sc.success).toBe(true);
    expect(sc.task).toMatch(/^task_\d+$/);
    expect(sc.status.status).toBe("completed");
    expect(sc.status.result.flash).toMatchObject({ bytes: 1_200_000, version: "v20-a001" });
    expect(sc.status.result.boot).toBeNull();
    const ota = d.calls.find((c) => c.op === "ota.flash")!;
    expect(ota.args).toMatchObject({ device: "dev_a001", wait_boot: false });
    expect(String(ota.args.firmware)).toContain("CrossPad.bin");
  });

  it("wait_boot opens a console, waits, closes it, and returns the BootResult", async () => {
    const d = fakeDaemon({
      "devices.list": () => ({ devices: [DEV] }),
      "ota.flash": () => ({ task: "task_9" }),
      "task.status": () => ({ task: "task_9", status: "completed", result: { bytes: 10, seconds: 1, kbps: 10, version: "v20", mode: "full" } }),
      "console.open": () => ({ handle: "con_1", port: "/dev/ttyACM1", log_path: "/tmp/console.log" }),
      "console.wait_boot": () => ({ complete: true, missing: [], fatal: [], errors: [], bootloops: 0, seconds: 11.2 }),
      "console.close": () => ({ ok: true }),
    });
    const ctx = ctxFor(d);
    registerFlashTool(fs.server, ctx);
    const first = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota", wait_boot: true }, fakeExtra());
    const token = (first.structuredContent as Record<string, any>).confirmation.token as string;
    const r = await fs.tools.get(TOOL_NAME)!.cb(
      { target: "esp", transport: "ota", wait_boot: true, confirm_token: token, wait_seconds: 5 },
      fakeExtra(),
    );
    const sc = r.structuredContent as Record<string, any>;
    expect(sc.status.result.boot).toMatchObject({ complete: true, bootloops: 0, seconds: 11.2 });
    expect(d.calls.map((c) => c.op)).toContain("console.close");
    expect(ctx.handles.list().filter((h) => h.kind === "console")).toHaveLength(0);
  });

  it("wait_seconds=0 returns the handle immediately without a terminal status", async () => {
    const d = fakeDaemon({
      "devices.list": () => ({ devices: [DEV] }),
      "ota.flash": () => ({ task: "task_9" }),
      "task.status": () => ({ task: "task_9", status: "working", progress: 1, total: 100, message: "1%" }),
    });
    const ctx = ctxFor(d);
    registerFlashTool(fs.server, ctx);
    const first = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota" }, fakeExtra());
    const token = (first.structuredContent as Record<string, any>).confirmation.token as string;
    const r = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota", confirm_token: token }, fakeExtra());
    const sc = r.structuredContent as Record<string, any>;
    expect(sc.task).toMatch(/^task_\d+$/);
    expect(sc.status).toBeUndefined();
    expect(sc.hint).toContain("crosspad_task");
    expect(ctx.jobs.status(sc.task).status).toBe("working");
    ctx.jobs.cancel(sc.task);
  });

  it("a failed daemon flash surfaces the code on the job, with the preflight still present", async () => {
    const d = fakeDaemon({
      "devices.list": () => ({ devices: [DEV] }),
      "ota.flash": () => ({ task: "task_9" }),
      "task.status": () => ({ task: "task_9", status: "failed", error: { code: "FLASH_FAILED", message: "OTA_ERROR at 40%" } }),
    });
    registerFlashTool(fs.server, ctxFor(d));
    const first = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota" }, fakeExtra());
    const token = (first.structuredContent as Record<string, any>).confirmation.token as string;
    const r = await fs.tools.get(TOOL_NAME)!.cb(
      { target: "esp", transport: "ota", confirm_token: token, wait_seconds: 5 },
      fakeExtra(),
    );
    const sc = r.structuredContent as Record<string, any>;
    expect(sc.status.status).toBe("failed");
    expect(sc.status.error.code).toBe("FLASH_FAILED");
    expect(sc.preflight.ok).toBe(true);
  });

  it("UART runs the idf.py argv path as a job and never calls ota.flash", async () => {
    const idf = await import("./idf-flash.js");
    vi.spyOn(idf, "crosspadIdfFlash").mockResolvedValue({
      success: true, method: "uart", port: "/dev/ttyACM0", duration_seconds: 31.2, output_tail: ["Hash of data verified."],
    });
    const d = fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) });
    registerFlashTool(fs.server, ctxFor(d));
    const first = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "uart" }, fakeExtra());
    const token = (first.structuredContent as Record<string, any>).confirmation.token as string;
    const r = await fs.tools.get(TOOL_NAME)!.cb(
      { target: "esp", transport: "uart", confirm_token: token, wait_seconds: 5 },
      fakeExtra(),
    );
    const sc = r.structuredContent as Record<string, any>;
    expect(sc.status.status).toBe("completed");
    expect(sc.status.result.flash).toMatchObject({ method: "uart", port: "/dev/ttyACM0" });
    expect(d.calls.some((c) => c.op === "ota.flash")).toBe(false);
    expect(idf.crosspadIdfFlash).toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("target=stm needs a method and never resolves an ESP device", async () => {
    const d = fakeDaemon({});
    registerFlashTool(fs.server, ctxFor(d));
    const r = await fs.tools.get(TOOL_NAME)!.cb({ target: "stm", dry_run: true }, fakeExtra());
    expect(r.isError).toBe(true);
    expect((r.structuredContent as Record<string, any>).error.code).toBe("BAD_ARGS");
    expect(d.calls).toHaveLength(0);
  });

  it("target=stm dry_run reports an STM-shaped preflight", async () => {
    const d = fakeDaemon({});
    registerFlashTool(fs.server, ctxFor(d));
    const r = await fs.tools.get(TOOL_NAME)!.cb({ target: "stm", method: "swd", dry_run: true }, fakeExtra());
    const sc = r.structuredContent as Record<string, any>;
    expect(sc.preflight).toMatchObject({ target: "stm", transport: "swd", device: null, ok: true });
    expect(d.calls).toHaveLength(0);
  });

  it("takes the build dir of the board it flashes when two are connected", async () => {
    const asked: (string | null)[] = [];
    setFlashProbeForTest(goodProbe({ async defaultBuildDir(_root, device) { asked.push(device); return "/idf/build_v2"; } }));
    const v1 = { ...DEV, id: "dev_b7c1", serial: "CCDD", board_rev: "v1",
      ports: { ...DEV.ports, cdc: port("/dev/ttyACM2"), console: port("/dev/ttyACM3", 0x0483, 0x5740) } };
    const d = fakeDaemon({ "devices.list": () => ({ devices: [v1, DEV] }) });
    registerFlashTool(fs.server, ctxFor(d));
    const r = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota", device: "dev_a001", dry_run: true }, fakeExtra());
    const sc = r.structuredContent as Record<string, any>;
    expect(asked).toEqual(["dev_a001"]);
    expect(sc.preflight).toMatchObject({ device: "dev_a001", build_dir: "/idf/build_v2", ok: true });
  });

  it("a board with no known revision is refused, and force does not clear it", async () => {
    setFlashProbeForTest(goodProbe({ async defaultBuildDir() { return null; } }));
    const d = fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) });
    registerFlashTool(fs.server, ctxFor(d));
    const r = await fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota", force: true }, fakeExtra());
    const sc = r.structuredContent as Record<string, any>;
    expect(r.isError).toBe(true);
    expect(sc.error.code).toBe("PREFLIGHT_BLOCKED");
    expect(sc.preflight.blockers.map((b: { code: string }) => b.code)).toEqual(["NO_BOARD"]);
    expect(sc.error.hint).toContain("build_dir");
    expect(d.calls.some((c) => c.op === "ota.flash")).toBe(false);
  });

  // ── S5: paths ────────────────────────────────────────────────────────
  it("refuses a firmware outside the allowed roots, before it looks at a device", async () => {
    const d = fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) });
    registerFlashTool(fs.server, ctxFor(d));
    const r = await fs.tools.get(TOOL_NAME)!.cb(
      { target: "esp", transport: "ota", firmware_path: "/etc/shadow" },
      fakeExtra(),
    );
    const sc = r.structuredContent as Record<string, any>;
    expect(sc.error.code).toBe("PATH_NOT_ALLOWED");
    expect(sc.error.hint).toContain("CROSSPAD_MCP_ALLOWED_PATHS");
    expect(d.calls).toHaveLength(0);
  });

  it("refuses a build_dir and a delta_base outside the allowed roots", async () => {
    const d = fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) });
    registerFlashTool(fs.server, ctxFor(d));
    for (const args of [
      { target: "esp", transport: "ota", build_dir: "/etc" },
      { target: "esp", transport: "ota", delta_base: "/etc/hosts" },
    ]) {
      const r = await fs.tools.get(TOOL_NAME)!.cb(args, fakeExtra());
      expect((r.structuredContent as Record<string, any>).error.code).toBe("PATH_NOT_ALLOWED");
    }
  });

  // ── S4: one approval, one flash ──────────────────────────────────────
  it("spends the confirmation: the same token cannot flash twice", async () => {
    const d = fakeDaemon({
      "devices.list": () => ({ devices: [DEV] }),
      "ota.flash": () => ({ task: "task_9" }),
      "task.status": () => ({ task: "task_9", status: "completed", result: { bytes: 10, seconds: 1, kbps: 10, version: "v20", mode: "full" } }),
    });
    registerFlashTool(fs.server, ctxFor(d));
    const call = (extra: Record<string, unknown> = {}) =>
      fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota", ...extra }, fakeExtra());

    const token = ((await call()).structuredContent as Record<string, any>).confirmation.token as string;
    expect(((await call({ confirm_token: token, wait_seconds: 5 })).structuredContent as Record<string, any>).success).toBe(true);

    const replay = (await call({ confirm_token: token, wait_seconds: 5 })).structuredContent as Record<string, any>;
    expect(replay.outcome).toBe("confirmation_required");
    expect(replay.hint).toContain("already spent");
    expect(d.calls.filter((c) => c.op === "ota.flash")).toHaveLength(1);
  });

  it("a token approves the image's bytes, not just its path", async () => {
    const os = await import("os");
    const nodefs = await import("fs");
    const path = await import("path");
    const { ALLOWED_PATHS_ENV } = await import("../utils/paths.js");
    const dir = nodefs.mkdtempSync(path.join(os.tmpdir(), "flash-sha-"));
    const bin = path.join(dir, "CrossPad.bin");
    nodefs.writeFileSync(bin, "image one");
    const saved = process.env[ALLOWED_PATHS_ENV];
    process.env[ALLOWED_PATHS_ENV] = dir;
    try {
      const d = fakeDaemon({
        "devices.list": () => ({ devices: [DEV] }),
        "ota.flash": () => ({ task: "task_9" }),
        "task.status": () => ({ task: "task_9", status: "completed", result: { bytes: 9, seconds: 1, kbps: 9, version: "v20", mode: "full" } }),
      });
      registerFlashTool(fs.server, ctxFor(d));
      const call = (extra: Record<string, unknown> = {}) =>
        fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota", firmware_path: bin, ...extra }, fakeExtra());
      const first = (await call()).structuredContent as Record<string, any>;
      expect(first.confirmation.summary).toMatch(/\nSHA-256: [0-9a-f]{64}\n/);
      nodefs.writeFileSync(bin, "image two, swapped in after the approval");
      const after = (await call({ confirm_token: first.confirmation.token })).structuredContent as Record<string, any>;
      expect(after.outcome).toBe("confirmation_required");
      expect(d.calls.filter((c) => c.op === "ota.flash")).toHaveLength(0);
    } finally {
      if (saved === undefined) delete process.env[ALLOWED_PATHS_ENV]; else process.env[ALLOWED_PATHS_ENV] = saved;
      nodefs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a token approved for one board does not flash the board that replaced it", async () => {
    const other = { ...DEV, id: "dev_b7c1", serial: "CCDD" };
    let devices = [DEV];
    const d = fakeDaemon({
      "devices.list": () => ({ devices }),
      "ota.flash": () => ({ task: "task_9" }),
      "task.status": () => ({ task: "task_9", status: "completed", result: {} }),
    });
    registerFlashTool(fs.server, ctxFor(d));
    const call = (extra: Record<string, unknown> = {}) =>
      fs.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota", ...extra }, fakeExtra());

    const token = ((await call()).structuredContent as Record<string, any>).confirmation.token as string;
    // Same arguments, same implicit "the only CrossPad" — different board.
    devices = [other];
    const sc = (await call({ confirm_token: token, wait_seconds: 5 })).structuredContent as Record<string, any>;
    expect(sc.outcome).toBe("confirmation_required");
    expect(sc.preflight.device).toBe("dev_b7c1");
    expect(d.calls.filter((c) => c.op === "ota.flash")).toHaveLength(0);
  });

  it("an STM32 approval is bound to the ST-Link it named: another probe asks again", async () => {
    const d = fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) });
    registerFlashTool(fs.server, ctxFor(d));
    const call = (extra: Record<string, unknown> = {}) =>
      fs.tools.get(TOOL_NAME)!.cb({ target: "stm", method: "swd", ...extra }, fakeExtra());
    vi.stubEnv("CROSSPAD_PROBE_SERIAL", "PROBE-A");
    try {
      const first = (await call()).structuredContent as Record<string, any>;
      expect(first.outcome).toBe("confirmation_required");
      expect(first.confirmation.summary).toContain("PROBE-A");
      vi.stubEnv("CROSSPAD_PROBE_SERIAL", "PROBE-B");
      const again = (await call({ confirm_token: first.confirmation.token })).structuredContent as Record<string, any>;
      expect(again.outcome).toBe("confirmation_required");
      expect(again.confirmation.summary).toContain("PROBE-B");
    } finally { vi.unstubAllEnvs(); }
  });

  // ── 2026-07-28: the form is what flash answers with, not a token with a preflight ──
  it("(j) modern client that declares elicitation: the first answer is the form, an accept flashes once", async () => {
    setServerEra(fs.server, "modern");
    const d = fakeDaemon({
      "devices.list": () => ({ devices: [DEV] }),
      "ota.flash": () => ({ task: "task_9" }),
      "task.status": () => ({ task: "task_9", status: "completed", result: { bytes: 1_200_000, seconds: 9.4, kbps: 128, version: "v20-a001", mode: "full" } }),
    });
    registerFlashTool(fs.server, ctxFor(d));
    const args = { target: "esp", transport: "ota", wait_seconds: 5 };
    const first = await fs.tools.get(TOOL_NAME)!.cb(args, modernExtra());
    expect(first.resultType).toBe("input_required");
    expect(first.preflight).toBeUndefined();
    expect(first.structuredContent).toBeUndefined();
    const message = first.inputRequests.confirm.params.message as string;
    expect(message).toContain("CrossPad.bin");
    expect(message).toContain("dev_a001");
    expect(message).toContain("v20-a001");
    expect(d.calls.some((c) => c.op === "ota.flash")).toBe(false);

    const state = await confirmStateCodec.verify(first.requestState, modernExtra());
    const second = await fs.tools.get(TOOL_NAME)!.cb(args,
      modernExtra({ answer: { action: "accept", content: { confirm: true } }, state }));
    expect((second.structuredContent as Record<string, any>).success).toBe(true);
    expect(d.calls.filter((c) => c.op === "ota.flash")).toHaveLength(1);

    // the same accept again is spent: a fresh form, no second flash
    const replay = await fs.tools.get(TOOL_NAME)!.cb(args,
      modernExtra({ answer: { action: "accept", content: { confirm: true } }, state }));
    expect(replay.resultType).toBe("input_required");
    expect(d.calls.filter((c) => c.op === "ota.flash")).toHaveLength(1);
  });
});

describe("the flash confirmation leads with a headline", () => {
  it("esp: file name, sha prefix and board in the first line; the full path and the rest follow", async () => {
    const os = await import("os");
    const nodefs = await import("fs");
    const path = await import("path");
    const { ALLOWED_PATHS_ENV } = await import("../utils/paths.js");
    const dir = nodefs.mkdtempSync(path.join(os.tmpdir(), "flash-head-"));
    const saved = process.env[ALLOWED_PATHS_ENV];
    process.env[ALLOWED_PATHS_ENV] = dir;
    try {
      for (const name of ["CrossPad.bin", "L".repeat(200) + ".bin"]) {
        const bin = path.join(dir, name);
        nodefs.writeFileSync(bin, "image");
        const d = fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) });
        const fsrv = fakeServer();
        registerFlashTool(fsrv.server, ctxFor(d));
        const r = await fsrv.tools.get(TOOL_NAME)!.cb({ target: "esp", transport: "ota", firmware_path: bin }, fakeExtra());
        const summary = (r.structuredContent as any).confirmation.summary as string;
        const [head, , ...rest] = summary.split("\n");
        expect(head.length).toBeLessThanOrEqual(100);
        expect(head).toMatch(/^Flash .*\(sha256 [0-9a-f]{12}\) to dev_a001 over OTA\?$/);
        if (name === "CrossPad.bin") expect(head).toBe(`Flash CrossPad.bin (sha256 ${head.match(/[0-9a-f]{12}/)![0]}) to dev_a001 over OTA?`);
        expect(rest.join("\n")).toContain(bin);
        expect(rest.join("\n")).toContain("This overwrites the running firmware.");
      }
    } finally {
      if (saved === undefined) delete process.env[ALLOWED_PATHS_ENV]; else process.env[ALLOWED_PATHS_ENV] = saved;
      nodefs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("summarizeFlash (pure): the headline and the marker", () => {
  const pf = (over: Partial<FlashPreflight> = {}): FlashPreflight => ({
    target: "esp", transport: "ota", device: "dev_a001", usb_mode: "cdc", port: null, port_role: null,
    bootloader_pid: false, build_dir: null, firmware_path: "/b/build_v2/CrossPad.bin", firmware_exists: true,
    firmware_mtime_ms: 1, firmware_version: "v20", newest_source_path: null, newest_source_mtime_ms: null, stale: false,
    build_board_rev: "v2", device_board_rev: "v2", board_rev_match: true, blockers: [], warnings: [], forced: 0, notes: [], ok: true, ...over,
  });
  const SHA = "3fa9c1a2b3c4d5e6f708";
  const head = (s: string) => s.split("\n")[0];
  const esp = (over: Partial<FlashPreflight> = {}, a: Record<string, unknown> = {}) =>
    summarizeFlash({ target: "esp", transport: "ota", ...a } as any, pf(over), SHA, "");

  it("esp ota and uart, no warnings: no marker, file and board in the line", () => {
    expect(head(esp())).toBe("Flash CrossPad.bin (sha256 3fa9c1a2b3c4) to dev_a001 over OTA?");
    expect(head(esp({}, { transport: "uart" }))).toBe("Flash CrossPad.bin (sha256 3fa9c1a2b3c4) to dev_a001 over UART?");
    expect(esp()).not.toContain("Warning:");
    expect(esp().split("\n")[2]).toBe("Warnings: none");
  });
  it("stm swd with a probe, without, and dfu", () => {
    const stm = (method: string, probe: string, over: Partial<FlashPreflight> = {}) =>
      summarizeFlash({ target: "stm", method } as any, pf({ target: "stm", firmware_path: "/x/CrossPad_STM32_r20.elf", device: null, ...over }), SHA, probe);
    expect(head(stm("swd", "066B12345678"))).toBe("Flash CrossPad_STM32_r20.elf (sha256 3fa9c1a2b3c4) to the STM32 over SWD (probe 066B1…5678)?");
    expect(head(stm("swd", ""))).toBe("Flash CrossPad_STM32_r20.elf (sha256 3fa9c1a2b3c4) to the STM32 over SWD (first probe found)?");
    expect(head(stm("dfu", ""))).toBe("Flash CrossPad_STM32_r20.elf (sha256 3fa9c1a2b3c4) to the STM32 over DFU?");
    expect(stm("swd", "066B12345678")).toContain("/x/CrossPad_STM32_r20.elf");
    expect(head(stm("dfu", "", { warnings: ["The STM binary is older than a.c."], stale: true }))).toMatch(/^⚠ 1 warn — Flash .* to the STM32 over DFU\?$/);
  });
  it("1 and 3 warnings, stale, forced: counted in the marker, texts at the top of the details", () => {
    const w1 = esp({ warnings: ["w one"] });
    expect(head(w1)).toBe("⚠ 1 warn — Flash CrossPad.bin (sha256 3fa9c1a2b3c4) to dev_a001 over OTA?");
    expect(w1.split("\n").slice(1)).toContain("Warning: w one");
    const w3 = esp({ warnings: ["a", "b", "c"] });
    expect(head(w3)).toMatch(/^⚠ 3 warn — Flash /);
    const stale = esp({ stale: true, warnings: ["The firmware is older than x."] });
    expect(head(stale)).toMatch(/^⚠ 1 warn — /);
    const forced = esp({ forced: 1, warnings: ["forced past BOARD_REV: mismatch", "other"] });
    expect(head(forced)).toMatch(/^⚠ FORCED 1, 1 warn — Flash /);
    expect(forced.split("\n").slice(1)).toEqual(expect.arrayContaining(["Warning: forced past BOARD_REV: mismatch", "Warning: other"]));
    expect(head(esp({ forced: 2, warnings: ["forced past A: x", "forced past B: y"] }))).toMatch(/^⚠ FORCED 2 — Flash /);
  });
  it("the details start on line 2 and run in a fixed order; lines 1-3 are what a folding client shows", () => {
    const L = (s: string) => s.split("\n");
    const FULL = `File: /b/build_v2/CrossPad.bin`;
    // ESP OTA, no warnings
    const ota = L(esp());
    expect(ota.slice(0, 7)).toEqual([
      "Flash CrossPad.bin (sha256 3fa9c1a2b3c4) to dev_a001 over OTA?", "Version: v20", "Warnings: none",
      FULL, `SHA-256: ${SHA}`, "Device: dev_a001", "Transport: OTA"]);
    expect(ota).not.toContain("");
    expect(ota).toContain("Board revision: v2");
    expect(ota[ota.length - 1]).toBe("This overwrites the running firmware.");
    // ESP UART with a port
    const uart = L(esp({ port: "/dev/ttyACM0", port_role: "bootloader" }, { transport: "uart" }));
    expect(uart[5]).toBe("Device: dev_a001 (/dev/ttyACM0, role bootloader)");
    expect(uart[6]).toBe("Transport: UART");
    // two warnings: count and first text on line 3, every warning in full below, the first twice
    const two = L(esp({ warnings: ["first warning", "second warning"] }));
    expect(two.slice(0, 3)).toEqual(["⚠ 2 warn — Flash CrossPad.bin (sha256 3fa9c1a2b3c4) to dev_a001 over OTA?", "Version: v20", "Warnings (2): first warning"]);
    expect(two.filter((l) => l === "Warning: first warning" || l === "Warning: second warning")).toHaveLength(2);
    expect(two.indexOf("Warning: first warning")).toBeGreaterThan(5);
    // a forced blocker: FORCED (k) and the first forced text, not the first warning
    const forced = L(esp({ forced: 1, warnings: ["board looks odd", "forced past BOARD_REV: mismatch"] }));
    expect(forced[2]).toBe("FORCED (1): forced past BOARD_REV: mismatch");
    expect(forced).toContain("Warning: board looks odd");
    // a long first warning is clipped to 100 characters, the count never
    const long = L(esp({ warnings: ["w".repeat(300), "b"] }))[2];
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long.startsWith("Warnings (2): w")).toBe(true);
    expect(long.endsWith("…")).toBe(true);
    // stale with no warning texts still counts one
    expect(L(esp({ stale: true, warnings: [] }))[2]).toBe("Warnings (1): this binary is older than the newest source file");
    // STM SWD: no version known, so line 2 is the warnings line
    const stm = (method: string, probe: string, over: Partial<FlashPreflight> = {}) =>
      L(summarizeFlash({ target: "stm", method } as any, pf({ target: "stm", firmware_path: "/x/CrossPad_STM32_r20.elf", device: null, firmware_version: null, ...over }), SHA, probe));
    expect(stm("swd", "066B12345678").slice(1)).toEqual([
      "Warnings: none", "File: /x/CrossPad_STM32_r20.elf", `SHA-256: ${SHA}`, "Probe: 066B12345678", "Transport: SWD",
      "The USB console, CDC and MIDI vanish until it completes."]);
    expect(stm("swd", "")[4]).toBe("Probe: (first probe found)");
    expect(stm("dfu", "", { warnings: ["w"] }).slice(1, 3)).toEqual(["Warnings (1): w", "File: /x/CrossPad_STM32_r20.elf"]);
    expect(stm("dfu", "")).not.toContain("");
    for (const l of [...ota, ...uart, ...two, ...forced]) expect(l.length).toBeLessThan(310);
  });
  it("the forced count comes from the field, not from the warning text", () => {
    const lookalike = esp({ warnings: ["forced past this edge case, says a plain warning"] });
    expect(head(lookalike)).toMatch(/^⚠ 1 warn — Flash /);
    expect(head(lookalike)).not.toContain("FORCED");
    const reworded = esp({ forced: 1, warnings: ["the board revision was overridden"] });
    expect(head(reworded)).toMatch(/^⚠ FORCED 1 — Flash /);
  });
  it("the count caps at 9+: 9 -> 9, 10 -> 9+, 37 -> 9+", () => {
    const ws = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`);
    expect(head(esp({ forced: 9, warnings: ws(9) }))).toMatch(/^⚠ FORCED 9 — /);
    expect(head(esp({ forced: 10, warnings: ws(10) }))).toMatch(/^⚠ FORCED 9\+ — /);
    expect(head(esp({ forced: 37, warnings: ws(37) }))).toMatch(/^⚠ FORCED 9\+ — /);
    expect(head(esp({ warnings: ws(9) }))).toMatch(/^⚠ 9 warn — /);
    expect(head(esp({ warnings: ws(10) }))).toMatch(/^⚠ 9\+ warn — /);
    expect(head(esp({ warnings: ws(37) }))).toMatch(/^⚠ 9\+ warn — /);
  });
  it("a stale build with an empty warnings list still counts one warning", () => {
    expect(head(esp({ stale: true, warnings: [] }))).toMatch(/^⚠ 1 warn — Flash /);
  });
  it("the STM headline keeps the tail of the probe serial", () => {
    const stm = (probe: string) => head(summarizeFlash({ target: "stm", method: "swd" } as any,
      pf({ target: "stm", firmware_path: "/x/CrossPad_STM32_r20.elf", device: null }), SHA, probe));
    const a = stm("066BFF485655AAAA1111"), b = stm("066BFF485655AAAA2222");
    expect(a).not.toBe(b);
    expect(a).toContain("1111");
  });
  it("a headline with a 9+ marker and a long name stays within 100", () => {
    const ws = Array.from({ length: 24 }, (_, i) => `w${i}`);
    const h = head(esp({ forced: 12, warnings: ws, firmware_path: "/b/" + "L".repeat(190) + ".bin", device: "D".repeat(80) }));
    expect(h.startsWith("⚠ FORCED 9+, ")).toBe(true);
    expect(h.length).toBeLessThanOrEqual(100);
    expect(h.endsWith(" over OTA?")).toBe(true);
  });
  it("a 200-character file name with a marker: marker, target and '?' intact, within 100", () => {
    const name = "L".repeat(190) + ".bin";
    for (const over of [{ forced: 1, warnings: ["forced past X: y", "w"] }, { stale: true, warnings: ["s"] }, {}]) {
      const h = head(esp({ ...over, firmware_path: "/b/" + name, device: "D".repeat(80) }));
      expect(h.length).toBeLessThanOrEqual(100);
      expect(h.endsWith(" over OTA?")).toBe(true);
      expect(h).toContain("(sha256 3fa9c1a2b3c4)");
      expect(h).toContain("D".repeat(10));
      expect(h).toContain(".bin (sha256");
      if ("warnings" in over) expect(h.startsWith("⚠ ")).toBe(true);
    }
    const stmH = head(summarizeFlash({ target: "stm", method: "swd" } as any,
      pf({ target: "stm", firmware_path: "/x/" + name, forced: 1, warnings: ["forced past X: y", "w"] }), SHA, "P".repeat(60)));
    expect(stmH.length).toBeLessThanOrEqual(100);
    expect(stmH.startsWith("⚠ FORCED 1, 1 warn — Flash ")).toBe(true);
    expect(stmH.endsWith(")?")).toBe(true);
  });
});

describe("a token result is a question, not a failure (crosspad_flash)", () => {
  it.each(["legacy", "modern"] as const)("%s era in token mode: no isError, passes the schema, carries the docs field", async (era) => {
    vi.stubEnv("CROSSPAD_MCP_CONFIRM", "token");
    try {
      const fs = fakeServer();
      setFlashProbeForTest(goodProbe());
      registerFlashTool(fs.server, ctxFor(fakeDaemon({ "devices.list": () => ({ devices: [DEV] }) })));
      if (era === "modern") setServerEra(fs.server, "modern");
      const res = await fs.tools.get("crosspad_flash")!.cb({ target: "esp", transport: "ota" }, era === "modern" ? modernExtra() : fakeExtra());
      expect(res.structuredContent.outcome).toBe("confirmation_required");
      expect(res.isError).not.toBe(true);
      expect(String(res.structuredContent.docs)).toContain("crosspad_flash");
      expect(res.content[0].text).toContain("crosspad_flash");
    } finally { vi.unstubAllEnvs(); }
  });
});
