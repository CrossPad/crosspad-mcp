// Safety tiers (spec §4.1). Server-enforced; annotations only mirror them.
export type Tier = "read" | "stimulus" | "mutate-host" | "danger";

type TierFn = (args: Record<string, unknown>) => Tier;

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  return typeof v === "string" ? v : "";
}

// CDC verbs (verbs.py function names) that only read device state.
const CDC_READ_VERBS = new Set([
  "app_list", "app_versions", "kit_list", "kit_status", "pad_stats", "pad_notes", "pad_info",
  "enc_group", "enc_focus", "enc_state", "ui_state", "led_state", "mem", "mem_blocks",
  "cdc_stats", "audio_level", "smpl_peak", "ble_status", "ble_devices", "led",
]);
const CDC_DANGER_VERBS = new Set(["bootloader_request", "stm_dfu"]);
// Raw CDC commands that rewrite firmware or reboot into a bootloader
// (hil_control.cpp system verbs + the OTA stream opener).
const CDC_DANGER_RAW_PREFIXES = ["BOOTLOADER_REQUEST", "STM_DFU", "OTA_BEGIN", "OTA_DELTA"];

const cdcTier: TierFn = (args) => {
  // crosspad_cdc takes a verb *family* plus an `action` (kit+status → kit_status);
  // older call sites pass the full verb name in `verb` (and once, in `op`).
  const verb = str(args, "verb").toLowerCase();
  const action = str(args, "action").toLowerCase();
  if (CDC_DANGER_VERBS.has(verb)) return "danger";
  if (verb === "system" && (CDC_DANGER_VERBS.has(action) || CDC_DANGER_VERBS.has(str(args, "op").toLowerCase()))) {
    return "danger";
  }
  if (verb === "raw") {
    const cmd = str(args, "cmd").trim().toUpperCase();
    if (CDC_DANGER_RAW_PREFIXES.some((p) => cmd.startsWith(p))) return "danger";
    return "stimulus";
  }
  const candidates = [verb, action && `${verb}_${action}`, action];
  if (candidates.some((c) => c !== "" && CDC_READ_VERBS.has(c))) return "read";
  return "stimulus";
};

const buildTier: TierFn = (args) => {
  const mode = str(args, "mode");
  return mode === "fullclean" || mode === "clean" ? "mutate-host" : "stimulus";
};

const TRACE_READ_ACTIONS = new Set(["doctor", "status", "symbols", "read", "export", "list", "config"]);
const traceTier: TierFn = (args) => {
  const action = str(args, "action");
  if (action === "write" || action === "call") return "danger";
  if (TRACE_READ_ACTIONS.has(action)) return "read";
  return "stimulus";
};

// `open` with `reset` pulses the board's reset line, so it is not a read.
const consoleTier: TierFn = (args) =>
  str(args, "action") === "reset" || (str(args, "action") === "open" && args.reset === true) ? "stimulus" : "read";
const taskTier: TierFn = (args) => (str(args, "action") === "cancel" ? "stimulus" : "read");
const audioRouteTier: TierFn = (args) => (str(args, "action") === "query" ? "read" : "stimulus");
// action='get' is a devices.list read — it must stay reachable under --read-only.
const usbModeTier: TierFn = (args) => (str(args, "action") === "get" ? "read" : "stimulus");
// Listing the registry only reads JSON off disk; the other four rewrite a
// submodule, so they keep the tier the five v9 tools carried.
// A list that names the binary to ask starts a program of the caller's choosing.
const appsTier: TierFn = (args) => (str(args, "action") === "list" && args.binary === undefined ? "read" : "mutate-host");

// A verify_change run flashes and a private/public new_app creates a GitHub repo; dry_run, the recipe list and the guide only read; the other app recipes write files.
const workflowTier: TierFn = (args) => {
  const recipe = str(args, "recipe");
  if (recipe === "list" || args.dry_run === true) return "read";
  // A private or public new_app creates a GitHub repository (public = publishing): the server's own outward action.
  if (recipe === "new_app") {
    const visibility = (args.params as { visibility?: unknown } | undefined)?.visibility;
    return visibility === "private" || visibility === "public" ? "danger" : "mutate-host";
  }
  if (recipe === "install_app") return "mutate-host";
  return "danger";
};

export const TOOL_TIERS: Record<string, Tier | TierFn> = {
  // core
  crosspad_devices: "read",
  // restart_daemon bounces the crosspad-hil daemon (and drops its open handles); the default check only reads.
  crosspad_doctor: (args) => (str(args, "action") === "restart_daemon" ? "mutate-host" : "read"),
  crosspad_snapshot: "read",
  crosspad_build: buildTier,
  crosspad_flash: "danger",
  crosspad_workflow: workflowTier,
  crosspad_guide: "read",
  crosspad_repo_status: "read",
  crosspad_task: taskTier,
  // The token it carries is the confirmation; its own gate is the client's
  // permission prompt (annotations: destructiveHint). Hidden under --read-only.
  crosspad_confirm: "stimulus",
  // The lease lives in a host-side file; claiming changes nothing on the board.
  crosspad_bench_claim: "mutate-host",
  crosspad_bench_release: "mutate-host",
  crosspad_bench_status: "read",
  // device
  // A scenario only stimulates the board unless it was told to flash.
  crosspad_docs_search: "read",
  // Recording drives the device (profile switch, mixer resume); analysis is a file read.
  crosspad_capture: "stimulus",
  crosspad_stimulus: "stimulus",
  crosspad_ble: "stimulus",
  // Reading a crash out of a log changes nothing on the board.
  crosspad_diagnose_crash: "read",
  crosspad_analyze: "read",
  // action=list only reads the catalog; a run is a stimulus unless it flashes.
  crosspad_hil_run: (args) =>
    str(args, "action") === "list" ? "read"
      : (args as { params?: { flash?: unknown } } | undefined)?.params?.flash ? "danger" : "stimulus",
  crosspad_cdc: cdcTier,
  crosspad_console: consoleTier,
  crosspad_ui: "stimulus",
  crosspad_midi: "stimulus",
  crosspad_usb_mode: usbModeTier,
  crosspad_audio_route: audioRouteTier,
  // sim
  // Another binary runs a program of the caller's choosing; a profile_dir gets files written and apps loaded.
  crosspad_run: (args) => (args.binary !== undefined || args.profile_dir !== undefined ? "mutate-host" : "stimulus"),
  crosspad_kill: "stimulus",
  crosspad_check: "read",
  crosspad_screenshot: "read",
  crosspad_input: "stimulus",
  crosspad_stats: "read",
  crosspad_settings_get: "read",
  crosspad_settings_set: "mutate-host",
  crosspad_test_run: "stimulus",
  // target=idf with reset_to_boot pulses the board's reset line; every other capture is passive.
  crosspad_log: (args) => (args.reset_to_boot === true ? "stimulus" : "read"),
  // code
  crosspad_search_symbols: "read",
  crosspad_architecture: "read",
  crosspad_symbol: "read",
  crosspad_list_interfaces: "read",
  crosspad_interface_implementations: "read",
  crosspad_capabilities: "read",
  crosspad_list_apps_source: "read",
  // git
  crosspad_repo_diff: "read",
  crosspad_submodule_update: "mutate-host",
  crosspad_commit: "mutate-host",
  // apps
  crosspad_apps_list: "read",
  crosspad_apps_install: "mutate-host",
  crosspad_apps_remove: "mutate-host",
  crosspad_apps_update: "mutate-host",
  crosspad_apps_sync: "mutate-host",
  crosspad_apps: appsTier,
  // trace
  crosspad_trace: traceTier,
};

/** Tier of a concrete call. Unknown tools are treated as danger — a tool that
 *  forgot to declare itself must not slip past confirmation. */
export function tierOf(tool: string, args: Record<string, unknown>): Tier {
  const entry = TOOL_TIERS[tool];
  if (entry === undefined) return "danger";
  return typeof entry === "function" ? entry(args ?? {}) : entry;
}

export function annotationsFor(tier: Tier): {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
} {
  switch (tier) {
    case "read":
      return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    case "stimulus":
      return { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    case "mutate-host":
      return { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
    case "danger":
      return { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  }
}
