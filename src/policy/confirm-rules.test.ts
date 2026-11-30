// A `confirm: true` policy rule asks a person before the tools in CONFIRM_RULE_TOOLS and is
// ignored by the others; the list is what the docs print and what start-up warns against.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer, loadShared } from "../index.js";
import { CONFIRM_RULE_TOOLS, unsupportedConfirmRules } from "./policy.js";
import { tierOf } from "./tiers.js";

const ARGS: Record<string, Record<string, unknown>> = {
  crosspad_cdc: { verb: "mem", action: "info" },
  crosspad_trace: { action: "doctor" },
  crosspad_hil_run: { action: "list" },
  crosspad_console: { action: "open" },
  crosspad_ui: { action: "back" },
  crosspad_midi: { target: "device", action: "query_route" },
  crosspad_usb_mode: { action: "get" },
  crosspad_audio_route: { action: "query" },
  crosspad_apps: { action: "list" },
  crosspad_task: { action: "list" },
};

async function callWithRule(rules: unknown[], name: string, args: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-rules-"));
  const file = path.join(dir, "policy.json");
  fs.writeFileSync(file, JSON.stringify({ mode: "strict", rules }));
  try {
    const srv = createServer(await loadShared([], { CROSSPAD_MCP_POLICY_FILE: file }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await srv.connect(st);
    const c = new Client({ name: "rules", version: "0.0.0" });
    await c.connect(ct);
    await c.listTools(); // a validating client: it checks every result against the advertised schema
    try { return (await c.callTool({ name, arguments: args })) as any; } finally { await c.close(); await srv.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

afterEach(() => vi.restoreAllMocks());

describe("CONFIRM_RULE_TOOLS", () => {
  for (const [tool, args] of Object.entries(ARGS)) {
    it(`${tool}: a matching confirm:true rule answers confirmation_required`, async () => {
      const res = await callWithRule([{ tool, confirm: true }], tool, args);
      expect(res.structuredContent.outcome, JSON.stringify(res.structuredContent).slice(0, 300)).toBe("confirmation_required");
    });
  }
  it("crosspad_flash is danger tier: it always asks, a rule cannot add more", () => {
    expect(tierOf("crosspad_flash", {})).toBe("danger");
  });
  it("every tool on the list has a case here (flash aside)", () => {
    expect([...CONFIRM_RULE_TOOLS].filter((t) => t !== "crosspad_flash").sort()).toEqual(Object.keys(ARGS).sort());
  });
  it("a sample tool that is not on it ignores the rule", async () => {
    expect(CONFIRM_RULE_TOOLS).not.toContain("crosspad_capabilities");
    const res = await callWithRule([{ tool: "crosspad_capabilities", confirm: true }], "crosspad_capabilities", {});
    expect(res.structuredContent.outcome).toBeUndefined();
  });
});

describe("start-up warning", () => {
  it("prints one line per confirm:true rule no tool honours, and nothing for the others", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await callWithRule([
      { tool: "crosspad_commit", confirm: true },
      { tool: "crosspad_cdc", confirm: true },
      { tool: "crosspad_build", when: { mode: "fullclean" }, confirm: true },
      { tool: "crosspad_commit", confirm: false },
    ], "crosspad_capabilities", {});
    const lines = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("policy rule"));
    expect(lines).toEqual([
      'crosspad-mcp: policy rule {"tool":"crosspad_commit","confirm":true} asks for a confirmation, but crosspad_commit does not support one — the rule has no effect.',
      'crosspad-mcp: policy rule {"tool":"crosspad_build","confirm":true,"when":{"mode":"fullclean"}} asks for a confirmation, but crosspad_build does not support one — the rule has no effect.',
    ]);
  });
  it("unsupportedConfirmRules is empty for a policy with no rules", () => {
    expect(unsupportedConfirmRules({ mode: "strict", rules: [] })).toEqual([]);
  });
});
