// Toolsets: the grouping of tools and the startup filter. Every tool is listed
// from the start (a server's tool set must not vary per connection); --toolsets /
// CROSSPAD_TOOLSETS and --read-only only narrow it before the first tools/list.
import type { RegisteredTool } from "@modelcontextprotocol/server";
import { decide, type Policy } from "./policy/policy.js";

// Key order is the tools/list order; tool order within a set is fixed too.
export const TOOLSETS: Record<string, string[]> = {
  core: [
    "crosspad_devices", "crosspad_doctor", "crosspad_snapshot", "crosspad_guide", "crosspad_build", "crosspad_flash", "crosspad_workflow",
    "crosspad_repo_status", "crosspad_task", "crosspad_confirm",
    "crosspad_bench_claim", "crosspad_bench_release", "crosspad_bench_status",
  ],
  device: [
    "crosspad_cdc", "crosspad_console", "crosspad_ui", "crosspad_midi", "crosspad_usb_mode", "crosspad_audio_route", "crosspad_diagnose_crash",
  ],
  hil: [
    "crosspad_hil_run", "crosspad_hil_triage", "crosspad_capture", "crosspad_analyze",
    "crosspad_stimulus", "crosspad_ble",
  ],
  sim: [
    "crosspad_run", "crosspad_kill", "crosspad_check", "crosspad_screenshot", "crosspad_input", "crosspad_stats",
    "crosspad_settings_get", "crosspad_settings_set", "crosspad_test_run",
  ],
  code: [
    "crosspad_docs_search", "crosspad_architecture", "crosspad_symbol",
    "crosspad_search_symbols", "crosspad_list_interfaces", "crosspad_interface_implementations",
    "crosspad_capabilities", "crosspad_list_apps_source",
  ],
  git: ["crosspad_repo_diff", "crosspad_submodule_update", "crosspad_commit"],
  apps: ["crosspad_apps", "crosspad_apps_list", "crosspad_apps_install", "crosspad_apps_remove", "crosspad_apps_update", "crosspad_apps_sync"],
  trace: ["crosspad_trace"],
};

export const TOOLSET_DESCRIPTIONS: Record<string, string> = {
  core: "Always on: device inventory, doctor, snapshot, task guide, build, flash (confirmed), workflow recipes, repo status, task control, bench lease (claim/release/status).",
  device: "Device I/O through the crosspad-hil daemon: CDC verbs, console, UI driving, MIDI, USB mode, audio routing.",
  hil: "Hardware-in-the-loop scenarios, audio capture and analysis, pad stimulus, host-side BLE.",
  sim: "PC simulator: run/kill/check, screenshot, input, stats, settings, test runner.",
  code: "Code intelligence: clangd-backed symbol queries, symbol search, interfaces, implementations, capabilities, registered apps.",
  git: "Repo mutations: submodule drift, submodule update, commit.",
  apps: "App package manager (crosspad-apps registry): list/install/remove/update/sync.",
  trace: "STM32 SWD variable tracer.",
};

// v9 tools still registered by index.ts that the spec table does not list.
export const LEGACY_TOOLSET_OF: Record<string, string> = { crosspad_log: "sim" };

export function toolsetOf(tool: string): string | undefined {
  for (const [ts, names] of Object.entries(TOOLSETS)) if (names.includes(tool)) return ts;
  return LEGACY_TOOLSET_OF[tool];
}

/** Position of a tool inside its toolset array, for deterministic registration order. */
export function toolOrder(tool: string): number {
  const ts = toolsetOf(tool);
  if (ts === undefined) return Number.MAX_SAFE_INTEGER;
  const i = TOOLSETS[ts].indexOf(tool);
  return i < 0 ? Number.MAX_SAFE_INTEGER : i;
}

/** Position of a toolset in TOOLSETS key order. */
export function toolsetOrder(toolset: string): number {
  const i = Object.keys(TOOLSETS).indexOf(toolset);
  return i < 0 ? Number.MAX_SAFE_INTEGER : i;
}

export class ToolsetManager {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly left = new Set<string>();
  private readonly enabledSets: Set<string>;

  /** `enabledToolsets` is the startup choice (default: every toolset); `core` is always on. */
  constructor(private readonly policy: Policy, enabledToolsets: string[] = Object.keys(TOOLSETS)) {
    this.enabledSets = new Set(["core", ...enabledToolsets.filter((ts) => ts in TOOLSETS)]);
  }

  /**
   * Registers a tool through `create` only if the startup filter admits it: a
   * tool outside the startup toolsets, or hidden by policy (readonly), is never
   * created, so the list a client sees is fixed for the connection.
   */
  register(name: string, toolset: string, create: () => RegisteredTool): RegisteredTool | undefined {
    if (!(toolset in TOOLSETS)) throw new Error(`unknown toolset "${toolset}" for tool ${name}`);
    if (!this.visible(name) || !this.enabledSets.has(toolset)) {
      this.left.add(name);
      return undefined;
    }
    const tool = create();
    this.tools.set(name, tool);
    return tool;
  }

  /** Policy visibility with no arguments: readonly hides every non-read tool. */
  visible(tool: string): boolean {
    return decide(this.policy, tool, {}) !== "hidden";
  }

  /** The registered tool behind a name (one the startup filter left out: undefined). */
  toolFor(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  hiddenTools(): string[] {
    return [...this.left].sort();
  }

  /** Enabled toolsets, in TOOLSETS key order. */
  enabled(): string[] {
    return Object.keys(TOOLSETS).filter((ts) => this.enabledSets.has(ts));
  }
}

function splitList(v: string | undefined): string[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * Every toolset unless $CROSSPAD_TOOLSETS or `--toolsets a,b` (or `--toolsets=a,b`)
 * narrows it: then `core` plus the named ones (`all` expands). TOOLSETS order.
 */
export function parseToolsets(argv: string[], env: NodeJS.ProcessEnv): string[] {
  const wanted = new Set<string>(["core"]);
  const requested: string[] = splitList(env.CROSSPAD_TOOLSETS);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--toolsets") requested.push(...splitList(argv[i + 1]));
    else if (a.startsWith("--toolsets=")) requested.push(...splitList(a.slice("--toolsets=".length)));
  }
  if (requested.length === 0) return Object.keys(TOOLSETS);
  for (const r of requested) {
    if (r === "all") { for (const ts of Object.keys(TOOLSETS)) wanted.add(ts); continue; }
    if (r in TOOLSETS) wanted.add(r);
    else console.error(`crosspad-mcp: ignoring unknown toolset "${r}" (known: ${Object.keys(TOOLSETS).join(", ")})`);
  }
  return Object.keys(TOOLSETS).filter((ts) => wanted.has(ts));
}

export function hasReadOnlyFlag(argv: string[]): boolean {
  return argv.includes("--read-only");
}
