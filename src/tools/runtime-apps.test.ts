import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { newApp, runRuntimeApps } from "./runtime-apps.js";
import * as build from "./build.js";

/** A directory of this test's own, allowed through the environment; the OS cleans the temp dir. */
const scratch = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-runtime-")));
  process.env.CROSSPAD_MCP_ALLOWED_PATHS = dir;
  return dir;
};

describe("runtime apps", () => {
  it("creates an app from the checkout's Python example, under the new id", () => {
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-checkout-"));
    const example = path.join(checkout, "sdk", "examples", "hello");
    fs.mkdirSync(example, { recursive: true });
    fs.writeFileSync(path.join(example, "manifest.json"), JSON.stringify({ id: "hello", name: "Hello", entry: "main.py" }));
    fs.writeFileSync(path.join(example, "main.py"), "pass\n");
    const dir = path.join(scratch(), "my-pads");
    expect(newApp({ action: "new", app_name: "my-pads", path: dir }, checkout)).toMatchObject({ success: true, result: { name: "My Pads" } });
    expect(JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf-8"))).toEqual({ id: "my-pads", name: "My Pads", entry: "main.py" });
    expect(newApp({ action: "new", app_name: "my-pads", path: dir }, checkout)).toMatchObject({ error: { code: "EXISTS" } });
  });

  it("never runs a binary that does not know the option", async () => {
    vi.spyOn(fs, "existsSync").mockReturnValue(true);
    vi.spyOn(build, "binaryHasOption").mockReturnValue(false);
    expect(await runRuntimeApps({ action: "remove", app_name: "x", binary: "old" })).toMatchObject({ success: false, error: { code: "TOO_OLD" } });
  });
});
