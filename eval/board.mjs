// eval/board.mjs — the runner's own side of --live-board: reading the board's
// state through the crosspad-hil CLI before and after the sessions, the bench
// lease, and cleaning up a lease a session left held. `run` is injected so the
// logic is tested without a board.
import { spawnSync } from "node:child_process";

export const EVAL_HOLDER = "crosspad-mcp-eval";

/** The real thing: crosspad-hil with --json, parsed; throws on a non-zero exit. */
export function makeHil(cli) {
  return (args) => {
    const r = spawnSync(cli, ["--json", ...args], { encoding: "utf8", env: { ...process.env, CROSSPAD_BENCH_HOLDER: EVAL_HOLDER }, timeout: 60_000 });
    if (r.error) throw new Error(`${cli}: ${r.error.message}`);
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* text */ }
    if (r.status !== 0 && !(args[0] === "bench" && args[1] === "claim" && parsed)) throw new Error(`crosspad-hil ${args.join(" ")} exited ${r.status}: ${(r.stderr || r.stdout || "").trim().slice(0, 300)}`);
    return parsed ?? { text: r.stdout };
  };
}

const slotsOf = (r) => (r.lines ?? []).filter((l) => /^FWSLOT: slot=/.test(l));
const runningSlot = (lines) => lines.map((l) => /slot=(\w+) running=1/.exec(l)?.[1]).find(Boolean) ?? null;

/** What a session could change and what must not change: read through the CLI. */
export function readBoardState(hil) {
  const sha = hil(["cdc", "APP_SHA"]).line ?? null;
  const slots = slotsOf(hil(["cdc", "FW_SLOTS"]));
  const kit = hil(["cdc", "KIT_STATUS"]).line ?? null;
  const route = hil(["audio", "route"]);
  const usb = hil(["usb-mode", "get"]).usb_mode ?? null;
  return { app_sha: sha, fw_slots: slots, running_slot: runningSlot(slots), kit, route: JSON.stringify(route), usb_mode: usb };
}

/** Differences that matter: firmware (sha, slot) is fatal, kit/route/profile are reported.
 *  `otherSlotMayDiffer`: only the running slot's line is compared (a flash writes the other one). */
export function diffBoardState(before, after, { otherSlotMayDiffer = false } = {}) {
  const fatal = [];
  const soft = [];
  if (before.app_sha !== after.app_sha) fatal.push(`APP_SHA ${before.app_sha} -> ${after.app_sha}`);
  if (before.running_slot !== after.running_slot) fatal.push(`running slot ${before.running_slot} -> ${after.running_slot}`);
  const slotsOf = (st) => (otherSlotMayDiffer ? st.fw_slots.filter((l) => /running=1/.test(l)) : st.fw_slots);
  if (JSON.stringify(slotsOf(before)) !== JSON.stringify(slotsOf(after))) fatal.push(`FW_SLOTS changed: ${JSON.stringify(before.fw_slots)} -> ${JSON.stringify(after.fw_slots)}`);
  if (before.usb_mode !== after.usb_mode) fatal.push(`USB profile ${before.usb_mode} -> ${after.usb_mode}`);
  for (const k of ["kit", "route"]) if (before[k] !== after[k]) soft.push(`${k}: ${before[k]} -> ${after[k]}`);
  return { fatal, soft };
}

const leaseOf = (status) => status.devices?.[0]?.lease ?? null;

/** Pre-flight checks over already-read data; returns the reasons to abort. */
export function preflightProblems(status, devices) {
  const problems = [];
  const list = devices.devices ?? [];
  if (list.length !== 1) problems.push(`${list.length} boards connected, need exactly one`);
  else if (list[0].usb_mode !== "default") problems.push(`the board is in USB mode ${list[0].usb_mode}, need default (CDC)`);
  const lease = leaseOf(status);
  if (lease) problems.push(`the bench is held by ${lease.holder} (${lease.purpose ?? "no purpose given"})`);
  return problems;
}

/** The lease holder now on the bench, or null. */
export const currentHolder = (hil) => leaseOf(hil(["bench", "status"]))?.holder ?? null;

/** A session left the bench held by someone who was not there before: release it. */
export function releaseLeftLease(hil, holderBefore) {
  const holder = currentHolder(hil);
  if (!holder || holder === holderBefore) return null;
  hil(["--holder", holder, "--bench-force", "bench", "release", "unchanged (eval cleanup)"]);
  return holder;
}

export function claim(hil, purpose) {
  const r = hil(["bench", "claim", purpose]);
  if (r.granted !== true) throw new Error(`could not claim the bench: ${JSON.stringify(r).slice(0, 200)}`);
}
export const release = (hil, left) => hil(["bench", "release", left]);

export const PORT_BUSY_RETRY_MS = 10_000;
export const PORT_BUSY_WAIT_MS = 5 * 60_000;

const isPortBusy = (e) => /PORT_BUSY/.test(e instanceof Error ? e.message : String(e));
const blockingSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Run `fn` (a board read); a PORT_BUSY failure -- a session that ended mid-scenario can leave the
 *  port held by crosspad-hil -- is retried every `retryMs` up to `maxWaitMs`, the time slept being
 *  counted, not the clock. Any other failure is not retried. `portLeftBusy` is true when the port
 *  was busy at least once (whether or not it cleared), `error` is the last failure when `ok` is false. */
export function withPortWait(fn, { retryMs = PORT_BUSY_RETRY_MS, maxWaitMs = PORT_BUSY_WAIT_MS, sleep = blockingSleep } = {}) {
  let waitedMs = 0;
  let portLeftBusy = false;
  for (;;) {
    try {
      return { ok: true, value: fn(), waitedMs, portLeftBusy };
    } catch (error) {
      if (!isPortBusy(error)) return { ok: false, error, waitedMs, portLeftBusy };
      portLeftBusy = true;
      if (waitedMs >= maxWaitMs) return { ok: false, error, waitedMs, portLeftBusy };
      const step = Math.min(retryMs, maxWaitMs - waitedMs);
      sleep(step);
      waitedMs += step;
    }
  }
}

/** readBoardState that waits for a busy port: { state, ok, error, waitedMs, portLeftBusy }. */
export function readBoardStateWaiting(hil, opts) {
  const r = withPortWait(() => readBoardState(hil), opts);
  return { state: r.ok ? r.value : null, ok: r.ok, error: r.error, waitedMs: r.waitedMs, portLeftBusy: r.portLeftBusy };
}

/** Does the board still answer on CDC? A busy port is waited for first. The detailed form says
 *  whether the port was left busy (`portLeftBusy`, the runner records it as a stumble `port_left_busy`). */
export function boardAnswersDetailed(hil, opts) {
  const r = withPortWait(() => hil(["cdc", "APP_SHA"]), opts);
  return { answers: r.ok && typeof r.value.line === "string", portLeftBusy: r.portLeftBusy, waitedMs: r.waitedMs };
}
export const boardAnswers = (hil, opts) => boardAnswersDetailed(hil, opts).answers;

/** The `crosspad-hil audio route ...` calls that put mic_src and the ADC inputs back as they were found
 *  (`bench.py ready` leaves the MICS preset): [] when they already are, or when either route is unreadable. */
export function routeRestoreCalls(beforeJson, nowJson) {
  let before;
  let now;
  try { before = JSON.parse(beforeJson); now = JSON.parse(nowJson); } catch { return []; }
  const calls = [];
  if (Number.isInteger(before.mic_src) && before.mic_src !== now.mic_src) calls.push(["audio", "route", "mic_src", String(before.mic_src)]);
  (before.adc ?? []).forEach((v, i) => { if (Number.isInteger(v) && v !== (now.adc ?? [])[i]) calls.push(["audio", "route", "adc_input", String(i), String(v)]); });
  return calls;
}
