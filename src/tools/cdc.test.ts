import { describe, it, expect } from "vitest";
import { fakeDaemon } from "../testing/fake-daemon.js";
import { fakeServer, fakeExtra } from "../testing/fake-server.js";
import { registerCdcTool, toVerbCall, isDangerVerb, rawCmdRefusal } from "./cdc.js";
import { HandleRegistry } from "../handles.js";
import { JobRegistry } from "../tasks.js";
import type { ToolContext } from "../tool-context.js";
import type { Policy } from "../policy/policy.js";

function mk(handlers: Record<string, (a: Record<string, unknown>) => unknown>, policy: Policy = { mode: "lab", rules: [] }) {
  const daemon = fakeDaemon(handlers);
  const ctx: ToolContext = { daemon: () => daemon, policy, jobs: new JobRegistry(), handles: new HandleRegistry() };
  const fs = fakeServer();
  registerCdcTool(fs.server, ctx);
  const tool = fs.tools.get("crosspad_cdc")!;
  return { daemon, tool, call: (args: any) => tool.cb(args, fakeExtra()) };
}

describe("toVerbCall", () => {
  it("maps typed families to verbs.py names and args", () => {
    expect(toVerbCall({ verb: "app", action: "start", name: "Sampler", wait_s: 2 } as any)).toEqual({ verb: "app_start", args: { name: "Sampler", wait_s: 2 } });
    expect(toVerbCall({ verb: "app", action: "list" } as any)).toEqual({ verb: "app_list", args: {} });
    expect(toVerbCall({ verb: "kit", action: "load", kit_id: 3 } as any)).toEqual({ verb: "kit_load", args: { kit_id: 3 } });
    expect(toVerbCall({ verb: "pad", action: "press", idx: 5, vel: 100 } as any)).toEqual({ verb: "pad_press", args: { idx: 5, vel: 100 } });
    expect(toVerbCall({ verb: "pad", action: "stats", reset: true } as any)).toEqual({ verb: "pad_stats", args: { reset: true } });
    expect(toVerbCall({ verb: "enc", action: "rotate", delta: -2 } as any)).toEqual({ verb: "enc_rotate", args: { delta: -2 } });
    expect(toVerbCall({ verb: "enc", action: "ui_state" } as any)).toEqual({ verb: "ui_state", args: {} });
    expect(toVerbCall({ verb: "led", action: "state" } as any)).toEqual({ verb: "led_state", args: {} });
    expect(toVerbCall({ verb: "mem", action: "info" } as any)).toEqual({ verb: "mem", args: {} });
    expect(toVerbCall({ verb: "mem", action: "blocks" } as any)).toEqual({ verb: "mem_blocks", args: {} });
    expect(toVerbCall({ verb: "audio", action: "tasks", on: false } as any)).toEqual({ verb: "audio_tasks", args: { on: false } });
    expect(toVerbCall({ verb: "audio", action: "smpl_peak" } as any)).toEqual({ verb: "smpl_peak", args: {} });
    expect(toVerbCall({ verb: "ble", action: "send", note: 60, vel: 90 } as any)).toEqual({ verb: "ble_send", args: { note: 60, vel: 90 } });
    expect(toVerbCall({ verb: "ble", action: "start", mode: 1 } as any)).toEqual({ verb: "ble_start", args: { mode: 1 } });
    expect(toVerbCall({ verb: "system", action: "cdc_stats" } as any)).toEqual({ verb: "cdc_stats", args: {} });
    expect(toVerbCall({ verb: "system", action: "stm_dfu" } as any)).toEqual({ verb: "stm_dfu", args: {} });
  });
  it("maps raw to cdc.transact args with timeout_ms → timeout_s", () => {
    expect(toVerbCall({ verb: "raw", cmd: "KIT_STATUS", expect: "KITSTATUS:", timeout_ms: 2500 } as any)).toEqual({ raw: { cmd: "KIT_STATUS", expect: "KITSTATUS:", timeout_s: 2.5 } });
    expect(toVerbCall({ verb: "raw", cmd: "MEM" } as any)).toEqual({ raw: { cmd: "MEM" } });
    expect(toVerbCall({ verb: "raw", cmd: "KIT_STATUS", follow: true } as any)).toEqual({ raw: { cmd: "KIT_STATUS", follow: true } });
  });
});

describe("isDangerVerb", () => {
  it("is true only for system bootloader_request / stm_dfu", () => {
    expect(isDangerVerb({ verb: "system", action: "bootloader_request" })).toBe(true);
    expect(isDangerVerb({ verb: "system", action: "stm_dfu" })).toBe(true);
    expect(isDangerVerb({ verb: "system", action: "cdc_stats" })).toBe(false);
    expect(isDangerVerb({ verb: "pad", action: "press" })).toBe(false);
  });
});

describe("crosspad_cdc tool", () => {
  it("calls cdc.verb with device passthrough and returns the parsed result", async () => {
    const t = mk({ "cdc.verb": () => ({ current: 3, loading: false, pending: -1, name: "DRUMS" }) });
    const res = await t.call({ verb: "kit", action: "status", device: "dev_a001" });
    expect(t.daemon.calls[0]).toEqual({ op: "cdc.verb", args: { device: "dev_a001", verb: "kit_status", args: {} } });
    expect(res.structuredContent).toMatchObject({ success: true, verb: "kit_status", result: { current: 3, name: "DRUMS" }, device: "dev_a001" });
  });
  it("raw goes through cdc.transact and returns line + parsed", async () => {
    const t = mk({ "cdc.transact": () => ({ line: "MEM: free=18712 largest=4096", parsed: { kind: "mem", free: 18712, largest: 4096 }, rtt_ms: 3.2, extra_lines: [] }) });
    const res = await t.call({ verb: "raw", cmd: "MEM" });
    expect(t.daemon.calls[0]).toEqual({ op: "cdc.transact", args: { cmd: "MEM" } });
    expect(res.structuredContent).toMatchObject({ success: true, line: "MEM: free=18712 largest=4096", rtt_ms: 3.2 });
  });
  it("raw passes on the lines the reply continues on (COREDUMP_INFO bt:/exc:)", async () => {
    const t = mk({ "cdc.transact": () => ({ line: "COREDUMP: seq=3 task=main pc=0x40381234 cause=28", parsed: null, rtt_ms: 4.1,
      more_lines: ["bt: 0x40381234 0x40382000", "exc: tcb=0x3fc9a000 a0=0x80381234"], extra_lines: [] }) });
    const res = await t.call({ verb: "raw", cmd: "COREDUMP_INFO" });
    expect(t.daemon.calls[0]).toEqual({ op: "cdc.transact", args: { cmd: "COREDUMP_INFO" } });
    expect(res.structuredContent).toMatchObject({ success: true, more_lines: ["bt: 0x40381234 0x40382000", "exc: tcb=0x3fc9a000 a0=0x80381234"] });
  });
  it("raw against a daemon without more_lines still answers", async () => {
    const t = mk({ "cdc.transact": () => ({ line: "MEM: free=1", parsed: null, rtt_ms: 1, extra_lines: [] }) });
    const res = await t.call({ verb: "raw", cmd: "MEM", follow: true });
    expect(t.daemon.calls[0]).toEqual({ op: "cdc.transact", args: { cmd: "MEM", follow: true } });
    expect((res.structuredContent as { success: boolean; more_lines?: string[] }).success).toBe(true);
    expect((res.structuredContent as { more_lines?: string[] }).more_lines).toBeUndefined();
  });
  it("refuses a raw cmd with a newline or control bytes", async () => {
    // A newline would split into two device commands past a prefix-only tier
    // check. The schema rejects it, so the call never reaches the handler —
    // which is the strongest form of "the daemon is never touched".
    const t = mk({});
    await expect(t.call({ verb: "raw", cmd: "MEM\nOTA_BEGIN 1 x" })).rejects.toThrow();
    expect(t.daemon.calls.length).toBe(0);
  });
  it("system bootloader_request under strict policy returns a confirmation token and performs nothing", async () => {
    const t = mk({ "cdc.verb": () => ({ sent: true }) }, { mode: "strict", rules: [] });
    const res = await t.call({ verb: "system", action: "bootloader_request", device: "dev_a001" });
    expect(res.structuredContent.outcome).toBe("confirmation_required");
    expect(String((res.structuredContent.confirmation as any).token)).toMatch(/^cfm_/);
    expect(t.daemon.calls.length).toBe(0);
  });
  it("system bootloader_request with a valid confirm_token runs", async () => {
    const t = mk({ "cdc.verb": () => ({ sent: true }) }, { mode: "strict", rules: [] });
    const first = await t.call({ verb: "system", action: "bootloader_request", device: "dev_a001" });
    const token = (first.structuredContent.confirmation as any).token as string;
    const res = await t.call({ verb: "system", action: "bootloader_request", device: "dev_a001", confirm_token: token });
    expect(t.daemon.calls[0]).toEqual({ op: "cdc.verb", args: { device: "dev_a001", verb: "bootloader_request", args: {} } });
    expect(res.structuredContent).toMatchObject({ success: true, result: { sent: true } });
  });
  it("a lab rule with confirm:false pre-approves stm_dfu", async () => {
    const t = mk({ "cdc.verb": () => ({ sent: true }) }, { mode: "lab", rules: [{ tool: "crosspad_cdc", when: { verb: "system", action: "stm_dfu" }, confirm: false }] });
    const res = await t.call({ verb: "system", action: "stm_dfu" });
    expect(res.structuredContent.success).toBe(true);
    expect(t.daemon.calls.length).toBe(1);
  });
});

describe("the confirmation leads with a headline", () => {
  const first = async (args: any) => {
    const t = mk({}, { mode: "strict", rules: [] });
    const res = await t.call(args);
    return String((res.structuredContent.confirmation as any).summary);
  };
  it("bootloader_request: what and where in the first line, details after", async () => {
    const s = await first({ verb: "system", action: "bootloader_request", device: "dev_a001" });
    expect(s.split("\n")[0]).toBe("Put dev_a001 into the ROM bootloader?");
    expect(s).toContain("\n\nBOOTLOADER_REQUEST on dev_a001: the ESP reboots into download mode");
  });
  it("stm_dfu names the bridge and the board", async () => {
    const s = await first({ verb: "system", action: "stm_dfu", device: "dev_a001" });
    expect(s.split("\n")[0]).toBe("Put the STM32 bridge of dev_a001 into DFU?");
    expect(s).toContain("STM_DFU on dev_a001");
  });
  it("a very long device id keeps the first line within 100 characters", async () => {
    const s = await first({ verb: "system", action: "bootloader_request", device: "d".repeat(190) });
    const head = s.split("\n")[0];
    expect(head.length).toBeLessThanOrEqual(100);
    expect(head).toMatch(/^Put d+…? into the ROM bootloader\?$/);
    expect(s).toContain("d".repeat(190));
  });
});

describe("raw lines", () => {
  it("rawCmdRefusal refuses CR and LF (one call is one line) and accepts a plain line", () => {
    expect(rawCmdRefusal("FW_SLOTS\nBOOTLOADER_REQUEST")).toMatch(/one line/);
    expect(rawCmdRefusal("MEM\rOTA_BEGIN 1 x")).toMatch(/one line/);
    expect(rawCmdRefusal("MEM")).toBeUndefined();
  });
  it("a line with a second command behind a newline never reaches the daemon", async () => {
    const t = mk({ "cdc.transact": () => ({ line: "OK", parsed: null, rtt_ms: 1, extra_lines: [] }) }, { mode: "strict", rules: [] });
    await expect(t.call({ verb: "raw", cmd: "FW_SLOTS\nBOOTLOADER_REQUEST" })).rejects.toThrow();
    expect(t.daemon.calls).toEqual([]);
  });
  it("a danger prefix after leading blanks asks, in any case", async () => {
    const t = mk({ "cdc.transact": () => ({ line: "OK", parsed: null, rtt_ms: 1, extra_lines: [] }) }, { mode: "strict", rules: [] });
    for (const cmd of ["  bootloader_request", "Bootloader_Request", "   ota_begin 10 v1"]) {
      const res = await t.call({ verb: "raw", cmd });
      expect(res.structuredContent.outcome, cmd).toBe("confirmation_required");
    }
    expect(t.daemon.calls).toEqual([]);
  });
  it("a confirm:true policy rule on crosspad_cdc asks for a raw verb that is otherwise sent as given", async () => {
    const t = mk({ "cdc.transact": () => ({ line: "OK", parsed: null, rtt_ms: 1, extra_lines: [] }) }, { mode: "strict", rules: [{ tool: "crosspad_cdc", confirm: true }] });
    const res = await t.call({ verb: "raw", cmd: "STM_FW_UPDATE FORCE" });
    expect(res.structuredContent.outcome).toBe("confirmation_required");
    expect(t.daemon.calls).toEqual([]);
  });
});
