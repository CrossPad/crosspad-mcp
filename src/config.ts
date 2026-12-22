import fs from "fs";
import path from "path";
import os from "os";
import { userConfigPath } from "./utils/userConfig.js";

export const IS_WINDOWS = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";

// ═══════════════════════════════════════════════════════════════════════
// BASE PATH — only used as fallback when per-repo env vars are not set
// ═══════════════════════════════════════════════════════════════════════

export const GIT_DIR = process.env.CROSSPAD_GIT_DIR || path.join(os.homedir(), "GIT");

// ═══════════════════════════════════════════════════════════════════════
// PER-REPO PATHS — each overridable via its own env var
// Env var takes priority → then flat layout ($GIT_DIR/<name>)
// ═══════════════════════════════════════════════════════════════════════

export const CROSSPAD_PC_ROOT =
  process.env.CROSSPAD_PC_ROOT || path.join(GIT_DIR, "crosspad-pc");

export const CROSSPAD_IDF_ROOT =
  process.env.CROSSPAD_IDF_ROOT || path.join(GIT_DIR, "platform-idf");

const CROSSPAD_ARDUINO_ROOT =
  process.env.CROSSPAD_ARDUINO_ROOT || path.join(GIT_DIR, "ESP32-S3");

const CROSSPAD_CORE_ROOT =
  process.env.CROSSPAD_CORE_ROOT || path.join(GIT_DIR, "crosspad-core");

const CROSSPAD_GUI_ROOT =
  process.env.CROSSPAD_GUI_ROOT || path.join(GIT_DIR, "crosspad-gui");

// STM32 firmware (CrossPad r20 single-board target). Separate repo, not a
// submodule of the others — but its code (sleep/power/reg-map/charger) is part
// of day-to-day development, so symbol search / repo status should cover it.
// Default folder is the GitHub repo name (what `git clone` creates); machines
// that cloned it under the older local name CrossPad_STM32_r20 keep working.
export const STM_REPO_NAME = "CrossPad_STM32_r2";
const STM_REPO_LEGACY_NAME = "CrossPad_STM32_r20";

/** Env var → $GIT_DIR/CrossPad_STM32_r2 → legacy $GIT_DIR/CrossPad_STM32_r20 (only if it alone exists). */
export function resolveStmRoot(
  env: NodeJS.ProcessEnv = process.env,
  gitDir: string = GIT_DIR,
  exists: (p: string) => boolean = fs.existsSync,
): string {
  if (env.CROSSPAD_STM_ROOT) return env.CROSSPAD_STM_ROOT;
  const primary = path.join(gitDir, STM_REPO_NAME);
  const legacy = path.join(gitDir, STM_REPO_LEGACY_NAME);
  return !exists(primary) && exists(legacy) ? legacy : primary;
}

export const CROSSPAD_STM_ROOT = resolveStmRoot();

export const CROSSPAD_HIL_ROOT =
  process.env.CROSSPAD_HIL_ROOT || path.join(GIT_DIR, "crosspad-hil");

// Trace defaults (overridable later via user config at call sites).
export const STM_ELF_DEFAULT = path.join(CROSSPAD_STM_ROOT, "build", "Debug", "CrossPad_STM32_r20.elf");
export const TRACE_DIR_DEFAULT = path.join(CROSSPAD_STM_ROOT, "traces");

// ─── STM32 build / flash ─────────────────────────────────────────────────
// CMake project name (artifact basename) and the CMakePresets.json preset
// names. binaryDir is build/<preset> per the preset's `binaryDir` template.
export const STM_PROJECT_NAME = "CrossPad_STM32_r20";
// Flash base address — STM32G0 internal flash origin (matches the *.ld linker
// script ORIGIN and the STM32_Programmer_CLI invocations in CLAUDE.md).
export const STM_FLASH_ADDR = "0x08000000";

export type StmPreset = "Debug" | "Release";

/** Build directory for a preset: <repo>/build/<preset>. */
export function stmBuildDir(preset: StmPreset): string {
  return path.join(CROSSPAD_STM_ROOT, "build", preset);
}

/** Artifact path for a preset, e.g. build/Debug/CrossPad_STM32_r20.elf. */
export function stmArtifact(preset: StmPreset, ext: "elf" | "bin" | "hex"): string {
  return path.join(stmBuildDir(preset), `${STM_PROJECT_NAME}.${ext}`);
}


// ═══════════════════════════════════════════════════════════════════════
// ESP-IDF SDK PATH — fallback chain
// ═══════════════════════════════════════════════════════════════════════

function findIdfPath(): string {
  if (process.env.IDF_PATH) return process.env.IDF_PATH;

  const candidates = [
    path.join(os.homedir(), "esp", "esp-idf"),
    path.join(os.homedir(), "esp", "v5.5.4", "esp-idf"),
    path.join(os.homedir(), "esp", "v5.5", "esp-idf"),
  ];

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  return path.join(os.homedir(), "esp", "esp-idf");
}

export const IDF_PATH = findIdfPath();

// ═══════════════════════════════════════════════════════════════════════
// MSVC / VCPKG — Windows-only build tools
// ═══════════════════════════════════════════════════════════════════════

export const VCVARSALL =
  process.env.VCVARSALL ||
  "C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\VC\\Auxiliary\\Build\\vcvarsall.bat";

const defaultVcpkgRoot = IS_WINDOWS ? "C:/vcpkg" : path.join(os.homedir(), "vcpkg");
const vcpkgRoot = process.env.VCPKG_ROOT || defaultVcpkgRoot;
export const VCPKG_TOOLCHAIN = path.join(vcpkgRoot, "scripts", "buildsystems", "vcpkg.cmake");

// ═══════════════════════════════════════════════════════════════════════
// PC SIMULATOR PATHS
// ═══════════════════════════════════════════════════════════════════════

export const BUILD_DIR = path.join(CROSSPAD_PC_ROOT, "build");

const EXE_EXT = IS_WINDOWS ? ".exe" : "";
export const BIN_EXE = path.join(CROSSPAD_PC_ROOT, "bin", `CrossPad${EXE_EXT}`);

/** Where crosspad-pc's installers put CrossPad. */
export function installedSimPaths(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === "darwin") {
    return ["/Applications", path.join(os.homedir(), "Applications")].map((d) => `${d}/CrossPad.app/Contents/MacOS/CrossPad`);
  }
  if (platform === "win32") {
    return env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, "Programs", "CrossPad", "CrossPad.exe")] : [];
  }
  return ["/usr/bin/CrossPad"];
}

/** A simulator the server finds itself, by name: never a path from a caller. */
export const SIM_NAME = /^[a-z0-9_-]{1,32}$/;

/**
 * "build" is the checkout's bin/CrossPad, "installed" an installed copy, another
 * name bin/CrossPad-<name> there (a firmware kit, a copy kept from before a
 * change). Without a name: CROSSPAD_BIN, the build, an installed one.
 */
export function resolveSimBinary(name?: string): string {
  const installed = () => installedSimPaths().find((p) => fs.existsSync(p));
  if (name === undefined) return process.env.CROSSPAD_BIN || (fs.existsSync(BIN_EXE) ? BIN_EXE : installed() ?? BIN_EXE);
  if (!SIM_NAME.test(name)) throw new Error(`not a simulator's name: ${name}`);
  if (name === "build") return BIN_EXE;
  if (name === "installed") return installed() ?? installedSimPaths()[0] ?? BIN_EXE;
  return path.join(CROSSPAD_PC_ROOT, "bin", `CrossPad-${name}${EXE_EXT}`);
}

/**
 * A directory of this user's alone beside the server's config: a name under the
 * temp dir could be prepared by somebody else.
 */
export function privateDir(name: string, uid: number | undefined = process.getuid?.()): string {
  const dir = path.join(path.dirname(userConfigPath()), name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) throw new Error(`${dir} is not a directory of this user's`);
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** The profile of a test instance (CROSSPAD_PROFILE_DIR), by its name. */
export function instanceProfile(name: string): string {
  if (!/^[a-z0-9-]{1,32}$/.test(name)) throw new Error(`not an instance name: ${name}`);
  return privateDir(path.join("instances", name));
}

/** Where the simulator's logs and screenshots go: the checkout, or with an installed build only a private directory. */
export function simWorkDir(): string {
  return fs.existsSync(CROSSPAD_PC_ROOT) ? CROSSPAD_PC_ROOT : privateDir("sim");
}

// ═══════════════════════════════════════════════════════════════════════
// REPOS — dynamic discovery from per-repo paths, cached
// ═══════════════════════════════════════════════════════════════════════

/** Maps repo name → resolved path (from env vars or flat layout default) */
const REPO_CANDIDATES: Record<string, string> = {
  "crosspad-core": CROSSPAD_CORE_ROOT,
  "crosspad-gui": CROSSPAD_GUI_ROOT,
  "crosspad-pc": CROSSPAD_PC_ROOT,
  "platform-idf": CROSSPAD_IDF_ROOT,
  "ESP32-S3": CROSSPAD_ARDUINO_ROOT,
  "stm32-r20": CROSSPAD_STM_ROOT,
  "crosspad-hil": CROSSPAD_HIL_ROOT,
};

let cachedRepos: Record<string, string> | null = null;

/** Returns only repos that actually exist on disk. Cached for server lifetime. */
export function getRepos(): Record<string, string> {
  if (cachedRepos) return cachedRepos;

  const found: Record<string, string> = {};
  for (const [name, repoPath] of Object.entries(REPO_CANDIDATES)) {
    if (fs.existsSync(repoPath)) {
      found[name] = repoPath;
    }
  }

  cachedRepos = found;
  return found;
}

// Legacy compat
export const REPOS = REPO_CANDIDATES;

/** One line per repo: what it is for. */
const REPO_ROLES: Record<string, string> = {
  "crosspad-core": "portable C++ core (interfaces, pad/event/settings logic)",
  "crosspad-gui": "LVGL UI framework shared by the firmware and the simulator",
  "crosspad-pc": "PC simulator (SDL + LVGL)",
  "platform-idf": "ESP-IDF firmware for the ESP32-S3 board",
  "ESP32-S3": "Arduino firmware for the ESP32-S3 board",
  "stm32-r20": "STM32 co-processor firmware (pads, power, charger)",
  "crosspad-hil": "hardware-in-the-loop test suite (crosspad-hil)",
};

/** The env var that overrides each repo's location. */
const REPO_ENV_VARS: Record<string, string> = {
  "crosspad-core": "CROSSPAD_CORE_ROOT",
  "crosspad-gui": "CROSSPAD_GUI_ROOT",
  "crosspad-pc": "CROSSPAD_PC_ROOT",
  "platform-idf": "CROSSPAD_IDF_ROOT",
  "ESP32-S3": "CROSSPAD_ARDUINO_ROOT",
  "stm32-r20": "CROSSPAD_STM_ROOT",
  "crosspad-hil": "CROSSPAD_HIL_ROOT",
};

export interface KnownRepo {
  name: string;
  role: string;
  path: string;
  /** `env`: the repo's CROSSPAD_*_ROOT variable named it; `default`: $CROSSPAD_GIT_DIR (or ~/GIT) + the repo's folder. */
  path_source: "env" | "default";
}

/** Every repo the server knows, cloned or not, with where it looks for it. */
export function getKnownRepos(env: NodeJS.ProcessEnv = process.env): KnownRepo[] {
  return Object.entries(REPO_CANDIDATES).map(([name, repoPath]) => ({
    name,
    role: REPO_ROLES[name] ?? "",
    path: repoPath,
    path_source: env[REPO_ENV_VARS[name]] ? "env" : "default",
  }));
}

// ═══════════════════════════════════════════════════════════════════════
// CROSSPAD-CORE RESOLUTION — finds crosspad-core wherever it lives
// ═══════════════════════════════════════════════════════════════════════

let cachedCrosspadCorePath: string | null | undefined = undefined;

function readSubmodulePathsFromGitmodules(parentRoot: string): Record<string, string> {
  const gitmodules = path.join(parentRoot, ".gitmodules");
  if (!fs.existsSync(gitmodules)) return {};
  const out: Record<string, string> = {};
  try {
    const content = fs.readFileSync(gitmodules, "utf-8");
    const blocks = content.split(/\[submodule\s+"([^"]+)"\]/);
    for (let i = 1; i < blocks.length; i += 2) {
      const name = blocks[i];
      const body = blocks[i + 1] ?? "";
      const pathMatch = body.match(/^\s*path\s*=\s*(.+)$/m);
      if (pathMatch) out[name] = pathMatch[1].trim();
    }
  } catch {
    // ignore
  }
  return out;
}

/**
 * Resolve the crosspad-core path. Checks:
 * 1. Standalone repo ($CROSSPAD_CORE_ROOT or $GIT_DIR/crosspad-core)
 * 2. Submodule inside any parent repo (path resolved from .gitmodules)
 * 3. Common conventional fallback paths.
 * Returns null if not found anywhere.
 */
export function resolveCrosspadCore(): string | null {
  if (cachedCrosspadCorePath !== undefined) return cachedCrosspadCorePath;

  const candidates: string[] = [CROSSPAD_CORE_ROOT];

  for (const parentRoot of [CROSSPAD_IDF_ROOT, CROSSPAD_PC_ROOT, CROSSPAD_ARDUINO_ROOT]) {
    const subs = readSubmodulePathsFromGitmodules(parentRoot);
    // Match by exact name first, then by path basename (handles
    // [submodule "components/crosspad-core"] in platform-idf).
    const direct = subs["crosspad-core"];
    if (direct) {
      candidates.push(path.join(parentRoot, direct));
      continue;
    }
    for (const [, p] of Object.entries(subs)) {
      if (path.basename(p) === "crosspad-core") {
        candidates.push(path.join(parentRoot, p));
      }
    }
  }

  // Conventional fallbacks
  candidates.push(
    path.join(CROSSPAD_IDF_ROOT, "components", "crosspad-core"),
    path.join(CROSSPAD_PC_ROOT, "lib", "crosspad-core"),
    path.join(CROSSPAD_PC_ROOT, "crosspad-core"),
    path.join(CROSSPAD_ARDUINO_ROOT, "lib", "crosspad-core"),
  );

  for (const p of candidates) {
    if (fs.existsSync(path.join(p, "include", "crosspad"))) {
      cachedCrosspadCorePath = p;
      return p;
    }
  }

  cachedCrosspadCorePath = null;
  return null;
}

// ═══════════════════════════════════════════════════════════════════════
// VENDORED SHARED-LIB DISCOVERY — crosspad-core / crosspad-gui are vendored
// as separate, unlinked submodule checkouts in each platform repo (see
// reference/repos.md "triple checkout" warning). Callers that need to WRITE
// to one of these (e.g. crosspad_commit) must know ALL copies exist rather
// than silently picking one — picking wrong silently reintroduces the exact
// "edited the wrong checkout" trap this ecosystem has already hit.
// ═══════════════════════════════════════════════════════════════════════

export interface VendoredCopy {
  /** Which platform repo embeds this copy, e.g. "platform-idf". */
  parentRepo: string;
  /** Absolute path to the vendored submodule checkout. */
  path: string;
}

/**
 * Find every on-disk checkout of a vendored shared library ("crosspad-core"
 * or "crosspad-gui") across all known platform repos, via each repo's
 * .gitmodules. Does NOT include a standalone $CROSSPAD_*_ROOT checkout —
 * callers should check that separately (it's the unambiguous case).
 */
export function findVendoredCopies(name: "crosspad-core" | "crosspad-gui"): VendoredCopy[] {
  const found: VendoredCopy[] = [];
  const parents: Array<[string, string]> = [
    ["platform-idf", CROSSPAD_IDF_ROOT],
    ["crosspad-pc", CROSSPAD_PC_ROOT],
    ["ESP32-S3", CROSSPAD_ARDUINO_ROOT],
  ];

  for (const [label, parentRoot] of parents) {
    const subs = readSubmodulePathsFromGitmodules(parentRoot);
    let subPath = subs[name] ?? null;
    if (!subPath) {
      for (const [, p] of Object.entries(subs)) {
        if (path.basename(p) === name) {
          subPath = p;
          break;
        }
      }
    }
    if (!subPath) continue;

    const full = path.join(parentRoot, subPath);
    if (fs.existsSync(path.join(full, ".git"))) {
      found.push({ parentRepo: label, path: full });
    }
  }

  return found;
}
