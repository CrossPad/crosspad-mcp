import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { newApp, runRuntimeApps } from "./runtime-apps.js";

/** A directory of this test's own; the OS cleans the temp dir. */
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-runtime-"));

describe("runtime apps", () => {
  it("creates an app from the checkout's Python example, under the new id", () => {
    const checkout = scratch();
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
    const binary = path.join(scratch(), "CrossPad");
    fs.writeFileSync(binary, "an older build", { mode: 0o755 });
    expect(await runRuntimeApps({ action: "remove", app_name: "x", binary })).toMatchObject({ success: false, error: { code: "TOO_OLD" } });
  });
});
