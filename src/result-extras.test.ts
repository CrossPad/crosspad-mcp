// Reference links on results (spec §19): ordinary results carry the link in `_meta` only,
// errors and confirmations also say it in the text and in `docs`.
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { z } from "zod";
import { EXTRA_OUTPUT, withExtras } from "./result-extras.js";
import { DOCS_META_KEY, toolDocsUrl } from "./docs-links.js";
import { registerAll, type LegacyRegistrar } from "./registry.js";
import { ToolsetManager } from "./toolsets.js";
import type { ToolContext } from "./tool-context.js";

const URL_FLASH = toolDocsUrl("crosspad_flash");
const twin = (sc: object, extra: object = {}) =>
  ({ content: [{ type: "text" as const, text: JSON.stringify(sc, null, 2) }], structuredContent: sc as Record<string, unknown>, ...extra }) as any;
const texts = (r: any) => (r.content as Array<{ type: string; text?: string }>).filter((b) => b.type === "text").map((b) => b.text!);

describe("withExtras docs", () => {
  it("an ordinary result gets the link in _meta only", () => {
    const r = twin({ success: true });
    withExtras(r, { docs: URL_FLASH });
    expect(r._meta[DOCS_META_KEY]).toBe(URL_FLASH);
    expect(r.structuredContent.docs).toBeUndefined();
    expect(texts(r).join("\n")).not.toContain("crosspad.app");
  });
  it("an error gets docs, a final Docs line, and _meta", () => {
    const r = twin({ success: false, error: "boom" }, { isError: true });
    withExtras(r, { docs: URL_FLASH });
    expect(r.structuredContent.docs).toBe(URL_FLASH);
    expect(r._meta[DOCS_META_KEY]).toBe(URL_FLASH);
    const t = texts(r).at(-1)!;
    expect(t.endsWith(`\nDocs: ${URL_FLASH}`)).toBe(true);
    expect(JSON.parse(t.slice(0, t.lastIndexOf("\nDocs: "))).docs).toBe(URL_FLASH);
  });
  it("a confirmation gets the same visible link", () => {
    const r = twin({ success: false, outcome: "confirmation_required", confirmation: { token: "t", expires_in_s: 1, summary: "s" } });
    withExtras(r, { docs: URL_FLASH });
    expect(r.structuredContent.docs).toBe(URL_FLASH);
    expect(texts(r).at(-1)!.endsWith(`Docs: ${URL_FLASH}`)).toBe(true);
  });
  it("is idempotent", () => {
    const r = twin({ success: false, error: "boom" }, { isError: true });
    withExtras(r, { docs: URL_FLASH });
    const once = JSON.stringify(r);
    withExtras(r, { docs: URL_FLASH });
    expect(JSON.stringify(r)).toBe(once);
  });
  it("a result with no text block gets one; an image block is never touched", () => {
    const img = { type: "image", data: "AAAA", mimeType: "image/png" };
    const r = { content: [img], structuredContent: { success: false, error: "x" }, isError: true } as any;
    withExtras(r, { docs: URL_FLASH });
    expect(r.content[0]).toEqual(img);
    expect(r.content.at(-1)).toEqual({ type: "text", text: `Docs: ${URL_FLASH}` });
    const r2 = { content: [{ type: "text", text: "only text" }, img], isError: true } as any;
    withExtras(r2, { docs: URL_FLASH });
    expect(r2.content[0].text).toBe(`only text\nDocs: ${URL_FLASH}`);
    expect(r2.content[1]).toEqual(img);
  });
  it("merges _meta and keeps a tool's own docs value", () => {
    const r = twin({ success: true }, { _meta: { "x/y": 1 } });
    withExtras(r, { docs: URL_FLASH });
    expect(r._meta).toEqual({ "x/y": 1, [DOCS_META_KEY]: URL_FLASH });
    const own = twin({ success: true }, { _meta: { [DOCS_META_KEY]: "https://example.test/own" } });
    withExtras(own, { docs: URL_FLASH });
    expect(own._meta[DOCS_META_KEY]).toBe("https://example.test/own");
  });
  it("an input_required result is not a tool result and passes through untouched", () => {
    const form = { resultType: "input_required", inputRequests: {} } as never;
    const before = JSON.stringify(form);
    expect(withExtras(form, { docs: URL_FLASH })).toBe(form);
    expect(JSON.stringify(form)).toBe(before);
  });
  it("EXTRA_OUTPUT accepts a link and nothing long", () => {
    expect(EXTRA_OUTPUT.docs.safeParse(URL_FLASH).success).toBe(true);
    expect(EXTRA_OUTPUT.docs.safeParse("not a url").success).toBe(false);
    expect(EXTRA_OUTPUT.docs.safeParse(`https://x.test/${"a".repeat(200)}`).success).toBe(false);
  });
});

describe("the registration wrap passes docs through the tools' output schemas", () => {
  const ctx: ToolContext = { policy: { mode: "strict", rules: [] }, daemon: () => { throw new Error("none"); }, jobs: {} as never, handles: {} as never };
  async function connect(body: () => unknown, schema: unknown = z.object({ success: z.boolean() })) {
    const server = new McpServer({ name: "t", version: "0" });
    const legacy = new Map<string, LegacyRegistrar>([["crosspad_build", (s) => s.registerTool("crosspad_build",
      { inputSchema: z.object({}), outputSchema: schema as never }, (async () => body()) as never)]]);
    registerAll(server, ctx, new ToolsetManager(ctx.policy), legacy);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(ct);
    return { client, close: async () => { await client.close(); await server.close(); } };
  }
  const URL_BUILD = toolDocsUrl("crosspad_build");
  const call = (client: Client) => client.callTool({ name: "crosspad_build", arguments: {} }) as Promise<any>;

  it("success: link in _meta, nothing visible", async () => {
    const { client, close } = await connect(() => twin({ success: true }));
    const r = await call(client);
    expect(r._meta[DOCS_META_KEY]).toBe(URL_BUILD);
    expect(r.structuredContent.docs).toBeUndefined();
    expect(texts(r).join("")).not.toContain("crosspad.app");
    await close();
  });
  it("error (also against a strict schema): docs and the Docs line", async () => {
    const { client, close } = await connect(() => twin({ success: false, error: "boom" }, { isError: true }), z.strictObject({ success: z.boolean(), error: z.string().optional() }));
    const r = await call(client);
    expect(r.isError).toBe(true);
    expect(r.structuredContent.docs).toBe(URL_BUILD);
    expect(texts(r).at(-1)).toMatch(new RegExp(`\\nDocs: ${URL_BUILD}$`));
    await close();
  });
  it("confirmation_required: docs and the Docs line", async () => {
    const { client, close } = await connect(() => twin({ success: false, outcome: "confirmation_required", tool: "crosspad_build" }), z.object({ success: z.boolean(), outcome: z.string().optional(), tool: z.string().optional() }));
    const r = await call(client);
    expect(r.structuredContent.docs).toBe(URL_BUILD);
    expect(texts(r).at(-1)!.endsWith(`Docs: ${URL_BUILD}`)).toBe(true);
    await close();
  });
});
