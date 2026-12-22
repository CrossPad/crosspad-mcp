import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { decide } from "../policy/policy.js";
import { assertOwnPath } from "../utils/paths.js";
import { runRuntimeApps } from "./runtime-apps.js";

/** A directory of this test's own, under the allowed temp-dir prefix. */
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-policy-"));
const readOnly = { mode: "readonly" as const, rules: [] };

describe("what a caller may have run or written", () => {
  it("--read-only starts no program of the caller's choosing", () => {
    expect(decide(readOnly, "crosspad_apps", { action: "list", platform: "runtime" })).toBe("allow");
    expect(decide(readOnly, "crosspad_apps", { action: "list", platform: "runtime", binary: "/x" })).toBe("hidden");
    expect(decide(readOnly, "crosspad_apps", { action: "install", platform: "runtime" })).toBe("hidden");
    expect(decide(readOnly, "crosspad_run", { binary: "/x" })).toBe("hidden");
  });

  it.each([
    ["binary", { action: "list" as const, binary: "/bin/sh" }],
    ["profile_dir", { action: "remove" as const, app_name: "x", profile_dir: "/etc", binary: process.execPath }],
    ["path", { action: "install" as const, path: "/etc" }],
    ["path", { action: "new" as const, app_name: "x", path: "/etc/x" }],
  ])("refuses a %s outside the allowed paths", async (_name, args) => {
    const run = async () => {
      const own = scratch();
      const binary = path.join(own, "CrossPad");
      fs.writeFileSync(binary, "--install-app --remove-app --list-apps", { mode: 0o755 });
      return runRuntimeApps({ binary, ...args } as Parameters<typeof runRuntimeApps>[0]);
    };
    // "new" looks for its template first, which this machine has not got.
    if (args.action === "new") expect(await run()).toMatchObject({ error: { code: "NO_TEMPLATE" } });
    else await expect(run()).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
  });

  it.skipIf(!process.getuid)("refuses another user's file in an allowed place", () => {
    const file = path.join(scratch(), "CrossPad");
    fs.writeFileSync(file, "x");
    expect(assertOwnPath("binary", file)).toBe(fs.realpathSync(file));
    expect(() => assertOwnPath("binary", file, process.env, process.getuid!() + 1)).toThrow(/belongs to another user/);
  });

  it.skipIf(!process.getuid)("keeps logs and screenshots in a directory of the user's own, mode 0700", async () => {
    const { simWorkDir, CROSSPAD_PC_ROOT } = await import("../config.js");
    expect(fs.existsSync(CROSSPAD_PC_ROOT)).toBe(false);
    const dir = simWorkDir();
    expect(dir.startsWith(os.tmpdir() + path.sep + "crosspad-mcp" + path.sep)).toBe(false);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(() => simWorkDir(process.getuid!() + 1)).toThrow(/not a directory of this user's/);
  });
});
