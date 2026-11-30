import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import type { RegisteredTool } from "@modelcontextprotocol/server";
import { z } from "zod";
import { registerAll, loadV10Registrars, loadV10Modules, V10_MODULES, type ToolRegistrar, type LegacyRegistrar } from "./registry.js";
import { ToolsetManager, TOOLSETS } from "./toolsets.js";
import type { ToolContext } from "./tool-context.js";

const policy = { mode: "strict" as const, rules: [] };
const ctx: ToolContext = { policy, daemon: () => { throw new Error("none"); }, jobs: {} as never, handles: {} as never };

function stub(server: McpServer, name: string): RegisteredTool {
  return server.registerTool(
    name,
    { description: name, inputSchema: z.object({ x: z.string().optional() }) },
    async () => ({ content: [{ type: "text", text: name }] }),
  );
}

describe("registerAll", () => {
  it("registers the built-in v10 tools and files legacy tools into their toolsets; unknown legacy names go nowhere", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    const manager = new ToolsetManager(policy);
    const legacy = new Map<string, LegacyRegistrar>();
    for (const name of ["crosspad_build", "crosspad_commit", "crosspad_log", "crosspad_obsolete"]) {
      legacy.set(name, (s) => stub(s, name));
    }
    registerAll(server, ctx, manager, legacy);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(ct);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(["crosspad_build", "crosspad_task", "crosspad_confirm", "crosspad_log", "crosspad_commit"]);
    expect(names).not.toContain("crosspad_obsolete");
    expect(Object.keys(TOOLSETS)).toContain("hil");
    await client.close(); await server.close();
  });

  it("a v10 tool replaces the v9 tool of the same name instead of colliding with it", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    const manager = new ToolsetManager(policy);
    const legacy = new Map<string, LegacyRegistrar>([["crosspad_devices", (s) => stub(s, "crosspad_devices")]]);
    const extras: ToolRegistrar[] = [
      {
        name: "crosspad_devices",
        toolset: "core",
        register: (s) =>
          s.registerTool("crosspad_devices", { description: "v10" }, async () => ({
            content: [{ type: "text", text: "v10" }],
          })),
      },
    ];
    expect(() => registerAll(server, ctx, manager, legacy, { tools: extras })).not.toThrow();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(ct);
    const r = await client.callTool({ name: "crosspad_devices", arguments: {} });
    expect((r.content as Array<{ text: string }>)[0].text).toBe("v10");
    await client.close(); await server.close();
  });

  it("extras are registered in TOOLSETS order, not call order", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    const manager = new ToolsetManager(policy);
    const order: string[] = [];
    const extras: ToolRegistrar[] = ["crosspad_ui", "crosspad_snapshot", "crosspad_cdc", "crosspad_devices"].map((name) => ({
      name,
      toolset: name === "crosspad_devices" || name === "crosspad_snapshot" ? "core" : "device",
      register: (s: McpServer) => { order.push(name); return stub(s, name); },
    }));
    registerAll(server, ctx, manager, undefined, { tools: extras });
    expect(order).toEqual(["crosspad_devices", "crosspad_snapshot", "crosspad_cdc", "crosspad_ui"]);
    await server.close();
  });
});

describe("loadV10Registrars", () => {
  it("skips a module that does not exist yet, silently", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const found = await loadV10Registrars([
      { name: "crosspad_nope", toolset: "core", module: "./tools/definitely-not-written.js", export: "registerNopeTool" },
    ]);
    expect(found).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("warns and skips a module that exists but has no registrar export", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const found = await loadV10Registrars([
      { name: "crosspad_task", toolset: "core", module: "./tools/task.js", export: "registerNoSuchTool" },
    ]);
    expect(found).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("registerNoSuchTool"));
    warn.mockRestore();
  });

  it("every declared module maps onto a name the toolset table knows", () => {
    for (const spec of V10_MODULES) {
      expect(TOOLSETS[spec.toolset]).toContain(spec.name);
    }
  });

  it("loadV10Modules reports both tools and resources without throwing on absent files", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const mods = await loadV10Modules();
    expect(Array.isArray(mods.tools)).toBe(true);
    expect(Array.isArray(mods.resources)).toBe(true);
    expect(mods.tools.length).toBeLessThanOrEqual(V10_MODULES.length);
    warn.mockRestore();
  });

  it("resolves the modules that are present", async () => {
    const found = await loadV10Registrars([
      { name: "crosspad_task", toolset: "core", module: "./tools/task.js", export: "registerTaskTool" },
    ]);
    expect(found.map((f) => f.name)).toEqual(["crosspad_task"]);
    expect(typeof found[0].register).toBe("function");
  });
});

describe("registerAll: result extras", () => {
  const sc = (r: unknown) => (r as { structuredContent?: Record<string, unknown> }).structuredContent;
  const result = (data: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  });

  async function connected(register: (legacy: Map<string, LegacyRegistrar>, extras: ToolRegistrar[]) => void) {
    const server = new McpServer({ name: "t", version: "0" });
    const manager = new ToolsetManager(policy);
    const legacy = new Map<string, LegacyRegistrar>();
    const extras: ToolRegistrar[] = [];
    register(legacy, extras);
    registerAll(server, ctx, manager, legacy, { tools: extras });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(ct);
    return { client, close: async () => { await client.close(); await server.close(); } };
  }

  it("a raw-shape and a zod-object output schema both learn next and notice; a tool with none is left alone", async () => {
    const { client, close } = await connected((legacy) => {
      legacy.set("crosspad_build", (s) => s.registerTool("crosspad_build",
        { inputSchema: { platform: z.string() }, outputSchema: { success: z.boolean() } },
        async () => result({ success: true })));
      legacy.set("crosspad_run", (s) => s.registerTool("crosspad_run",
        { inputSchema: z.object({}), outputSchema: z.object({ success: z.boolean() }) },
        async () => result({ success: true })));
      legacy.set("crosspad_log", (s) => stub(s, "crosspad_log"));
      legacy.set("crosspad_kill", (s) => stub(s, "crosspad_kill")); // the hint names it, so it must be listed
    });
    const tools = (await client.listTools()).tools;
    for (const n of ["crosspad_build", "crosspad_run"]) {
      const props = (tools.find((t) => t.name === n)!.outputSchema as { properties: Record<string, unknown> }).properties;
      expect(Object.keys(props), n).toEqual(expect.arrayContaining(["success", "next", "notice"]));
    }
    expect(tools.find((t) => t.name === "crosspad_log")!.outputSchema).toBeUndefined();
    const r = await client.callTool({ name: "crosspad_build", arguments: { platform: "pc" } });
    expect(sc(r)!.next).toEqual([expect.stringContaining("crosspad_run platform=pc")]);
    expect(JSON.parse((r.content as Array<{ text: string }>)[0].text)).toEqual(sc(r));
    const plain = await client.callTool({ name: "crosspad_log", arguments: {} });
    expect((plain.content as Array<{ text: string }>)[0].text).toBe("crosspad_log");
    await close();
  });

  it("a strict output schema is extended too, so a result with next is not rejected", async () => {
    const { client, close } = await connected((legacy, extras) => {
      legacy.set("crosspad_build", (s) => s.registerTool("crosspad_build",
        { inputSchema: { platform: z.string() }, outputSchema: z.strictObject({ success: z.boolean() }) },
        async () => result({ success: true })));
      extras.push({ name: "crosspad_flash", toolset: "core", register: (s) => stub(s, "crosspad_flash") });
    });
    const r = await client.callTool({ name: "crosspad_build", arguments: { platform: "idf" } });
    expect(r.isError).toBeFalsy();
    expect(sc(r)!.next).toBeDefined();
    await close();
  });

  it("a hint that names a tool this server does not list is dropped", async () => {
    const { client, close } = await connected((legacy) => {
      legacy.set("crosspad_build", (s) => s.registerTool("crosspad_build",
        { inputSchema: { platform: z.string() }, outputSchema: { success: z.boolean() } },
        async () => result({ success: true })));
    });
    const r = await client.callTool({ name: "crosspad_build", arguments: { platform: "idf" } });
    expect(sc(r)!.next).toBeUndefined();
    await close();
  });

  it("an error result and a tool that throws are passed through as the tool made them, an error with its reference link added", async () => {
    const { client, close } = await connected((legacy) => {
      legacy.set("crosspad_build", (s) => s.registerTool("crosspad_build",
        { inputSchema: { platform: z.string() }, outputSchema: { success: z.boolean(), error: z.string().optional() } },
        async () => ({ ...result({ success: false, error: "boom" }), isError: true })));
      legacy.set("crosspad_commit", (s) => s.registerTool("crosspad_commit",
        { inputSchema: z.object({}), outputSchema: { success: z.boolean() } },
        async () => { throw new Error("tool bug"); }));
    });
    const failed = await client.callTool({ name: "crosspad_build", arguments: { platform: "pc" } });
    expect(failed.isError).toBe(true);
    expect(sc(failed)).toEqual({ success: false, error: "boom", docs: "https://crosspad.app/docs/reference/mcp-tools/#crosspad_build" });
    const thrown = await client.callTool({ name: "crosspad_commit", arguments: {} });
    expect(thrown.isError).toBe(true);
    expect((thrown.content as Array<{ text: string }>)[0].text).toContain("tool bug");
    await close();
  });
});
