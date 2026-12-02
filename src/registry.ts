// One place that knows every tool and its toolset (spec §3.1).
//
// New-style tools (`register<Name>Tool` from src/tools/*) are registered first,
// in TOOLSETS order; the v9 tools still registered inline by index.ts arrive via
// `legacy` and are filed into their toolset unless a new-style tool of the same
// name already replaced them. A legacy name with no toolset is removed outright.
//
// The v10 tool modules land across several plan tasks, so they are looked up by
// specifier at startup rather than statically imported: a module that has not
// been written yet is skipped, and the server still starts with everything else.
import type { CallToolResult, McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import { ToolsetManager, toolsetOf, toolsetOrder, toolOrder } from "./toolsets.js";
import type { ToolContext } from "./tool-context.js";
import { registerTaskTool } from "./tools/task.js";
import { registerConfirmTool } from "./tools/confirm-tool.js";
import { registerKnowledgeResources } from "./resources/knowledge.js";
import { registerPrompts } from "./prompts.js";
import { registerIntrospectionResources } from "./resources/introspect.js";
import { registerSkillResources } from "./resources/skills.js";
import { extendOutputSchema, withExtras } from "./result-extras.js";
import { nextFor } from "./next-steps.js";
import { pendingUpdateNotice, markNoticeSent } from "./update-check.js";
import { DOCS_META_KEY, toolDocsUrl } from "./docs-links.js";
import { advertisedOutputSchema, conformResult } from "./output-conformance.js";

/** A v10 tool module's registration entry point, plus where the tool belongs. */
export interface ToolRegistrar {
  name: string;
  toolset: string;
  register: (server: McpServer, ctx: ToolContext) => RegisteredTool;
}

/** A v10 resource module's entry point. Resources are not toolset-gated. */
export type ResourceRegistrar = (server: McpServer, ctx: ToolContext) => void;

/** What `loadV10Modules()` found in this tree. */
export interface V10Modules {
  tools: ToolRegistrar[];
  resources: ResourceRegistrar[];
}

interface ModuleSpec {
  name: string;
  toolset: string;
  module: string;
  export: string;
}

/**
 * v10 tool modules that are loaded if present. Each entry is exactly the
 * `register<Name>Tool(server, ctx)` contract from the plan's Interfaces blocks.
 * Tools whose module has not been written yet simply do not appear in
 * `tools/list`; `crosspad_doctor` reports what is missing.
 */
export const V10_MODULES: ModuleSpec[] = [
  { name: "crosspad_devices", toolset: "core", module: "./tools/devices.js", export: "registerDevicesTool" },
  { name: "crosspad_doctor", toolset: "core", module: "./tools/doctor.js", export: "registerDoctorTool" },
  { name: "crosspad_snapshot", toolset: "core", module: "./tools/snapshot.js", export: "registerSnapshotTool" },
  { name: "crosspad_flash", toolset: "core", module: "./tools/flash.js", export: "registerFlashTool" },
  { name: "crosspad_guide", toolset: "core", module: "./tools/guide.js", export: "registerGuideTool" },
  { name: "crosspad_workflow", toolset: "core", module: "./tools/workflow.js", export: "registerWorkflowTool" },
  { name: "crosspad_bench_claim", toolset: "core", module: "./tools/bench.js", export: "registerBenchClaimTool" },
  { name: "crosspad_bench_release", toolset: "core", module: "./tools/bench.js", export: "registerBenchReleaseTool" },
  { name: "crosspad_bench_status", toolset: "core", module: "./tools/bench.js", export: "registerBenchStatusTool" },
  { name: "crosspad_cdc", toolset: "device", module: "./tools/cdc.js", export: "registerCdcTool" },
  { name: "crosspad_console", toolset: "device", module: "./tools/console.js", export: "registerConsoleTool" },
  { name: "crosspad_ui", toolset: "device", module: "./tools/ui.js", export: "registerUiTool" },
  { name: "crosspad_midi", toolset: "device", module: "./tools/midi.js", export: "registerMidiTool" },
  { name: "crosspad_usb_mode", toolset: "device", module: "./tools/usb-mode.js", export: "registerUsbModeTool" },
  { name: "crosspad_audio_route", toolset: "device", module: "./tools/audio-route.js", export: "registerAudioRouteTool" },
  { name: "crosspad_docs_search", toolset: "code", module: "./tools/docs-search.js", export: "registerDocsSearchTool" },
  { name: "crosspad_architecture", toolset: "code", module: "./tools/architecture.js", export: "registerArchitectureTool" },
  { name: "crosspad_symbol", toolset: "code", module: "./tools/symbol.js", export: "registerSymbolTool" },
  { name: "crosspad_stimulus", toolset: "hil", module: "./tools/stimulus.js", export: "registerStimulusTool" },
  { name: "crosspad_ble", toolset: "hil", module: "./tools/stimulus.js", export: "registerBleTool" },
  { name: "crosspad_diagnose_crash", toolset: "device", module: "./tools/stimulus.js", export: "registerDiagnoseCrashTool" },
  { name: "crosspad_capture", toolset: "hil", module: "./tools/capture.js", export: "registerCaptureTool" },
  { name: "crosspad_analyze", toolset: "hil", module: "./tools/capture.js", export: "registerAnalyzeTool" },
  { name: "crosspad_hil_run", toolset: "hil", module: "./tools/hil-run.js", export: "registerHilRunTool" },
  { name: "crosspad_hil_triage", toolset: "hil", module: "./tools/hil-triage.js", export: "registerHilTriageTool" },
  { name: "crosspad_apps", toolset: "apps", module: "./tools/apps.js", export: "registerAppsTool" },
];

/** Resource modules loaded the same way. `toolset` is unused; it keeps one shape. */
export const V10_RESOURCE_MODULES: ModuleSpec[] = [
  { name: "crosspad://device/*", toolset: "device", module: "./resources/device.js", export: "registerDeviceResources" },
];

function isMissingModule(e: unknown, spec: string): boolean {
  const code = (e as { code?: string } | null)?.code;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return true;
  const msg = e instanceof Error ? e.message : String(e);
  return /Cannot find module|Failed to load url|Failed to resolve import/.test(msg) && msg.includes(spec.replace("./", ""));
}

/**
 * Resolve the v10 tool modules that exist in this tree. A module that is not
 * there yet is skipped silently (it is a planned file, not a broken install);
 * a module that is there but fails to load is reported on stderr and skipped,
 * because one unfinished tool must not take the whole server down.
 */
async function loadExports(specs: ModuleSpec[]): Promise<Array<{ spec: ModuleSpec; fn: Function }>> {
  const found: Array<{ spec: ModuleSpec; fn: Function }> = [];
  for (const spec of specs) {
    let mod: Record<string, unknown>;
    try {
      mod = (await import(spec.module)) as Record<string, unknown>;
    } catch (e) {
      if (!isMissingModule(e, spec.module)) {
        console.error(`crosspad-mcp: ${spec.name} unavailable — ${spec.module} failed to load: ${String(e)}`);
      }
      continue;
    }
    const fn = mod[spec.export];
    if (typeof fn !== "function") {
      console.error(`crosspad-mcp: ${spec.module} has no ${spec.export}() — ${spec.name} not registered`);
      continue;
    }
    found.push({ spec, fn: fn as Function });
  }
  return found;
}

export async function loadV10Registrars(specs: ModuleSpec[] = V10_MODULES): Promise<ToolRegistrar[]> {
  const found = await loadExports(specs);
  return found.map(({ spec, fn }) => ({
    name: spec.name,
    toolset: spec.toolset,
    register: fn as ToolRegistrar["register"],
  }));
}

export async function loadV10ResourceRegistrars(specs: ModuleSpec[] = V10_RESOURCE_MODULES): Promise<ResourceRegistrar[]> {
  const found = await loadExports(specs);
  return found.map(({ fn }) => fn as ResourceRegistrar);
}

/** Everything the v10 rollout has actually landed in this tree. */
export async function loadV10Modules(): Promise<V10Modules> {
  const [tools, resources] = await Promise.all([loadV10Registrars(), loadV10ResourceRegistrars()]);
  return { tools, resources };
}

/**
 * The one place results get their server-side extras, for every tool: its output
 * schema learns `docs` (and `next` / `notice` unless it declares those itself), and
 * its callback is wrapped so every result carries the tool's reference link in `_meta`
 * (an error or a confirmation also in `docs`) and a successful result the hints its rule
 * writes (src/next-steps.ts), where the tool has not claimed `next`/`notice`; then the result is
 * compared with the advertised output schema (src/output-conformance.ts). Whatever the
 * tool throws passes through untouched.
 */
/**
 * Tools Claude Code loads up front (`anthropic/alwaysLoad`), besides crosspad_devices and
 * crosspad_doctor which set it themselves. A deferred tool cannot be called in a session's
 * first turn, and the eval showed sessions firing grep/git in parallel with the ToolSearch
 * that would have loaded these.
 */
export const ALWAYS_LOAD = new Set(["crosspad_repo_status", "crosspad_search_symbols", "crosspad_architecture", "crosspad_docs_search", "crosspad_guide", "crosspad_workflow"]);

function addResultExtras(name: string, tool: RegisteredTool, available: (tool: string) => boolean): void {
  // tools/list carries the tool's reference link in `_meta`, beside whatever the tool set (alwaysLoad).
  const docs = toolDocsUrl(name);
  tool.update({ _meta: { ...tool._meta, [DOCS_META_KEY]: tool._meta?.[DOCS_META_KEY] ?? docs, ...(ALWAYS_LOAD.has(name) ? { "anthropic/alwaysLoad": true } : {}) } });
  const ext = extendOutputSchema(tool);
  const inner = tool.handler as unknown as (...a: unknown[]) => unknown;
  const finish = async (pending: unknown, args: Record<string, unknown>) => {
    const result = (await pending) as CallToolResult;
    // A confirmation form (`input_required`) is a protocol result, not a tool result: withExtras leaves it alone.
    const sc = result?.structuredContent as Record<string, unknown> | undefined;
    // The update notice rides on the first result that can carry it (never an error, a
    // confirmation or a form): it counts as sent only when withExtras actually added it.
    const notice = pendingUpdateNotice() ?? undefined;
    const hints = ext.hints;
    const out = withExtras(result, {
      next: hints && sc ? nextFor(name, args, sc, available) : undefined,
      notice: hints ? notice : undefined,
      docs,
      docsField: ext.docs,
    });
    if (hints && notice && (out.structuredContent as Record<string, unknown> | undefined)?.notice === notice) markNoticeSent();
    // Last: the result as it is about to be sent, against the schema tools/list advertises for it.
    return conformResult(name, advertisedOutputSchema(tool.outputSchema), out);
  };
  const wrapped = tool.inputSchema
    ? (args: unknown, ctx: unknown) => finish(inner(args, ctx), (args ?? {}) as Record<string, unknown>)
    : (ctx: unknown) => finish(inner(ctx), {});
  tool.update({ ...(ext.schema ? { outputSchema: ext.schema as never } : {}), callback: wrapped as never });
}

/** TOOLSETS key order, then the tool's position inside its toolset array. */
function byToolsetOrder(a: ToolRegistrar, b: ToolRegistrar): number {
  return toolsetOrder(a.toolset) - toolsetOrder(b.toolset) || toolOrder(a.name) - toolOrder(b.name);
}

/** A v9 tool whose registration was deferred: creates it on the server when called. */
export type LegacyRegistrar = (server: McpServer) => RegisteredTool;

export function registerAll(
  server: McpServer,
  ctx: ToolContext,
  manager: ToolsetManager,
  legacy?: Map<string, LegacyRegistrar>,
  extra: Partial<V10Modules> = {},
): void {
  const extras = extra.tools ?? [];

  // ── new-style tools ──
  const builtIn: ToolRegistrar[] = [
    { name: "crosspad_task", toolset: "core", register: registerTaskTool },
    { name: "crosspad_confirm", toolset: "core",
      register: (s, c) => registerConfirmTool(s, c, (n) => manager.toolFor(n)) },
  ];
  const newStyle = [...builtIn, ...extras];
  const provided = new Set(newStyle.map((r) => r.name));

  // ── legacy v9 tools: one that a new-style tool also provides is never
  // registered, and one with no toolset goes nowhere ──
  const all: ToolRegistrar[] = [...newStyle];
  for (const [name, create] of legacy ?? []) {
    const toolset = toolsetOf(name);
    if (provided.has(name) || !toolset) continue;
    all.push({ name, toolset, register: (s) => create(s) });
  }

  // One pass in TOOLSETS order (stable: a tool with no slot in its toolset's
  // array, like crosspad_log, follows the ones that have one). tools/list serves
  // registration order, and a stable list is what prompt caching needs.
  const seen = new Set<string>();
  for (const r of all.sort(byToolsetOrder)) {
    if (seen.has(r.name)) continue;
    seen.add(r.name);
    manager.register(r.name, r.toolset, () => {
      const tool = r.register(server, ctx);
      addResultExtras(r.name, tool, (n) => manager.toolFor(n) !== undefined || n === r.name);
      return tool;
    });
  }

  // ── resources (not toolset-gated: a resource costs no tool-schema context) ──
  for (const register of extra.resources ?? []) register(server, ctx);
  // The knowledge catalogs have no optional dependency to probe for — they are
  // three daemon reads — so they are wired statically rather than through the
  // load-if-present path the device resources use.
  registerKnowledgeResources(server, ctx);
  // Parsed from the crosspad-core headers, so they cannot drift from the
  // firmware; each read is mtime-checked rather than cached for the process.
  registerIntrospectionResources(server, ctx);
  // The skill pages carry the hardware traps; serving them means a client
  // that never installs the plugin still gets them.
  registerSkillResources(server, ctx);

  // ── prompts (user-selectable workflows; no tool-schema cost either) ──
  registerPrompts(server);
}
