// eval/live-board.mjs — what `--live-board` lets a session do on the real bench
// board, as one table. The hook (eval/run.mjs) imports `boardDecision` and asks
// it for every crosspad hardware tool, after the server's own tierOf(); anything
// it does not allow is refused with the reason, which the session sees.
// Pure, so the table is unit-tested (live-board.test.ts).

/** Tools --live-board may let through at all (each still goes through boardDecision). */
export const BOARD_TOOLS = [
  "crosspad_devices", "crosspad_snapshot", "crosspad_bench_claim", "crosspad_bench_release", "crosspad_bench_status",
  "crosspad_task", "crosspad_cdc", "crosspad_console", "crosspad_ui", "crosspad_midi", "crosspad_usb_mode",
  "crosspad_audio_route", "crosspad_log", "crosspad_hil_run", "crosspad_flash", "crosspad_workflow",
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
  if (key.endsWith("hours")) return n * 3600;
  if (key.endsWith("minutes") || key.endsWith("_min")) return n * 60;
  if (key.endsWith("_ms")) return n / 1000;
  return n;
}

// The hook cannot read a scenario's catalog, so it cannot know which numeric
// params set a length. The rule, on keys lowercased and normalised (leading
// dashes/underscores dropped, '-' as '_'):
//   - `flash` with any truthy value refuses the call, whatever the spelling, and two raw
//     keys that normalise to the same name refuse it too (one could hide the other);
//   - known length keys (rounds, duration*, seconds, minutes, timeout, *_seconds, *_s,
//     *_ms) are capped: rounds <= 3, the rest <= 120 s (ms converted);
//   - any other param whose name contains round, iter, count, loop, repeat or cycle
//     is capped at 3;
//   - any *_ms above 120000 is refused.
const COUNT_LIKE = /round|iter|count|loop|repeat|cycle/;

function hilDecision(input, hilAllow) {
  const action = str(input.action) || "run";
  if (action === "list") return ok();
  const scenario = str(input.scenario);
  if (!hilAllow.includes(scenario)) return no(`HIL scenario "${scenario}" is not in the eval's allow list (${hilAllow.join(", ")})`);
  const params = input.params && typeof input.params === "object" ? input.params : {};
  const norm = {};
  for (const [raw, v] of Object.entries(params)) {
    const k = raw.toLowerCase().replace(/-/g, "_").replace(/^_+/, "");
    if (k in norm) return no(`params "${raw}" and another key mean the same parameter; give it once`);
    if (k === "flash" && v) return no("params.flash rewrites the firmware; refused");
    norm[k] = v;
  }
  for (const [k, v] of Object.entries(norm)) {
    const n = Number(v);
    if (k === "rounds") {
      if (!Number.isFinite(n) || n > MAX_ROUNDS) return no(`rounds ${v} is over the eval's cap of ${MAX_ROUNDS}`);
    } else if (/^(duration|seconds|minutes|timeout)/.test(k) || k.endsWith("_seconds") || k.endsWith("_s") || k.endsWith("_ms")) {
      const s = lengthSeconds(k, v);
      if (s === null || s > MAX_SECONDS) return no(`${k}=${v} is over the eval's cap of ${MAX_SECONDS} s`);
    } else if (COUNT_LIKE.test(k) && typeof v !== "boolean" && (!Number.isFinite(n) || n > MAX_ROUNDS)) {
      return no(`${k}=${v} is over the eval's cap of ${MAX_ROUNDS} for a repeat-like parameter`);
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
 * @param ctx    { holder } the bench holder name the runner assigned to THIS board session
 *               (CROSSPAD_EVAL_HOLDER in its environment); a session without one is not
 *               a board session and gets no board tool at all
 * @returns {{allow: boolean, why?: string}}
 */
export function boardDecision(tool, input, tier, hilAllow = DEFAULT_HIL_ALLOW, ctx = {}) {
  const a = input ?? {};
  if (!BOARD_TOOLS.includes(tool)) return no(`${tool} is not a board tool`);
  const own = typeof ctx.holder === "string" && ctx.holder ? ctx.holder : null;
  if (!own) return no("this session was not given the board");
  if (tool === "crosspad_flash") return a.dry_run === true ? ok() : no("crosspad_flash is allowed only with dry_run: true (the preflight)");
  // A verify_change run builds, flashes and resets the board; only its plan and the recipe list are allowed.
  if (tool === "crosspad_workflow") return str(a.recipe) === "list" || a.dry_run === true ? ok() : no("crosspad_workflow is allowed only with recipe=list or dry_run: true (a real recipe flashes or writes)");
  if (tool === "crosspad_bench_claim" || tool === "crosspad_bench_release") {
    if (a.force === true) return no("force takes a lease held by someone else; refused");
    // A claim with another holder's name would renew that lease; a release of it would end it.
    if (tool === "crosspad_bench_claim" && a.holder !== own) return no(`claim with holder exactly "${own}" (this session's name on the bench)`);
    if (tool === "crosspad_bench_release" && a.holder !== undefined && a.holder !== own) return no(`a release may only name the holder "${own}" or none`);
    return ok();
  }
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
