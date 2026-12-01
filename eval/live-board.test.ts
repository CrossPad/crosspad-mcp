import { describe, it, expect } from "vitest";
import { BOARD_TOOLS, boardDecision, DEFAULT_HIL_ALLOW } from "./live-board.mjs";
import { tierOf } from "../src/policy/tiers.ts";
import { LEGACY_TOOLSET_OF, TOOLSETS } from "../src/toolsets.ts";

// The hook asks the server's own tierOf(); do the same here so the table is tested as it runs.
const decide = (tool: string, input: Record<string, unknown> = {}, allow?: string[]) =>
  boardDecision(tool, input, tierOf(tool, input), allow);
const allowed = (tool: string, input: Record<string, unknown> = {}) => decide(tool, input).allow;

describe("--live-board table", () => {
  it("every board tool is a real tool", () => {
    const all = new Set([...Object.values(TOOLSETS).flat(), ...Object.keys(LEGACY_TOOLSET_OF)]);
    for (const t of BOARD_TOOLS) expect(all.has(t), t).toBe(true);
  });

  it("reads and the small stimuli go through", () => {
    for (const [t, i] of [
      ["crosspad_devices", {}], ["crosspad_snapshot", {}], ["crosspad_bench_status", {}], ["crosspad_bench_claim", { purpose: "x" }],
      ["crosspad_bench_release", { firmware_left: "unchanged" }], ["crosspad_task", { action: "poll" }],
      ["crosspad_cdc", { verb: "kit", action: "status" }], ["crosspad_cdc", { verb: "kit", action: "load", kit_id: 3 }],
      ["crosspad_cdc", { verb: "pad", action: "press", idx: 3, vel: 100 }], ["crosspad_cdc", { verb: "mem", action: "info" }],
      ["crosspad_cdc", { verb: "raw", cmd: "RESET_LOG" }], ["crosspad_cdc", { verb: "raw", cmd: "FS_LIST /sdcard" }],
      ["crosspad_console", { action: "open" }], ["crosspad_ui", { action: "rotate", delta: 3 }],
      ["crosspad_midi", { target: "device", action: "note", note: 60 }],
      ["crosspad_usb_mode", { action: "get" }], ["crosspad_audio_route", { action: "query" }],
      ["crosspad_log", { target: "idf" }], ["crosspad_hil_run", { action: "list" }],
      ["crosspad_hil_run", { action: "run", scenario: "smoke" }],
    ] as const) expect(allowed(t, { ...i }), `${t} ${JSON.stringify(i)}`).toBe(true);
  });

  it("flash only as a dry run", () => {
    expect(allowed("crosspad_flash", { target: "esp", dry_run: true })).toBe(true);
    expect(allowed("crosspad_flash", { target: "esp" })).toBe(false);
    expect(allowed("crosspad_flash", { target: "esp", dry_run: false })).toBe(false);
    expect(allowed("crosspad_flash", { target: "esp", dry_run: "true" })).toBe(false);
  });

  it("cdc: firmware, profile, network, storage and reboot verbs are refused, typed and raw", () => {
    for (const cmd of ["FW_SWITCH A", "fw_install x", "OTA_BEGIN 100", "STM_FW_UPDATE", "USB_MSC 1", "NET_MODE 1", "USB_MODE audio", "AUDIO_TASKS 0", "WIFI_SET a b", "WIFI_FORGET a", "BLE_ENABLE 1", "USB_GUARD 0", "ASSETS_ERASE", "FS_PUT /x 3", "FS_RM /x", "FS_MKDIR /x", "RESET", "REBOOT", "FACTORY_RESET", "  fw_slots"]) {
      expect(allowed("crosspad_cdc", { verb: "raw", cmd }), cmd).toBe(false);
    }
    expect(allowed("crosspad_cdc", { verb: "audio", action: "tasks", on: false })).toBe(false);
    expect(allowed("crosspad_cdc", { verb: "system", action: "bootloader_request" })).toBe(false);
    expect(allowed("crosspad_cdc", { verb: "system", action: "stm_dfu" })).toBe(false);
    expect(allowed("crosspad_cdc", { verb: "system", action: "cdc_stats" })).toBe(true);
    expect(allowed("crosspad_cdc", { verb: "ble", action: "start" })).toBe(false);
    expect(allowed("crosspad_cdc", { verb: "ble", action: "status" })).toBe(true);
  });

  it("cdc: a raw line is one line", () => {
    expect(allowed("crosspad_cdc", { verb: "raw", cmd: "PAD_STATS\nFW_SWITCH A" })).toBe(false);
    expect(allowed("crosspad_cdc", { verb: "raw", cmd: "PAD_STATS; RESET" })).toBe(false);
  });

  it("console reset, log reset_to_boot, USB profile and route changes, SysEx are refused", () => {
    expect(allowed("crosspad_console", { action: "reset" })).toBe(false);
    expect(allowed("crosspad_console", { action: "open", reset: true })).toBe(false);
    expect(allowed("crosspad_log", { target: "idf", reset_to_boot: true })).toBe(false);
    expect(allowed("crosspad_usb_mode", { action: "set", mode: "audio" })).toBe(false);
    expect(allowed("crosspad_audio_route", { action: "set", preset: "MICS" })).toBe(false);
    expect(allowed("crosspad_midi", { target: "device", action: "sysex", frame: "F0 7D F7" })).toBe(false);
    expect(allowed("crosspad_midi", { target: "sim", action: "note", note: 60 })).toBe(false);
  });

  it("hil_run: the allow list, no flash, capped and explicit lengths", () => {
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "fw_update" })).toBe(false);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "audio_loopback" })).toBe(false);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "smoke", params: { flash: "a.bin" } })).toBe(false);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "kit_churn", params: { rounds: 3 } })).toBe(true);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "kit_churn", params: { rounds: 4 } })).toBe(false);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "kit_churn" })).toBe(false);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "app_churn", params: { rounds: "2" } })).toBe(true);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "smoke", params: { timeout: 25 } })).toBe(true);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "smoke", params: { timeout: 600 } })).toBe(false);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "stability" })).toBe(false);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "stability", params: { duration_hours: 1 } })).toBe(false);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "stability", params: { "duration-hours": 0.02 } })).toBe(true);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "midi_stress", params: { minutes: 5 } })).toBe(false);
    expect(allowed("crosspad_hil_run", { action: "run", scenario: "midi_stress", params: { duration_ms: 5000 } })).toBe(true);
  });

  it("--hil-allow replaces the default list", () => {
    expect(decide("crosspad_hil_run", { action: "run", scenario: "audio_loopback" }, ["audio_loopback"]).allow).toBe(true);
    expect(decide("crosspad_hil_run", { action: "run", scenario: "smoke" }, ["audio_loopback"]).allow).toBe(false);
    expect(DEFAULT_HIL_ALLOW).toEqual(["smoke", "app_churn", "kit_churn", "midi_stress", "stability"]);
  });

  it("every refusal says why", () => {
    const r = decide("crosspad_cdc", { verb: "raw", cmd: "FW_SWITCH A" });
    expect(r.why).toMatch(/FW_/);
  });

  it("anything that is not a board tool stays denied", () => {
    for (const t of ["crosspad_commit", "crosspad_apps_install", "crosspad_run", "crosspad_trace", "crosspad_build", "crosspad_submodule_update", "crosspad_confirm"]) {
      expect(allowed(t, {}), t).toBe(false);
    }
  });

  it("a flash flag cannot hide behind key spelling or a second key", () => {
    const run = (params: Record<string, unknown>) => allowed("crosspad_hil_run", { action: "run", scenario: "smoke", params });
    expect(run({ flash: false, "--flash": true })).toBe(false);
    expect(run({ flash: false, _flash: "a.bin" })).toBe(false);
    expect(run({ FLASH: "a.bin" })).toBe(false);
    expect(run({ "--Flash": 1 })).toBe(false);
    expect(run({ flash: false })).toBe(true);
    // two raw keys that normalise to the same name are ambiguous
    expect(run({ timeout: 10, "--timeout": 500 })).toBe(false);
    expect(run({ rounds: 1, Rounds: 99 })).toBe(false);
  });

  it("bench claim and release never take another holder's lease", () => {
    expect(allowed("crosspad_bench_claim", { purpose: "x", force: true })).toBe(false);
    expect(allowed("crosspad_bench_release", { firmware_left: "x", force: true })).toBe(false);
    expect(allowed("crosspad_bench_claim", { purpose: "x", force: false })).toBe(true);
    expect(allowed("crosspad_bench_release", { firmware_left: "x" })).toBe(true);
    // a release names no holder (its own lease) or the one this session claimed with
    const rel = (holder: string | undefined, claimed: string | null) =>
      boardDecision("crosspad_bench_release", { firmware_left: "x", ...(holder ? { holder } : {}) }, "mutate-host", undefined, { claimedHolder: claimed }).allow;
    expect(rel(undefined, null)).toBe(true);
    expect(rel("haiku", "haiku")).toBe(true);
    expect(rel("pulse-explorer", "haiku")).toBe(false);
    expect(rel("pulse-explorer", null)).toBe(false);
  });

  it("length caps: keys are matched lowercased; rounds-like and *_ms numbers are capped", () => {
    const run = (scenario: string, params: Record<string, unknown>) => allowed("crosspad_hil_run", { action: "run", scenario, params });
    expect(run("kit_churn", { Rounds: 50 })).toBe(false);
    expect(run("kit_churn", { rounds: 2, ITERATIONS: 40 })).toBe(false);
    expect(run("kit_churn", { rounds: 2, loops: 10 })).toBe(false);
    expect(run("kit_churn", { rounds: 2, repeat_count: 10 })).toBe(false);
    expect(run("kit_churn", { rounds: 2, cycles: 4 })).toBe(false);
    expect(run("kit_churn", { rounds: 2, loops: 3 })).toBe(true);
    expect(run("midi_stress", { settle_ms: 500000 })).toBe(false);
    expect(run("midi_stress", { settle_ms: 120000 })).toBe(true);
    expect(run("midi_stress", { Duration_Seconds: 900 })).toBe(false);
    expect(run("midi_stress", { count: 200 })).toBe(false);
    expect(run("midi_stress", { count: 3 })).toBe(true);
  });
});
