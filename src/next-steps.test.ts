// Follow-up hints (`next`): each rule over a result shaped like the real one,
// the guarantees every hint keeps (registered tools, real parameters, length),
// and the wrapper that adds them.
import { vi } from "vitest";

vi.hoisted(() => {
  process.env.CROSSPAD_MCP_POLICY_FILE = "/nonexistent/crosspad-mcp/policy.json";
  process.env.CROSSPAD_TOOLSETS = "all";
  delete process.env.CROSSPAD_MCP_POLICY;
});

import { describe, it, expect } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer, loadShared } from "./index.js";
import { NEXT_STEPS, nextFor } from "./next-steps.js";
import { readFileSync, readdirSync } from "node:fs";
import { withExtras, EXTRA_OUTPUT, NEXT_ITEM_MAX } from "./result-extras.js";

const device = (over: Record<string, unknown> = {}) => ({ id: "dev_a1", usb_mode: "default", ...over });
const hints = (tool: string, args: Record<string, unknown>, out: Record<string, unknown>) => nextFor(tool, args, out);

// Every hint any rule produced below, for the whole-set checks.
const SAMPLES: string[] = [];
const keep = (h: string[]): string[] => { SAMPLES.push(...h); return h; };

describe("crosspad_devices", () => {
  it("no board found: crosspad_doctor", () => {
    expect(keep(hints("crosspad_devices", {}, { success: true, devices: [], crosspad_count: 0 })))
      .toEqual(["No board found over USB: crosspad_doctor"]);
  });
  it("a board in the audio profile: switch to the CDC profile, and say which profile that is", () => {
    const h = keep(hints("crosspad_devices", {}, { success: true, devices: [device({ usb_mode: "audio" })] }));
    expect(h).toEqual(["The board is in the audio USB profile (no CDC serial port): crosspad_usb_mode action=set mode=default (the CDC profile)"]);
  });
  it("with several boards the hint names the one in the audio profile", () => {
    const h = keep(hints("crosspad_devices", {}, { success: true, devices: [device(), device({ id: "dev_b2", usb_mode: "audio" })] }));
    expect(h[0]).toContain("device=dev_b2");
  });
  it("a board in the CDC profile, or an error, gets nothing", () => {
    expect(hints("crosspad_devices", {}, { success: true, devices: [device()] })).toEqual([]);
    expect(hints("crosspad_devices", {}, { success: false, error: { code: "X", message: "m" } })).toEqual([]);
  });
});

describe("crosspad_build", () => {
  it.each([
    ["pc", "crosspad_run platform=pc (crosspad_kill platform=pc first if one is already running)"],
    ["stm", "crosspad_flash target=stm method=swd"],
  ])("a good %s build points at its next step", (platform, call) => {
    const h = keep(hints("crosspad_build", { platform }, { success: true }));
    expect(h).toHaveLength(1);
    expect(h[0].endsWith(`: ${call}`)).toBe(true);
  });
  it("a good idf build suggests the verify recipe first, a bare flash second", () => {
    expect(keep(hints("crosspad_build", { platform: "idf" }, { success: true }))).toEqual([
      "Firmware built: crosspad_workflow recipe=verify_change (flash, trial-boot check and smoke in one call)",
      "Or flash only: crosspad_flash target=esp transport=ota",
    ]);
  });
  it("a failed build gets nothing", () => {
    expect(hints("crosspad_build", { platform: "idf" }, { success: false, errors: ["x"] })).toEqual([]);
  });
});

describe("negative cases", () => {
  it("devices: an audio row without a string id, bootloader or unknown rows, a missing list", () => {
    expect(hints("crosspad_devices", {}, { success: true, devices: [{ usb_mode: "audio" }] })).toEqual([]);
    expect(hints("crosspad_devices", {}, { success: true, devices: [device({ usb_mode: "bootloader" }), device({ id: "dev_b", usb_mode: "unknown" })] })).toEqual([]);
    expect(hints("crosspad_devices", {}, { success: true })).toEqual([]);
  });
  it("build: platform absent or unknown, success undefined or not true", () => {
    expect(hints("crosspad_build", {}, { success: true })).toEqual([]);
    expect(hints("crosspad_build", { platform: "arduino" }, { success: true })).toEqual([]);
    expect(hints("crosspad_build", { platform: "idf" }, {})).toEqual([]);
    expect(hints("crosspad_build", { platform: "idf" }, { success: "yes" })).toEqual([]);
  });
  it("flash: stm still working, a cancelled status, working with no task", () => {
    expect(hints("crosspad_flash", {}, { success: true, task: "task_1", status: { status: "working" }, target: "stm" })).toHaveLength(1);
    expect(hints("crosspad_flash", {}, { success: true, task: "task_1", status: { status: "cancelled" }, target: "esp" })).toEqual([]);
    expect(hints("crosspad_flash", {}, { success: true, status: { status: "working" }, target: "esp" })).toEqual([]);
  });
  it("trace: stop, read, running under another action, a suspected stop", () => {
    for (const action of ["stop", "read", "status", "doctor"])
      expect(hints("crosspad_trace", { action }, { success: true, device_state: "running" })).toEqual([]);
    expect(hints("crosspad_trace", { action: "start" }, { success: true, device_state: "stop_suspected" })).toEqual([]);
    expect(hints("crosspad_trace", { action: "start" }, { success: false, device_state: "running" })).toEqual([]);
  });
});

describe("crosspad_flash", () => {
  it("a flash still running after wait_seconds: wait on its task", () => {
    const h = keep(hints("crosspad_flash", {}, { success: true, task: "task_4", status: { status: "working" }, target: "esp" }));
    expect(h).toEqual(["The flash is still running: crosspad_task action=wait task=task_4"]);
  });
  it("an ESP flash that finished: the smoke run", () => {
    const h = keep(hints("crosspad_flash", {}, { success: true, task: "task_4", status: { status: "completed" }, target: "esp" }));
    expect(h[0]).toContain("crosspad_hil_run scenario=smoke");
    expect(h[1]).toContain("crosspad_workflow recipe=verify_change");
  });
  it("an STM flash that finished, a failed flash, a bare handle (it has its own hint), a dry run: nothing", () => {
    expect(hints("crosspad_flash", {}, { success: true, task: "task_4", status: { status: "completed" }, target: "stm" })).toEqual([]);
    expect(hints("crosspad_flash", {}, { success: false, task: "task_4", status: { status: "failed" }, target: "esp" })).toEqual([]);
    expect(hints("crosspad_flash", {}, { success: true, task: "task_4", target: "esp", hint: "Flashing in the background." })).toEqual([]);
    expect(hints("crosspad_flash", {}, { success: true, dry_run: true, target: "esp" })).toEqual([]);
  });
  it("a confirmation is not a result to follow up", () => {
    expect(hints("crosspad_flash", {}, { success: true, outcome: "confirmation_required", status: { status: "completed" }, target: "esp" })).toEqual([]);
  });
});

describe("crosspad_workflow", () => {
  it("a recipe still running: wait on its task", () => {
    expect(keep(hints("crosspad_workflow", {}, { success: true, task: "task_9", status: { status: "working" } })))
      .toEqual(["The recipe is still running: crosspad_task action=wait task=task_9"]);
  });
  it("a bare handle, a finished recipe, a dry run, a confirmation: nothing", () => {
    expect(hints("crosspad_workflow", {}, { success: true, task: "task_9", hint: "Running" })).toEqual([]);
    expect(hints("crosspad_workflow", {}, { success: true, task: "task_9", status: { status: "completed" } })).toEqual([]);
    expect(hints("crosspad_workflow", {}, { success: true, dry_run: true })).toEqual([]);
    expect(hints("crosspad_workflow", {}, { success: false, outcome: "confirmation_required" })).toEqual([]);
  });
});

describe("crosspad_trace", () => {
  it("a running trace: read it", () => {
    expect(keep(hints("crosspad_trace", { action: "start" }, { success: true, action: "start", device_state: "running" })))
      .toEqual(["The trace is sampling: crosspad_trace action=read"]);
  });
  it("still connecting, other actions: nothing", () => {
    expect(hints("crosspad_trace", { action: "start" }, { success: true, device_state: "connecting" })).toEqual([]);
    expect(hints("crosspad_trace", { action: "status" }, { success: true, device_state: "running" })).toEqual([]);
  });
});

describe("the guarantees of every hint", () => {
  it("no rule gets more than 2 hints of 160 characters, whatever it is fed", () => {
    const odd: unknown[] = [{}, { success: true }, { success: true, devices: "x" }, { success: true, devices: [null, 3, { usb_mode: "audio" }] },
      { success: true, status: "working" }, { success: true, status: { status: "completed" }, target: 7 }];
    for (const name of Object.keys(NEXT_STEPS)) for (const o of odd)
      for (const a of [{}, { platform: "idf" }, { action: "start" }]) {
        const h = nextFor(name, a, o as Record<string, unknown>);
        expect(h.length).toBeLessThanOrEqual(2);
        for (const s of h) expect(s.length).toBeLessThanOrEqual(160);
      }
    for (const s of SAMPLES) expect(s.length, s).toBeLessThanOrEqual(160);
  });

  it("a tool with no rule, and a rule that throws, yield no hints", () => {
    expect(nextFor("crosspad_nothing", {}, { success: true })).toEqual([]);
    NEXT_STEPS.crosspad_boom = () => { throw new Error("rule bug"); };
    try { expect(nextFor("crosspad_boom", {}, { success: true })).toEqual([]); } finally { delete NEXT_STEPS.crosspad_boom; }
  });

  it("a hint longer than 160 characters or beyond the second is dropped, not cut", () => {
    NEXT_STEPS.crosspad_long = () => ["a", "b", "c", "x".repeat(161)];
    try { expect(nextFor("crosspad_long", {}, {})).toEqual(["a", "b"]); } finally { delete NEXT_STEPS.crosspad_long; }
  });

  async function listed() {
    const server = createServer(await loadShared([], {}));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: "t", version: "0" });
    await c.connect(ct);
    try { return (await c.listTools()).tools; } finally { await c.close(); await server.close(); }
  }

  it("every hint names only registered tools", async () => {
    const names = new Set((await listed()).map((t) => t.name));
    expect(SAMPLES.length).toBeGreaterThan(5);
    for (const text of SAMPLES)
      for (const m of text.matchAll(/crosspad_[a-z_]+/g)) expect(names.has(m[0]), m[0]).toBe(true);
  });

  it("every key= in a hint is a real parameter of the tool it calls, parenthetical calls included", async () => {
    const tools = new Map((await listed()).map((t) => [t.name, t]));
    for (const text of SAMPLES) {
      for (const m of text.matchAll(/(crosspad_[a-z_]+)((?: [a-z_]+=\S+?)*)(?=\)| \(|$)/g)) {
        const props = Object.keys((tools.get(m[1])?.inputSchema as { properties?: object })?.properties ?? {});
        expect(props.length, m[1]).toBeGreaterThan(0);
        for (const p of m[2].trim().split(/\s+/).filter(Boolean)) expect(props, `${m[1]} ${p}`).toContain(p.split("=")[0]);
      }
    }
  });

  it("no tool declares next or notice in its own output schema: the shared field is the only one", () => {
    const files = [
      "index.ts",
      ...readdirSync(new URL("./tools/", import.meta.url)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => `tools/${f}`),
      "policy/confirm.ts", "tool-result.ts", "response.ts",
    ];
    for (const f of files) {
      const text = readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
      expect(text, f).not.toMatch(/^\s*(next|notice)\s*:\s*z\./m);
    }
  });

  it("the listed output schema of every tool that has one allows next and notice", async () => {
    const tools = await listed();
    const withSchema = tools.filter((t) => t.outputSchema);
    expect(withSchema.length).toBeGreaterThan(40);
    for (const t of withSchema) {
      const props = (t.outputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(props.next, t.name).toBeDefined();
      expect(props.notice, t.name).toBeDefined();
    }
  });
});

describe("withExtras", () => {
  const twin = (sc: object) => ({ content: [{ type: "text" as const, text: JSON.stringify(sc, null, 2) }], structuredContent: sc as Record<string, unknown> });

  it("adds next to the structured content and to its text twin, in place", () => {
    const r = twin({ success: true, a: 1 });
    const out = withExtras(r, { next: ["do x"] });
    expect(out).toBe(r);
    expect(r.structuredContent.next).toEqual(["do x"]);
    expect(JSON.parse(r.content[0].text)).toEqual(r.structuredContent);
  });
  it("keeps a compact twin compact", () => {
    const sc = { success: true };
    const r = { content: [{ type: "text" as const, text: JSON.stringify(sc) }], structuredContent: sc as Record<string, unknown> };
    withExtras(r, { notice: "n" });
    expect(r.content[0].text).toBe(JSON.stringify(sc));
  });
  it("leaves errors, confirmations, input_required, results without structured content and empty extras alone", () => {
    const err = { ...twin({ success: false, error: "e" }), isError: true };
    const conf = twin({ success: true, outcome: "confirmation_required" });
    const form = { resultType: "input_required", inputRequests: {} } as never;
    const bare = { content: [{ type: "text" as const, text: "hi" }] };
    const empty = twin({ success: true });
    for (const r of [err, conf, form, bare, empty]) {
      const before = JSON.stringify(r);
      expect(withExtras(r as never, { next: r === empty ? [] : ["x"] })).toBe(r);
      expect(JSON.stringify(r)).toBe(before);
    }
  });
  it("a tool's own next (string or array) comes first, then the rule's, no repeats, two in all", () => {
    const own = twin({ success: true, next: ["tool step"] });
    withExtras(own, { next: ["rule a", "rule b"] });
    expect(own.structuredContent.next).toEqual(["tool step", "rule a"]);
    expect(JSON.parse(own.content[0].text)).toEqual(own.structuredContent);
    const str = twin({ success: true, next: "tool step" });
    withExtras(str, { next: ["tool step", "rule a"] });
    expect(str.structuredContent.next).toEqual(["tool step", "rule a"]);
    const full = twin({ success: true, next: ["one", "two"] });
    withExtras(full, { next: ["rule a"] });
    expect(full.structuredContent.next).toEqual(["one", "two"]);
  });
  it("a tool that returns three next entries gets the first two, with or without a rule hint", () => {
    const three = twin({ success: true, next: ["a", "b", "c"] });
    withExtras(three, { next: [] });
    expect(three.structuredContent.next).toEqual(["a", "b"]);
    expect(JSON.parse(three.content[0].text).next).toEqual(["a", "b"]);
    const withRule = twin({ success: true, next: ["a", "b", "c"] });
    withExtras(withRule, { next: ["rule"] });
    expect(withRule.structuredContent.next).toEqual(["a", "b"]);
    expect(EXTRA_OUTPUT.next.safeParse(withRule.structuredContent.next).success).toBe(true);
  });
  it("a lone string next becomes an array even when the rule has nothing to add", () => {
    const r = twin({ success: true, next: "tool step" });
    withExtras(r, { next: [] });
    expect(r.structuredContent.next).toEqual(["tool step"]);
    expect(JSON.parse(r.content[0].text).next).toEqual(["tool step"]);
  });
  it("a tool-supplied follow-up of 170 characters is within the shared limit; notice never overwrites", () => {
    expect(EXTRA_OUTPUT.next.safeParse(["x".repeat(170)]).success).toBe(true);
    expect(NEXT_ITEM_MAX).toBe(240);
    const r = twin({ success: true, notice: "tool's own" });
    withExtras(r, { notice: "server's" });
    expect(r.structuredContent.notice).toBe("tool's own");
  });
  it("EXTRA_OUTPUT bounds what a hint can be", () => {
    expect(EXTRA_OUTPUT.next.safeParse(["a", "b", "c"]).success).toBe(false);
    expect(EXTRA_OUTPUT.next.safeParse(["x".repeat(241)]).success).toBe(false);
    expect(EXTRA_OUTPUT.notice.safeParse("x".repeat(401)).success).toBe(false);
  });

  it("drops a hint that names a tool this server does not list", () => {
    const out = { success: true, devices: [{ id: "dev_a001", usb_mode: "audio" }] };
    expect(nextFor("crosspad_devices", {}, out)).toHaveLength(1);
    expect(nextFor("crosspad_devices", {}, out, (t) => t !== "crosspad_usb_mode")).toEqual([]);
    expect(nextFor("crosspad_devices", {}, { success: true, devices: [] }, (t) => t === "crosspad_doctor")).toHaveLength(1);
  });
});
