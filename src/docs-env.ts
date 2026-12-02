// The environment the documentation is generated in, and the test suite runs in: a bare machine.
// Tool descriptions embed what the server discovers at start (the settings groups declared by a
// CrossPad checkout, ...), so a page generated on a developer's machine differed from one generated
// on a CI runner. In this environment nothing is discovered: no checkouts, no CROSSPAD_* location
// variables, no ESP-IDF or vcpkg, an empty home directory. A description then shows its built-in
// fallback, the same on every machine.
//
// No imports from the rest of the package: it must run before anything reads src/config.ts, which
// takes its paths from the environment once, when it is first loaded.
//
// Development only, like tool-table.ts: package.json keeps it out of the package.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DROPPED = /^(CROSSPAD_.*|IDF_PATH|IDF_TOOLS_PATH|VCPKG_ROOT|VCVARSALL|XDG_.*_HOME|CLAUDE_PLUGIN_ROOT)$/;

/** Switch this process to the bare environment; the returned function puts the old one back. */
export function enterBareEnvironment(): () => void {
  const saved = { ...process.env };
  // One empty directory per call; GIT and home are names inside it that nothing creates.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-bare-machine-"));
  for (const k of Object.keys(process.env)) if (DROPPED.test(k)) delete process.env[k];
  process.env.CROSSPAD_GIT_DIR = path.join(root, "GIT");
  process.env.HOME = path.join(root, "home");
  process.env.USERPROFILE = path.join(root, "home");
  return () => {
    fs.rmSync(root, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  };
}
