// The per-tool reference (docs/TOOLS.md): every tool has an example a client
// accepts, the renderer fills its columns from the schema a client sees, and
// the sections follow the toolset order.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi } from "vitest";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { listReferenceTools, renderToolReference, type ReferenceTool } from "./tool-reference.js";
import { TOOL_EXAMPLES } from "./tool-examples.js";
import { TOOLSETS, toolsetOf } from "./toolsets.js";

const tools = await listReferenceTools();

const fixture = (over: Partial<ReferenceTool> = {}): ReferenceTool => ({
  name: "crosspad_check",
  description: "[PC] Checks a thing. It has a second sentence.",
  inputSchema: { type: "object", properties: {} },
  ...over,
});
const none = {};

describe("examples", () => {
  it("every registered tool has at least one example, and no example is for a tool that does not exist", () => {
    expect(Object.keys(TOOL_EXAMPLES).sort()).toEqual(tools.map((t) => t.name).sort());
    for (const [name, list] of Object.entries(TOOL_EXAMPLES)) expect(list.length, name).toBeGreaterThanOrEqual(1);
  });

  it("every example validates against its tool's input schema", async () => {
    const bad: string[] = [];
    for (const t of tools) {
      const validate = await new AjvJsonSchemaValidator().getValidator(t.inputSchema as Record<string, unknown>);
      for (const ex of TOOL_EXAMPLES[t.name] ?? []) {
        const r = validate(ex.arguments);
        if (!r.valid) bad.push(`${t.name} ${JSON.stringify(ex.arguments)}: ${r.errorMessage}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("every example passes the stricter per-action schema of the tools that have one", async () => {
    const strict: Record<string, { safeParse(v: unknown): { success: boolean; error?: unknown } }> = {
      crosspad_cdc: (await import("./tools/cdc.js")).CdcInput,
      crosspad_ui: (await import("./tools/ui.js")).UiInput,
      crosspad_console: (await import("./tools/console.js")).ConsoleInput,
      crosspad_midi: (await import("./tools/midi.js")).MidiInput,
      crosspad_apps: (await import("./tools/apps.js")).AppsInput,
      crosspad_architecture: (await import("./tools/architecture.js")).ArchitectureInput,
      crosspad_flash: { safeParse: (a) => {
        const x = a as { target?: string; transport?: string; method?: string };
        const ok = (x.target ?? "esp") === "esp" ? !!x.transport && !x.method : !!x.method && !x.transport;
        return { success: ok };
      } },
    };
    const bad: string[] = [];
    for (const [name, schema] of Object.entries(strict)) {
      for (const ex of TOOL_EXAMPLES[name] ?? []) if (!schema.safeParse(ex.arguments).success) bad.push(`${name} ${JSON.stringify(ex.arguments)}`);
    }
    expect(bad).toEqual([]);
  });

  it("an example's note is 20-120 characters and names no personal data", () => {
    const bad: string[] = [];
    for (const [name, list] of Object.entries(TOOL_EXAMPLES)) {
      for (const ex of list) {
        const all = JSON.stringify(ex);
        if (ex.note.length < 20 || ex.note.length > 120) bad.push(`${name}: note is ${ex.note.length} characters`);
        if (/\/home\/|\/Users\/|[A-Z]:\\|@[\w-]+\.\w/i.test(all) || all.toLowerCase().includes(os.userInfo().username.toLowerCase())) bad.push(`${name}: personal data`);
        if (ex.note.includes("\n")) bad.push(`${name}: note spans lines`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("renderToolReference", () => {
  it("fills Required, Default and Allowed values from the schema, and the type as a client sees it", () => {
    const md = renderToolReference(
      [
        fixture({
          inputSchema: {
            type: "object",
            properties: {
              target: { type: "string", enum: ["esp", "stm"], description: "Which chip." },
              count: { type: "integer", default: 3, description: "How many." },
              names: { type: "array", items: { type: "string" }, description: "Some." },
              rows: { type: "array", items: { type: "object" }, description: "Rows." },
              extra: { type: "object", description: "Free-form." },
              level: { anyOf: [{ type: "number" }, { type: "boolean" }], description: "Either." },
              flag: { type: "boolean", default: false, description: "On or off." },
            },
            required: ["target"],
          },
        }),
      ],
      none,
    );
    expect(md).toContain("| Parameter | Type | Required | Default | Allowed values | Description |");
    expect(md).toContain("| `target` | string | yes | — | `esp`, `stm` | Which chip. |");
    expect(md).toContain("| `count` | integer | no | `3` | — | How many. |");
    expect(md).toContain("| `names` | string[] | no | — | — | Some. |");
    expect(md).toContain("| `rows` | object[] | no | — | — | Rows. |");
    expect(md).toContain("| `extra` | object | no | — | — | Free-form. |");
    expect(md).toContain("| `level` | number \\| boolean | no | — | — | Either. |");
    expect(md).toContain("| `flag` | boolean | no | `false` | — | On or off. |");
  });

  it("lists the first 12 values of a longer enum and counts them", () => {
    const values = Array.from({ length: 14 }, (_, i) => `v${i + 1}`);
    const md = renderToolReference([fixture({ inputSchema: { type: "object", properties: { k: { type: "string", enum: values } } } })], none);
    expect(md).toContain("`v12`, … (14)");
    expect(md).not.toContain("`v13`");
  });

  it("renders a missing description as a dash and escapes a pipe", () => {
    const md = renderToolReference(
      [fixture({ inputSchema: { type: "object", properties: { a: { type: "string" }, b: { type: "string", description: "x | y" } } } })],
      none,
    );
    expect(md).toContain("| `a` | string | no | — | — | — |");
    expect(md).toContain("| `b` | string | no | — | — | x \\| y |");
  });

  it("says 'No parameters.' instead of an empty table", () => {
    const md = renderToolReference([fixture()], none);
    expect(md).toContain("No parameters.");
    expect(md).not.toContain("| Parameter |");
  });

  it("names the output fields, or says text only", () => {
    const withOut = renderToolReference([fixture({ outputSchema: { type: "object", properties: { success: {}, zeta: {}, next: {}, alpha: {}, outcome: {}, notice: {} } } })], none);
    expect(withOut).toContain("**Returns:** `zeta`, `alpha`");
    expect(renderToolReference([fixture()], none)).toContain("**Returns:** text only");
    const only = renderToolReference([fixture({ outputSchema: { type: "object", properties: { success: {}, next: {} } } })], none);
    expect(only).toContain("**Returns:** the shared result fields only.");
  });

  it("writes the heading, the needs line and the description without its tag", () => {
    const md = renderToolReference([fixture()], none);
    expect(md).toContain("### `crosspad_check`\n\n**Needs:** PC · **Tier:** read · **Toolset:** sim\n\nChecks a thing. It has a second sentence.");
  });

  it("writes the example as a tools/call body followed by its note", () => {
    const md = renderToolReference([fixture()], { crosspad_check: [{ note: "Checks the simulator build.", arguments: { platform: "pc" } }] });
    expect(md).toContain('**Example**\n\n```json\n{ "name": "crosspad_check", "arguments": { "platform": "pc" } }\n```\nChecks the simulator build.');
  });

  it("escapes what a client would read as HTML outside code", () => {
    const md = renderToolReference([fixture({ description: "Builds build_<rev> and `<x>`." })], none);
    expect(md).toContain("Builds build_&lt;rev&gt; and `<x>`.");
  });
});

describe("the real reference", () => {
  const md = renderToolReference(tools);
  const section = (name: string) => {
    const start = md.indexOf(`### \`${name}\`\n`);
    const next = md.indexOf("\n### ", start + 1);
    const nextSet = md.indexOf("\n## ", start + 1);
    return md.slice(start, Math.min(...[next, nextSet, md.length].filter((n) => n > 0)));
  };

  it("has one section per tool", () => {
    expect(md.match(/^### /gm)).toHaveLength(52);
  });

  it("danger-tier tools state the confirmation; read-tier tools have no 'Asks first' line", () => {
    expect(section("crosspad_flash")).toContain("**Asks first:** a confirmation naming the action (form, or one-time token + `crosspad_confirm`)");
    expect(section("crosspad_trace")).toMatch(/\*\*Asks first:\*\*[^\n]*confirmation[^\n]*`write`, `call`/);
    expect(section("crosspad_hil_run")).toMatch(/\*\*Asks first:\*\*[^\n]*confirmation[^\n]*params\.flash/);
    // crosspad_doctor is read tier, yet action=restart_daemon asks when the daemon holds open handles.
    expect(section("crosspad_doctor")).toMatch(/\*\*Asks first:\*\*[^\n]*`restart_daemon`[^\n]*confirmation/);
    for (const name of ["crosspad_devices", "crosspad_check", "crosspad_search_symbols", "crosspad_stats"]) {
      expect(section(name), name).not.toContain("Asks first");
    }
  });

  it("Returns lists only a tool's own fields", () => {
    const returns = [...md.matchAll(/^\*\*Returns:\*\* (.*)$/gm)].map((m) => m[1]);
    expect(returns).toHaveLength(52);
    for (const r of returns) expect(r).not.toMatch(/`(next|notice|error|outcome|confirmation)`/);
  });

  it("own fields that share a name with a gate field stay in Returns", () => {
    const returns = (name: string) => section(name).match(/^\*\*Returns:\*\* (.*)$/m)?.[1] ?? "";
    expect(returns("crosspad_flash")).toContain("`hint`");
    expect(returns("crosspad_bench_claim")).toContain("`hint`");
    expect(returns("crosspad_midi")).toContain("`details`");
  });

  it("flash says dry_run asks nothing, and the schema has dry_run", () => {
    expect(section("crosspad_flash")).toMatch(/\*\*Asks first:\*\*[^\n]*except with `dry_run`/);
    expect(tools.find((t) => t.name === "crosspad_flash")?.inputSchema.properties).toHaveProperty("dry_run");
  });

  it("console shows the reset split", () => {
    expect(section("crosspad_console")).toMatch(/\*\*Asks first:\*\*[^\n]*stimulus: [^\n]*`open` with `reset` true[^\n]*read: /);
  });

  it("a section says 'Asks first' only when there is something to say", () => {
    expect(md).not.toContain("Asks first:** nothing");
    expect(section("crosspad_build")).toContain("Tier by `mode`");
    expect(section("crosspad_check")).not.toContain("Asks first");
    expect(section("crosspad_bench_claim")).not.toContain("Asks first");
  });

  it("sections come in TOOLSETS order and each heading is unique", () => {
    const order = Object.values(TOOLSETS).flat().concat("crosspad_log");
    const headings = [...md.matchAll(/^### `([^`]+)`$/gm)].map((m) => m[1]);
    expect(new Set(headings).size).toBe(headings.length);
    const setOrder = (n: string) => Object.keys(TOOLSETS).indexOf(toolsetOf(n) ?? "");
    for (let i = 1; i < headings.length; i++) expect(setOrder(headings[i]), headings[i]).toBeGreaterThanOrEqual(setOrder(headings[i - 1]));
    // within a toolset, TOOLSETS order (the legacy crosspad_log last)
    for (const names of Object.values(TOOLSETS)) {
      const seen = headings.filter((h) => names.includes(h));
      expect(seen).toEqual(names.filter((n) => seen.includes(n)));
    }
    expect(headings.slice().sort()).toEqual(order.slice().sort());
  });

  it("is the same on every run", () => {
    expect(renderToolReference(tools)).toBe(md);
    expect(md.endsWith("\n")).toBe(true);
    expect(md.endsWith("\n\n")).toBe(false);
    expect(md).not.toContain("\r");
  });
});

describe("the tier probes", () => {
  it("each probe's declared tier is what the policy answers", async () => {
    const { TIER_PROBES } = await import("./tool-reference.js");
    const { tierOf } = await import("./policy/tiers.js");
    for (const [tool, probes] of Object.entries(TIER_PROBES)) {
      for (const p of probes) expect(tierOf(tool, p.args), `${tool}: ${p.when}`).toBe(p.tier);
    }
  });
});

describe("the generated reference does not depend on the machine", () => {
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const FIXTURE_CORE = path.join(HERE, "tools", "__fixtures__", "settings-idf", "components", "crosspad-core");

  /** docs/TOOLS.md as a machine with `env` would generate it: the modules are loaded afresh under that environment. */
  async function generatedOn(env: Record<string, string>): Promise<string> {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    vi.resetModules();
    try {
      const { enterBareEnvironment } = await import("./docs-env.js");
      const leave = enterBareEnvironment();
      try {
        const mod = await import("./tool-reference.js");
        return mod.renderToolReference(await mod.listReferenceTools());
      } finally {
        leave();
      }
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      vi.resetModules();
    }
  }

  it("is the same on a machine with a CrossPad checkout declaring more settings groups and on a bare one", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-docs-machine-"));
    try {
      const gitDir = path.join(tmp, "GIT");
      fs.mkdirSync(path.join(gitDir, "platform-idf", "components"), { recursive: true });
      fs.cpSync(FIXTURE_CORE, path.join(gitDir, "platform-idf", "components", "crosspad-core"), { recursive: true });
      const withCheckout = await generatedOn({ CROSSPAD_GIT_DIR: gitDir, HOME: tmp });
      const bare = await generatedOn({ CROSSPAD_GIT_DIR: path.join(tmp, "nothing-here"), HOME: path.join(tmp, "empty") });
      expect(withCheckout).toBe(bare);
      expect(bare).toContain("currently all, audio, audioengine, display");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
