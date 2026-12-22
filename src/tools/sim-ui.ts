// The board's UI verbs answered by the PC simulator, in the daemon's shapes, so
// that crosspad_ui and crosspad_snapshot have one implementation for both.
import { HilError } from "../hil/daemon.js";
import { sendRemoteCommand, isSimulatorRunning } from "../utils/remote-client.js";
import { lcdGeometryOf } from "./screenshot.js";

export interface SimGroupEntry {
  ref: string;
  index: number;
  label: string;
  /** Hidden or disabled: the encoder passes it over. */
  skipped?: boolean;
}

/** How long an input takes to reach the screen: LVGL polls every ~30 ms, one detent a poll. */
const SETTLE_MS = 150;

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function send(command: Record<string, unknown>, port?: number): Promise<Record<string, unknown>> {
  const r = await sendRemoteCommand(command, { port });
  if (!r.ok) throw new HilError("SIM_ERROR", `${String(command.cmd)}: ${String(r.error ?? "refused")}`, "an older simulator lacks newer verbs: rebuild crosspad-pc");
  return r;
}

async function encGroup(port?: number): Promise<{ group: SimGroupEntry[]; focus: number; editing: boolean }> {
  const r = await send({ cmd: "enc_group" }, port);
  if (!Array.isArray(r.items)) throw new HilError("SIM_ERROR", "enc_group: no items in the reply", "rebuild crosspad-pc");
  const items = r.items as Array<{ i: number; label: string; skipped?: boolean }>;
  return {
    group: items.map((it) => ({ ref: `e${it.i}`, index: it.i, label: it.label, ...(it.skipped ? { skipped: true } : {}) })),
    focus: Number(r.focus ?? -1),
    editing: r.editing === true,
  };
}

interface Node { x: number; y: number; w: number; h: number }

/**
 * The simulator's ui_tree is in display pixels and, in the device window, holds
 * the body around the panel too; the board's is the panel alone. Its `lcd` says
 * which one this is.
 */
async function uiTree(port?: number): Promise<{ running: string; lcd?: { w: number; h: number }; nodes: unknown[] }> {
  const r = await send({ cmd: "ui_tree" }, port);
  const lcd = r.lcd as { w: number; h: number } | undefined;
  let nodes = ((r.nodes ?? []) as Node[]).map((n, i) => ({ i, ...n }));
  const g = lcdGeometryOf(await send({ cmd: "screenshot" }, port));
  if (!g || !lcd) return { running: String(r.running ?? "-"), lcd, nodes };
  const panel = { x: g.x / g.scale, y: g.y / g.scale, w: Math.round(g.width / g.scale), h: Math.round(g.height / g.scale) };
  if (lcd.w !== panel.w || lcd.h !== panel.h) {
    nodes = nodes
      .map((n) => ({ ...n, x: n.x - panel.x, y: n.y - panel.y }))
      .filter((n) => n.x < panel.w && n.y < panel.h && n.x + n.w > 0 && n.y + n.h > 0 && !(n.w > panel.w && n.h > panel.h));
  }
  return { running: String(r.running ?? "-"), lcd: { w: panel.w, h: panel.h }, nodes };
}

async function foreground(port?: number): Promise<string> {
  return String((await send({ cmd: "ui_tree" }, port)).running ?? "-");
}

/** One daemon verb (`cdc.verb`), done on the simulator. */
export async function simVerb(name: string, args: Record<string, unknown>, port?: number): Promise<unknown> {
  if (!(await isSimulatorRunning(port))) {
    throw new HilError("SIM_NOT_RUNNING", "Simulator is not running.", "crosspad_run first, and pass its port");
  }
  switch (name) {
    case "enc_group":
      return encGroup(port);
    case "enc_focus": {
      const g = await encGroup(port);
      return { index: g.focus, label: g.group[g.focus]?.label ?? "", editing: g.editing };
    }
    case "ui_tree":
      return uiTree(port);
    case "enc_rotate": {
      const delta = Number(args.delta);
      // The control port's delta is a mouse wheel's: up is counter-clockwise.
      await send({ cmd: "encoder_rotate", delta: -delta }, port);
      await delay(SETTLE_MS + 30 * Math.abs(delta));
      return { delta };
    }
    case "enc_press": {
      await send({ cmd: "encoder_press" }, port);
      await delay(Number(args.ms));
      await send({ cmd: "encoder_release" }, port);
      await delay(SETTLE_MS);
      return { ms: args.ms };
    }
    case "app_self_close": {
      const r = await send({ cmd: "power_click" }, port);
      await delay(SETTLE_MS);
      return r;
    }
    case "app_start": {
      await send({ cmd: "app_start", name: args.name }, port);
      const want = String(args.name).toLowerCase();
      const deadline = Date.now() + Number(args.wait_s ?? 3) * 1000;
      let running = await foreground(port);
      while (running.toLowerCase() !== want && Date.now() < deadline) {
        await delay(SETTLE_MS);
        running = await foreground(port);
      }
      return { running, confirmed: running.toLowerCase() === want };
    }
    case "app_stop": {
      // The control port has no "stop": the power button goes back until no app is in front.
      let running = await foreground(port);
      for (let i = 0; running !== "-" && i < 8; i++) {
        await send({ cmd: "power_click" }, port);
        await delay(2 * SETTLE_MS);
        running = await foreground(port);
      }
      return { running };
    }
    default:
      throw new HilError("BAD_ARGS", `no simulator form of ${name}`);
  }
}

/** The snapshot's `ui` section, or null for a simulator without enc_group. */
export async function simUiSection(port?: number): Promise<Record<string, unknown> | null> {
  try {
    const g = await encGroup(port);
    const bar = await send({ cmd: "top_bar" }, port);
    const app = await foreground(port).catch(() => "-");
    const focused = g.group.find((e) => e.index === g.focus);
    return {
      focus: { ref: focused?.ref ?? null, index: g.focus, label: focused?.label ?? "" },
      group: g.group,
      editing: g.editing,
      drawer: bar.drawer_open === true,
      app: app === "-" ? null : app,
    };
  } catch {
    return null;
  }
}
