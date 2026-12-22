// src/tools/doctor.ts — crosspad_doctor: host-side environment checks (TS) merged
// with the daemon's own devices.doctor (udev/dialout, port locks, rtmidi, sounddevice).
import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { simHostChecks, realSimHost } from "./doctor-sim.js";
import { findClangdLocation, type ClangdLocation } from "../utils/clangd.js";
import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import { DoctorCheckSchema, type DoctorCheck } from "../hil/schemas.js";
import { ALSA_SEQ_BUDGET, type DaemonStats } from "../hil/daemon.js";
import { requireConfirmation, confirmationWith, confirmationUnresolved, CONFIRMATION_OUTPUT, headline, withHeadline } from "../policy/confirm.js";
import { knowledgeCache } from "../resources/knowledge.js";
import type { ToolContext } from "../tool-context.js";
import { decide } from "../policy/policy.js";
import { annotationsFor, tierOf } from "../policy/tiers.js";
import { jsonResponse, toolError, type ToolResult, ErrorSchema } from "../tool-result.js";
import { resolveConfigValue } from "../utils/userConfig.js";
import { knownUpdate } from "../update-check.js";
import { resolvedPython } from "./trace-symbols.js";
import { runArgvStream } from "../utils/exec.js";
import { CROSSPAD_IDF_ROOT, CROSSPAD_PC_ROOT, IDF_PATH, resolveSimBinary, IS_WINDOWS, getKnownRepos, type KnownRepo } from "../config.js";

export const TOOL_NAME = "crosspad_doctor";

const requireJson = createRequire(import.meta.url);

export interface DoctorProbe {
  hilPython(): string;
  pythonRunnable(py: string): Promise<boolean>;
  /** crosspad_hil.__version__ or null when not importable. */
  hilVersion(py: string): Promise<string | null>;
  requiredHilVersion(): string;
  idfRoot(): string;
  idfExportExists(): boolean;
  pcRoot(): string;
  exists(p: string): boolean;
  mtimeMs(p: string): number | null;
  /** Newest *.c/*.cpp/*.h/*.hpp mtime under root/src (bounded walk), or null. */
  newestSourceMtimeMs(root: string): number | null;
  simBinary(): string;
  clangdPath(): ClangdLocation | null;
  /** Every CrossPad repo the server knows, cloned or not (config.getKnownRepos). */
  knownRepos(): KnownRepo[];
  /** A small text file's contents, or null when it cannot be read. */
  readText(p: string): string | null;
  /** What building and running the simulator needs on this OS (doctor-sim). */
  simHost?(): DoctorCheck[];
}

export const O_Doctor = {
  ...CONFIRMATION_OUTPUT,
  success: z.boolean(),
  action: z.string().optional(),
  ok: z.boolean().optional(),
  checks: z.array(DoctorCheckSchema).optional(),
  daemon: z.record(z.string(), z.unknown()).optional(),
  dropped_handles: z.number().int().optional(),
  update: z.object({ current: z.string(), latest: z.string(), checked_at: z.string(), how: z.string().max(600) }).optional(),
  error: ErrorSchema.optional(),
  details: z.record(z.string(), z.unknown()).optional(),
};

const InputShape = {
  action: z
    .enum(["check", "restart_daemon"])
    .default("check")
    .describe("check: run every check; restart_daemon: stop and start the crosspad-hil daemon again — the way to pick up a newly installed crosspad-hil or a new scenario, and the repair when it has accumulated OS resources. Open console/cdc handles do not survive it"),
  confirm_token: z.string().optional().describe("Echo the token from a confirmation_required reply to proceed"),
};

/** Numeric semver compare on the first three dot-separated components (pre-release tags ignored). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Same resolution as getHilDaemon(): config hil_python → $CROSSPAD_HIL_PYTHON → tracer venv python → python3. */
export function resolveHilPython(): string {
  return resolveConfigValue("hil_python", "CROSSPAD_HIL_PYTHON", process.env.CROSSPAD_HIL_PYTHON, resolvedPython());
}

/** Submodule paths a repo's .gitmodules names. */
function gitmodulePaths(p: DoctorProbe, root: string): string[] {
  const text = p.readText(path.join(root, ".gitmodules"));
  return text ? [...text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map((m) => m[1]) : [];
}

/**
 * Which CrossPad repos exist on this machine: cloned on their own, checked out only as a
 * submodule of a cloned one (crosspad-core and crosspad-gui usually are), or absent. Always ok:
 * most people need only some of them; the fix names how to get a missing one.
 */
export function reposCheck(p: DoctorProbe): DoctorCheck | null {
  const known = p.knownRepos();
  if (known.length === 0) return null;
  const cloned = known.filter((k) => p.exists(path.join(k.path, ".git")));
  const asSub: string[] = [];
  const missing: KnownRepo[] = [];
  for (const k of known) {
    if (cloned.includes(k)) continue;
    const hosts = cloned
      .filter((c) => gitmodulePaths(p, c.path).some((sp) => path.basename(sp) === k.name && p.exists(path.join(c.path, sp, ".git"))))
      .map((c) => c.name);
    if (hosts.length > 0) asSub.push(`${k.name} (in ${hosts.join(", ")})`);
    else missing.push(k);
  }
  const parts = [
    `${cloned.length} of ${known.length} CrossPad repos cloned: ${cloned.map((k) => (k.path_source === "env" ? `${k.name} (env path)` : k.name)).join(", ") || "none"}`,
    ...(asSub.length > 0 ? [`as submodules only: ${asSub.join(", ")}`] : []),
    ...(missing.length > 0 ? [`missing: ${missing.map((k) => `${k.name} (${k.role})`).join(", ")}`] : []),
  ];
  return {
    name: "repos",
    ok: true,
    detail: parts.join("; "),
    fix: missing.length > 0
      ? `Only if you need them: clone ${missing.map((k) => k.name).join(", ")} next to the others, or set its CROSSPAD_*_ROOT.`
      : "",
  };
}

/** The board revision crosspad.local.json remembers (idf.py board --set), or null. */
function rememberedBoard(p: DoctorProbe, idfRoot: string): string | null {
  const text = p.readText(path.join(idfRoot, "crosspad.local.json"));
  if (!text) return null;
  try {
    const board = (JSON.parse(text) as { board?: unknown }).board;
    return typeof board === "string" && board ? board : null;
  } catch {
    return null;
  }
}

function ageText(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/** One line for `handles: {con: 1, task: 2}`. */
function handleSummary(handles: Record<string, number>): string {
  const parts = Object.entries(handles).map(([k, n]) => `${k}x${n}`);
  return parts.length > 0 ? parts.join(", ") : "none";
}

export async function runDoctorChecks(
  p: DoctorProbe,
  daemonChecks: () => Promise<DoctorCheck[]>,
  daemonStats?: () => Promise<DaemonStats>,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  // 1. hil_python resolvable and runnable
  const py = p.hilPython();
  const runnable = await p.pythonRunnable(py);
  checks.push({
    name: "hil_python",
    ok: runnable,
    detail: runnable ? `interpreter: ${py}` : `cannot run ${py}`,
    fix: runnable ? "" : "Set config key 'hil_python' to a Python ≥3.10 with crosspad-hil installed (crosspad_trace action=config_set key=hil_python), or install it: python3 -m pip install 'crosspad-hil[all]'.",
  });

  // 2. crosspad_hil importable and new enough
  const required = p.requiredHilVersion();
  if (!runnable) {
    checks.push({ name: "hil_version", ok: false, detail: "skipped: interpreter not runnable", fix: "Fix hil_python first." });
  } else {
    const v = await p.hilVersion(py);
    if (v === null) {
      checks.push({
        name: "hil_version",
        ok: false,
        detail: `crosspad_hil not importable from ${py}`,
        fix: `${py} -m pip install 'crosspad-hil[all]>=${required}'`,
      });
    } else {
      const ok = compareVersions(v, required) >= 0;
      checks.push({
        name: "hil_version",
        ok,
        detail: ok ? `crosspad-hil ${v} (≥ ${required})` : `crosspad-hil ${v} is older than required ${required}`,
        fix: ok ? "" : `${py} -m pip install --upgrade 'crosspad-hil[all]>=${required}'`,
      });
    }
  }

  // 3. IDF project root
  const idfRoot = p.idfRoot();
  const idfOk = p.exists(idfRoot);
  checks.push({
    name: "idf_root",
    ok: idfOk,
    detail: idfOk ? idfRoot : `platform-idf not found at ${idfRoot}`,
    fix: idfOk ? "" : "Clone CrossPad/platform-idf or set CROSSPAD_IDF_ROOT.",
  });

  // 4. IDF environment (export.sh / export.bat)
  const idfEnv = p.idfExportExists();
  checks.push({
    name: "idf_env",
    ok: idfEnv,
    detail: idfEnv ? `ESP-IDF at ${IDF_PATH}` : `no export script under ${IDF_PATH}`,
    fix: idfEnv ? "" : "Install ESP-IDF v5.5 (~/esp/esp-idf) or set IDF_PATH.",
  });

  // 5. PC root
  const pcRoot = p.pcRoot();
  const pcOk = p.exists(pcRoot);
  checks.push({
    name: "pc_root",
    ok: pcOk,
    detail: pcOk ? pcRoot : `crosspad-pc not found at ${pcRoot}`,
    fix: pcOk ? "" : "Clone CrossPad/crosspad-pc or set CROSSPAD_PC_ROOT.",
  });

  // 6. per-revision build dirs and firmware age
  const found: string[] = [];
  for (const dir of ["build_v1", "build_v2", "build"]) {
    const full = path.join(idfRoot, dir);
    if (!p.exists(full)) continue;
    const bin = path.join(full, "CrossPad.bin");
    const m = p.exists(bin) ? p.mtimeMs(bin) : null;
    found.push(m === null ? `${dir} (no CrossPad.bin)` : `${dir} (CrossPad.bin ${ageText(Date.now() - m)} old)`);
  }
  const board = idfOk ? rememberedBoard(p, idfRoot) : null;
  const boardText = board ? `; board ${board} remembered (crosspad.local.json)` : "";
  checks.push({
    name: "build_dirs",
    ok: found.length > 0,
    detail: (found.length > 0 ? found.join("; ") : "no build_v1 / build_v2 / build directory") + boardText,
    fix: found.length > 0 ? "" : "crosspad_build platform=idf (per rev: idf.py -B build_v2 -DSDKCONFIG=sdkconfig.v2 build).",
  });

  // 6a. which CrossPad repos are on this machine, and in what form
  const repos = reposCheck(p);
  if (repos) checks.push(repos);

  // 6b. clangd — crosspad_symbol is the only thing that needs it, and a missing
  // language server there looks like a broken tool rather than an absent binary.
  const clangd = p.clangdPath();
  checks.push({
    name: "clangd",
    ok: clangd !== null,
    detail: clangd ? `${clangd.path} (${clangd.source})` : "not on PATH or in a known toolchain location (looked for clangd and clangd-14..20, ESP-IDF esp-clang, emsdk, Homebrew/Xcode LLVM, VS Code clangd extension)",
    fix: clangd ? "" : "Install clangd (apt install clangd / brew install llvm; or idf_tools.py install esp-clang) or set CROSSPAD_CLANGD. Only crosspad_symbol needs it, and definition/references fall back to a text search without it.",
  });

  // 7. sim binary presence and staleness vs sources
  const sim = p.simBinary();
  if (!p.exists(sim)) {
    checks.push({ name: "sim_binary", ok: false, detail: `no simulator binary at ${sim}`, fix: "crosspad_build platform=pc" });
  } else {
    const binM = p.mtimeMs(sim) ?? 0;
    const srcM = p.newestSourceMtimeMs(pcRoot);
    const stale = srcM !== null && srcM > binM;
    checks.push({
      name: "sim_binary",
      ok: !stale,
      detail: stale
        ? `${sim} is older than the newest source (${ageText(srcM - binM)} behind)`
        : `${sim} (${ageText(Date.now() - binM)} old, newer than sources)`,
      fix: stale ? "crosspad_build platform=pc" : "",
    });
  }

  // 7a. toolchain and checkout of the simulator
  checks.push(...(p.simHost?.() ?? []));

  // 8. daemon-side checks (udev/dialout, locks, rtmidi, sounddevice, …)
  try {
    const dc = await daemonChecks();
    for (const c of dc) checks.push(DoctorCheckSchema.parse(c));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const hint = (e as { hint?: string }).hint;
    checks.push({
      name: "daemon",
      ok: false,
      detail: `crosspad-hil daemon unavailable: ${msg}`,
      fix: hint ?? "Fix hil_python / hil_version above, then retry.",
    });
  }

  // 9. the daemon as a process. A resource it fails to give back is invisible
  // from outside until some unrelated program is the one that cannot start.
  if (daemonStats) {
    try {
      const s = await daemonStats();
      const over = s.alsa_seq_clients >= ALSA_SEQ_BUDGET;
      checks.push({
        name: "hil_daemon",
        ok: !over,
        detail: `pid ${s.pid}, up ${ageText(s.uptime_s * 1000)}, ${s.ops_total} ops, handles: ${handleSummary(s.handles)}, ${s.alsa_seq_clients} ALSA seq clients, ${s.open_fds} fds`,
        fix: over ? "crosspad_doctor action=restart_daemon (drops open console/cdc handles)" : "",
      });
    } catch (e) {
      const code = (e as { code?: string }).code;
      const stale = code === "BAD_ARGS";
      const msg = e instanceof Error ? e.message : String(e);
      checks.push({
        name: "hil_daemon",
        ok: stale,
        detail: stale
          ? "daemon predates serve.stats — its resource counts are not readable"
          : `serve.stats failed: ${msg}`,
        fix: stale
          ? `Upgrade crosspad-hil to >= ${p.requiredHilVersion()}, then crosspad_doctor action=restart_daemon.`
          : "crosspad_doctor action=restart_daemon",
      });
    }
  }

  return checks;
}

// ── real probe ──────────────────────────────────────────────────────────────

const SOURCE_EXT = new Set([".c", ".cpp", ".h", ".hpp"]);
const WALK_LIMIT = 5000;

function newestMtimeUnder(root: string): number | null {
  let newest: number | null = null;
  let seen = 0;
  const stack = [root];
  while (stack.length > 0 && seen < WALK_LIMIT) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (seen++ >= WALK_LIMIT) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "build" || e.name === ".git" || e.name === "node_modules") continue;
        stack.push(full);
      } else if (SOURCE_EXT.has(path.extname(e.name))) {
        try {
          const m = fs.statSync(full).mtimeMs;
          if (newest === null || m > newest) newest = m;
        } catch { /* skip */ }
      }
    }
  }
  return newest;
}

export function realProbe(): DoctorProbe {
  return {
    hilPython: resolveHilPython,
    pythonRunnable: async (py) => {
      const r = await runArgvStream(py, ["-c", "import sys; print(sys.version_info[0])"], process.cwd(), () => {}, 10_000);
      return r.success;
    },
    hilVersion: async (py) => {
      let out = "";
      const r = await runArgvStream(
        py,
        ["-c", "import json, crosspad_hil; print(json.dumps({'version': crosspad_hil.__version__}))"],
        process.cwd(),
        (s, line) => { if (s === "stdout") out += line + "\n"; },
        15_000,
      );
      if (!r.success) return null;
      const line = out.split("\n").reverse().find((l) => l.trim().startsWith("{"));
      if (!line) return null;
      try { return String((JSON.parse(line) as { version: unknown }).version); } catch { return null; }
    },
    requiredHilVersion: () => String((requireJson("../../package.json") as { hilVersion?: string }).hilVersion ?? "1.0.0"),
    idfRoot: () => CROSSPAD_IDF_ROOT,
    idfExportExists: () => fs.existsSync(path.join(IDF_PATH, IS_WINDOWS ? "export.bat" : "export.sh")),
    pcRoot: () => CROSSPAD_PC_ROOT,
    exists: (p) => fs.existsSync(p),
    mtimeMs: (p) => { try { return fs.statSync(p).mtimeMs; } catch { return null; } },
    newestSourceMtimeMs: (root) => newestMtimeUnder(path.join(root, "src")),
    simBinary: () => resolveSimBinary(),
    clangdPath: () => findClangdLocation(),
    knownRepos: () => getKnownRepos(),
    simHost: () => simHostChecks(CROSSPAD_PC_ROOT, realSimHost()),
    readText: (p) => { try { return fs.readFileSync(p, "utf-8"); } catch { return null; } },
  };
}

export function registerDoctorTool(server: McpServer, ctx: ToolContext, probe: DoctorProbe = realProbe()): RegisteredTool {
  return server.registerTool(
    TOOL_NAME,
    {
      description: "Environment doctor: check the CrossPad toolchain, bench and crosspad-hil daemon, and return each check as {name, ok, detail, fix}. Host checks cover the hil_python interpreter, the crosspad-hil version against what this server needs, the platform-idf and crosspad-pc roots, which CrossPad repos are cloned (or only checked out as submodules, or missing), the ESP-IDF env, per-revision build dirs, firmware age and the remembered board, and simulator binary staleness, plus the simulator's build tools, SDL2, Python (runtime apps) and submodules on Linux, macOS and Windows. Daemon checks cover udev/dialout, port locks with holder PID and purpose, and rtmidi/ALSA/sounddevice; the daemon itself reports uptime, ops served, open handles, ALSA clients and fds. `ok` is false when any fails. Run it first when a device tool errors. action=restart_daemon restarts the crosspad-hil daemon, which is how a newly installed crosspad-hil or a new scenario becomes visible without restarting this server.",
      inputSchema: InputShape,
      _meta: { "anthropic/alwaysLoad": true },
      outputSchema: O_Doctor,
      annotations: annotationsFor(tierOf(TOOL_NAME, {})),
    },
    async (args, extra): Promise<ToolResult> => {
      const action = args?.action ?? "check";
      if (decide(ctx.policy, TOOL_NAME, { action }) === "hidden") {
        return jsonResponse({ success: false, error: { code: "HIDDEN", message: `${TOOL_NAME} action=${action} is hidden by policy` } });
      }
      try {
        if (action === "restart_daemon") {
          const d = ctx.daemon();
          let before: DaemonStats | null = null;
          try { before = await d.stats({ signal: extra.mcpReq.signal }); } catch { before = null; }
          const dropped = before?.handles_total ?? 0;
          // Restarting is cheap and reversible, except for what the daemon is
          // holding: a console session or a running task dies with it.
          if (dropped > 0) {
            const outcome = await requireConfirmation(
              server, extra, TOOL_NAME, (args ?? {}) as Record<string, unknown>,
              withHeadline(headline("Restart the crosspad-hil daemon, dropping ", `${dropped} open handle(s)`, "?"),
                `Dropped: ${handleSummary(before?.handles ?? {})}`),
            );
            if (outcome.status === "input_required") return outcome.result as ToolResult;
            if (outcome.status === "token") return confirmationWith(outcome.result) as ToolResult;
            if (outcome.status === "declined") {
              return jsonResponse({
                success: false, action,
                error: { code: "CANCELLED_BY_USER", message: `${TOOL_NAME} action=restart_daemon was declined by the user.`, hint: "Do not retry automatically; ask before issuing this call again." },
              });
            }
            if (outcome.status !== "approved") return confirmationUnresolved(TOOL_NAME) as ToolResult;
          }
          await d.restart();
          // The scenario catalog is cached on the premise that it cannot change
          // while one daemon process lives. This restart is that change.
          knowledgeCache.clear();
          let after: DaemonStats | null = null;
          try { after = await d.stats({ signal: extra.mcpReq.signal }); } catch { after = null; }
          return jsonResponse({
            success: true, action, dropped_handles: dropped,
            ...(after ? { daemon: after as unknown as Record<string, unknown> } : {}),
          });
        }
        const checks = await runDoctorChecks(
          probe,
          async () => {
            const r = await ctx.daemon().request<{ checks: DoctorCheck[] }>("devices.doctor", {}, { signal: extra.mcpReq.signal, timeoutMs: 30_000 });
            return r.checks;
          },
          () => ctx.daemon().stats({ signal: extra.mcpReq.signal }),
        );
        const update = knownUpdate();
        return jsonResponse({ success: true, action, ok: checks.every((c) => c.ok), checks, ...(update ? { update } : {}) });
      } catch (e) {
        return toolError(e);
      }
    },
  );
}
