// src/tools/flash.ts — crosspad_flash: the one danger-tier tool.
//
// Shape: preflight (always returned, even on refusal) → confirmation → a job.
// The preflight exists because every way this call goes wrong is knowable
// before a single byte is written: the wrong port role, a firmware built for
// the other board revision, a binary older than the sources, a device sitting
// in USB-audio mode. Refusing with the reason beats a bricked-looking board.
import fs from "fs";
import { createHash } from "crypto";
import path from "path";
import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import { HilError } from "../hil/daemon.js";
import { BootResultSchema, type BootResult, type Device } from "../hil/schemas.js";
import { listHilDevices, pickDevice, roleOfPort, type DaemonRequester } from "../hil/select.js";
import type { HandleRegistry } from "../handles.js";
import { pumpDaemonTask, type ProgressFn } from "../tasks.js";
import type { ToolContext } from "../tool-context.js";
import { decide } from "../policy/policy.js";
import { annotationsFor, tierOf } from "../policy/tiers.js";
import { CONFIRMATION_OUTPUT, requireConfirmation, confirmationWith, confirmationUnresolved, fileName, headline, withHeadline, clip, clipMiddle, HEADLINE_MAX } from "../policy/confirm.js";
import { jsonResponse, toolError, type ToolResult, ErrorSchema } from "../tool-result.js";
import { assertAllowedPath } from "../utils/paths.js";
import { CROSSPAD_IDF_ROOT, CROSSPAD_STM_ROOT, stmArtifact, type StmPreset } from "../config.js";
import { resolveBoard } from "../utils/board.js";
import { resolveConfigValue } from "../utils/userConfig.js";
import { crosspadIdfFlash } from "./idf-flash.js";
import { crosspadStmFlash } from "./stm-flash.js";
import { benchGate } from "./bench.js";
import type { OnLine } from "../utils/exec.js";

export const TOOL_NAME = "crosspad_flash";

/** Directories under the IDF project whose mtimes decide whether a build is stale. */
export const SOURCE_SUBDIRS = ["main", "components"];
/** Skipped while walking sources: build outputs and VCS metadata are not sources. */
const SKIP_DIRS = new Set([".git", "managed_components", ".crosspad", "node_modules", "__pycache__"]);
/** Safety valve for the source walk — platform-idf is ~2 000 units, not 200 000 files. */
const MAX_SOURCE_FILES = 40_000;

export interface FlashBlocker { code: string; message: string }

export interface FlashPreflight {
  target: "esp" | "stm";
  transport: string;
  device: string | null;
  usb_mode: string | null;
  port: string | null;
  port_role: "cdc" | "console" | "bootloader" | null;
  bootloader_pid: boolean;
  build_dir: string | null;
  firmware_path: string;
  firmware_exists: boolean;
  firmware_mtime_ms: number | null;
  firmware_version: string | null;
  newest_source_path: string | null;
  newest_source_mtime_ms: number | null;
  stale: boolean;
  build_board_rev: string | null;
  device_board_rev: string | null;
  board_rev_match: boolean | null;
  blockers: FlashBlocker[];
  warnings: string[];
  /** How many blockers `force` overrode (each is also listed in `warnings`). */
  forced: number;
  notes: string[];
  ok: boolean;
}

export interface FlashProbe {
  exists(p: string): Promise<boolean>;
  mtimeMs(p: string): Promise<number | null>;
  /** esp_app_desc_t.version: 32 bytes at file offset 48, NUL-terminated (ota_flash.py). */
  binVersion(p: string): Promise<string | null>;
  /** CrossPad_STM32 fw_desc_t at bin offset 0x100: "CPFW", major, minor, proto, pcb. */
  stmDescriptor(p: string): Promise<{ version: string; proto: number; pcb: number } | null>;
  newestSource(root: string, subdirs: string[]): Promise<{ path: string; mtimeMs: number } | null>;
  buildBoardRev(idfRoot: string, buildDir: string): Promise<string | null>;
  /** The build dir the board resolver (tools/crosspad_board.py) picks for `device` (a crosspad-hil id), or for the connected/remembered board without one; null when no revision is known. */
  defaultBuildDir(idfRoot: string, device: string | null): Promise<string | null>;
}

export function realFlashProbe(): FlashProbe {
  return {
    async exists(p) {
      try { await fs.promises.access(p); return true; } catch { return false; }
    },
    async mtimeMs(p) {
      try { return (await fs.promises.stat(p)).mtimeMs; } catch { return null; }
    },
    async binVersion(p) {
      let fh: Awaited<ReturnType<typeof fs.promises.open>> | null = null;
      try {
        fh = await fs.promises.open(p, "r");
        const buf = Buffer.alloc(32);
        const { bytesRead } = await fh.read(buf, 0, 32, 48);
        if (bytesRead < 1) return null;
        const nul = buf.indexOf(0);
        const s = buf.subarray(0, nul === -1 ? bytesRead : nul).toString("latin1").trim();
        return s.length > 0 && /^[\x20-\x7e]+$/.test(s) ? s : null;
      } catch {
        return null;
      } finally {
        if (fh) await fh.close().catch(() => {});
      }
    },
    async stmDescriptor(p) {
      let fh: Awaited<ReturnType<typeof fs.promises.open>> | null = null;
      try {
        fh = await fs.promises.open(p, "r");
        const buf = Buffer.alloc(9);
        const { bytesRead } = await fh.read(buf, 0, 9, 0x100);
        if (bytesRead < 9 || buf.subarray(0, 4).toString("latin1") !== "CPFW") return null;
        return { version: `${buf[4]}.${buf[5]}`, proto: buf.readUInt16LE(6), pcb: buf[8] };
      } catch {
        return null;
      } finally {
        if (fh) await fh.close().catch(() => {});
      }
    },
    async newestSource(root, subdirs) {
      let best: { path: string; mtimeMs: number } | null = null;
      let seen = 0;
      const walk = async (dir: string): Promise<void> => {
        if (seen >= MAX_SOURCE_FILES) return;
        let entries: fs.Dirent[];
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (seen >= MAX_SOURCE_FILES) return;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (SKIP_DIRS.has(e.name) || e.name.startsWith("build")) continue;
            await walk(full);
            continue;
          }
          if (!e.isFile()) continue;
          seen++;
          let m: number;
          try { m = (await fs.promises.stat(full)).mtimeMs; } catch { continue; }
          if (!best || m > best.mtimeMs) best = { path: full, mtimeMs: m };
        }
      };
      for (const sub of subdirs) await walk(path.join(root, sub));
      return best;
    },
    async buildBoardRev(idfRoot, buildDir) {
      try {
        const j = JSON.parse(await fs.promises.readFile(path.join(buildDir, "config", "sdkconfig.json"), "utf-8")) as Record<string, unknown>;
        const s = j.BSP_BOARD_REV_STR;
        if (typeof s === "string" && s.length > 0) return s;
      } catch { /* fall through to the sdkconfig text files */ }
      const base = path.basename(buildDir);
      const suffixes = base === "build_v1" ? [".v1", "", ".v2"] : base === "build_v2" ? [".v2", "", ".v1"] : ["", ".v2", ".v1"];
      for (const suffix of suffixes) {
        try {
          const text = await fs.promises.readFile(path.join(idfRoot, `sdkconfig${suffix}`), "utf-8");
          const m = text.match(/^CONFIG_BSP_BOARD_REV_STR="([^"]+)"/m);
          if (m) return m[1];
        } catch { /* try the next candidate */ }
      }
      return null;
    },
    async defaultBuildDir(idfRoot, device) {
      try {
        const d = await resolveBoard(undefined, device ?? undefined);
        return d.build_dir ? path.join(idfRoot, d.build_dir) : null;
      } catch {
        return null;
      }
    },
  };
}

/** "v2" / "V2" / "2.0" / "rev2" → "v2"; anything this project does not build → null. */
export function normalizeRev(s: string | null | undefined): "v1" | "v2" | null {
  if (typeof s !== "string") return null;
  const m = s.trim().toLowerCase().match(/(\d+)/);
  if (!m) return null;
  const major = Number(m[1]);
  if (major === 1) return "v1";
  if (major === 2) return "v2";
  return null;
}

function emptyPreflight(target: "esp" | "stm", transport: string, firmwarePath: string): FlashPreflight {
  return {
    target, transport,
    device: null, usb_mode: null, port: null, port_role: null, bootloader_pid: false,
    build_dir: null,
    firmware_path: firmwarePath, firmware_exists: false, firmware_mtime_ms: null, firmware_version: null,
    newest_source_path: null, newest_source_mtime_ms: null, stale: false,
    build_board_rev: null, device_board_rev: null, board_rev_match: null,
    blockers: [], warnings: [], forced: 0, notes: [], ok: true,
  };
}

export async function espPreflight(
  probe: FlashProbe,
  device: Device | null,
  args: { transport: "uart" | "ota"; port?: string; firmware_path?: string; build_dir?: string },
  deviceError?: HilError,
): Promise<FlashPreflight> {
  const buildDir = args.build_dir ?? (await probe.defaultBuildDir(CROSSPAD_IDF_ROOT, device?.id ?? null));
  const firmware = args.firmware_path ?? (buildDir ? path.join(buildDir, "CrossPad.bin") : "");
  const pf = emptyPreflight("esp", args.transport, firmware);
  pf.build_dir = buildDir;
  if (buildDir === null) {
    pf.blockers.push({
      code: "NO_BOARD",
      message: `No board revision known${device ? ` for ${device.id}` : ""}, so there is no build dir to take the image from. ` +
        `Pass build_dir or board: build_dir=${path.join(CROSSPAD_IDF_ROOT, "build_v1")} or build_v2, ` +
        "or choose the board with tools/crosspad_board.py --set v1|v2 when none is connected. force does not guess one.",
    });
  }

  // ── the build ─────────────────────────────────────────────────────────
  if (buildDir !== null && !(await probe.exists(buildDir))) {
    pf.blockers.push({
      code: "NO_BUILD_DIR",
      message: `No build directory at ${buildDir}. Run crosspad_build platform=idf first (or pass build_dir for a per-revision dir such as build_v1/build_v2).`,
    });
  }
  pf.firmware_exists = firmware !== "" && (await probe.exists(firmware));
  if (!pf.firmware_exists) {
    if (firmware !== "") {
      pf.blockers.push({ code: "NO_FIRMWARE", message: `Firmware not found at ${firmware}. Run crosspad_build platform=idf first.` });
    }
  } else {
    pf.firmware_mtime_ms = await probe.mtimeMs(firmware);
    pf.firmware_version = await probe.binVersion(firmware);
  }
  const newest = await probe.newestSource(CROSSPAD_IDF_ROOT, SOURCE_SUBDIRS);
  if (newest) {
    pf.newest_source_path = newest.path;
    pf.newest_source_mtime_ms = newest.mtimeMs;
    if (pf.firmware_mtime_ms !== null && newest.mtimeMs > pf.firmware_mtime_ms) {
      pf.stale = true;
      pf.warnings.push(`The firmware is older than ${newest.path} — you are about to flash a build from before that edit. Run crosspad_build platform=idf if that is not intended.`);
    }
  }

  // ── the device ────────────────────────────────────────────────────────
  if (!device) {
    pf.blockers.push({
      code: "NO_DEVICE",
      message: deviceError
        ? `${deviceError.message}${deviceError.hint ? ` (${deviceError.hint})` : ""}`
        : "No CrossPad resolved for this flash.",
    });
  } else {
    pf.device = device.id;
    pf.usb_mode = device.usb_mode;
    pf.device_board_rev = device.board_rev ?? null;
    pf.bootloader_pid = !!device.ports.bootloader;
    const requested = args.port;
    if (requested !== undefined) {
      const role = roleOfPort(device, requested);
      pf.port = requested;
      pf.port_role = role;
      if (role === "console") {
        const target = device.ports.bootloader?.path ?? device.ports.cdc?.path;
        pf.blockers.push({
          code: "PORT_ROLE",
          message: `${requested} is this device's STM32 bridge console port (role: console) — it carries the ESP log, not the flash. ` +
            (target
              ? `Pass port=${target} (role: ${device.ports.bootloader ? "bootloader" : "cdc"}) or omit port to let the daemon choose.`
              : "This device currently exposes no ESP-side port to flash; put it in download mode first."),
        });
      } else if (role === null) {
        const known = [device.ports.cdc?.path, device.ports.console?.path, device.ports.bootloader?.path].filter(Boolean).join(", ");
        pf.warnings.push(`${requested} is not one of ${device.id}'s ports (${known || "none"}); flashing it addresses something else.`);
      }
    } else {
      pf.port = device.ports.bootloader?.path ?? device.ports.cdc?.path ?? null;
      pf.port_role = device.ports.bootloader ? "bootloader" : device.ports.cdc ? "cdc" : null;
    }
    if (args.transport === "ota" && device.usb_mode === "audio") {
      pf.notes.push("The device is in USB-audio mode, which has no CDC; ota.flash switches it back to the default profile first.");
    }
    if (args.transport === "uart" && !device.ports.bootloader && device.usb_mode !== "bootloader") {
      pf.warnings.push("No bootloader-PID port is present — the device is not in download mode. idf.py will try the esptool DTR/RTS auto-reset (which the STM32 bridge emulates); if that fails, use transport='ota' or hold the boot button.");
    }
  }

  // ── the revision ──────────────────────────────────────────────────────
  const buildRevRaw = buildDir === null ? null : await probe.buildBoardRev(CROSSPAD_IDF_ROOT, buildDir);
  pf.build_board_rev = buildRevRaw;
  const buildRev = normalizeRev(buildRevRaw);
  const devRev = normalizeRev(pf.device_board_rev);
  if (buildRev !== null && devRev !== null) {
    pf.board_rev_match = buildRev === devRev;
    if (!pf.board_rev_match) {
      pf.blockers.push({
        code: "BOARD_REV_MISMATCH",
        message: `The build in ${buildDir} is for board revision ${buildRev}, the device reports ${devRev}. ` +
          "The revisions differ in pinout: flashing the wrong one leaves a board with no display and no console. " +
          `Build with the matching sdkconfig (idf.py -B build_${devRev} -DSDKCONFIG=sdkconfig.${devRev} build), or pass force=true if you know better.`,
      });
    }
  } else {
    pf.board_rev_match = null;
    pf.warnings.push(`Board revision could not be compared (build: ${buildRevRaw ?? "unknown"}, device: ${pf.device_board_rev ?? "unknown"}) — the revision guard is not protecting this flash.`);
  }

  pf.ok = pf.blockers.length === 0;
  return pf;
}

export async function stmPreflight(
  probe: FlashProbe,
  args: { method: "swd" | "dfu"; build_type?: string; firmware_path?: string },
): Promise<FlashPreflight> {
  const preset: StmPreset = args.build_type === "Release" ? "Release" : "Debug";
  const firmware = args.firmware_path ?? stmArtifact(preset, "bin");
  const pf = emptyPreflight("stm", args.method, firmware);
  pf.firmware_exists = await probe.exists(firmware);
  if (!pf.firmware_exists) {
    pf.blockers.push({ code: "NO_FIRMWARE", message: `STM firmware not found at ${firmware}. Run crosspad_build platform=stm first.` });
  } else {
    pf.firmware_mtime_ms = await probe.mtimeMs(firmware);
    const desc = await probe.stmDescriptor(firmware);
    if (desc) {
      pf.firmware_version = desc.version;
      pf.build_board_rev = `r${desc.pcb}`;
      pf.notes.push(
        `Image descriptor: firmware ${desc.version}, register-map protocol 0x${desc.proto.toString(16).padStart(4, "0")}, built for r${desc.pcb}. ` +
        `The STM only offers itself for an in-field update when its bundled major.minor is newer than what is running, so a fix that leaves the version alone reaches no board.`,
      );
    } else {
      pf.warnings.push(`No CPFW descriptor at offset 0x100 in ${firmware} — this may not be a CrossPad STM image.`);
    }
  }
  const newest = await probe.newestSource(CROSSPAD_STM_ROOT, ["Core", "Drivers"]);
  if (newest) {
    pf.newest_source_path = newest.path;
    pf.newest_source_mtime_ms = newest.mtimeMs;
    if (pf.firmware_mtime_ms !== null && newest.mtimeMs > pf.firmware_mtime_ms) {
      pf.stale = true;
      pf.warnings.push(`The STM binary is older than ${newest.path}.`);
    }
  }
  pf.notes.push(
    args.method === "swd"
      ? "SWD flashing addresses the ST-Link probe, not a serial port — the ESP-side checks (USB mode, port role) do not apply; the board revision here is the image's own, from its descriptor."
      : "DFU flashing addresses the STM32 system bootloader (hold pad 1 at boot) via STM32_Programmer_CLI — the ESP-side checks do not apply.",
  );
  pf.ok = pf.blockers.length === 0;
  return pf;
}

/** Blockers force cannot clear: the console port is never a flash target, and with no revision there is no image to pick. */
export const UNFORCEABLE_BLOCKERS: ReadonlySet<string> = new Set(["PORT_ROLE", "NO_BOARD"]);

/** force=true turns every blocker except UNFORCEABLE_BLOCKERS into a warning. */
export function applyForce(pf: FlashPreflight, force: boolean): FlashPreflight {
  if (!force) return pf;
  const kept = pf.blockers.filter((b) => UNFORCEABLE_BLOCKERS.has(b.code));
  const dropped = pf.blockers.filter((b) => !UNFORCEABLE_BLOCKERS.has(b.code));
  return {
    ...pf,
    blockers: kept,
    warnings: [...pf.warnings, ...dropped.map((b) => `forced past ${b.code}: ${b.message}`)],
    forced: pf.forced + dropped.length,
    ok: kept.length === 0,
  };
}

/** console.open → console.wait_boot → console.close, with the handle tracked while it lives. */
export async function waitBootOnConsole(
  daemon: DaemonRequester,
  device: string,
  handles: HandleRegistry,
  timeoutS: number,
  signal?: AbortSignal,
): Promise<BootResult> {
  const opened = await daemon.request<{ handle: string; port: string; log_path: string | null }>(
    "console.open", { device, reset: false }, signal ? { signal } : undefined,
  );
  handles.register(opened.handle, { kind: "console", device });
  try {
    return BootResultSchema.parse(
      await daemon.request("console.wait_boot", { handle: opened.handle, timeout_s: timeoutS },
        { ...(signal ? { signal } : {}), timeoutMs: timeoutS * 1000 + 15_000 }),
    );
  } finally {
    await daemon.request("console.close", { handle: opened.handle }).catch(() => {});
    handles.drop(opened.handle);
  }
}

// ═══════════════════════════════════════════════════════════════════════
// The tool
// ═══════════════════════════════════════════════════════════════════════

let activeProbe: FlashProbe = realFlashProbe();
/** The probe the preflight reads the filesystem through (the recipes share it). */
export function getFlashProbe(): FlashProbe { return activeProbe; }
/** @internal vitest only — swap the filesystem probe for an in-memory one. */
export function setFlashProbeForTest(p: FlashProbe): void { activeProbe = p; }

export const FlashInput = z.object({
  target: z.enum(["esp", "stm"]).default("esp")
    .describe("'esp' = ESP32-S3 application firmware (transport uart|ota); 'stm' = STM32G0 bridge firmware via STM32_Programmer_CLI (method swd|dfu)."),
  transport: z.enum(["uart", "ota"]).optional()
    .describe("ESP only. 'ota' streams the binary over USB CDC with the device running (no bootloader mode); 'uart' runs idf.py flash and needs download mode."),
  method: z.enum(["swd", "dfu"]).optional()
    .describe("STM only. 'swd' = ST-Link; 'dfu' = the STM32 system bootloader (hold pad 1 at boot)."),
  device: z.string().min(1).optional()
    .describe("ESP only. Device id (dev_xxxx) or one of its port paths; omit when exactly one CrossPad is connected."),
  port: z.string().min(1).optional()
    .describe("ESP only. Serial port to flash. Omit to let the daemon choose. The STM32 bridge console port is refused — it carries logs, not the flash."),
  build_dir: z.string().min(1).optional()
    .describe("ESP only. Build directory holding the binary and its sdkconfig (default: '<idf-root>/build_<rev>' of the board being flashed, from tools/crosspad_board.py; per-revision dirs are build_v1 / build_v2)."),
  firmware_path: z.string().min(1).optional()
    .describe("Custom binary. ESP default '<build_dir>/CrossPad.bin'; STM default '<stm-root>/build/<preset>/CrossPad_STM32_r20.bin'."),
  build_type: z.enum(["Debug", "Release", "RelWithDebInfo"]).optional()
    .describe("STM only. Picks the build/<preset> dir for the default binary. Default Debug."),
  delta_base: z.string().min(1).optional()
    .describe("ESP OTA only. Previously flashed binary to diff against — sends a delta instead of the whole image."),
  wait_boot: z.boolean().optional()
    .describe("ESP only. After flashing, open the console and wait for the boot markers; the job result carries a BootResult {complete, missing, fatal, errors, bootloops, seconds}. Default false."),
  boot_timeout_s: z.number().min(5).max(180).optional()
    .describe("wait_boot: how long to wait for a complete boot (default 45, the firmware's own boot budget)."),
  wait_seconds: z.number().min(0).max(900).optional()
    .describe("0 (default) returns the task handle immediately — poll it with crosspad_task. >0 waits that long and inlines the task status; a timeout is not an error, the job keeps running."),
  force: z.boolean().optional()
    .describe("Proceed despite preflight blockers (stale build, board-revision mismatch, missing device). The port-role and no-board refusals are never overridden."),
  dry_run: z.boolean().optional()
    .describe("Run the preflight and stop: no confirmation token is minted and nothing is written."),
  confirm_token: z.string().optional()
    .describe("Token from a previous confirmation_required result. Re-issue the identical call with it to proceed."),
});
export type FlashArgs = z.infer<typeof FlashInput>;

export const O_Flash = {
  ...CONFIRMATION_OUTPUT,
  success: z.boolean(),
  preflight: z.record(z.string(), z.unknown()).optional(),
  task: z.string().optional(),
  status: z.record(z.string(), z.unknown()).optional(),
  target: z.enum(["esp", "stm"]).optional(),
  transport: z.string().optional(),
  device: z.string().optional(),
  firmware_path: z.string().optional(),
  dry_run: z.boolean().optional(),
  hint: z.string().optional(),
  ts: z.number().optional(),
  outcome: z.string().optional(),
  confirmation: z.record(z.string(), z.unknown()).optional(),
  error: ErrorSchema.optional(),
  details: z.record(z.string(), z.unknown()).optional(),
};

/** The file's SHA-256 (hex), or null when it cannot be read. */
export function fileSha(p: string): string | null {
  try {
    return createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  } catch {
    return null;
  }
}

/** A count as the marker prints it: 1-9 as is, ten or more as `9+`. */
const count9 = (n: number): string => (n > 9 ? "9+" : String(n));

/**
 * The lead of the flash headline when the preflight found something the person
 * must weigh: how many blockers `force` overrode and how many warnings stand
 * (a stale build is one of them). Counts, capped at `9+`, so it stays short and
 * sits in the headline's fixed part, which is never clipped.
 */
export function flashRiskMarker(pf: FlashPreflight): string {
  const forced = pf.forced;
  const others = Math.max(pf.warnings.length - forced, pf.stale && pf.warnings.length === 0 ? 1 : 0);
  const parts: string[] = [];
  if (forced > 0) parts.push(`FORCED ${count9(forced)}`);
  if (others > 0) parts.push(`${count9(others)} warn`);
  return parts.length ? `⚠ ${parts.join(", ")} — ` : "";
}

/** `prefix` + `text`, the whole line within HEADLINE_MAX: the text gives way, the prefix (with its count) never. */
function clipTo(prefix: string, text: string): string {
  return prefix + clip(text, Math.max(8, HEADLINE_MAX - prefix.length));
}

/**
 * What the confirmation says about a flash: a headline (marker, object, target),
 * then the preflight's warnings, then the rest. Pure: the image's SHA-256 and
 * the ST-Link serial are passed in.
 */
export function summarizeFlash(args: FlashArgs, pf: FlashPreflight, sha: string | null, probe: string): string {
  const shaShort = sha ? ` (sha256 ${sha.slice(0, 12)})` : "";
  const name = fileName(pf.firmware_path);
  const lead = flashRiskMarker(pf) + "Flash ";
  // One fact a line: a client that cuts a long line at the terminal width hides what is past it.
  const facts = (...rest: Array<string | null>): string[] => rest.filter((l): l is string => l !== null);
  const rest = () => facts(`File: ${pf.firmware_path}`, `SHA-256: ${sha ?? "unreadable"}`);
  const warnings = pf.warnings.map((w) => `Warning: ${w}`);
  // Claude Code folds a form after its third line, so line 3 carries the warnings: the count and the first
  // text (the first forced blocker when one was forced), clipped to 100 characters, the count never. The
  // full list follows further down, so that first warning appears twice on purpose.
  const first = pf.forced > 0 ? (pf.warnings.find((w) => w.startsWith("forced past")) ?? pf.warnings[0]) : pf.warnings[0];
  const count = Math.max(pf.warnings.length, pf.stale ? 1 : 0);
  const warnLine = count === 0 ? "Warnings: none"
    : pf.forced > 0 ? clipTo(`FORCED (${pf.forced}): `, first ?? "")
    : clipTo(`Warnings (${count}): `, first ?? "this binary is older than the newest source file");
  if (args.target === "stm") {
    const head = args.method === "swd"
      ? headline(lead, name, shaShort + ` to the STM32 over SWD (${probe ? "probe " + clipMiddle(probe, 10) : "first probe found"})?`)
      : headline(lead, name, shaShort + " to the STM32 over DFU?");
    return withHeadline(head, [
      warnLine,
      ...rest(),
      ...(args.method === "swd" ? [`Probe: ${probe || "(first probe found)"}`] : []),
      `Transport: ${String(args.method).toUpperCase()}`,
      ...warnings,
      "The USB console, CDC and MIDI vanish until it completes.",
    ].join("\n"));
  }
  const stale = pf.stale ? "⚠ this binary is older than the newest source file" : null;
  const target = clip(pf.device ?? "the only CrossPad", 24);
  return withHeadline(
    headline(lead, name, shaShort + ` to ${target} over ${String(args.transport).toUpperCase()}?`),
    [
      ...facts(pf.firmware_version ? `Version: ${pf.firmware_version}` : null),
      warnLine,
      ...rest(),
      `Device: ${pf.device ?? "the only CrossPad"}${pf.port ? ` (${pf.port}, role ${pf.port_role})` : ""}`,
      `Transport: ${String(args.transport).toUpperCase()}`,
      ...facts(pf.build_board_rev ? `Board revision: ${pf.build_board_rev}` : null),
      ...warnings,
      "This overwrites the running firmware.",
      ...facts(stale),
    ].join("\n"));
}

/** The OTA upload over CDC through the daemon's `ota.flash`, polled to its end; the board reboots into a trial boot afterwards. */
export async function runOtaFlash(
  daemon: DaemonRequester,
  firmware: string,
  deviceId: string | undefined,
  deltaBase: string | undefined,
  signal: AbortSignal,
  progress: ProgressFn,
): Promise<unknown> {
  const otaArgs: Record<string, unknown> = { firmware, wait_boot: false };
  if (deviceId !== undefined) otaArgs.device = deviceId;
  if (deltaBase !== undefined) otaArgs.delta_base = deltaBase;
  progress(0, undefined, "requesting ota.flash");
  const started = await daemon.request<{ task: string }>("ota.flash", otaArgs, { signal, timeoutMs: 30_000 });
  return pumpDaemonTask(daemon, started.task, signal, progress);
}

/** Drain a FlashResult-style onLine stream into the job's progress channel. */
function progressLines(progress: ProgressFn, label: string): OnLine {
  let n = 0;
  return (_stream, line) => { progress(++n, undefined, `${label}: ${line.slice(0, 200)}`); };
}

export function registerFlashTool(server: McpServer, ctx: ToolContext): RegisteredTool {
  return server.registerTool(
    TOOL_NAME,
    {
      description: "[ESP HW | STM HW] Flash firmware to a CrossPad board (ESP over OTA or UART, STM32 over SWD or DFU) after a preflight and a confirmation. Danger tier: it always runs a preflight first, always returns it (a refusal included) and needs a confirmation before writing anything. Preflight reports the USB mode, the role of the target port (the STM32 bridge console is refused as a flash target), the binary's version string, whether it is older than the newest file under main/ or components/, and whether the build's board revision matches the device's (a mismatch blocks: the pinouts differ and the wrong image looks like dead hardware). target='esp': transport 'ota' streams over USB CDC with the device running, 'uart' runs idf.py flash and needs download mode. target='stm': method 'swd' (ST-Link) or 'dfu' (hold pad 1 at boot). The flash runs as a job: wait_seconds=0 returns a task handle for crosspad_task. dry_run=true stops after the preflight; force=true overrides every blocker except the port-role refusal (PORT_ROLE) and the no-board refusal (NO_BOARD).",
      inputSchema: FlashInput.shape,
      outputSchema: O_Flash,
      annotations: annotationsFor(tierOf(TOOL_NAME, {})),
    },
    async (rawArgs, extra): Promise<ToolResult> => {
      const args = FlashInput.parse(rawArgs);
      const argsRec = args as unknown as Record<string, unknown>;
      const daemon = ctx.daemon();

      try {
        // ── argument shape ────────────────────────────────────────────
        if (args.target === "stm") {
          if (!args.method) throw new HilError("BAD_ARGS", "target='stm' requires 'method' ('swd' or 'dfu')", "for ESP firmware use target='esp' with transport='uart'|'ota'");
          if (args.transport) throw new HilError("BAD_ARGS", "'transport' is ESP-only; STM uses 'method'");
          if (args.port || args.device) throw new HilError("BAD_ARGS", "'port'/'device' are ESP-only — STM flashing addresses the ST-Link or DFU device");
        } else {
          if (!args.transport) throw new HilError("BAD_ARGS", "target='esp' requires 'transport' ('ota' or 'uart')", "'ota' works with the device running; 'uart' needs download mode");
          if (args.method) throw new HilError("BAD_ARGS", "'method' is STM-only; ESP uses 'transport'");
          if (args.build_type) throw new HilError("BAD_ARGS", "'build_type' is STM-only — the ESP build type comes from sdkconfig");
          if (args.transport === "uart" && args.delta_base) throw new HilError("BAD_ARGS", "'delta_base' is OTA-only");
        }

        // ── path allowlist (spec §4.3) ────────────────────────────────
        // Before the preflight, because a path this server may not read is not
        // a question about the device. build_dir is here too: it is where the
        // default binary is taken from, so it names a firmware just as directly.
        assertAllowedPath("firmware_path", args.firmware_path);
        assertAllowedPath("build_dir", args.build_dir);
        assertAllowedPath("delta_base", args.delta_base);

        // ── preflight (always computed, always returned) ──────────────
        let preflight: FlashPreflight;
        let device: Device | null = null;
        if (args.target === "stm") {
          preflight = await stmPreflight(activeProbe, {
            method: args.method!,
            build_type: args.build_type,
            firmware_path: args.firmware_path,
          });
        } else {
          let deviceError: HilError | undefined;
          try {
            device = pickDevice(await listHilDevices(daemon, extra.mcpReq.signal), args.device);
          } catch (e) {
            deviceError = e instanceof HilError ? e : new HilError("NO_DEVICE", e instanceof Error ? e.message : String(e));
          }
          preflight = await espPreflight(activeProbe, device, {
            transport: args.transport!,
            port: args.port,
            firmware_path: args.firmware_path,
            build_dir: args.build_dir,
          }, deviceError);
        }
        preflight = applyForce(preflight, args.force === true);

        if (args.dry_run === true) {
          return jsonResponse({ success: true, dry_run: true, target: args.target, transport: preflight.transport, preflight, ts: Date.now() });
        }
        if (!preflight.ok) {
          return jsonResponse({
            success: false,
            preflight,
            error: {
              code: "PREFLIGHT_BLOCKED",
              message: preflight.blockers.map((b) => `${b.code}: ${b.message}`).join(" "),
              hint: preflight.blockers.every((b) => UNFORCEABLE_BLOCKERS.has(b.code))
                ? "force does not clear these: pass the ESP-side port or omit port (PORT_ROLE), pass build_dir for the board's revision (NO_BOARD)."
                : "Fix the cause, or re-issue with force=true if you are certain.",
            },
          });
        }

        // ── bench lease ───────────────────────────────────────────────
        // Before the confirmation: a flash the lease refuses must not ask the
        // user first. OTA is checked again by the daemon's ota.flash; uart and
        // the STM methods never pass through a daemon op, so this is their check.
        try {
          const how = args.target === "stm" ? args.method : args.transport;
          await benchGate(daemon, `crosspad_flash ${args.target} ${how}`, device?.id, extra.mcpReq.signal);
        } catch (e) {
          if (!(e instanceof HilError)) throw e;
          return jsonResponse({ success: false, preflight, error: e.toJSON() });
        }

        // ── policy and confirmation ───────────────────────────────────
        if (decide(ctx.policy, TOOL_NAME, argsRec) === "hidden") {
          return jsonResponse({ success: false, preflight, error: { code: "HIDDEN", message: `${TOOL_NAME} is hidden by policy` } });
        }
        // The token binds what is written, not how long the caller blocks for it:
        // a re-issue that adds wait_seconds is the same flash, and must not be
        // sent back for a second confirmation.
        const confirmArgs: Record<string, unknown> = { ...argsRec };
        delete confirmArgs.wait_seconds;
        // Bound to the board the preflight actually resolved, not to the
        // `device` argument — with one board attached that argument is
        // normally absent, and an approval must not survive swapping the cable.
        // The approval covers these bytes, not just this path: the image's hash is
        // bound into the token, and checked again right before anything is written.
        const imageSha = fileSha(preflight.firmware_path);
        // An STM32 flash goes over the ST-Link the summary names, so the approval is bound to that probe too.
        const probeSerial = args.target === "stm" ? resolveConfigValue("probe_serial", "CROSSPAD_PROBE_SERIAL", process.env.CROSSPAD_PROBE_SERIAL, "") : "";
        const c = await requireConfirmation(
          server, extra, TOOL_NAME, confirmArgs, summarizeFlash(args, preflight, imageSha, probeSerial),
          `${preflight.device ?? ""}#sha256:${imageSha ?? "unreadable"}${args.target === "stm" ? `#probe:${probeSerial}` : ""}`,
        );
        if (c.status === "input_required") return c.result as ToolResult;
        if (c.status === "token") return confirmationWith(c.result, { preflight }) as ToolResult;
        if (c.status === "declined") {
          return jsonResponse({
            success: false,
            preflight,
            error: {
              code: "CANCELLED_BY_USER",
              message: `${TOOL_NAME} was declined by the user.`,
              hint: "Do not retry automatically; ask before issuing this call again.",
            },
          });
        }
        if (c.status !== "approved") return confirmationUnresolved(TOOL_NAME) as ToolResult;

        // ── the job ───────────────────────────────────────────────────
        const bootTimeout = args.boot_timeout_s ?? 45;
        const wantBoot = args.target === "esp" && args.wait_boot === true;
        const deviceId = device?.id;

        const taskId = ctx.jobs.create("flash", async (signal, progress) => {
          if (fileSha(preflight.firmware_path) !== imageSha) {
            throw new HilError("FIRMWARE_CHANGED",
              `${preflight.firmware_path} changed after it was approved; nothing was flashed`,
              "re-issue crosspad_flash to approve the new image");
          }
          let flashResult: unknown;
          if (args.target === "stm") {
            progress(0, undefined, `STM ${args.method} flash starting`);
            flashResult = await crosspadStmFlash(args.method!, args.build_type ?? "Debug", args.firmware_path, progressLines(progress, "stm"), signal);
          } else if (args.transport === "ota") {
            flashResult = await runOtaFlash(daemon, preflight.firmware_path, deviceId, args.delta_base, signal, progress);
          } else {
            progress(0, undefined, "idf.py flash starting");
            flashResult = await crosspadIdfFlash(args.port ?? preflight.port ?? undefined, preflight.build_dir!, progressLines(progress, "uart"), signal);
          }
          let boot: BootResult | null = null;
          if (wantBoot) {
            progress(0, undefined, "waiting for the boot markers");
            boot = await waitBootOnConsole(daemon, deviceId ?? args.device ?? "", ctx.handles, bootTimeout, signal);
          }
          return { flash: flashResult, boot };
        });
        ctx.handles.register(taskId, { kind: "task", device: deviceId });

        if ((args.wait_seconds ?? 0) > 0) {
          const status = await ctx.jobs.wait(taskId, (args.wait_seconds ?? 0) * 1000);
          return jsonResponse({
            success: status.status !== "failed",
            task: taskId,
            status,
            preflight,
            target: args.target,
            transport: preflight.transport,
            device: deviceId,
            firmware_path: preflight.firmware_path,
            ts: Date.now(),
          });
        }
        return jsonResponse({
          success: true,
          task: taskId,
          preflight,
          target: args.target,
          transport: preflight.transport,
          device: deviceId,
          firmware_path: preflight.firmware_path,
          hint: `Flashing in the background. Poll it with crosspad_task action='wait' task='${taskId}' (or action='status'); the result carries {flash, boot}.`,
          ts: Date.now(),
        });
      } catch (e) {
        return toolError(e);
      }
    },
  );
}
