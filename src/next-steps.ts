// What to call after a result, written from the fields the result really has.
// A rule answers only for a state it can see; a wrong hint is worse than none,
// so a result that already carries its own `hint` for the same step gets none.
// Hints are suggestions in the imperative: a short reason, a colon, the call.
export type NextFn = (args: Record<string, unknown>, out: Record<string, unknown>) => string[];

const MAX_STEPS = 2;
const MAX_LEN = 160;

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function devicesNext(_args: Record<string, unknown>, out: Record<string, unknown>): string[] {
  if (out.success !== true || !Array.isArray(out.devices)) return [];
  const rows = out.devices.map(rec).filter((d): d is Record<string, unknown> => d !== undefined);
  if (rows.length === 0) return ["No board found over USB: crosspad_doctor"];
  const audio = rows.find((d) => d.usb_mode === "audio" && typeof d.id === "string");
  if (!audio) return [];
  const device = rows.length > 1 ? ` device=${String(audio.id)}` : "";
  return [`The board is in the audio USB profile (no CDC serial port): crosspad_usb_mode action=set mode=default${device} (the CDC profile)`];
}

function buildNext(args: Record<string, unknown>, out: Record<string, unknown>): string[] {
  if (out.success !== true) return [];
  switch (args.platform) {
    case "idf": return ["Firmware built: crosspad_workflow recipe=verify_change (flash, trial-boot check and smoke in one call)", "Or flash only: crosspad_flash target=esp transport=ota"];
    case "pc": return ["Simulator built: crosspad_run platform=pc (crosspad_kill platform=pc first if one is already running)"];
    case "stm": return ["STM32 firmware built: crosspad_flash target=stm method=swd"];
    default: return [];
  }
}

function flashNext(_args: Record<string, unknown>, out: Record<string, unknown>): string[] {
  if (out.success !== true || out.outcome !== undefined) return [];
  const status = rec(out.status);
  if (!status) return []; // a bare task handle already carries its own hint
  if (status.status === "working" && typeof out.task === "string") {
    return [`The flash is still running: crosspad_task action=wait task=${out.task}`];
  }
  if (status.status === "completed" && out.target === "esp") {
    return ["Trial boot (~10 s): a reset now rolls the image back. Once FW_SLOTS says confirmed: crosspad_hil_run scenario=smoke", "Next time one call does build, flash, confirm and smoke: crosspad_workflow recipe=verify_change"];
  }
  return [];
}

function workflowNext(_args: Record<string, unknown>, out: Record<string, unknown>): string[] {
  if (out.success !== true || out.outcome !== undefined) return [];
  const status = rec(out.status);
  if (status?.status === "working" && typeof out.task === "string") return [`The recipe is still running: crosspad_task action=wait task=${out.task}`];
  return [];
}

function traceNext(args: Record<string, unknown>, out: Record<string, unknown>): string[] {
  if (out.success !== true || args.action !== "start" || out.device_state !== "running") return [];
  return ["The trace is sampling: crosspad_trace action=read"];
}

export const NEXT_STEPS: Record<string, NextFn> = {
  crosspad_devices: devicesNext,
  crosspad_build: buildNext,
  crosspad_flash: flashNext,
  crosspad_workflow: workflowNext,
  crosspad_trace: traceNext,
};

/** At most two hints of at most 160 characters, naming only tools `available` says are listed; none when the tool has no rule or its rule throws. */
export function nextFor(
  tool: string,
  args: Record<string, unknown>,
  out: Record<string, unknown>,
  available: (tool: string) => boolean = () => true,
): string[] {
  const rule = NEXT_STEPS[tool];
  if (!rule) return [];
  try {
    const steps = rule(args ?? {}, out ?? {});
    if (!Array.isArray(steps)) return [];
    return steps.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= MAX_LEN)
      // A hint naming a tool this server instance does not list (--toolsets, --read-only) is a dead end.
      .filter((s) => (s.match(/\bcrosspad_[a-z_]+/g) ?? []).every(available))
      .slice(0, MAX_STEPS);
  } catch {
    return [];
  }
}
