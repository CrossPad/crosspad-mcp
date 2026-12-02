// --read-only must not reboot the board: crosspad_log reset_to_boot pulses the reset line.
import { vi, describe, it, expect, beforeEach } from "vitest";

vi.mock("./tools/idf-monitor.js", () => ({
  crosspadIdfMonitor: vi.fn(async () => ({ success: true, stdout: "boot" })),
}));

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer, loadShared } from "./index.js";
import { crosspadIdfMonitor } from "./tools/idf-monitor.js";
import { _setHilDaemonForTest } from "./hil/daemon.js";
import { fakeDaemon } from "./testing/fake-daemon.js";

const spy = vi.mocked(crosspadIdfMonitor);

async function call(argv: string[], args: Record<string, unknown>) {
  const srv = createServer(await loadShared(argv, { CROSSPAD_MCP_POLICY_FILE: "/nonexistent/policy.json" }));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await srv.connect(st);
  const c = new Client({ name: "log-test", version: "0.0.0" });
  await c.connect(ct);
  try { return (await c.callTool({ name: "crosspad_log", arguments: args })) as any; } finally { await c.close(); await srv.close(); }
}

describe("crosspad_log under --read-only", () => {
  beforeEach(() => spy.mockClear());

  it("refuses reset_to_boot and never reaches the monitor", async () => {
    const res = await call(["--read-only"], { target: "idf", reset_to_boot: true });
    expect(res.structuredContent.success).toBe(false);
    expect(res.structuredContent.error.code).toBe("HIDDEN");
    expect(spy).not.toHaveBeenCalled();
  });

  it("still serves the log without it", async () => {
    const res = await call(["--read-only"], { target: "idf" });
    expect(res.structuredContent.success).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][6]).toBe(false);
  });

  it("without --read-only the reset goes through", async () => {
    const res = await call([], { target: "idf", reset_to_boot: true });
    expect(res.structuredContent.success).toBe(true);
    expect(spy.mock.calls[0][6]).toBe(true);
  });
});

describe("what --read-only lists", () => {
  it("keeps the mostly-read tools (they refuse their non-read actions) and hides the by-action tools that start with a non-read default", async () => {
    const srv = createServer(await loadShared(["--read-only"], { CROSSPAD_MCP_POLICY_FILE: "/nonexistent/policy.json" }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await srv.connect(st);
    const c = new Client({ name: "ro-list", version: "0.0.0" });
    await c.connect(ct);
    try {
      const names = (await c.listTools()).tools.map((t) => t.name);
      for (const kept of ["crosspad_log", "crosspad_doctor", "crosspad_console", "crosspad_task"]) expect(names).toContain(kept);
      for (const hidden of ["crosspad_cdc", "crosspad_usb_mode", "crosspad_audio_route", "crosspad_ui", "crosspad_hil_run", "crosspad_flash", "crosspad_confirm"]) expect(names).not.toContain(hidden);
    } finally { await c.close(); await srv.close(); }
  });
});

describe("next hints under --read-only", () => {
  it("names no tool that is not listed (the audio-profile hint points at crosspad_usb_mode)", async () => {
    const audio = { id: "dev_a001", serial: "S", usb_mode: "audio", board_rev: "v2", ports: { cdc: null, console: null, esp_midi: null, stm_midi: null, uac2: null, bootloader: null } };
    for (const [argv, expectHint] of [[[], true], [["--read-only"], false]] as const) {
      _setHilDaemonForTest(fakeDaemon({ "devices.list": () => ({ devices: [audio] }) }));
      const srv = createServer(await loadShared([...argv], { CROSSPAD_MCP_POLICY_FILE: "/nonexistent/policy.json" }));
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await srv.connect(st);
      const c = new Client({ name: "next", version: "0.0.0" });
      await c.connect(ct);
      try {
        const res = (await c.callTool({ name: "crosspad_devices", arguments: {} })) as any;
        expect(res.structuredContent.success).toBe(true);
        expect(JSON.stringify(res.structuredContent.next ?? []).includes("crosspad_usb_mode")).toBe(expectHint);
      } finally { await c.close(); await srv.close(); }
    }
  });
});
