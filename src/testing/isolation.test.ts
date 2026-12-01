// The suite must see what a bare CI runner sees: no CrossPad checkouts, no home directory with
// repositories in it. A test that wants a checkout builds its own fixture.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { GIT_DIR, CROSSPAD_IDF_ROOT, CROSSPAD_PC_ROOT, getRepos } from "../config.js";
import { settingsCategories } from "../tools/settings.js";

describe("the test machine is bare", () => {
  it("has no CrossPad checkout and no CROSSPAD_* location variable", () => {
    expect(fs.existsSync(GIT_DIR)).toBe(false);
    expect(fs.existsSync(CROSSPAD_IDF_ROOT)).toBe(false);
    expect(fs.existsSync(CROSSPAD_PC_ROOT)).toBe(false);
    expect(Object.keys(process.env).filter((k) => /^CROSSPAD_(GIT_DIR|.*_ROOT)$/.test(k) && !process.env[k]!.startsWith(os.tmpdir()))).toEqual([]);
    expect(Object.keys(getRepos())).toEqual([]);
  });

  it("answers the settings categories from the built-in fallback", () => {
    expect(settingsCategories()).toEqual([
      "all", "audio", "audioengine", "display", "esp32routing", "imumidi", "keypad", "masterfx", "previewaudio",
      "stm", "stmrouting", "system", "vibration", "wireless",
    ]);
  });
});
