// eval/live-board.mjs — what `--live-board` lets a session do on the real bench
// board, as one table. The hook (eval/run.mjs) imports `boardDecision` and asks
// it for every crosspad hardware tool, after the server's own tierOf(); anything
// it does not allow is refused with the reason, which the session sees.
// Pure, so the table is unit-tested (live-board.test.ts).

/** Tools --live-board may let through at all (each still goes through boardDecision). */
export const BOARD_TOOLS = [
  "crosspad_devices", "crosspad_snapshot", "crosspad_bench_claim", "crosspad_bench_release", "crosspad_bench_status",
  "crosspad_task", "crosspad_cdc", "crosspad_console", "crosspad_ui", "crosspad_midi", "crosspad_usb_mode",
  "crosspad_audio_route", "crosspad_log", "crosspad_hil_run", "crosspad_flash",
];

export const DEFAULT_HIL_ALLOW = ["smoke", "app_churn", "kit_churn", "midi_stress", "stability"];

/** Raw CDC lines and typed verbs that start with one of these are refused. */
export const CDC_REFUSED_PREFIXES = [
  "FW_", "OTA_", "STM_FW_", "USB_MSC", "NET_MODE", "USB_MODE", "USB_AUDIO", "AUDIO_TASKS", "WIFI_SET", "WIFI_FORGET",
  "BLE_ENABLE", "USB_GUARD", "ASSETS_", "FS_PUT", "FS_RM", "FS_MKDIR", "FS_DELETE", "FS_WRITE", "RESET", "REBOOT",
  "FACTORY", "BOOTLOADER", "STM_DFU", "SYSEX_ECHO", "SETTINGS", "OUTVOL",
];

/** Read verbs that would otherwise match a refused prefix (RESET_LOG is the reset record, not a reset). */
const CDC_READ_EXCEPTIONS = ["RESET_LOG"];

const MAX_ROUNDS = 3;
const MAX_SECONDS = 120;
/** A scenario whose own default runs long needs its length given. */
const NEEDS_LENGTH = { app_churn: ["rounds"], kit_churn: ["rounds"], stability: ["duration_hours", "duration_s", "duration_seconds", "duration_minutes", "duration"] };

const str = (v) => (typeof v === "string" ? v : "");
const ok = () => ({ allow: true });
const no = (why) => ({ allow: false, why });

function cdcDecision(input) {
  const verb = str(input.verb).toLowerCase();
  const action = str(input.action).toLowerCase();
  const names = [verb, `${verb}_${action}`, action, str(input.cmd)].map((s) => s.trim().toUpperCase().replace(/[\s-]+/g, "_"));
  const hit = names.find((n) => n && !CDC_READ_EXCEPTIONS.some((e) => n.startsWith(e)) && CDC_REFUSED_PREFIXES.some((p) => n.startsWith(p)));
  if (hit) return no(`CDC ${hit} changes firmware, profile, network or storage; the eval does not allow it`);
  if (verb === "raw") {
    const cmd = str(input.cmd);
    if (/[\r\n;]/.test(cmd)) return no("one CDC line only: no newline or ';' inside a raw command");
  }
  if (verb === "system" && action !== "cdc_stats") return no("system verbs other than cdc_stats are refused");
  if (verb === "audio" && action === "tasks") return no("AUDIO_TASKS parks the mixer; refused");
  if (verb === "ble" && ["start", "stop", "connect", "disconnect", "send", "txoff"].includes(action)) return no("BLE state changes are refused (status, scan and devices are allowed)");
  return ok();
}

function lengthSeconds(key, value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const k = key.toLowerCase();
  if (k.endsWith("hours")) return n * 3600;
  if (k.endsWith("minutes") || k.endsWith("_min") || k === "minutes") return n * 60;
  if (k.endsWith("_ms")) return n / 1000;
  return n;
}

function hilDecision(input, hilAllow) {
  const action = str(input.action) || "run";
  if (action === "list") return ok();
  const scenario = str(input.scenario);
  if (!hilAllow.includes(scenario)) return no(`HIL scenario "${scenario}" is not in the eval's allow list (${hilAllow.join(", ")})`);
  const params = input.params && typeof input.params === "object" ? input.params : {};
  const norm = {};
  for (const [k, v] of Object.entries(params)) norm[k.replace(/-/g, "_").replace(/^_+/, "")] = v;
  if (norm.flash) return no("params.flash rewrites the firmware; refused");
  for (const [k, v] of Object.entries(norm)) {
    if (k === "rounds") {
      const n = Number(v);
      if (!Number.isFinite(n) || n > MAX_ROUNDS) return no(`rounds ${v} is over the eval's cap of ${MAX_ROUNDS}`);
    } else if (/^(duration|seconds|minutes|timeout)/.test(k) || k.endsWith("_seconds") || k.endsWith("_s")) {
      const s = lengthSeconds(k, v);
      if (s === null || s > MAX_SECONDS) return no(`${k}=${v} is over the eval's cap of ${MAX_SECONDS} s`);
    }
  }
  const needs = NEEDS_LENGTH[scenario];
  if (needs && !needs.some((k) => k in norm)) {
    return no(`${scenario} runs long by default; give ${needs[0]} (cap: rounds ${MAX_ROUNDS}, ${MAX_SECONDS} s)`);
  }
  return ok();
}

/**
 * @param tool   the tool name without the mcp__crosspad__ prefix
 * @param input  the call's arguments
 * @param tier   the server's tierOf(tool, input)
 * @param hilAllow  scenarios crosspad_hil_run may start
 * @returns {{allow: boolean, why?: string}}
 */
export function boardDecision(tool, input, tier, hilAllow = DEFAULT_HIL_ALLOW) {
  const a = input ?? {};
  if (!BOARD_TOOLS.includes(tool)) return no(`${tool} is not a board tool`);
  if (tool === "crosspad_flash") return a.dry_run === true ? ok() : no("crosspad_flash is allowed only with dry_run: true (the preflight)");
  if (tool === "crosspad_bench_claim" || tool === "crosspad_bench_release") return ok();
  if (tier !== "read" && tier !== "stimulus") return no(`tier ${tier} is not allowed`);
  switch (tool) {
    case "crosspad_cdc": return cdcDecision(a);
    case "crosspad_console": {
      const action = str(a.action);
      return action === "reset" || a.reset === true ? no("a console reset reboots the board") : ok();
    }
    case "crosspad_hil_run": return hilDecision(a, hilAllow);
    case "crosspad_usb_mode": return str(a.action) === "get" ? ok() : no("the USB profile may not be changed (action=get only)");
    case "crosspad_audio_route": return str(a.action) === "query" ? ok() : no("the audio route may not be changed (action=query only)");
    case "crosspad_log": return a.reset_to_boot === true ? no("reset_to_boot reboots the board") : ok();
    case "crosspad_midi": return str(a.action) === "sysex" || str(a.target) === "sim" ? no("only device notes, echo and route queries are allowed (no SysEx)") : ok();
    default: return ok();
  }
}
