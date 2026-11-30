import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { TOOLSETS, ToolsetManager, parseToolsets, hasReadOnlyFlag, toolsetOf } from "./toolsets.js";
import type { Policy } from "./policy/policy.js";

const STRICT: Policy = { mode: "strict", rules: [] };
const READONLY: Policy = { mode: "readonly", rules: [] };

// Register one stub tool per name of every toolset, in TOOLSETS order.
function stubAll(server: McpServer, manager: ToolsetManager): void {
  for (const [toolset, names] of Object.entries(TOOLSETS)) {
    for (const name of names) {
      const tool = server.registerTool(
        name,
        { description: `stub ${name}`, inputSchema: { action: z.string().optional() } },
        async () => ({ content: [{ type: "text", text: name }] }),
      );
      manager.register(name, tool, toolset);
    }
  }
}

async function connect(server: McpServer) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(ct);
  const listNames = async () => (await client.listTools()).tools.map((t) => t.name);
  return { client, listNames };
}

describe("TOOLSETS", () => {
  it("has the spec §3.1 keys in order and core has 11 tools", () => {
    expect(Object.keys(TOOLSETS)).toEqual(["core", "device", "hil", "sim", "code", "git", "apps", "trace"]);
    expect(TOOLSETS.core).toEqual([
      "crosspad_devices", "crosspad_doctor", "crosspad_snapshot", "crosspad_build", "crosspad_flash",
      "crosspad_repo_status", "crosspad_task", "crosspad_confirm",
      "crosspad_bench_claim", "crosspad_bench_release", "crosspad_bench_status",
    ]);
    // P1 filled the hil toolset in.
    expect(TOOLSETS.hil).toEqual([
      "crosspad_hil_run", "crosspad_hil_triage", "crosspad_capture", "crosspad_analyze", "crosspad_stimulus", "crosspad_ble",
    ]);
    expect(toolsetOf("crosspad_commit")).toBe("git");
    expect(toolsetOf("crosspad_log")).toBe("sim");
    expect(toolsetOf("nope")).toBeUndefined();
  });
});

describe("ToolsetManager", () => {
  let server: McpServer;
  let client: Client | null = null;
  beforeEach(() => { server = new McpServer({ name: "t", version: "0" }); });
  afterEach(async () => { await client?.close(); client = null; await server.close(); });

  it("lists every toolset's tools in TOOLSETS order by default", async () => {
    const m = new ToolsetManager(STRICT);
    stubAll(server, m);
    const c = await connect(server); client = c.client;
    expect(await c.listNames()).toEqual(Object.values(TOOLSETS).flat());
    expect(m.enabled()).toEqual(Object.keys(TOOLSETS));
  });

  it("a startup selection lists core plus those toolsets and removes the rest", async () => {
    const m = new ToolsetManager(STRICT, ["git"]);
    stubAll(server, m);
    const c = await connect(server); client = c.client;
    expect(await c.listNames()).toEqual([...TOOLSETS.core, ...TOOLSETS.git]);
    expect(m.enabled()).toEqual(["core", "git"]);
    expect(m.toolFor("crosspad_commit")).toBeDefined();
    expect(m.toolFor("crosspad_cdc")).toBeUndefined();
  });

  it("readonly registers no non-read tool, in any toolset", async () => {
    const m = new ToolsetManager(READONLY);
    stubAll(server, m);
    const c = await connect(server); client = c.client;
    const names = await c.listNames();
    expect(names).toContain("crosspad_devices");
    expect(names).not.toContain("crosspad_flash");
    expect(names).not.toContain("crosspad_commit");
    expect(m.visible("crosspad_flash")).toBe(false);
    expect(m.visible("crosspad_devices")).toBe(true);
    expect(m.hiddenTools()).toContain("crosspad_flash");
    expect(m.hiddenTools()).toContain("crosspad_commit");
    expect(m.toolFor("crosspad_flash")).toBeUndefined();
    // calling a hidden tool is an error, not a silent no-op. (The SDK 1.29
    // client surfaces "tool not found" as isError rather than rejecting.)
    const denied = await c.client.callTool({ name: "crosspad_flash", arguments: {} });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.content)).toContain("not found");
  });

  it("order is deterministic across two servers", async () => {
    const s2 = new McpServer({ name: "t2", version: "0" });
    const m1 = new ToolsetManager(STRICT, ["apps", "device"]);
    const m2 = new ToolsetManager(STRICT, ["device", "apps"]);
    stubAll(server, m1); stubAll(s2, m2);
    const c1 = await connect(server); client = c1.client;
    const c2 = await connect(s2);
    expect(await c1.listNames()).toEqual(await c2.listNames());
    expect(await c1.listNames()).toEqual([...TOOLSETS.core, ...TOOLSETS.device, ...TOOLSETS.apps]);
    await c2.client.close(); await s2.close();
  });
});

describe("startup flags", () => {
  it("every toolset by default; core always when narrowed; env and --toolsets add; 'all' expands; unknown ignored", () => {
    expect(parseToolsets([], {})).toEqual(Object.keys(TOOLSETS));
    expect(parseToolsets(["--toolsets", "git,sim"], {})).toEqual(["core", "sim", "git"]);
    expect(parseToolsets(["--toolsets=apps"], { CROSSPAD_TOOLSETS: "trace, device" })).toEqual(["core", "device", "apps", "trace"]);
    expect(parseToolsets(["--toolsets", "all"], {})).toEqual(Object.keys(TOOLSETS));
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(parseToolsets(["--toolsets", "bogus,core"], {})).toEqual(["core"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("bogus"));
  });
  it("--read-only", () => {
    expect(hasReadOnlyFlag(["--http", "3000"])).toBe(false);
    expect(hasReadOnlyFlag(["--read-only"])).toBe(true);
  });
});