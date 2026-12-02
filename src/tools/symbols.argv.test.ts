// The query reaches git as one argv entry: shell metacharacters in it are text,
// never a command (cmd.exe on Windows does not honour \" inside quotes).
import { vi } from "vitest";

const ws = vi.hoisted(() => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-mcp-argv-"));
  const repo = path.join(root, "crosspad-core");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "pad.hpp"), "class PadManager {\npublic:\n  void handlePadPress(int pad);\n};\n");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo, stdio: "ignore" });
  git("init", "-q"); git("add", "-A"); git("commit", "-q", "-m", "x");
  return { root, repo, marker: path.join(root, "pwned") };
});

vi.mock("../config.js", async (orig) => ({
  ...(await orig<typeof import("../config.js")>()),
  getRepos: () => ({ "crosspad-core": ws.repo }),
}));

import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import { crosspadSearchSymbols } from "./symbols.js";
import { textFallbackGrepForTest } from "./symbol.js";

afterAll(() => fs.rmSync(ws.root, { recursive: true, force: true }));

const attacks = [
  `x"; touch "${ws.marker}"; echo "`,
  `x\\"; touch "${ws.marker}"; echo \\"`,
  `$(touch "${ws.marker}")`,
  `\`touch "${ws.marker}"\``,
  `x" & type nul > "${ws.marker}" & echo "`,
];

describe("search queries are argv, not shell text", () => {
  it("still finds a definition", async () => {
    const r = await crosspadSearchSymbols("PadManager");
    expect(r.results.map((x) => x.symbol)).toContain("PadManager");
  });

  it.each(attacks)("runs nothing for %s", async (q) => {
    await crosspadSearchSymbols(q);
    await textFallbackGrepForTest(ws.repo, q);
    expect(fs.existsSync(ws.marker)).toBe(false);
  });
});
