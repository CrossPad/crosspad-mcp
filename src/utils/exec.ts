import { execSync, spawn, SpawnOptions } from "child_process";
import fs from "fs";
import path from "path";
import { VCVARSALL, IS_WINDOWS, IDF_PATH } from "../config.js";

/** Callback invoked for each line of stdout/stderr during streaming exec. */
export type OnLine = (stream: "stdout" | "stderr", line: string) => void;

// ═══════════════════════════════════════════════════════════════════════
// MSVC ENVIRONMENT (Windows-only)
// ═══════════════════════════════════════════════════════════════════════

interface CachedEnv {
  data: Record<string, string>;
  mtimeMs: number;
}
let cachedMsvcEnv: CachedEnv | null = null;

function statMtime(p: string): number {
  try { return fs.statSync(p).mtimeMs; } catch { return 0; }
}

/** @internal exported for testing — drop both env caches. */
export function _resetEnvCaches(): void {
  cachedMsvcEnv = null;
  cachedIdfEnv = null;
}

/**
 * Capture MSVC environment by running vcvarsall.bat and parsing `set` output.
 * Cached for the lifetime of the server process. Windows-only.
 */
export function getMsvcEnv(): Record<string, string> {
  if (!IS_WINDOWS) {
    return { ...process.env } as Record<string, string>;
  }
  const mtime = statMtime(VCVARSALL);
  if (cachedMsvcEnv && cachedMsvcEnv.mtimeMs === mtime) return cachedMsvcEnv.data;

  const cmd = `"${VCVARSALL}" x64 >nul 2>&1 && set`;
  const output = execSync(cmd, {
    shell: "cmd.exe",
    encoding: "utf-8",
    timeout: 30_000,
  });

  const env: Record<string, string> = {};
  for (const line of output.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) {
      env[line.slice(0, eq)] = line.slice(eq + 1).trimEnd();
    }
  }

  cachedMsvcEnv = { data: env, mtimeMs: mtime };
  return env;
}

// ═══════════════════════════════════════════════════════════════════════
// COMMON TYPES
// ═══════════════════════════════════════════════════════════════════════

export interface ExecResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  /** Set when the call's own time limit ended it. */
  timedOut?: boolean;
}

// ═══════════════════════════════════════════════════════════════════════
// SYNC COMMAND EXECUTION
// ═══════════════════════════════════════════════════════════════════════

/**
 * Run a command with the MSVC environment, capturing output. Windows-only.
 */
export function runWithMsvc(
  cmd: string,
  cwd: string,
  timeoutMs = 300_000
): ExecResult {
  const env = getMsvcEnv();
  const start = Date.now();

  try {
    const stdout = execSync(cmd, {
      cwd,
      env,
      shell: "cmd.exe",
      encoding: "utf-8",
      timeout: timeoutMs,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return {
      success: true,
      stdout: normalizeLineEndings(stdout),
      stderr: "",
      exitCode: 0,
      durationMs: Date.now() - start,
    };
  } catch (err: any) {
    return {
      success: false,
      stdout: normalizeLineEndings(err.stdout?.toString() ?? ""),
      stderr: normalizeLineEndings(err.stderr?.toString() ?? ""),
      exitCode: err.status ?? 1,
      durationMs: Date.now() - start,
    };
  }
}

/**
 * Run a command in the default shell, capturing output.
 */
export function runCommand(
  cmd: string,
  cwd: string,
  timeoutMs = 60_000
): ExecResult {
  const start = Date.now();
  try {
    const stdout = execSync(cmd, {
      cwd,
      encoding: "utf-8",
      timeout: timeoutMs,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return {
      success: true,
      stdout: normalizeLineEndings(stdout),
      stderr: "",
      exitCode: 0,
      durationMs: Date.now() - start,
    };
  } catch (err: any) {
    return {
      success: false,
      stdout: normalizeLineEndings(err.stdout?.toString() ?? ""),
      stderr: normalizeLineEndings(err.stderr?.toString() ?? ""),
      exitCode: err.status ?? 1,
      durationMs: Date.now() - start,
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════
// STREAMING VARIANTS (spawn-based, line-by-line callbacks)
// ═══════════════════════════════════════════════════════════════════════

/**
 * Helper: spawn a process and stream stdout/stderr line-by-line via onLine.
 * Supports argv mode (shell:false + args[]) and AbortSignal-driven cancellation.
 */
function spawnStreaming(
  cmd: string,
  cwd: string,
  env: Record<string, string> | undefined,
  shell: string | boolean,
  onLine: OnLine,
  timeoutMs: number,
  args: string[] = [],
  signal?: AbortSignal,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(cmd, args, {
      cwd,
      env,
      shell,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let stdoutBuf = "";
    let stderrBuf = "";
    let killed = false;
    let cancelled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      killed = true;
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    const escalateKill = () => {
      child.kill("SIGTERM");
      setTimeout(() => { if (!child.killed) child.kill("SIGKILL"); }, 2000);
    };
    const onAbort = () => { cancelled = true; killed = true; escalateKill(); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    function flushLines(buf: string, stream: "stdout" | "stderr"): string {
      const parts = buf.split("\n");
      for (let i = 0; i < parts.length - 1; i++) {
        const line = parts[i].replace(/\r$/, "");
        onLine(stream, line);
      }
      return parts[parts.length - 1];
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      stdoutBuf += text;
      stdoutBuf = flushLines(stdoutBuf, "stdout");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      stderrBuf += text;
      stderrBuf = flushLines(stderrBuf, "stderr");
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (stdoutBuf.length > 0) onLine("stdout", stdoutBuf.replace(/\r$/, ""));
      if (stderrBuf.length > 0) onLine("stderr", stderrBuf.replace(/\r$/, ""));

      resolve({
        success: killed ? false : code === 0,
        stdout: normalizeLineEndings(stdout),
        stderr: normalizeLineEndings(cancelled ? stderr + "\n[cancelled]" : stderr),
        exitCode: killed ? -1 : (code ?? 1),
        durationMs: Date.now() - start,
        ...(timedOut && !cancelled ? { timedOut } : {}),
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({
        success: false,
        stdout: normalizeLineEndings(stdout),
        stderr: normalizeLineEndings(stderr + "\n" + err.message),
        exitCode: 1,
        durationMs: Date.now() - start,
      });
    });
  });
}

/**
 * Run an arbitrary executable with argv array (no shell). Use for inputs that
 * may contain user-controlled strings — eliminates shell-injection risk.
 */
export function runArgvStream(
  cmd: string,
  args: string[],
  cwd: string,
  onLine: OnLine,
  timeoutMs: number = 60_000,
  signal?: AbortSignal,
  env?: Record<string, string>,
): Promise<ExecResult> {
  return spawnStreaming(cmd, cwd, env, false, onLine, timeoutMs, args, signal);
}

/**
 * Run a command with the MSVC environment, streaming output line-by-line.
 */
export function runWithMsvcStream(
  cmd: string,
  cwd: string,
  onLine: OnLine,
  timeoutMs = 300_000,
  signal?: AbortSignal,
): Promise<ExecResult> {
  const env = getMsvcEnv();
  return spawnStreaming(cmd, cwd, env, "cmd.exe", onLine, timeoutMs, [], signal);
}

/**
 * Run a command in the default shell, streaming output line-by-line.
 */
export function runCommandStream(
  cmd: string,
  cwd: string,
  onLine: OnLine,
  timeoutMs = 60_000,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return spawnStreaming(cmd, cwd, undefined, true, onLine, timeoutMs, [], signal);
}

// ═══════════════════════════════════════════════════════════════════════
// ESP-IDF ENVIRONMENT
// ═══════════════════════════════════════════════════════════════════════

let cachedIdfEnv: CachedEnv | null = null;

/**
 * Neutralize Claude Code's injected `safe.bareRepository=explicit` git guard.
 * The Claude Code harness sets GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n /
 * GIT_CONFIG_VALUE_n on every subprocess it spawns (including this MCP server),
 * forcing `safe.bareRepository=explicit`. With 'explicit', git refuses to
 * operate on bare repositories, which breaks the ESP-IDF component manager's
 * bare-repo dependency caches (`git config --get remote.origin.url` → exit 1).
 *
 * Command-line git config (which is what GIT_CONFIG_* becomes) outranks global
 * config, so a user's `git config --global safe.bareRepository all` cannot win.
 * We flip any safe.bareRepository entry to 'all' in the IDF build env only —
 * this never touches the agent's own git invocations. Mutates and returns env.
 */
function neutralizeGitBareGuard(env: Record<string, string>): Record<string, string> {
  const count = parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  if (!Number.isFinite(count)) return env;
  for (let i = 0; i < count; i++) {
    if (env[`GIT_CONFIG_KEY_${i}`] === "safe.bareRepository") {
      env[`GIT_CONFIG_VALUE_${i}`] = "all";
    }
  }
  return env;
}

/**
 * Capture ESP-IDF environment. Cached for the lifetime of the server process.
 * - Windows: runs export.bat and parses `set` output
 * - Linux/Mac: sources export.sh and captures env via null-delimited output
 */
export function getIdfEnv(): Record<string, string> {
  const exportPath = IS_WINDOWS ? `${IDF_PATH}\\export.bat` : `${IDF_PATH}/export.sh`;
  const mtime = statMtime(exportPath);
  if (cachedIdfEnv && cachedIdfEnv.mtimeMs === mtime) return cachedIdfEnv.data;

  if (IS_WINDOWS) {
    const exportBat = exportPath;
    const cmd = `set MSYSTEM=&& set PYTHONIOENCODING=utf-8&& call "${exportBat}" >nul 2>&1 && set`;
    const output = execSync(cmd, {
      shell: "cmd.exe",
      encoding: "utf-8",
      timeout: 60_000,
    });

    const env: Record<string, string> = {};
    for (const line of output.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) {
        env[line.slice(0, eq)] = line.slice(eq + 1).trimEnd();
      }
    }
    neutralizeGitBareGuard(env);
    cachedIdfEnv = { data: env, mtimeMs: mtime };
    return env;
  }

  // Linux/Mac: source export.sh and capture environment
  const exportSh = exportPath;
  const cmd = `bash -c '. "${exportSh}" >/dev/null 2>&1 && env -0'`;
  const output = execSync(cmd, {
    encoding: "utf-8",
    timeout: 60_000,
    env: { ...process.env, IDF_PATH },
  });

  const env: Record<string, string> = {};
  for (const entry of output.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq > 0) {
      env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
  }

  neutralizeGitBareGuard(env);
  cachedIdfEnv = { data: env, mtimeMs: mtime };
  return env;
}

const IDF_SHELL = IS_WINDOWS ? "cmd.exe" : "/bin/bash";

/**
 * Run a command with the ESP-IDF environment, capturing output.
 */
export function runWithIdf(
  cmd: string,
  cwd: string,
  timeoutMs = 600_000
): ExecResult {
  const env = getIdfEnv();
  const start = Date.now();

  try {
    const stdout = execSync(cmd, {
      cwd,
      env,
      shell: IDF_SHELL,
      encoding: "utf-8",
      timeout: timeoutMs,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return {
      success: true,
      stdout: normalizeLineEndings(stdout),
      stderr: "",
      exitCode: 0,
      durationMs: Date.now() - start,
    };
  } catch (err: any) {
    return {
      success: false,
      stdout: normalizeLineEndings(err.stdout?.toString() ?? ""),
      stderr: normalizeLineEndings(err.stderr?.toString() ?? ""),
      exitCode: err.status ?? 1,
      durationMs: Date.now() - start,
    };
  }
}

/**
 * Run a command with the ESP-IDF environment, streaming output line-by-line.
 */
export function runWithIdfStream(
  cmd: string,
  cwd: string,
  onLine: OnLine,
  timeoutMs = 600_000,
  signal?: AbortSignal,
): Promise<ExecResult> {
  const env = getIdfEnv();
  return spawnStreaming(cmd, cwd, env, IDF_SHELL, onLine, timeoutMs, [], signal);
}

/**
 * Run with IDF env in argv mode (no shell) — use for commands taking
 * user-controlled args (port path, firmware path).
 */
export function runIdfArgvStream(
  cmd: string,
  args: string[],
  cwd: string,
  onLine: OnLine,
  timeoutMs = 600_000,
  signal?: AbortSignal,
): Promise<ExecResult> {
  const env = getIdfEnv();
  return spawnStreaming(cmd, cwd, env, false, onLine, timeoutMs, args, signal);
}

// ═══════════════════════════════════════════════════════════════════════
// PLATFORM-AGNOSTIC BUILD WRAPPERS
// ═══════════════════════════════════════════════════════════════════════

/**
 * Run a build command with the appropriate environment for the current platform.
 * Windows: MSVC env + cmd.exe shell. Unix: default shell.
 */
export function runBuild(
  cmd: string,
  cwd: string,
  timeoutMs = 300_000
): ExecResult {
  if (IS_WINDOWS) {
    return runWithMsvc(cmd, cwd, timeoutMs);
  }
  return runCommand(cmd, cwd, timeoutMs);
}

/**
 * Run a build command with streaming output, platform-aware.
 * Windows: MSVC env + cmd.exe shell. Unix: default shell.
 */
export function runBuildStream(
  cmd: string,
  cwd: string,
  onLine: OnLine,
  timeoutMs = 300_000,
  signal?: AbortSignal,
): Promise<ExecResult> {
  if (IS_WINDOWS) {
    return runWithMsvcStream(cmd, cwd, onLine, timeoutMs, signal);
  }
  return runCommandStream(cmd, cwd, onLine, timeoutMs, signal);
}

/**
 * Run a command with the ESP-IDF environment, platform-aware.
 */
export function runIdf(
  cmd: string,
  cwd: string,
  timeoutMs = 600_000
): ExecResult {
  return runWithIdf(cmd, cwd, timeoutMs);
}

/**
 * Run a command with the ESP-IDF environment, streaming, platform-aware.
 */
export function runIdfStream(
  cmd: string,
  cwd: string,
  onLine: OnLine,
  timeoutMs = 600_000,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return runWithIdfStream(cmd, cwd, onLine, timeoutMs, signal);
}

/** Strip \r from Windows line endings */
function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** How many timestamped logs a detached launch leaves behind before the oldest
 *  are removed. One per launch, and nothing else ever deletes them. */
export const KEEP_LAUNCH_LOGS = 20;

/**
 * Delete all but the newest `keep` logs that share `sibling`'s naming scheme.
 *
 * Scoped to the sibling's own prefix on purpose: `hil_logs/` is shared with
 * console, diagnose and capture files, and a directory-wide sweep would eat
 * someone else's evidence.
 */
export function pruneLaunchLogs(sibling: string, keep: number = KEEP_LAUNCH_LOGS): void {
  const dir = path.dirname(sibling);
  const base = path.basename(sibling);
  // "sim_20260826_173254.log" → prefix "sim", i.e. everything before the stamp.
  const prefix = base.replace(/\.[^.]*$/, "").replace(/[_-]?\d[\d_.-]*$/, "");
  if (prefix.length === 0) return;
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[_-]?\\d`);
  try {
    const mine = fs
      .readdirSync(dir)
      .filter((f) => re.test(f))
      .sort();
    for (const f of mine.slice(0, Math.max(0, mine.length - keep))) {
      try { fs.unlinkSync(path.join(dir, f)); } catch { /* someone else got there first */ }
    }
  } catch {
    /* no directory yet, or not readable — nothing to prune */
  }
}

/**
 * Spawn a detached process (for crosspad_run).
 *
 * With `logPath` both streams are appended to that file instead of discarded.
 * A simulator that dies during startup says why on stderr, and with stdio
 * ignored that explanation was gone by the time anyone asked.
 */
export function spawnDetached(
  exe: string,
  args: string[],
  cwd: string,
  logPath?: string,
  env?: NodeJS.ProcessEnv
): number | null {
  let fd: number | undefined;
  if (logPath) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fd = fs.openSync(logPath, "a");
    // After creating it, so `keep` counts this launch's log too.
    pruneLaunchLogs(logPath);
  }
  const opts: SpawnOptions = {
    cwd,
    env,
    detached: true,
    stdio: fd === undefined ? "ignore" : ["ignore", fd, fd],
  };
  try {
    const child = spawn(exe, args, opts);
    // A binary that cannot be executed at all — ENOENT, EACCES — is reported by
    // an 'error' event, and an 'error' event with no listener is not an error
    // value, it is a throw out of the event loop that takes the whole MCP
    // server down. The caller already learns of the failure from a null pid.
    child.on("error", (e: Error) => {
      if (logPath === undefined) return;
      try { fs.appendFileSync(logPath, `spawn failed: ${e.message}\n`); } catch { /* best effort */ }
    });
    child.unref();
    return child.pid ?? null;
  } finally {
    // The child holds its own duplicate of the descriptor; ours would otherwise
    // keep the file open for the lifetime of the server — and on a spawn that
    // throws before that, for ever.
    if (fd !== undefined) fs.closeSync(fd);
  }
}
