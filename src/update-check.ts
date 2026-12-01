// A background check, at most once a day, for a newer crosspad-mcp-server on npm.
//
// The server never updates itself (the client has to restart it, and the plugin
// pins the server to its own version). It finds out, remembers it for the
// process, and says so once: in `crosspad_doctor` and as the `notice` on the
// first successful tool result, with the command that fits how this copy was
// installed. The check must never delay startup, never write to stdout (the MCP
// channel), never throw and stay silent when offline.
import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { userConfigPath } from "./utils/userConfig.js";
import { releaseNotesUrl } from "./docs-links.js";

export type InstallKind = "plugin" | "npx" | "npm" | "checkout";

export interface UpdateInfo {
  current: string;
  latest: string;
  checked_at: string;
  how: string;
}

const PACKAGE = "crosspad-mcp-server";
const REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE}/latest`;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 3000;
const NOTICE_MAX = 400;

// ── how this copy was installed ──

/** The directory of the package the entry file belongs to: the nearest one up with a package.json. */
function packageDir(entryFile: string): string {
  let dir = path.dirname(entryFile);
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return path.dirname(path.dirname(entryFile));
}

/** npm's npx cache keeps a package at `.../_npx/<hash>/node_modules/<pkg>`: match the segment, not the letters. */
export function inNpxCache(dir: string): boolean {
  return real(dir).split(/[\\/]/).includes("_npx");
}

export function installKind(entryFile: string, env: NodeJS.ProcessEnv): InstallKind {
  if (env.CROSSPAD_MCP_INSTALL === "plugin") return "plugin";
  if (inNpxCache(packageDir(entryFile))) return "npx";
  if (fs.existsSync(path.join(packageDir(entryFile), ".git"))) return "checkout";
  return "npm";
}

/** Characters a path may hold to go into a command: nothing here needs escaping in either quote form. */
const SAFE_PATH = /^[A-Za-z0-9_.\-/\\:@+,=~ ]+$/;

export function isSafePath(p: string): boolean {
  // A trailing backslash would escape the closing double quote on Windows (`"X:\"`).
  return SAFE_PATH.test(p) && !p.endsWith("\\");
}

/** The path as it goes into a command: one trailing `/` dropped (not from `/` or a drive root like `C:/`), or null when it is not safe to print. */
export function commandPath(p: string): string | null {
  const t = p.length > 1 && p.endsWith("/") && !/^[A-Za-z]:\/$/.test(p) ? p.slice(0, -1) : p;
  return isSafePath(t) ? t : null;
}

/** A safe path as one shell word: double quotes on Windows, single quotes elsewhere. Callers check isSafePath first. */
export function quote(p: string): string {
  return process.platform === "win32" ? `"${p}"` : `'${p}'`;
}

function real(p: string): string {
  try { return fs.realpathSync(p); } catch { return p; }
}

/** Two directory paths name the same place: Windows paths differ only by case (`C:\\Users` vs `c:\\users`) and by separator. */
export function samePath(a: string, b: string, platform: string = process.platform): boolean {
  if (platform !== "win32") return a === b;
  const norm = (p: string) => path.win32.normalize(p).replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** True when `nodeModules` is where `npm install -g` puts packages for the node at `execPath` (no npm call). */
function isGlobalNodeModules(nodeModules: string, execPath: string): boolean {
  const binDir = path.dirname(real(execPath));
  const candidates = process.platform === "win32"
    ? [path.join(binDir, "node_modules")]
    : [path.join(path.dirname(binDir), "lib", "node_modules")];
  const here = real(nodeModules);
  return candidates.some((c) => samePath(real(c), here));
}

function pathFreeText(kind: InstallKind): string {
  return kind === "checkout"
    ? "in the directory this server was checked out in run git pull && npm ci && npm run build, then restart the MCP connection"
    : "npm install crosspad-mcp-server@latest in the directory that holds this server's node_modules, then restart the MCP connection";
}

const HOW_MAX = 600; // the doctor's output schema

export function updateInstructions(kind: InstallKind, entryFile: string, execPath: string = process.execPath): string {
  const how = instructionsFor(kind, entryFile, execPath);
  // A path so long that the text would fail the schema: say what to do without it.
  return how.length <= HOW_MAX ? how : pathFreeText(kind);
}

function instructionsFor(kind: InstallKind, entryFile: string, execPath: string): string {
  if (kind === "plugin") {
    return "update the crosspad plugin from the marketplace it was installed from (the plugin installs the matching server on its next start), then restart the MCP connection";
  }
  if (kind === "npx") {
    return "restart the MCP connection with `npx -y crosspad-mcp-server@latest` as the server command (a fixed install started by `node` starts quicker: skills/crosspad/reference/install.md)";
  }
  const dir = packageDir(entryFile);
  const pathFree = pathFreeText(kind);
  if (kind === "checkout") {
    const safeDir = commandPath(dir);
    if (safeDir === null) return pathFree;
    return `in ${quote(safeDir)} run git pull && npm ci && npm run build, then restart the MCP connection`;
  }
  const nodeModules = path.dirname(dir);
  if (path.basename(nodeModules) === "node_modules" && isGlobalNodeModules(nodeModules, execPath)) {
    return `npm install -g ${PACKAGE}@latest, then restart the MCP connection`;
  }
  const prefix = path.basename(nodeModules) === "node_modules" ? path.dirname(nodeModules) : dir;
  const safePrefix = commandPath(prefix);
  if (safePrefix === null) return pathFree;
  return `npm install --prefix ${quote(safePrefix)} ${PACKAGE}@latest, then restart the MCP connection`;
}

// ── versions ──

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
const ANY = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

/** true only when `latest` is a plain release higher than `current` (a suffix on `current` is dropped). */
export function isNewer(latest: unknown, current: unknown): boolean {
  if (typeof latest !== "string" || typeof current !== "string") return false;
  const l = RELEASE.exec(latest.trim());
  const c = ANY.exec(current.trim());
  if (!l || !c) return false;
  for (let i = 1; i <= 3; i++) {
    const d = Number(l[i]) - Number(c[i]);
    if (d !== 0) return d > 0;
  }
  return false;
}

// ── the cache ──

/** checked_at: the last attempt (the retry gate); confirmed_at: when `latest` was last confirmed (absent in older files: checked_at). */
interface Cache { checked_at: string; latest: string | null; ok: boolean; confirmed_at?: string }

function readCache(file: string): Cache | null {
  try {
    const o = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Cache>;
    if (!o || typeof o.checked_at !== "string" || Number.isNaN(Date.parse(o.checked_at)) || typeof o.ok !== "boolean") return null;
    if (o.latest !== null && typeof o.latest !== "string") return null;
    const confirmed = typeof o.confirmed_at === "string" && !Number.isNaN(Date.parse(o.confirmed_at)) ? o.confirmed_at : undefined;
    return { checked_at: o.checked_at, latest: o.latest, ok: o.ok, ...(confirmed ? { confirmed_at: confirmed } : {}) };
  } catch {
    return null;
  }
}

/** Temp file + rename in the same directory; never throws (an unwritable directory just means a re-check next start). */
function writeCache(file: string, cache: Cache): void {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(cache) + "\n");
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
  }
}

export function defaultCacheFile(): string {
  return path.join(path.dirname(userConfigPath()), "update-check.json");
}

// ── the check ──

export interface CheckOptions {
  current: string;
  cacheFile: string;
  now: () => number;
  fetchLatest: () => Promise<string>;
  intervalMs?: number;
  /** the server's entry file; decides the instruction text (default: this module's own file) */
  entryFile?: string;
  env?: NodeJS.ProcessEnv;
  /** called with the reason when the request failed (CROSSPAD_MCP_DEBUG); never needed otherwise */
  onFail?: (e: unknown) => void;
}

export async function checkForUpdate(o: CheckOptions): Promise<UpdateInfo | null> {
  const now = o.now();
  const interval = o.intervalMs ?? DAY_MS;
  let latest: string | null = null;
  const attemptAt = new Date(now).toISOString();

  const cached = readCache(o.cacheFile);
  const age = cached ? now - Date.parse(cached.checked_at) : NaN;
  // What an earlier successful check found survives a failed one: an offline machine still knows.
  const known = cached?.latest ?? null;
  const knownAt = cached?.confirmed_at ?? cached?.checked_at ?? attemptAt;
  let confirmedAt = knownAt;
  // A cache from the future (the clock moved back) is stale, not fresh forever.
  if (cached && age >= 0 && age < (cached.ok ? interval : Math.min(RETRY_MS, interval))) {
    latest = known;
  } else {
    let ok = false;
    try {
      const v = await o.fetchLatest();
      if (typeof v === "string" && ANY.test(v.trim())) { latest = v.trim(); ok = true; confirmedAt = attemptAt; }
      else o.onFail?.(new Error("not a version"));
    } catch (e) { /* offline, timeout, bad body: remembered below */ o.onFail?.(e); }
    if (!ok) latest = known;
    writeCache(o.cacheFile, { checked_at: attemptAt, latest, ok, ...(latest ? { confirmed_at: confirmedAt } : {}) });
  }

  if (!latest || !isNewer(latest, o.current)) return null;
  const entry = o.entryFile ?? fileURLToPath(import.meta.url);
  const kind = installKind(entry, o.env ?? process.env);
  return { current: o.current, latest, checked_at: confirmedAt, how: updateInstructions(kind, entry) };
}

const BODY_MAX = 64 * 1024;

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const dec = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + dec.decode();
    size += value.byteLength;
    if (size > BODY_MAX) { await reader.cancel().catch(() => {}); throw new Error("registry answer too large"); }
    text += dec.decode(value, { stream: true });
  }
}

/** One GET for the package's latest version: no query, no cookies, only an accept and a user-agent naming this server. */
export async function fetchLatestFromRegistry(currentVersion: string): Promise<string> {
  const res = await fetch(REGISTRY_URL, {
    method: "GET",
    headers: { accept: "application/json", "user-agent": `${PACKAGE}/${currentVersion}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (res.status !== 200) throw new Error(`registry answered ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > BODY_MAX) throw new Error("registry answer too large");
  const text = await readCapped(res);
  const body = JSON.parse(text) as { version?: unknown };
  if (typeof body?.version !== "string") throw new Error("no version in the registry answer");
  return body.version;
}

// ── process-wide state ──

let known: UpdateInfo | null = null;
let noticeSent = false;

export function knownUpdate(): UpdateInfo | null {
  return known;
}

const NOTICE_FALLBACK = "To update: call crosspad_doctor, its `update.how` has the exact command.";

/** The one-line notice, or null when no update is known or it was already attached. */
export function pendingUpdateNotice(): string | null {
  if (!known || noticeSent) return null;
  const head = `crosspad-mcp ${known.latest} is available (this is ${known.current}). Tell the user; do not update by yourself.`;
  const full = `${head} To update: ${known.how}`;
  // The release notes go last and only whole: a link that would not fit is dropped, never cut.
  const withNotes = `${full}. Release notes: ${releaseNotesUrl(known.latest)}`;
  if (withNotes.length <= NOTICE_MAX) return withNotes;
  // A truncated command would be a wrong one: a very long path gets a pointer to the full text in the doctor.
  return full.length <= NOTICE_MAX ? full : `${head} ${NOTICE_FALLBACK}`.slice(0, NOTICE_MAX);
}

export function markNoticeSent(): void {
  noticeSent = true;
}

/** @internal test-only */
export function _setUpdateForTest(info: UpdateInfo | null): void {
  known = info;
  noticeSent = false;
}

// ── start ──

export interface StartDeps {
  current?: string;
  cacheFile?: string;
  now?: () => number;
  /** injected by tests; when absent the real registry request is used (and refused under a test runner or CI) */
  fetchLatest?: () => Promise<string>;
  entryFile?: string;
}

/** CI counts as set unless it is empty, "0" or "false" (any case). */
export function ciSet(env: NodeJS.ProcessEnv): boolean {
  const v = (env.CI ?? "").trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false";
}

function underTestRunner(env: NodeJS.ProcessEnv): boolean {
  return [env, process.env].some((e) => !!e.VITEST || e.NODE_ENV === "test");
}

/**
 * Starts the check without waiting for it. A no-op with CROSSPAD_MCP_UPDATE_CHECK=0;
 * the real request is also never made under a test runner or with CI set.
 * Nothing it does can throw or reject into the caller.
 */
export function startUpdateCheck(env: NodeJS.ProcessEnv, deps: StartDeps = {}): void {
  try {
    if (env.CROSSPAD_MCP_UPDATE_CHECK === "0") return;
    if (!deps.fetchLatest && (underTestRunner(env) || ciSet(env))) return;
    const current = deps.current ?? (createRequire(import.meta.url)("../package.json") as { version: string }).version;
    const entryFile = deps.entryFile ?? fileURLToPath(import.meta.url);
    const run = checkForUpdate({
      current,
      cacheFile: deps.cacheFile ?? defaultCacheFile(),
      now: deps.now ?? Date.now,
      fetchLatest: deps.fetchLatest ?? (() => fetchLatestFromRegistry(current)),
      entryFile,
      env,
      onFail: env.CROSSPAD_MCP_DEBUG ? (e) => console.error(`crosspad-mcp: update check failed: ${e instanceof Error ? e.message : String(e)}`) : undefined,
    });
    void run.then((info) => {
      if (!info) return;
      known = info;
      noticeSent = false;
      console.error(`crosspad-mcp: ${info.latest} is available (this is ${info.current}); see crosspad_doctor`);
    }).catch(() => { /* checkForUpdate does not reject; nothing here may either */ });
  } catch {
    /* the check is optional: never let it reach the server */
  }
}

