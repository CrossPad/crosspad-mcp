// A result must pass the JSON Schema `tools/list` advertises for its tool: a validating client
// (Claude Code, @modelcontextprotocol/client) refuses it otherwise, while the server's own
// check ignores keys a schema does not list. These tests pin the comparison and the repair.
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { conformResult, findMismatches, withoutUndeclared, _resetConformanceLogForTest } from "./output-conformance.js";
import { registerAll, type LegacyRegistrar } from "./registry.js";
import { ToolsetManager } from "./toolsets.js";
import type { ToolContext } from "./tool-context.js";

const schema = z.object({
  success: z.boolean(),
  n: z.number().optional(),
  a: z.object({ b: z.string() }).optional(),
  items: z.array(z.object({ id: z.number() })).optional(),
  map: z.record(z.string(), z.object({ v: z.number() })).optional(),
});
const advertised = z.toJSONSchema(schema, { target: "draft-2020-12", io: "output" });

describe("findMismatches", () => {
  it("a conforming object has none", () => {
    expect(findMismatches(advertised, { success: true, a: { b: "x" }, items: [{ id: 1 }] })).toEqual([]);
  });
  it("an extra top-level key is one undeclared mismatch at that key", () => {
    const m = findMismatches(advertised, { success: true, extra: 1 });
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ path: "extra", kind: "undeclared" });
  });
  it("extra keys inside a nested object and inside an array item", () => {
    const m = findMismatches(advertised, { success: true, a: { b: "x", extra: 1 }, items: [{ id: 1 }, { id: 2, extra: true }] });
    expect(m.map((x) => [x.path, x.kind]).sort()).toEqual([["a.extra", "undeclared"], ["items[1].extra", "undeclared"]]);
  });
  it("the first item's path is items[0].extra", () => {
    expect(findMismatches(advertised, { success: true, items: [{ id: 1, extra: 1 }] })[0].path).toBe("items[0].extra");
  });
  it("a key that is not a plain identifier is quoted in the path", () => {
    const m = findMismatches(advertised, { success: true, map: { "crosspad-pc/crosspad-core": { v: 1, extra: 1 } } });
    expect(m[0]).toMatchObject({ path: 'map["crosspad-pc/crosspad-core"].extra', kind: "undeclared" });
  });
  it("a wrong type is invalid", () => {
    const m = findMismatches(advertised, { success: "yes" });
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ path: "success", kind: "invalid" });
  });
  it("a missing required key is invalid, at the object that lacks it", () => {
    expect(findMismatches(advertised, { a: { b: "x" } })[0]).toMatchObject({ path: "(root)", kind: "invalid" });
  });
  it("undeclared and invalid are told apart in one result", () => {
    const m = findMismatches(advertised, { success: 1, extra: 1 });
    expect(m.map((x) => x.kind).sort()).toEqual(["invalid", "undeclared"]);
  });
  it("an object the schema leaves open takes any key", () => {
    const open = z.toJSONSchema(z.looseObject({ success: z.boolean() }), { target: "draft-2020-12", io: "output" });
    expect(findMismatches(open, { success: true, anything: 1 })).toEqual([]);
  });
  it("an extra key inside one branch of a union is invalid, not repairable by removal", () => {
    const u = z.toJSONSchema(z.object({ r: z.union([z.object({ a: z.string() }), z.object({ b: z.number() })]) }), { target: "draft-2020-12", io: "output" });
    const m = findMismatches(u, { r: { a: "x", extra: 1 } });
    expect(m.length).toBeGreaterThan(0);
    expect(m.every((x) => x.kind === "invalid")).toBe(true);
  });
});

describe("withoutUndeclared", () => {
  it("removes exactly the undeclared keys, from a copy", () => {
    const input = { success: true, extra: 1, a: { b: "x", more: 2 }, items: [{ id: 1, x: 1 }, { id: 2 }], keep: undefined as unknown };
    delete (input as Record<string, unknown>).keep;
    const snapshot = JSON.stringify(input);
    const out = withoutUndeclared(input, findMismatches(advertised, input));
    expect(out).toEqual({ success: true, a: { b: "x" }, items: [{ id: 1 }, { id: 2 }] });
    expect(JSON.stringify(input)).toBe(snapshot);
  });
  it("leaves invalid mismatches alone", () => {
    const input = { success: "yes", extra: 1 };
    expect(withoutUndeclared(input, findMismatches(advertised, input))).toEqual({ success: "yes" });
  });
  it("removes a quoted key", () => {
    const input = { success: true, map: { "a.b/c": { v: 1, extra: 1 } } };
    expect(withoutUndeclared(input, findMismatches(advertised, input))).toEqual({ success: true, map: { "a.b/c": { v: 1 } } });
  });
});

describe("the registration wrap", () => {
  const ctx: ToolContext = { policy: { mode: "strict", rules: [] }, daemon: () => { throw new Error("none"); }, jobs: {} as never, handles: {} as never };
  const sc = { success: true, extra: 1, a: { b: "x", deep: true } };
  async function connect(structured: Record<string, unknown>, outputSchema: unknown = schema) {
    const server = new McpServer({ name: "t", version: "0" });
    const legacy = new Map<string, LegacyRegistrar>([["crosspad_build", (s) => s.registerTool("crosspad_build",
      { inputSchema: z.object({}), outputSchema: outputSchema as never },
      (async () => ({ content: [{ type: "text" as const, text: JSON.stringify(structured) }], structuredContent: structured })) as never)]]);
    registerAll(server, ctx, new ToolsetManager(ctx.policy), legacy);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    // A client that does not validate: what the server sent is what the test sees.
    const client = new Client({ name: "t", version: "0" }, { jsonSchemaValidator: { getValidator: () => (input: unknown) => ({ valid: true, data: input, errorMessage: undefined }) } as never });
    await client.connect(ct);
    return { client, close: async () => { await client.close(); await server.close(); } };
  }
  const call = (client: Client) => client.callTool({ name: "crosspad_build", arguments: {} }) as Promise<any>;
  const withEnv = async (value: string | undefined, body: () => Promise<void>) => {
    const before = process.env.CROSSPAD_MCP_STRICT_OUTPUT;
    if (value === undefined) delete process.env.CROSSPAD_MCP_STRICT_OUTPUT; else process.env.CROSSPAD_MCP_STRICT_OUTPUT = value;
    try { await body(); } finally { if (before === undefined) delete process.env.CROSSPAD_MCP_STRICT_OUTPUT; else process.env.CROSSPAD_MCP_STRICT_OUTPUT = before; }
  };
  afterEach(() => _resetConformanceLogForTest());

  it("strict mode: an undeclared field fails the call, naming the tool and every path", async () => {
    await withEnv("1", async () => {
      const { client, close } = await connect(sc);
      const r = await call(client);
      expect(r.isError).toBe(true);
      const text = r.content[0].text as string;
      expect(text).toContain("crosspad_build");
      expect(text).toContain("extra");
      expect(text).toContain("a.deep");
      await close();
    });
  });
  it("strict mode: a conforming result passes untouched", async () => {
    await withEnv("1", async () => {
      const { client, close } = await connect({ success: true, a: { b: "x" } });
      const r = await call(client);
      expect(r.isError).toBeUndefined();
      expect(r.structuredContent.a).toEqual({ b: "x" });
      await close();
    });
  });
  it("otherwise: the field leaves structuredContent, stays in the text, and stderr says so once for two calls", async () => {
    await withEnv(undefined, async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const { client, close } = await connect(sc);
      const first = await call(client);
      const second = await call(client);
      for (const r of [first, second]) {
        expect(r.isError).toBeUndefined();
        expect(r.structuredContent.extra).toBeUndefined();
        expect(r.structuredContent.a).toEqual({ b: "x" });
        expect(JSON.parse(r.content[0].text).extra).toBe(1);
      }
      const lines = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("does not declare"));
      expect(lines).toEqual(["crosspad-mcp: crosspad_build returned fields its schema does not declare: extra, a.deep — removed from structuredContent, still in the text. Please report this."]);
      await close();
    });
  });
  it("otherwise: an invalid result is sent as it is, with one stderr line", async () => {
    await withEnv(undefined, async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      // z.coerce takes "5" on the server and advertises a number: the one way an invalid result gets past zod.
      const { client, close } = await connect({ n: "5" }, z.object({ n: z.coerce.number() }));
      const r = await call(client);
      expect(r.structuredContent.n).toBe("5");
      await call(client);
      const lines = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("crosspad_build"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("n (");
      await close();
    });
  });

  const confirmation = { success: false, outcome: "confirmation_required", confirmation: { token: "tok", expires_in_s: 120, summary: "flash it" }, tool: "crosspad_build", hint: "again", elicitation: { a: 1 }, extra: 1 };
  it("a confirmation keeps its confirmation fields even when the schema lacks them; other undeclared keys go", async () => {
    await withEnv(undefined, async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const { client, close } = await connect(confirmation, z.object({ success: z.boolean() }));
      const r = await call(client);
      expect(r.structuredContent.confirmation).toEqual({ token: "tok", expires_in_s: 120, summary: "flash it" });
      for (const k of ["outcome", "tool", "hint", "elicitation"]) expect(r.structuredContent[k], k).toBeDefined();
      expect(r.structuredContent.extra).toBeUndefined();
      const line = err.mock.calls.map((c) => String(c[0])).find((l) => l.includes("does not declare"))!;
      expect(line).toContain("confirmation");
      await close();
    });
  });
  it("only a top-level confirmation key is protected: an undeclared key inside one is removed like any other", async () => {
    await withEnv(undefined, async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const { client, close } = await connect(confirmation, z.object({ success: z.boolean(), outcome: z.string(), confirmation: z.object({ token: z.string() }) }));
      const r = await call(client);
      expect(r.structuredContent.confirmation).toEqual({ token: "tok" });
      expect(r.structuredContent.tool).toBe("crosspad_build");
      const line = err.mock.calls.map((c) => String(c[0])).find((l) => l.includes("does not declare"))!;
      expect(line).toContain("a confirmation's own fields");
      expect(line).toContain("a validating client will refuse the result");
      await close();
    });
  });
  it("strict mode: the same confirmation throws", async () => {
    await withEnv("1", async () => {
      const { client, close } = await connect(confirmation, z.object({ success: z.boolean() }));
      const r = await call(client);
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain("confirmation");
      await close();
    });
  });
  it("the stderr key collapses array indexes: a longer array is not a new report", async () => {
    await withEnv(undefined, async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const arr = z.object({ items: z.array(z.object({ id: z.number() })) });
      for (const n of [2, 3]) {
        const { client, close } = await connect({ items: Array.from({ length: n }, (_, i) => ({ id: i, x: 1 })) }, arr);
        await call(client);
        await close();
      }
      const lines = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("does not declare"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("items[].x");
      expect(lines[0]).not.toContain("items[0]");
    });
  });
  it("an invalid result's stderr line says the client will refuse it", async () => {
    await withEnv(undefined, async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const { client, close } = await connect({ n: "5" }, z.object({ n: z.coerce.number() }));
      await call(client);
      expect(err.mock.calls.map((c) => String(c[0])).join("\n")).toContain("a validating client will refuse it");
      await close();
    });
  });
});

describe("a schema that does not compile", () => {
  const broken = { type: "object", properties: { a: { type: "string", pattern: "(" } } };
  const result = () => ({ content: [], structuredContent: { a: "x" } }) as never;
  afterEach(() => _resetConformanceLogForTest());
  it("strict mode throws, naming the tool", () => {
    process.env.CROSSPAD_MCP_STRICT_OUTPUT = "1";
    expect(() => conformResult("crosspad_x", broken, result())).toThrow(/crosspad_x.*compile/);
  });
  it("otherwise the tool stays up: result as it is, one stderr line", () => {
    const before = process.env.CROSSPAD_MCP_STRICT_OUTPUT;
    delete process.env.CROSSPAD_MCP_STRICT_OUTPUT;
    try {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const r = result();
      expect(conformResult("crosspad_x", broken, r)).toBe(r);
      conformResult("crosspad_x", broken, result());
      expect(err.mock.calls.filter((c) => String(c[0]).includes("crosspad_x"))).toHaveLength(1);
    } finally { if (before !== undefined) process.env.CROSSPAD_MCP_STRICT_OUTPUT = before; }
  });
});
