import { describe, it, expect, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { simHostChecks, submodulesCheck, type SimHost } from "./doctor-sim.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** A checkout with one submodule, `lib/gui`, whose module's core.worktree is `worktree`. */
function checkout(worktree: string, gitFile = "gitdir: ../../.git/modules/gui\n"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-doctor-"));
  dirs.push(root);
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  put(".gitmodules", '[submodule "gui"]\n\tpath = lib/gui\n');
  put("lib/gui/.git", gitFile);
  put(".git/modules/gui/HEAD", "ref: refs/heads/main\n");
  put(".git/modules/gui/config", `[core]\n\tworktree = ${worktree}\n`);
  return root;
}

describe("submodulesCheck", () => {
  it("passes a healthy checkout", () => {
    expect(submodulesCheck(checkout("../../../lib/gui"))).toMatchObject({ ok: true, fix: "" });
  });
  it("fails when core.worktree was rewritten into a worktree elsewhere", () => {
    const c = submodulesCheck(checkout("../../../../_wt/x/lib/gui"));
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("_wt/x/lib/gui");
  });
  it("warns in a worktree whose submodules are worktrees", () => {
    const root = checkout("../../../lib/gui", "gitdir: /src/pc/.git/modules/gui/worktrees/gui2\n");
    expect(submodulesCheck(root).detail).toMatch(/never run git submodule update/);
  });
  it("names a submodule that is not checked out", () => {
    const root = checkout("../../../lib/gui");
    fs.rmSync(path.join(root, "lib/gui/.git"));
    expect(submodulesCheck(root)).toMatchObject({ ok: false, detail: "not checked out: lib/gui" });
  });
});

describe("simHostChecks", () => {
  const host = (platform: NodeJS.Platform): SimHost => ({ platform, env: {}, exists: () => false, runs: () => false });
  it.each([
    ["linux", "libsdl2-dev"],
    ["darwin", "brew install sdl2"],
    ["win32", "vcpkg install sdl2"],
  ] as const)("on %s says how to get SDL2", (platform, fix) => {
    const checks = simHostChecks("/nowhere", host(platform));
    expect(checks.map((c) => c.name)).toEqual(["sim_build_tools", "sim_sdl2", "sim_python"]);
    expect(checks[1].fix).toContain(fix);
  });
});
