// MCP-API roundtrip tests — exercise registered tools through real
// Client→Server protocol calls (structured output validation included).
// Catches output-schema/result-shape drift that pure unit tests miss.

import { vi } from "vitest";

// v10: index.ts reads policy + toolsets at import time. Pin both so this suite
// sees every tool regardless of the developer's own ~/.config policy file.
vi.hoisted(() => {
  process.env.CROSSPAD_MCP_POLICY_FILE = "/nonexistent/crosspad-mcp/policy.json";
  process.env.CROSSPAD_TOOLSETS = "all";
  delete process.env.CROSSPAD_MCP_POLICY;
});

// The screenshot test stands a simulator in; every other caller finds none running, never a real one.
const fakeSim = vi.hoisted(() => ({ png: null as string | null }));
vi.mock("./utils/remote-client.js", async (orig) => {
  const real = await orig<typeof import("./utils/remote-client.js")>();
  return {
    ...real,
    isSimulatorRunning: vi.fn(async () => fakeSim.png !== null),
    sendRemoteCommand: vi.fn(async () =>
      fakeSim.png ? { ok: true, width: 800, height: 942, data: fakeSim.png, lcd_origin: [260, 155], lcd_size: [320, 240], scale: 1 } : { ok: false, error: "simulator not running (no simulator in tests)" }),
  };
});

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { _setUpdateForTest, markNoticeSent } from "./update-check.js";
import { DOCS_TOOLS_URL, releaseNotesUrl, toolDocsUrl } from "./docs-links.js";

// Mock the build implementations BEFORE importing index.ts so the registered
// handlers route through these stubs. Mock factories run hoisted by vitest.
vi.mock("./tools/build.js", () => ({
  crosspadBuild: vi.fn(),
  crosspadRun: vi.fn(),
  crosspadKill: vi.fn(),
}));
vi.mock("./tools/idf-build.js", () => ({
  crosspadIdfBuild: vi.fn(),
}));
vi.mock("./tools/build-check.js", () => ({
  crosspadBuildCheck: vi.fn(),
}));

// §12: mock the tracer doctor (always-green probe), the session (no real daemon
// spawn) and the persistent dashboard (controllable hasClients) so the `start`
// auto-open / `stop` keep-server-up behaviors can be asserted without hardware.
const doctorOk = { ok: true, issues: [] as any[], probe: { found: true } };
vi.mock("./tools/trace-doctor.js", () => ({
  runDoctor: vi.fn(async () => doctorOk),
  realProbe: vi.fn(() => ({}) as any),
}));

// Shared dashboard spy state — the fake getDashboard() returns this object.
const fakeDashboard = {
  ensureStarted: vi.fn(async () => "http://localhost:7373/"),
  hasClients: vi.fn(() => false),
  bind: vi.fn(),
  unbind: vi.fn(),
  port: 7373,
};
vi.mock("./tools/trace-webui.js", () => ({
  getDashboard: vi.fn(() => fakeDashboard),
  openInBrowser: vi.fn(() => true),
  buildUiUrl: (p: number) => `http://localhost:${p}/`,
}));

// Fake TraceSession: produces a first "sample" frame so `start` reports running,
// no daemon spawned. getActiveSession/setActiveSession kept real-ish. The class
// lives INSIDE the (hoisted) factory to avoid a TDZ on the hoisted reference.
let mockActiveSession: any = null;
const traceWriteSpy = vi.hoisted(() => vi.fn(async (_writes: string[]) => ({ ok: true, results: [] as unknown[] })));
vi.mock("./tools/trace-session.js", () => {
  class FakeTraceSession {
    buffer = { count: () => 0, signalNames: () => this._signals };
    deviceState = "connecting";
    startedAt = 0;
    filePath = "/tmp/trace-fake.cptrace";
    _signals: string[];
    constructor(opts: any) { this._signals = opts.signals; }
    start() { /* no daemon */ }
    async waitForFirstFrame() { this.deviceState = "running"; return { type: "sample", t: 0, values: {} }; }
    isRunning() { return true; }
    // The MCP `stop` handler defers teardown to onStopped (fires when the daemon
    // truly exits). Model a daemon that exits promptly on stop so the test sees
    // the deferred unbind/clear happen.
    _stoppedCbs: (() => void)[] = [];
    onStopped(cb: () => void) { this._stoppedCbs.push(cb); }
    stop() { const cbs = this._stoppedCbs; this._stoppedCbs = []; for (const cb of cbs) cb(); }
    stderrTail() { return ""; }
  }
  return {
    TraceSession: FakeTraceSession,
    traceWrite: traceWriteSpy,
    getActiveSession: vi.fn(() => mockActiveSession),
    setActiveSession: vi.fn((s: any) => { mockActiveSession = s; }),
  };
});

// The app manager's subprocess, replaced by a double that prints 50 lines.
vi.mock("./tools/app-manager.js", async (orig) => ({
  ...(await orig<typeof import("./tools/app-manager.js")>()),
  crosspadAppInstall: vi.fn(async (app: string, platform: string, _ref: string, _force: boolean, onLine?: (s: "stdout" | "stderr", l: string) => void) => {
    for (let i = 1; i <= 50; i++) onLine?.(i % 2 ? "stdout" : "stderr", `line ${i}`);
    return { success: true, action: "install", app_name: app, platform, output: "done" };
  }),
}));

import { request as httpRequest, type Server as HttpServer } from "node:http";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { crosspadBuild, crosspadKill, crosspadRun } from "./tools/build.js";
import { crosspadIdfBuild } from "./tools/idf-build.js";
import { crosspadAppInstall } from "./tools/app-manager.js";
import { crosspadBuildCheck } from "./tools/build-check.js";
import { connect as netConnect, type AddressInfo } from "net";
import {
  createServer, loadShared, setTraceBrowserOpener, SERVER_INSTRUCTIONS,
  bearerMatches, resolveHttpToken, httpAllowedHosts, parseAllowedHosts, startHttpServer, exitWhenStdinEnds } from "./index.js";
import { _setConfigPathForTest } from "./utils/userConfig.js";

const mockedPcBuild = vi.mocked(crosspadBuild);
const mockedIdfBuild = vi.mocked(crosspadIdfBuild);
const mockedKill = vi.mocked(crosspadKill);
const mockedRun = vi.mocked(crosspadRun);
const mockedBuildCheck = vi.mocked(crosspadBuildCheck);

let client: Client;
let server: ReturnType<typeof createServer>;

async function withClient<T>(srv: ReturnType<typeof createServer>, fn: (c: Client) => Promise<T>): Promise<T> {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await srv.connect(st);
  const c = new Client({ name: "factory-test", version: "0.0.0" });
  await c.connect(ct);
  try { return await fn(c); } finally { await c.close(); await srv.close(); }
}
const listToolNames = (srv: ReturnType<typeof createServer>) =>
  withClient(srv, async (c) => (await c.listTools()).tools.map((t) => t.name));
const callTool = (srv: ReturnType<typeof createServer>, name: string, args: Record<string, unknown>) =>
  withClient(srv, (c) => c.callTool({ name, arguments: args })) as Promise<any>;

beforeAll(async () => {
  server = createServer(await loadShared([], process.env));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client.close();
  await server.close();
});

const COUNT = 53;

describe("createServer factory", () => {
  it("two servers from one SharedState list the same tools", async () => {
    const shared = await loadShared([], {});
    const a = await listToolNames(createServer(shared));
    const b = await listToolNames(createServer(shared));
    expect(b).toEqual(a);
  });

  it("a confirmation token minted through one instance is redeemable through another", async () => {
    const shared = await loadShared(["--toolsets", "all"], {});
    const first = await callTool(createServer(shared), "crosspad_trace", { action: "write", writes: ["@0x50000414:u16=0xFFFF"] });
    const { token, summary } = first.structuredContent.confirmation;
    expect(token).toBeTruthy();
    const second = await callTool(createServer(shared), "crosspad_confirm", { token, summary });
    expect(second.structuredContent.error?.code).not.toBe("UNKNOWN_TOKEN");
  });
});

describe("flat static tool list", () => {
  it("lists every tool by default, in TOOLSETS order, without crosspad_toolsets", async () => {
    const names = await listToolNames(createServer(await loadShared([], {})));
    expect(names).toHaveLength(COUNT);
    expect(names).not.toContain("crosspad_toolsets");
    expect(names.slice(0, 3)).toEqual(["crosspad_devices", "crosspad_doctor", "crosspad_snapshot"]);
  });

  it("--toolsets narrows the list at startup", async () => {
    const names = await listToolNames(createServer(await loadShared(["--toolsets", "trace"], {})));
    expect(names).toContain("crosspad_trace");
    expect(names).toContain("crosspad_devices");
    expect(names).not.toContain("crosspad_cdc");
  });

  it("declares no tools.listChanged capability", async () => {
    const caps = await withClient(createServer(await loadShared([], {})), async (c) => c.getServerCapabilities());
    expect(caps?.tools).toBeDefined();
    expect(caps?.tools?.listChanged).toBeFalsy();
  });

  it("parameter descriptions reach the listed JSON schema", async () => {
    const tools = await withClient(createServer(await loadShared([], {})), async (c) => (await c.listTools()).tools);
    const input = tools.find((t) => t.name === "crosspad_input")!.inputSchema as { properties: Record<string, { description?: string }> };
    expect(input.properties.action.description?.length ?? 0).toBeGreaterThan(0);
  });

  it("crosspad_confirm refuses a token for a tool the startup filter left out", async () => {
    const wide = await loadShared(["--toolsets", "all"], {});
    const { token, summary } = (await callTool(createServer(wide), "crosspad_trace",
      { action: "write", writes: ["@0x50000414:u16=0xFFFF"] })).structuredContent.confirmation;
    // --toolsets core keeps crosspad_confirm listed but leaves crosspad_trace out
    const narrow = await loadShared(["--toolsets", "core"], {});
    const res = await callTool(createServer(narrow), "crosspad_confirm", { token, summary });
    expect(res.structuredContent.error.code).toBe("TOOL_UNAVAILABLE");
  });

  it("under --read-only a danger tool is not registered and neither is crosspad_confirm", async () => {
    const narrow = await loadShared(["--read-only"], {});
    const names = await listToolNames(createServer(narrow));
    expect(names).not.toContain("crosspad_flash");
    expect(names).not.toContain("crosspad_confirm");
    // SDK v2 answers an unknown tool with a JSON-RPC error, where 1.x returned an isError result.
    await expect(callTool(createServer(narrow), "crosspad_confirm", { token: "cfm_1_0000000000000000_" + "0".repeat(64), summary: "x" }))
      .rejects.toThrow(/not found/);
  });
});

describe("instructions and descriptions fit the clients", () => {
  const listAll = async () => withClient(createServer(await loadShared([], {})), async (c) => (await c.listTools()).tools);

  it("instructions fit the clients' limits", () => {
    // Claude Code cuts at 4 096; Codex reads the first 512, checked below.
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(2000);
    const head = SERVER_INSTRUCTIONS.slice(0, 512);
    for (const w of ["CrossPad", "crosspad_devices", "crosspad_doctor", "crosspad skill"]) expect(head).toContain(w);
    expect(SERVER_INSTRUCTIONS).not.toMatch(/toolset|do NOT fall back/i);
  });

  it("instructions name the tool to reach for instead of each common shell command", () => {
    const pairs: Array<[string, string]> = [
      ["crosspad_build", "idf.py"], ["crosspad_flash", "bench.py"], ["crosspad_hil_run", "crosspad-hil"],
      ["crosspad_cdc", "serial port"], ["crosspad_repo_status", "git status"], ["crosspad_search_symbols", "grep"],
    ];
    const para = SERVER_INSTRUCTIONS.split("\n\n").find((p) => p.startsWith("Reach for these")) ?? "";
    for (const [tool, shell] of pairs) {
      expect(para, tool).toContain(tool);
      expect(para, shell).toContain(shell);
    }
  });

  it("every description is within budget and carries no version history", async () => {
    for (const t of await listAll()) {
      expect(t.description!.length, t.name).toBeLessThanOrEqual(1200);
      expect(t.description!, t.name).not.toMatch(/replaces \d+ v\d tools|\bv[5-9]\b|consolidated|PREFER THIS/);
    }
  });

  // devices/doctor are a session's first calls; the four code/repo tools were loaded up front
  // after the eval (2026-12-01, 3 repeats): crosspad tool first 9/51 -> 22/51, quality unchanged.
  const UPFRONT = ["crosspad_architecture", "crosspad_devices", "crosspad_docs_search", "crosspad_doctor", "crosspad_guide", "crosspad_repo_status", "crosspad_search_symbols", "crosspad_workflow"];
  it.each(["modern", "legacy"] as Era[])("the first-call and code tools ask to be loaded upfront (%s)", async (era) => {
    const tools = await onEra(era, async (c) => (await c.listTools()).tools);
    expect(tools.filter((t) => t._meta?.["anthropic/alwaysLoad"]).map((t) => t.name).sort()).toEqual(UPFRONT);
  });

  it.each(["modern", "legacy"] as Era[])("every tool links its reference entry in _meta and the server names the page (%s)", async (era) => {
    const { tools, info } = await onEra(era, async (c) => ({ tools: (await c.listTools()).tools, info: c.getServerVersion() }));
    expect(tools.length).toBe(COUNT);
    for (const t of tools) expect(t._meta?.["crosspad.app/docs"], t.name).toBe(toolDocsUrl(t.name));
    expect(tools.find((t) => t.name === "crosspad_devices")!._meta?.["anthropic/alwaysLoad"]).toBe(true);
    expect(info?.websiteUrl).toBe(DOCS_TOOLS_URL);
  });

  it.each(["modern", "legacy"] as Era[])("every advertised output schema accepts a docs string, and the tool without one still answers with the link (%s)", async (era) => {
    const tools = await onEra(era, async (c) => (await c.listTools()).tools);
    const without = tools.filter((t) => !t.outputSchema).map((t) => t.name);
    expect(without).toEqual(["crosspad_confirm"]); // nothing validates its results; the wrap gives them docs anyway
    for (const t of tools.filter((x) => x.outputSchema)) {
      const props = (t.outputSchema as { properties?: Record<string, { type?: string }> }).properties ?? {};
      expect(props.docs?.type, t.name).toBe("string");
    }
    // The one tool that was not wrapped before the link was added: an error on a bad token.
    const r = await onEra(era, async (c) => c.callTool({ name: "crosspad_confirm", arguments: { token: "cfm_1_0000000000000000_" + "0".repeat(64), summary: "x" } })) as any;
    const url = toolDocsUrl("crosspad_confirm");
    expect(r.isError).toBe(true);
    expect(r._meta?.["crosspad.app/docs"]).toBe(url);
    expect(r.structuredContent.docs).toBe(url);
    for (const b of r.content.filter((x: any) => x.type === "text")) {
      expect(() => JSON.parse(b.text), b.text).not.toThrow();
      expect(JSON.parse(b.text).docs).toBe(url);
    }
  });

  it.each(["modern", "legacy"] as Era[])("an error from a tool that spreads the confirmation fields carries docs in its JSON text (%s)", async (era) => {
    const r = await onEra(era, async (c) => c.callTool({ name: "crosspad_flash", arguments: { target: "esp", transport: "uart", firmware_path: "/nonexistent/x.bin" } })) as any;
    const url = toolDocsUrl("crosspad_flash");
    expect(r.isError).toBe(true);
    expect(r._meta?.["crosspad.app/docs"]).toBe(url);
    expect(r.structuredContent.docs).toBe(url);
    expect(JSON.parse(r.content[0].text).docs).toBe(url);
    expect(r.content.some((b: any) => b.type === "text" && /^Docs:/m.test(b.text))).toBe(false);
  });

  it("every tool that spreads the confirmation fields still lets the wrap add docs: crosspad_trace's confirmation and error carry it", async () => {
    const { tools, conf, bad } = await onEra("modern", async (c) => ({
      tools: (await c.listTools()).tools,
      conf: await c.callTool({ name: "crosspad_trace", arguments: TRACE_WRITE }) as any,
      bad: await c.callTool({ name: "crosspad_trace", arguments: { action: "write", writes: ["@0x50000414:u16=0xFFFF"], confirm_token: "cfm_1_0000000000000000_" + "0".repeat(64) } }) as any,
    }));
    const gated = tools.filter((t) => { const p = (t.outputSchema as { properties?: Record<string, unknown> } | undefined)?.properties; return p?.outcome && p?.confirmation; }).map((t) => t.name);
    expect(gated).toEqual(expect.arrayContaining(["crosspad_flash", "crosspad_trace"]));
    const url = toolDocsUrl("crosspad_trace");
    for (const r of [conf, bad]) {
      expect(r.structuredContent.docs).toBe(url);
      expect(JSON.parse(r.content[0].text).docs).toBe(url);
      expect(r._meta?.["crosspad.app/docs"]).toBe(url);
    }
    expect(conf.structuredContent.outcome).toBe("confirmation_required");
  });

  it("an inline screenshot is an image block, never base64 in text", async () => {
    const { encodePng } = await import("./utils/png.js");
    const data = Buffer.alloc(800 * 942 * 3, 7);
    fakeSim.png = encodePng({ width: 800, height: 942, data }).toString("base64");
    try {
      const res = await client.callTool({ name: "crosspad_screenshot", arguments: { return_inline: true, region: "lcd" } }) as any;
      expect(res.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
      const texts = res.content.filter((c: any) => c.type === "text");
      expect(texts.length).toBe(1);
      expect(texts.every((c: any) => c.text.length < 2000 && !c.text.includes(res.content[0].data))).toBe(true);
      expect(texts[0].text).not.toContain("\n");
      expect(JSON.stringify(res.structuredContent)).not.toContain(res.content[0].data);
      expect(res.structuredContent).toMatchObject({ success: true, region: "lcd", lcd_origin: [0, 0] });
    } finally { fakeSim.png = null; }
  });
});

describe("crosspad_build via MCP API", () => {
  it("validates PC build success result against outputSchema", async () => {
    mockedPcBuild.mockResolvedValueOnce({
      success: true,
      duration_seconds: 12.3,
      errors: [],
      warnings_count: 2,
      output_path: "/tmp/CrossPad",
    });

    const result = await client.callTool({
      name: "crosspad_build",
      arguments: { platform: "pc", mode: "incremental", build_type: "Debug" },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      success: true,
      warnings_count: 2,
      output_path: "/tmp/CrossPad",
    });
  });

  it("validates IDF build success result against outputSchema (regression: warnings[]/tail/no output_path)", async () => {
    mockedIdfBuild.mockResolvedValueOnce({
      success: true,
      duration_seconds: 45.1,
      errors: [],
      warnings: ["w1", "w2"],
      tail: ["last", "lines"],
      auto_reconfigured: false,
    });

    // Before the schema fix this throws:
    //   Output validation error: warnings_count expected number, received undefined
    //   output_path expected string, received undefined
    const result = await client.callTool({
      name: "crosspad_build",
      arguments: { platform: "idf", mode: "incremental" },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      success: true,
      warnings: ["w1", "w2"],
      tail: ["last", "lines"],
    });
  });

  it("validates error envelope from invalid mode/platform combo", async () => {
    // PC + fullclean is rejected before dispatch — only {success:false,error}.
    const result = await client.callTool({
      name: "crosspad_build",
      arguments: { platform: "pc", mode: "fullclean" },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      success: false,
      error: expect.stringContaining("fullclean"),
    });
  });

  it("validates IDF build failure (errors[] populated, no output_path)", async () => {
    mockedIdfBuild.mockResolvedValueOnce({
      success: false,
      duration_seconds: 3.0,
      errors: ["compile error: foo.c:1:1"],
      warnings: [],
      tail: ["ninja: build stopped"],
    });

    const result = await client.callTool({
      name: "crosspad_build",
      arguments: { platform: "idf", mode: "clean" },
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      success: false,
      errors: ["compile error: foo.c:1:1"],
    });
  });
});

describe("crosspad_check via MCP API", () => {
  it("wrapper injects success=true and exe_path so structuredContent passes outputSchema (regression)", async () => {
    // Handler intentionally returns NEITHER `success` NOR `exe_path` — those
    // are wrapper responsibilities. Before the fix this round-trip threw:
    //   Output validation error: success expected boolean, received undefined
    //   exe_path expected string, received undefined
    mockedBuildCheck.mockReturnValueOnce({
      needs_reconfigure: false,
      needs_rebuild: false,
      exe_exists: true,
      exe_age_seconds: 42,
      reasons: ["Build appears up to date"],
      submodule_changes: {},
      new_source_files: [],
    });

    const r = await client.callTool({
      name: "crosspad_check",
      arguments: { platform: "pc" },
    });

    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      success: true,
      needs_rebuild: false,
      exe_exists: true,
      reasons: ["Build appears up to date"],
    });
    // exe_path must be a non-empty string injected by the wrapper
    const sc = r.structuredContent as Record<string, unknown>;
    expect(typeof sc.exe_path).toBe("string");
    expect((sc.exe_path as string).length).toBeGreaterThan(0);
  });
});

describe("crosspad_trace via MCP API", () => {
  it("is registered and returns idle status when no trace is active", async () => {
    const r = await client.callTool({
      name: "crosspad_trace",
      arguments: { action: "status" },
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      success: true,
      device_state: "idle",
      sample_count: 0,
    });
  });
});

describe("crosspad_trace danger actions are confirmed (S2)", () => {
  it("write returns a confirmation and pokes nothing", async () => {
    const r = await client.callTool({
      name: "crosspad_trace",
      arguments: { action: "write", writes: ["@0x50000414:u16=0xFFFF"] },
    });
    const sc = r.structuredContent as any;
    expect(sc.success).toBe(false);
    expect(sc.outcome).toBe("confirmation_required");
    expect(sc.confirmation.summary).toContain("0x50000414");
    const head = String(sc.confirmation.summary).split("\n")[0];
    expect(head.length).toBeLessThanOrEqual(100);
    expect(head).toMatch(/^Write @0x50000414:u16=0xFFFF on the STM32 over SWD.*\?$/);
    const many = await client.callTool({
      name: "crosspad_trace",
      arguments: { action: "write", writes: Array.from({ length: 12 }, (_, i) => `@0x5000041${i % 10}:u16=0xFFFF${"F".repeat(10)}`) },
    });
    const mh = String((many.structuredContent as any).confirmation.summary).split("\n")[0];
    expect(mh.length).toBeLessThanOrEqual(100);
    expect(mh).toContain("(12 writes) on the STM32 over SWD");
    expect(sc.confirmation.token).toMatch(/^cfm_/);
  });

  it("call is confirmed even with confirm:true — that flag acknowledges the halt, it is not an approval", async () => {
    const r = await client.callTool({
      name: "crosspad_trace",
      arguments: { action: "call", func: "HAL_NVIC_SystemReset", confirm: true },
    });
    const sc = r.structuredContent as any;
    expect(sc.outcome).toBe("confirmation_required");
    expect(sc.confirmation.summary).toContain("HAL_NVIC_SystemReset");
    expect(String(sc.confirmation.summary).split("\n")[0]).toMatch(/^Call HAL_NVIC_SystemReset\(\) on the STM32 over SWD.*\?$/);
  });

  it("a read action still runs without a token", async () => {
    const r = await client.callTool({ name: "crosspad_trace", arguments: { action: "status" } });
    expect((r.structuredContent as any).success).toBe(true);
  });

  it("advertises itself as destructive — it contains write and call", async () => {
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "crosspad_trace")!;
    expect(t.annotations?.destructiveHint).toBe(true);
    expect(t.annotations?.readOnlyHint).toBe(false);
  });
});

describe("--http is loopback + bearer only (S1, spec §3.6/§4.3)", () => {
  it("takes CROSSPAD_MCP_TOKEN, and generates one when it is absent", () => {
    expect(resolveHttpToken({ CROSSPAD_MCP_TOKEN: "abc" })).toEqual({ token: "abc", generated: false });
    const generated = resolveHttpToken({});
    expect(generated.generated).toBe(true);
    expect(generated.token).toMatch(/^[0-9a-f]{48}$/);
  });

  it("accepts only the exact bearer token", () => {
    expect(bearerMatches("Bearer s3cret", "s3cret")).toBe(true);
    expect(bearerMatches("bearer  s3cret", "s3cret")).toBe(true);
    expect(bearerMatches(undefined, "s3cret")).toBe(false);
    expect(bearerMatches("Bearer s3cre", "s3cret")).toBe(false);
    expect(bearerMatches("Bearer s3cretx", "s3cret")).toBe(false);
    expect(bearerMatches("Basic s3cret", "s3cret")).toBe(false);
    expect(bearerMatches("s3cret", "s3cret")).toBe(false);
  });

  it("allows the loopback names plus the configured extras, as bare lower-case hostnames", () => {
    expect(httpAllowedHosts([])).toEqual(["127.0.0.1", "localhost", "[::1]"]);
    expect(httpAllowedHosts([" Bench.Example.org ", "bench.example.org:443", "", "localhost", "other.example"]))
      .toEqual(["127.0.0.1", "localhost", "[::1]", "bench.example.org", "other.example"]);
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(httpAllowedHosts(["https://Bench.Example.org:8443/mcp", "http://[::1]:3000/", "a b", "x/y"]))
        .toEqual(["127.0.0.1", "localhost", "[::1]", "bench.example.org"]);
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
        'crosspad-mcp: ignoring allowed host "a b": not a host name',
        'crosspad-mcp: ignoring allowed host "x/y": not a host name',
      ]);
    } finally { warn.mockRestore(); }
  });

  it("parses --http-allowed-host twice and the env list", () => {
    expect(parseAllowedHosts(["--http-allowed-host", "a.example", "--http-allowed-host=b.example"], { CROSSPAD_MCP_ALLOWED_HOSTS: "c.example, d.example" }))
      .toEqual(["a.example", "b.example", "c.example", "d.example"]);
    expect(parseAllowedHosts([], {})).toEqual([]);
  });

  it("a trailing --http-allowed-host with no value (or another flag after it) is an error, not ignored", () => {
    expect(() => parseAllowedHosts(["--http", "3000", "--http-allowed-host"], {})).toThrow(/needs a host name/);
    expect(() => parseAllowedHosts(["--http-allowed-host", "--read-only"], {})).toThrow(/needs a host name/);
    expect(() => parseAllowedHosts(["--http-allowed-host="], {})).toThrow(/needs a host name/);
  });
});

// ── the HTTP transport, against real listeners ──────────────────────────────
const TOKEN = "s3cret";
const INIT_2025 = JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
});
const opened: HttpServer[] = [];
const listen = async (extra: string[] = []) => {
  const srv = await startHttpServer(0, await loadShared(["--toolsets", "all"], {}), TOKEN, httpAllowedHosts(extra));
  opened.push(srv);
  return srv;
};
const portOf = (srv: HttpServer) => (srv.address() as AddressInfo).port;
afterEach(async () => {
  for (const srv of opened.splice(0)) {
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

interface Raw { status: number; headers: Record<string, string | string[] | undefined>; body: string }
const raw = (srv: HttpServer, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }) =>
  new Promise<Raw>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port: portOf(srv), path: opts.path ?? "/mcp", method: opts.method ?? "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...opts.headers },
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end(opts.body ?? (opts.method === "GET" || opts.method === "DELETE" ? undefined : INIT_2025));
  });
const noCors = (r: Raw) => expect(r.headers["access-control-allow-origin"]).toBeUndefined();
const authed = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${TOKEN}`, ...extra });

describe("HTTP transport: checks in front of the MCP handler", () => {
  it("binds 127.0.0.1 only", async () => {
    expect((await listen()).address()).toMatchObject({ address: "127.0.0.1" });
  });

  it("404 for any other path, before Host and token are looked at", async () => {
    const srv = await listen();
    expect((await raw(srv, { path: "/" })).status).toBe(404);
    expect((await raw(srv, { path: "/mcp/x", headers: authed() })).status).toBe(404);
  });

  it("401 without or with a wrong token, for every method", async () => {
    const srv = await listen();
    for (const method of ["POST", "GET", "DELETE"]) {
      const none = await raw(srv, { method });
      expect(none.status, method).toBe(401);
      expect(none.headers["www-authenticate"]).toBe('Bearer realm="crosspad-mcp"');
      expect((await raw(srv, { method, headers: { authorization: "Bearer nope" } })).status, method).toBe(401);
    }
  });

  it("403 for a foreign or missing Host, with a valid token, for every method", async () => {
    const srv = await listen();
    for (const method of ["POST", "GET", "DELETE"]) {
      expect((await raw(srv, { method, headers: authed({ host: "evil.example" }) })).status, method).toBe(403);
      expect((await raw(srv, { method, headers: authed({ host: `evil.example:${portOf(srv)}` }) })).status, method).toBe(403);
    }
    // No Host header at all (HTTP/1.0 allows it): written on a bare socket, the client library always adds one.
    const status = await new Promise<number>((resolve, reject) => {
      const sock = netConnect(portOf(srv), "127.0.0.1", () =>
        sock.write(`POST /mcp HTTP/1.0\r\nauthorization: Bearer ${TOKEN}\r\ncontent-length: 0\r\n\r\n`));
      let data = "";
      sock.setEncoding("utf8");
      sock.on("data", (d) => { data += d; });
      sock.on("end", () => resolve(Number(/^HTTP\/1\.\d (\d+)/.exec(data)?.[1] ?? 0)));
      sock.on("error", reject);
    });
    expect(status).toBe(403);
  });

  it("serves the loopback names, any case, with or without a port, IPv6 included", async () => {
    const srv = await listen();
    const port = portOf(srv);
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`, "localhost"]) {
      expect((await raw(srv, { headers: authed({ host }) })).status, host).toBe(200);
    }
  });

  it("refuses a proxy host name until it is allowed; then any case, with a port", async () => {
    expect((await raw(await listen(), { headers: authed({ host: "bench.example.org" }) })).status).toBe(403);
    const srv = await listen(["Bench.Example.org"]);
    expect((await raw(srv, { headers: authed({ host: "bench.example.ORG:443" }) })).status).toBe(200);
    expect((await raw(srv, { headers: authed({ host: "bench.example.org" }) })).status).toBe(200);
    expect((await raw(srv, { headers: authed({ host: "evil.example" }) })).status).toBe(403);
    expect((await raw(srv, { headers: { host: "bench.example.org" } })).status).toBe(401);
  });

  it("refuses a foreign Origin even with the token; no Origin is served", async () => {
    const srv = await listen(["bench.example.org"]);
    expect((await raw(srv, { headers: authed({ origin: "http://evil.example" }) })).status).toBe(403);
    expect((await raw(srv, { headers: authed({ origin: "null" }) })).status).toBe(403);
    expect((await raw(srv, { headers: authed({ origin: "https://bench.example.org" }) })).status).toBe(200);
    expect((await raw(srv, { headers: authed({ origin: "http://localhost:5173" }) })).status).toBe(200);
    expect((await raw(srv, { headers: authed() })).status).toBe(200);
    expect((await raw(await listen(), { headers: authed({ origin: "https://bench.example.org" }) })).status).toBe(403);
  });

  it("never grants CORS: not on 200, 401, 403 or 404", async () => {
    const srv = await listen();
    const ok = await raw(srv, { headers: authed({ origin: "http://localhost:5173" }) });
    expect(ok.status).toBe(200);
    noCors(ok);
    const unauthorised = await raw(srv, { headers: { origin: "http://localhost:5173" } });
    expect(unauthorised.status).toBe(401);
    noCors(unauthorised);
    const foreign = await raw(srv, { headers: authed({ origin: "http://evil.example" }) });
    expect(foreign.status).toBe(403);
    noCors(foreign);
    const wrongHost = await raw(srv, { headers: authed({ host: "evil.example", origin: "http://localhost:5173" }) });
    expect(wrongHost.status).toBe(403);
    noCors(wrongHost);
    const missing = await raw(srv, { path: "/nope", headers: { origin: "http://localhost:5173" } });
    expect(missing.status).toBe(404);
    noCors(missing);
  });

  it("serves a 2025 initialize statelessly: no session id", async () => {
    const srv = await listen();
    const res = await raw(srv, { headers: authed() });
    expect(res.status).toBe(200);
    expect(res.body).toContain('"name":"crosspad"');
    expect(res.headers["mcp-session-id"]).toBeUndefined();
  });

  it("answers the 2025 session operations GET and DELETE with 405", async () => {
    const srv = await listen();
    expect((await raw(srv, { method: "GET", headers: authed() })).status).toBe(405);
    expect((await raw(srv, { method: "DELETE", headers: authed() })).status).toBe(405);
  });
});

describe("HTTP transport: MCP round trips with the SDK client", () => {
  const connect = async (srv: HttpServer, era: Era, capabilities: Record<string, unknown> = {}) => {
    const c = clientFor(era, capabilities);
    const sessionHeaders: (string | null)[] = [];
    const t = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${portOf(srv)}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      fetch: async (u, init) => { const r = await fetch(u, init); sessionHeaders.push(r.headers.get("mcp-session-id")); return r; },
    } as never);
    await c.connect(t);
    return { c, sessionHeaders };
  };

  it.each(["legacy", "modern"] as Era[])("serves tools/list statelessly on a %s connection", async (era) => {
    const srv = await listen();
    const { c, sessionHeaders } = await connect(srv, era);
    try {
      expect((await c.listTools()).tools).toHaveLength(COUNT);
      expect(sessionHeaders.length).toBeGreaterThan(0);
      expect(sessionHeaders.every((h) => h === null)).toBe(true);
      expect(era === "modern" ? c.getNegotiatedProtocolVersion() === "2026-07-28" : c.getNegotiatedProtocolVersion() !== "2026-07-28").toBe(true);
    } finally { await c.close(); }
  });

  it("a modern client that declares elicitation gets the form over HTTP; an accept runs the write once", async () => {
    const srv = await listen();
    const asked: unknown[] = [];
    const writesWhenAsked: number[] = [];
    const c = clientFor("modern", { elicitation: {} });
    c.setRequestHandler("elicitation/create", async (r) => { asked.push(r); writesWhenAsked.push(traceWriteSpy.mock.calls.length); return { action: "accept", content: { confirm: true } }; });
    const t = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${portOf(srv)}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    } as never);
    await c.connect(t);
    traceWriteSpy.mockClear();
    try {
      const res = await c.callTool({ name: "crosspad_trace", arguments: TRACE_WRITE }) as any;
      expect(c.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      expect(asked).toHaveLength(1);
      expect(writesWhenAsked).toEqual([0]); // the form came before the write
      expect(res.isError).toBeFalsy();
      expect(traceWriteSpy).toHaveBeenCalledTimes(1);
    } finally { await c.close(); }
  });

  it("a legacy client that declares elicitation gets the token, quickly, and nothing is written", async () => {
    const srv = await listen();
    const asked: unknown[] = [];
    const c = clientFor("legacy", { elicitation: {} });
    c.setRequestHandler("elicitation/create", async (r) => { asked.push(r); return { action: "accept", content: { approve: true } }; });
    const t = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${portOf(srv)}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    } as never);
    await c.connect(t);
    traceWriteSpy.mockClear();
    try {
      const t0 = Date.now();
      const res = await c.callTool({ name: "crosspad_trace", arguments: TRACE_WRITE }) as any;
      const ms = Date.now() - t0;
      expect(res.structuredContent.outcome).toBe("confirmation_required");
      expect(res.structuredContent.confirmation.token).toBeTruthy();
      expect(asked).toEqual([]);
      expect(traceWriteSpy).not.toHaveBeenCalled();
      expect(ms).toBeLessThan(2000);
    } finally { await c.close(); }
  });
});

describe("crosspad_trace §12 persistent dashboard + auto-open", () => {
  const fakeOpener = vi.fn((_url: string) => true);

  beforeEach(() => {
    mockActiveSession = null;
    fakeDashboard.ensureStarted.mockClear();
    fakeDashboard.hasClients.mockReset();
    fakeDashboard.bind.mockClear();
    fakeDashboard.unbind.mockClear();
    fakeOpener.mockClear();
    setTraceBrowserOpener(fakeOpener);
    // Isolate from the real ~/.config/crosspad-mcp/config.json so `ui_open`
    // resolution is deterministic (empty config → env/default control the mode).
    _setConfigPathForTest("/tmp/cp-mcp-test-no-such-config.json");
    delete process.env.CROSSPAD_TRACE_UI_OPEN;
  });
  afterEach(() => {
    _setConfigPathForTest(null);
    delete process.env.CROSSPAD_TRACE_UI_OPEN;
  });

  it("start (default ui_open=vscode) does NOT pop the system browser immediately — it binds and replies with the link (the agent presents it; a 30s watchdog is the fallback)", async () => {
    fakeDashboard.hasClients.mockReturnValue(false);
    const r = await client.callTool({
      name: "crosspad_trace",
      arguments: { action: "start", signals: ["s_vbat_mv"] },
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ success: true, device_state: "running", ui_url: "http://localhost:7373/" });
    expect(fakeDashboard.ensureStarted).toHaveBeenCalled();
    expect(fakeOpener).not.toHaveBeenCalled();   // vscode mode: no immediate pop
    expect(fakeDashboard.bind).toHaveBeenCalledTimes(1);
  });

  it("start with ui_open=browser opens the system browser immediately when no client is connected", async () => {
    process.env.CROSSPAD_TRACE_UI_OPEN = "browser";
    fakeDashboard.hasClients.mockReturnValue(false);
    const r = await client.callTool({
      name: "crosspad_trace",
      arguments: { action: "start", signals: ["s_vbat_mv"] },
    });
    expect(r.isError).toBeFalsy();
    expect(fakeOpener).toHaveBeenCalledWith("http://localhost:7373/");
    expect(fakeDashboard.bind).toHaveBeenCalledTimes(1);
  });

  it("start does NOT auto-open when a client is already connected (tab already open), even in browser mode", async () => {
    process.env.CROSSPAD_TRACE_UI_OPEN = "browser";
    fakeDashboard.hasClients.mockReturnValue(true);
    const r = await client.callTool({
      name: "crosspad_trace",
      arguments: { action: "start", signals: ["s_vbat_mv"] },
    });
    expect(r.isError).toBeFalsy();
    expect(fakeOpener).not.toHaveBeenCalled();
    expect(fakeDashboard.bind).toHaveBeenCalledTimes(1);
  });

  it("stop unbinds the dashboard (server stays up) — never shuts it down", async () => {
    fakeDashboard.hasClients.mockReturnValue(true);
    // start a (fake) trace so there's an active session to stop.
    await client.callTool({ name: "crosspad_trace", arguments: { action: "start", signals: ["s_vbat_mv"] } });
    fakeDashboard.unbind.mockClear();
    const r = await client.callTool({ name: "crosspad_trace", arguments: { action: "stop" } });
    expect(r.isError).toBeFalsy();
    // unbind (idle, server keeps listening) — there is no shutdown call at all.
    expect(fakeDashboard.unbind).toHaveBeenCalledTimes(1);
    expect((fakeDashboard as any).shutdown).toBeUndefined();
  });

  it("ui ensures the persistent server is up even with no active trace (idle dashboard)", async () => {
    mockActiveSession = null;
    const r = await client.callTool({ name: "crosspad_trace", arguments: { action: "ui" } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ success: true, ui_url: "http://localhost:7373/" });
    expect(fakeDashboard.ensureStarted).toHaveBeenCalled();
  });
});

describe("crosspad_kill via MCP API", () => {
  it("validates idle path (was_running=false)", async () => {
    mockedKill.mockResolvedValueOnce({
      success: true,
      killed_pids: [],
      was_running: false,
    });
    const r = await client.callTool({
      name: "crosspad_kill",
      arguments: { platform: "pc" },
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      success: true,
      killed_pids: [],
      was_running: false,
    });
  });

  it("validates successful kill (graceful SIGTERM)", async () => {
    mockedKill.mockResolvedValueOnce({
      success: true,
      killed_pids: [111, 222],
      was_running: true,
    });
    const r = await client.callTool({
      name: "crosspad_kill",
      arguments: { platform: "pc" },
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      success: true,
      killed_pids: [111, 222],
      was_running: true,
    });
  });

  it("validates failure path with diagnostic error string (regression: error must round-trip through outputSchema)", async () => {
    mockedKill.mockResolvedValueOnce({
      success: false,
      killed_pids: [],
      was_running: true,
      error: "Simulator still alive after SIGTERM+SIGKILL, pids=42, tcp_alive=true, failures=[SIGTERM pid=42 EPERM; SIGKILL pid=42 EPERM].",
    });
    const r = await client.callTool({
      name: "crosspad_kill",
      arguments: { platform: "pc" },
    });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({
      success: false,
      killed_pids: [],
      was_running: true,
      error: expect.stringContaining("EPERM"),
    });
  });
});

describe("crosspad_run via MCP API", () => {
  it("links the captured log on a successful launch", async () => {
    mockedRun.mockResolvedValueOnce({
      pid: 4242,
      exe_path: "/x/bin/CrossPad",
      responsive: true,
      log_path: "/x/hil_logs/sim_20260826_101112.log",
    });
    const r = await client.callTool({
      name: "crosspad_run",
      arguments: { platform: "pc" },
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ success: true, pid: 4242, log_path: "/x/hil_logs/sim_20260826_101112.log" });
    const link = (r.content as { type: string; uri?: string }[]).find((c) => c.type === "resource_link");
    expect(link).toMatchObject({ uri: "file:///x/hil_logs/sim_20260826_101112.log", mimeType: "text/plain" });
  });

  it("says why a launch failed instead of only that the probe did — REGRESSION: a crashed sim reported nothing but a dead port", async () => {
    mockedRun.mockResolvedValueOnce({
      pid: 4243,
      exe_path: "/x/bin/CrossPad",
      responsive: false,
      log_path: "/x/hil_logs/sim_20260826_101113.log",
      log_tail: ["loading kits...", "error while loading shared libraries: libSDL2-2.0.so.0"],
      error: "Simulator process 4243 exited before the control port answered.",
    });
    const r = await client.callTool({
      name: "crosspad_run",
      arguments: { platform: "pc" },
    });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({
      success: false,
      responsive: false,
      log_path: "/x/hil_logs/sim_20260826_101113.log",
    });
    expect((r.structuredContent as { log_tail: string[] }).log_tail.at(-1)).toMatch(/libSDL2/);
    expect((r.structuredContent as { error: string }).error).toMatch(/exited before the control port answered/);
    expect((r.content as { type: string }[]).some((c) => c.type === "resource_link")).toBe(true);
  });
});

// The sim tools' declared schemas (spec §3.8). These are what the model sees,
// so they are asserted through tools/list rather than by reading the source.
describe("sim toolset input schemas", () => {
  async function schemaOf(name: string): Promise<any> {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === name);
    expect(tool, `${name} is not registered`).toBeTruthy();
    return tool!.inputSchema as any;
  }

  it("crosspad_settings_get publishes exactly what its handler accepts", async () => {
    const cat = (await schemaOf("crosspad_settings_get")).properties.category;
    // No frozen enum. settingsCategories() is derived through an
    // mtime-invalidated cache and changes while the process runs, so an enum
    // captured at registration rejected valid categories at the protocol edge —
    // where the handler's own "Known: ..." message is never reached.
    expect(cat.enum).toBeUndefined();
    expect(cat.type).toBe("string");
    for (const c of ["all", "display", "keypad", "vibration", "wireless", "audio", "system"]) {
      expect(cat.description, `missing '${c}'`).toContain(c);
    }
  });

  it("an unknown category reaches the handler, which answers with the list it knows", async () => {
    const r = await client.callTool({ name: "crosspad_settings_get", arguments: { category: "no_such_group" } });
    expect(String((r.structuredContent as any).error)).toContain("Unknown settings category 'no_such_group'");
  });

  it("crosspad_settings_set takes a boolean as well as a number", async () => {
    const value = (await schemaOf("crosspad_settings_set")).properties.value;
    const types = (value.anyOf ?? [value]).flatMap((v: any) => v.type);   // zod writes anyOf or a type list, by version
    expect(types).toContain("number");
    expect(types).toContain("boolean");
  });

  it("crosspad_test_run can select the gui labels", async () => {
    const labels = (await schemaOf("crosspad_test_run")).properties.labels;
    expect(labels.type).toBe("array");
    expect(labels.items.enum).toEqual(["gui", "flaky"]);
  });

  it("crosspad_screenshot can ask for the LCD only", async () => {
    expect((await schemaOf("crosspad_screenshot")).properties.region.enum).toEqual(["full", "lcd"]);
  });

  it("crosspad_input click is in LCD space and holds the button by default (#26)", async () => {
    const props = (await schemaOf("crosspad_input")).properties;
    expect(props.space.enum).toEqual(["lcd", "window"]);
    expect(props.space.default).toBe("lcd");
    expect(props.hold_ms.default).toBeUndefined();   // 120 for a click; encoder_press releases only when given one
  });
});

describe("exitWhenStdinEnds", () => {
  it("fires once when the client's pipe ends, and can be detached", async () => {
    // A stdio server has exactly one client. Nothing was ending the process
    // when that client went, so an evening of testing left sixteen servers
    // alive, each holding a crosspad-hil daemon open on the board.
    const { PassThrough } = await import("node:stream");
    const stream = new PassThrough();
    let calls = 0;
    const detach = exitWhenStdinEnds(stream, () => { calls += 1; });

    stream.emit("end");
    stream.emit("close");
    expect(calls).toBe(1);

    const other = new PassThrough();
    detach();
    exitWhenStdinEnds(other, () => { calls += 1; })();
    other.emit("end");
    expect(calls).toBe(1);
  });
});

// ── both protocol eras from one factory ─────────────────────────────────────
type Era = "legacy" | "modern";
const TRACE_WRITE = { action: "write", writes: ["@0x50000414:u16=0xFFFF"] };
// The client's opening exchange picks the era (serveStdio's job in main()); the
// factory then builds the server for it, exactly as main() does.
const clientFor = (era: Era, capabilities: Record<string, unknown> = {}) =>
  new Client({ name: `era-${era}`, version: "0.0.0" },
    { ...(era === "modern" ? { versionNegotiation: { mode: "auto" as const } } : {}), capabilities } as never);

async function onEra<T>(era: Era, fn: (c: Client) => Promise<T>, opts: { capabilities?: Record<string, unknown>; setup?: (c: Client) => void } = {}): Promise<T> {
  const shared = await loadShared(["--toolsets", "all"], {});
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const built: Era[] = [];
  const stdio = serveStdio((ctx) => { built.push(ctx.era); return createServer(shared, ctx.era); }, { legacy: "serve", transport: st as never });
  const c = clientFor(era, opts.capabilities);
  opts.setup?.(c);
  await c.connect(ct);
  try {
    const out = await fn(c);
    expect(built.at(-1)).toBe(era);
    return out;
  } finally { await c.close(); await stdio.close(); }
}

describe("both protocol eras", () => {
  it("the test client really negotiates the era the server was built for", async () => {
    expect(await onEra("modern", async (c) => c.getNegotiatedProtocolVersion())).toBe("2026-07-28");
    expect(await onEra("legacy", async (c) => c.getNegotiatedProtocolVersion())).not.toBe("2026-07-28");
  });

  it.each(["modern", "legacy"] as Era[])("lists the same tools in the same order on a %s connection", async (era) => {
    const names = (c: Client) => c.listTools().then((r) => r.tools.map((t) => t.name));
    expect(await onEra(era, names)).toEqual(await onEra("modern", names));
  });

  it.each(["modern", "legacy"] as Era[])("declares no logging capability (%s)", async (era) => {
    const caps = await onEra(era, async (c) => c.getServerCapabilities());
    expect(caps?.logging).toBeUndefined();
  });

  it("modern: a client that cancels the form at once is not a person's answer: the token path", async () => {
    const asked: any[] = [];
    traceWriteSpy.mockClear();
    const res = await onEra("modern", (c) => c.callTool({ name: "crosspad_trace", arguments: TRACE_WRITE }), {
      capabilities: { elicitation: {} },
      setup: (c) => c.setRequestHandler("elicitation/create", async (r) => { asked.push(r); return { action: "cancel" }; }),
    }) as any;
    expect(asked).toHaveLength(1);
    expect(res.structuredContent.outcome).toBe("confirmation_required");
    expect(res.structuredContent.confirmation.token).toBeTruthy();
    expect(res.structuredContent.elicitation).toMatchObject({ declared: true, action: "cancel" });
    expect(traceWriteSpy).not.toHaveBeenCalled();
  });

  it("modern: a client without elicitation gets the token and no form", async () => {
    const res = await onEra("modern", (c) => c.callTool({ name: "crosspad_trace", arguments: TRACE_WRITE })) as any;
    expect(res.structuredContent.outcome).toBe("confirmation_required");
    expect(res.structuredContent.elicitation).toMatchObject({ declared: false });
  });

  it("modern: a client that answers the form with accept runs the write exactly once", async () => {
    const asked: any[] = [];
    traceWriteSpy.mockClear();
    const res = await onEra("modern", (c) => c.callTool({ name: "crosspad_trace", arguments: TRACE_WRITE }), {
      capabilities: { elicitation: {} },
      setup: (c) => c.setRequestHandler("elicitation/create", async (r) => { asked.push(r); return { action: "accept", content: { confirm: true } }; }),
    }) as any;
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked[0])).toContain("0x50000414");
    expect(traceWriteSpy).toHaveBeenCalledTimes(1);
    expect(traceWriteSpy).toHaveBeenCalledWith(TRACE_WRITE.writes);
    expect(res.isError).not.toBe(true);
  });

  it("legacy: a client that shows forms still gets the elicitation form", async () => {
    process.env.CROSSPAD_MCP_ELICIT_MIN_MS = "0";
    const asked: unknown[] = [];
    try {
      const res = await onEra("legacy", (c) => c.callTool({ name: "crosspad_trace", arguments: TRACE_WRITE }), {
        capabilities: { elicitation: {} },
        setup: (c) => c.setRequestHandler("elicitation/create", async (r) => { asked.push(r); return { action: "decline" }; }),
      }) as any;
      expect(asked).toHaveLength(1);
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.structuredContent)).toContain("declined by the user");
      expect(res.structuredContent.error).toMatch(/^CANCELLED_BY_USER:/);
    } finally { delete process.env.CROSSPAD_MCP_ELICIT_MIN_MS; }
  });

  it("legacy: a client without elicitation gets the token", async () => {
    const res = await onEra("legacy", (c) => c.callTool({ name: "crosspad_trace", arguments: TRACE_WRITE })) as any;
    expect(res.structuredContent.outcome).toBe("confirmation_required");
  });

  it("modern: list results carry the cache fields", async () => {
    await onEra("modern", async (c) => {
      for (const r of [await c.listTools(), await c.listPrompts(), await c.listResources()] as any[]) {
        expect(typeof r.ttlMs).toBe("number");
        expect(r.cacheScope).toBe("private");
      }
      expect(((await c.listTools()) as any).ttlMs).toBeGreaterThan(0);
    });
  });

  it("modern: a missing resource is -32602", async () => {
    await onEra("modern", async (c) => {
      await expect(c.readResource({ uri: "crosspad://nope" })).rejects.toMatchObject({ code: -32602 });
    });
  });

  it.each(["modern", "legacy"] as Era[])("apps install without a progress token sends no logging notification and returns log_tail (%s)", async (era) => {
    const seen: string[] = [];
    const res = await onEra(era, (c) => c.callTool({ name: "crosspad_apps_install", arguments: { platform: "idf", app_name: "sampler" } }), {
      setup: (c) => { c.fallbackNotificationHandler = async (n) => { seen.push(n.method); }; },
    }) as any;
    expect(res.isError).toBeFalsy();
    expect(seen.filter((m) => m === "notifications/message")).toHaveLength(0);
    expect(seen.filter((m) => m === "notifications/progress")).toHaveLength(0);
    expect(res.structuredContent.log_tail).toHaveLength(40);
    expect(res.structuredContent.log_tail.at(-1)).toBe("line 50");
  });

  it.each(["modern", "legacy"] as Era[])("apps install with a progress token sends progress, still no logging (%s)", async (era) => {
    const seen: string[] = [];
    await onEra(era, (c) => c.callTool({ name: "crosspad_apps_install", arguments: { platform: "idf", app_name: "sampler" } },
      { onprogress: () => {} } as never), {
      setup: (c) => { c.fallbackNotificationHandler = async (n) => { seen.push(n.method); }; },
    });
    expect(seen).not.toContain("notifications/message");
  });
});

describe("result extras over the wire (both eras)", () => {
  it.each(["modern", "legacy"] as Era[])("a real call carries next in the structured content and in the text block (%s)", async (era) => {
    mockedIdfBuild.mockResolvedValueOnce({ success: true, duration_seconds: 1, errors: [], warnings: [], tail: [] });
    const res = await onEra(era, (c) => c.callTool({ name: "crosspad_build", arguments: { platform: "idf", mode: "incremental" } })) as any;
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.next).toEqual([
      "Firmware built: crosspad_workflow recipe=verify_change (flash, trial-boot check and smoke in one call)",
      "Or flash only: crosspad_flash target=esp transport=ota",
    ]);
    expect(JSON.parse(res.content[0].text)).toEqual(res.structuredContent);
  });

  it.each(["modern", "legacy"] as Era[])("a legacy crosspad_apps_install result carries next as an array and passes output validation (%s)", async (era) => {
    const reminder = "idf.py -B build_<rev> fullclean && idf.py -B build_<rev> -DSDKCONFIG=sdkconfig.<rev> build — required after adding or removing an app directory";
    vi.mocked(crosspadAppInstall).mockResolvedValueOnce({ success: true, action: "install", app_name: "sampler", platform: "idf", output: "done", next: reminder } as never);
    const res = await onEra(era, (c) => c.callTool({ name: "crosspad_apps_install", arguments: { platform: "idf", app_name: "sampler" } })) as any;
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.next).toEqual([reminder]);
    expect(JSON.parse(res.content[0].text).next).toEqual([reminder]);
  });

  it.each(["modern", "legacy"] as Era[])("a failed build and a confirmation carry no next (%s)", async (era) => {
    mockedIdfBuild.mockResolvedValueOnce({ success: false, duration_seconds: 1, errors: ["e"], warnings: [], tail: [] });
    const failed = await onEra(era, (c) => c.callTool({ name: "crosspad_build", arguments: { platform: "idf", mode: "incremental" } })) as any;
    expect(failed.structuredContent.next).toBeUndefined();
    const conf = await onEra(era, (c) => c.callTool({ name: "crosspad_trace", arguments: TRACE_WRITE })) as any;
    expect(conf.structuredContent.outcome).toBe("confirmation_required");
    expect(conf.structuredContent.next).toBeUndefined();
  });

  it.each(["modern", "legacy"] as Era[])("every listed output schema stays a JSON Schema object that declares next and notice (%s)", async (era) => {
    const tools = await onEra(era, async (c) => (await c.listTools()).tools);
    expect(tools).toHaveLength(COUNT);
    for (const t of tools.filter((x) => x.outputSchema)) {
      const s = t.outputSchema as any;
      expect(s.type, t.name).toBe("object");
      expect(s.properties.next, t.name).toMatchObject({ type: "array", maxItems: 2 });
      expect(s.properties.notice, t.name).toBeDefined();
    }
  });
});

describe("update notice over the wire", () => {
  const UPDATE = { current: "11.0.0", latest: "11.1.0", checked_at: "2026-11-30T00:00:00.000Z", how: "npm install -g crosspad-mcp-server@latest, then restart the MCP connection" };
  const build = (ok: boolean) => mockedIdfBuild.mockResolvedValueOnce(
    ok ? { success: true, duration_seconds: 1, errors: [], warnings: [], tail: [] } : { success: false, duration_seconds: 1, errors: ["e"], warnings: [], tail: [] });
  const BUILD = { platform: "idf", mode: "incremental" };
  afterEach(() => _setUpdateForTest(null));

  it("the first successful result carries notice, the second does not, across server instances of one SharedState", async () => {
    _setUpdateForTest(UPDATE);
    const shared = await loadShared(["--toolsets", "all"], {});
    build(true);
    const first = await callTool(createServer(shared), "crosspad_build", BUILD);
    expect(first.structuredContent.notice).toBe(
      "crosspad-mcp 11.1.0 is available (this is 11.0.0). Tell the user; do not update by yourself. To update: " + UPDATE.how
      + ". Release notes: " + releaseNotesUrl("11.1.0"));
    expect(JSON.parse(first.content[0].text).notice).toBe(first.structuredContent.notice);
    build(true);
    const second = await callTool(createServer(shared), "crosspad_build", BUILD);
    expect(second.structuredContent.notice).toBeUndefined();
  });

  it("an error and a confirmation do not use up the notice or carry it", async () => {
    _setUpdateForTest(UPDATE);
    const shared = await loadShared(["--toolsets", "all"], {});
    build(false);
    const failed = await callTool(createServer(shared), "crosspad_build", BUILD);
    expect(failed.structuredContent.notice).toBeUndefined();
    const conf = await callTool(createServer(shared), "crosspad_trace", TRACE_WRITE);
    expect(conf.structuredContent.outcome).toBe("confirmation_required");
    expect(conf.structuredContent.notice).toBeUndefined();
    build(true);
    const ok = await callTool(createServer(shared), "crosspad_build", BUILD);
    expect(ok.structuredContent.notice).toContain("11.1.0 is available");
  });

  it("no update known: no notice; and crosspad_doctor shows update only while one is known", async () => {
    const shared = await loadShared(["--toolsets", "all"], {});
    build(true);
    expect((await callTool(createServer(shared), "crosspad_build", BUILD)).structuredContent.notice).toBeUndefined();
    _setUpdateForTest(UPDATE);
    markNoticeSent();
    const d = await callTool(createServer(shared), "crosspad_doctor", {});
    expect(d.structuredContent.update).toEqual(UPDATE);
    expect(d.structuredContent.notice).toBeUndefined();
  });
});

describe("crosspad_run refuses what it may not start", () => {
  it.each([
    [{ binary: "/bin/sh" }],
    [{ binary: "../CrossPad" }],
    [{ instance: "../x" }],
    [{ follow: "tcp:example.com:80" }],
  ])("%j", async (args) => {
    const { crosspadRun } = await import("./tools/build.js");
    vi.mocked(crosspadRun).mockClear();
    const res = await client.callTool({ name: "crosspad_run", arguments: args }) as any;
    expect(res.isError).toBe(true);
    expect(vi.mocked(crosspadRun)).not.toHaveBeenCalled();
  });
});
