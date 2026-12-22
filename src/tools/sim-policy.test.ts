import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { decide } from "../policy/policy.js";
import { instanceProfile, privateDir, resolveSimBinary } from "../config.js";
import { runRuntimeApps } from "./runtime-apps.js";

const readOnly = { mode: "readonly" as const, rules: [] };

describe("what a caller may have run or written", () => {
  it("--read-only installs, removes and creates no app", () => {
    expect(decide(readOnly, "crosspad_apps", { action: "list", platform: "runtime" })).toBe("allow");
    for (const action of ["install", "remove", "new"]) expect(decide(readOnly, "crosspad_apps", { action, platform: "runtime" })).toBe("hidden");
    expect(decide(readOnly, "crosspad_run", {})).toBe("hidden");
  });

  it("takes a simulator by name only", () => {
    for (const given of ["/bin/sh", "../CrossPad", "..\\x", "a/b"]) expect(() => resolveSimBinary(given)).toThrow(/not a simulator's name/);
    expect(path.basename(resolveSimBinary("doom"))).toMatch(/^CrossPad-doom(\.exe)?$/);
  });

  it.each([["/etc"], [path.join(os.tmpdir(), "crosspad-anyone", "app")]])("installs and creates nothing from %s", async (given) => {
    await expect(runRuntimeApps({ action: "install", path: given })).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
  });

  it.skipIf(!process.getuid)("keeps instances, logs and screenshots in directories of the user's own, mode 0700", () => {
    const dir = instanceProfile("policy-test");
    expect(dir.startsWith(path.join(os.tmpdir(), "crosspad-mcp") + path.sep)).toBe(false);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(() => privateDir("sim", process.getuid!() + 1)).toThrow(/not a directory of this user's/);
    expect(() => instanceProfile("../escape")).toThrow(/not an instance name/);
  });
});
