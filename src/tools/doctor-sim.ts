// crosspad_doctor's checks for building and running the desktop CrossPad, on
// Linux, macOS and Windows.
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import type { DoctorCheck } from "../hil/schemas.js";

export interface SimHost {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists(p: string): boolean;
  /** Whether `cmd --version` runs. */
  runs(cmd: string): boolean;
}

export const realSimHost = (): SimHost => ({
  platform: process.platform,
  env: process.env,
  exists: (p) => fs.existsSync(p),
  runs: (cmd) => spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 5000 }).status === 0,
});

function read(file: string): string {
  try { return fs.readFileSync(file, "utf-8"); } catch { return ""; }
}

/** The git directories under .git/modules (a module's may be nested by its path). */
function moduleDirs(dir: string, depth = 0): string[] {
  if (fs.existsSync(path.join(dir, "HEAD"))) return [dir];
  if (depth > 3) return [];
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.filter((e) => e.isDirectory()).flatMap((e) => moduleDirs(path.join(dir, e.name), depth + 1));
}

/**
 * Submodules in place, and the trap of worktrees: `git submodule update|sync|init`
 * in a worktree whose submodules are themselves worktrees rewrites core.worktree
 * in the shared .git/modules, and the main checkout stops working.
 */
export function submodulesCheck(root: string): DoctorCheck {
  const subs = [...read(path.join(root, ".gitmodules")).matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map((m) => m[1]);
  const worktreeSubs = subs.filter((s) => /[\\/]modules[\\/].*[\\/]worktrees[\\/]/.test(read(path.join(root, s, ".git"))));
  const strayed = moduleDirs(path.join(root, ".git", "modules")).flatMap((dir) => {
    const to = /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(read(path.join(dir, "config")))?.[1];
    const inside = to && !path.relative(root, path.resolve(dir, to)).startsWith("..");
    return to && !inside ? [{ dir, to }] : [];
  });
  const missing = subs.filter((s) => !fs.existsSync(path.join(root, s, ".git")));
  if (strayed.length > 0) {
    return {
      name: "sim_submodules",
      ok: false,
      detail: `core.worktree points outside this checkout (a submodule command was run in a worktree): ${strayed.map((s) => `${path.relative(root, s.dir)} -> ${s.to}`).join(", ")}`,
      fix: "In each of those config files set core.worktree back to the submodule's relative path in this checkout (its .git file names the module directory).",
    };
  }
  return {
    name: "sim_submodules",
    ok: missing.length === 0,
    detail: missing.length > 0
      ? `not checked out: ${missing.join(", ")}`
      : `${subs.length} in place${worktreeSubs.length > 0 ? `; ${worktreeSubs.join(", ")} are worktrees: never run git submodule update|sync|init here, move them with git -C <sub> fetch && git -C <sub> checkout` : ""}`,
    fix: missing.length > 0 ? `git -C ${root} submodule update --init --recursive (a plain clone only, not a worktree)` : "",
  };
}

export function simHostChecks(root: string, h: SimHost): DoctorCheck[] {
  const win = h.platform === "win32";
  const mac = h.platform === "darwin";
  const tools = ["cmake", "ninja"].filter((t) => !h.runs(t));
  const vcpkg = h.env.VCPKG_ROOT || "C:/vcpkg";
  const sdl = win
    ? [path.join(vcpkg, "installed", "x64-windows", "include", "SDL2", "SDL.h")]
    : (mac ? ["/opt/homebrew", "/usr/local"] : ["/usr", "/usr/local"]).map((p) => `${p}/include/SDL2/SDL.h`);
  const hasSdl = sdl.some((p) => h.exists(p));
  const python = h.env.CROSSPAD_PYTHON || (win ? "python" : "python3");
  const hasPython = h.runs(python);
  const checks: DoctorCheck[] = [
    {
      name: "sim_build_tools",
      ok: tools.length === 0,
      detail: tools.length === 0 ? "cmake and ninja on PATH" : `not on PATH: ${tools.join(", ")}`,
      fix: tools.length === 0 ? "" : win ? "Install CMake and Ninja (both ship with Visual Studio's C++ workload; use its x64 Native Tools prompt)." : mac ? `brew install ${tools.join(" ")}` : "sudo apt install cmake ninja-build",
    },
    {
      name: "sim_sdl2",
      ok: hasSdl,
      detail: hasSdl ? "SDL2 headers found" : `no SDL2 headers at ${sdl.join(" or ")}`,
      fix: hasSdl ? "" : win ? "vcpkg install sdl2:x64-windows" : mac ? "brew install sdl2" : "sudo apt install libsdl2-dev",
    },
    {
      name: "sim_python",
      ok: hasPython,
      detail: hasPython ? `${python} runs (runtime apps written in Python)` : `cannot run ${python}: Python runtime apps will not start`,
      fix: hasPython ? "" : "Install Python 3, or set CROSSPAD_PYTHON.",
    },
  ];
  if (h.exists(root)) checks.push(submodulesCheck(root));
  return checks;
}
