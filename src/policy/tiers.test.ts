import { describe, it, expect } from "vitest";
import { TOOL_TIERS, tierOf, annotationsFor } from "./tiers.js";
import { TOOLSETS, LEGACY_TOOLSET_OF } from "../toolsets.js";

// Derived from the registration tables rather than retyped. A hand-kept literal
// silently stopped naming ten tools, and this is the invariant that least
// tolerates that: an undeclared tool falls through to `danger`, and `danger` is
// removed outright under --read-only, so forgetting one makes it vanish.
const ALL_V10_TOOLS = [...new Set([...Object.values(TOOLSETS).flat(), ...Object.keys(LEGACY_TOOLSET_OF)])];

describe("TOOL_TIERS", () => {
  it("covers every tool the server registers", () => {
    for (const t of ALL_V10_TOOLS) expect(TOOL_TIERS[t], t).toBeDefined();
  });
  it("declares nothing that is not registered — a stale entry hides a rename", () => {
    for (const t of Object.keys(TOOL_TIERS)) expect(ALL_V10_TOOLS, t).toContain(t);
  });
  it("no registered tool relies on the unknown-tool default", () => {
    for (const t of ALL_V10_TOOLS) expect(tierOf(t, {}), t).not.toBe(undefined);
  });
  it("unknown tools default to danger", () => {
    expect(tierOf("crosspad_does_not_exist", {})).toBe("danger");
  });
});

describe("tierOf arg-dependent tools", () => {
  it("crosspad_build: clean/fullclean mutate the host, incremental does not", () => {
    expect(tierOf("crosspad_build", { platform: "idf", mode: "fullclean" })).toBe("mutate-host");
    expect(tierOf("crosspad_build", { platform: "pc", mode: "clean" })).toBe("mutate-host");
    expect(tierOf("crosspad_build", { platform: "pc", mode: "incremental" })).toBe("stimulus");
    expect(tierOf("crosspad_build", {})).toBe("stimulus");
  });
  it("crosspad_console: open reboots the board only with reset, and that is a stimulus", () => {
    expect(tierOf("crosspad_console", { action: "open", reset: true })).toBe("stimulus");
    expect(tierOf("crosspad_console", { action: "open", reset: false })).toBe("read");
    expect(tierOf("crosspad_console", { action: "open" })).toBe("read");
    expect(tierOf("crosspad_console", { action: "reset", handle: "con_1" })).toBe("stimulus");
    expect(tierOf("crosspad_console", { action: "read", handle: "con_1", reset: true })).toBe("read");
  });
  it("crosspad_cdc: bootloader_request / stm_dfu are danger, status verbs are read", () => {
    expect(tierOf("crosspad_cdc", { verb: "bootloader_request" })).toBe("danger");
    expect(tierOf("crosspad_cdc", { verb: "stm_dfu" })).toBe("danger");
    expect(tierOf("crosspad_cdc", { verb: "system", op: "stm_dfu" })).toBe("danger");
    expect(tierOf("crosspad_cdc", { verb: "raw", cmd: "ota_begin 1234 v1" })).toBe("danger");
    expect(tierOf("crosspad_cdc", { verb: "kit_status" })).toBe("read");
    expect(tierOf("crosspad_cdc", { verb: "mem" })).toBe("read");
    expect(tierOf("crosspad_cdc", { verb: "pad_press", idx: 3 })).toBe("stimulus");
    expect(tierOf("crosspad_cdc", { verb: "raw", cmd: "PAD_PRESS 3 100" })).toBe("stimulus");
  });
  it("crosspad_flash is always danger", () => {
    expect(tierOf("crosspad_flash", { target: "esp", transport: "ota" })).toBe("danger");
    expect(tierOf("crosspad_flash", {})).toBe("danger");
  });
  it("crosspad_trace: write/call are danger, doctor is read, start is stimulus", () => {
    expect(tierOf("crosspad_trace", { action: "write" })).toBe("danger");
    expect(tierOf("crosspad_trace", { action: "call" })).toBe("danger");
    expect(tierOf("crosspad_trace", { action: "doctor" })).toBe("read");
    expect(tierOf("crosspad_trace", { action: "start" })).toBe("stimulus");
  });
  it("crosspad_console: reset is stimulus, read/expect/open are read", () => {
    expect(tierOf("crosspad_console", { action: "reset", handle: "con_1" })).toBe("stimulus");
    expect(tierOf("crosspad_console", { action: "read", handle: "con_1" })).toBe("read");
    expect(tierOf("crosspad_console", { action: "open", device: "dev_1" })).toBe("read");
  });
  it("crosspad_task: cancel is stimulus, status is read", () => {
    expect(tierOf("crosspad_task", { action: "cancel", task: "task_1" })).toBe("stimulus");
    expect(tierOf("crosspad_task", { action: "status", task: "task_1" })).toBe("read");
  });
});

describe("crosspad_cdc raw danger prefixes are matched on the trimmed first word, any case", () => {
  for (const v of ["BOOTLOADER_REQUEST", "STM_DFU", "OTA_BEGIN", "OTA_DELTA"]) {
    it(`${v}`, () => {
      const t = (cmd: string) => tierOf("crosspad_cdc", { verb: "raw", cmd });
      for (const cmd of [v, v.toLowerCase(), v[0] + v.slice(1).toLowerCase(), `   ${v}`, `\t${v}`, ` \t ${v.toLowerCase()} 12 v1`]) {
        expect(t(cmd), JSON.stringify(cmd)).toBe("danger");
      }
    });
  }
  it("firmware update verbs are sent as given (an owner decision: the user knows what they send)", () => {
    for (const cmd of ["STM_FW_UPDATE FORCE", "FW_INSTALL pkg", "FW_SWITCH"]) expect(tierOf("crosspad_cdc", { verb: "raw", cmd })).toBe("stimulus");
  });
});

describe("crosspad_hil_run tiers", () => {
  const t = (args: Record<string, unknown>) => tierOf("crosspad_hil_run", args);
  it("action=list reads; a run is a stimulus unless params.flash; no scenario name changes that", () => {
    expect(t({ action: "list" })).toBe("read");
    expect(t({})).toBe("stimulus");
    expect(t({ action: "run", scenario: "smoke" })).toBe("stimulus");
    expect(t({ action: "run", scenario: "fw_switch" })).toBe("stimulus");
    expect(t({ action: "run", scenario: "smoke", params: { flash: "x.bin" } })).toBe("danger");
  });
});

describe("tiers that keep a board or the daemon untouched under --read-only", () => {
  it("crosspad_log: reset_to_boot pulses the reset line (stimulus), a passive read is read", () => {
    expect(tierOf("crosspad_log", { target: "idf", reset_to_boot: true })).toBe("stimulus");
    expect(tierOf("crosspad_log", { target: "idf", reset_to_boot: false })).toBe("read");
    expect(tierOf("crosspad_log", { target: "pc" })).toBe("read");
    expect(tierOf("crosspad_log", {})).toBe("read");
  });
  it("crosspad_doctor: restart_daemon changes the host (mutate-host), check is read", () => {
    expect(tierOf("crosspad_doctor", { action: "restart_daemon" })).toBe("mutate-host");
    expect(tierOf("crosspad_doctor", { action: "check" })).toBe("read");
    expect(tierOf("crosspad_doctor", {})).toBe("read");
  });
});

describe("annotationsFor", () => {
  it("mirrors the tier table", () => {
    expect(annotationsFor("read")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(annotationsFor("stimulus")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(annotationsFor("mutate-host")).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    expect(annotationsFor("danger")).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  });
});
