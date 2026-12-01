#!/usr/bin/env node
// Writes docs/TOOLS.md, the per-tool reference, from the server's own tool list
// and the examples in src/tool-examples.ts. With --check it writes nothing and
// exits 1 when the committed file differs.
// Reads the built server: run `npm run build` first (`npm run docs:tools` does).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// The bare environment first: nothing may read the machine's CrossPad checkouts before it is set.
import { enterBareEnvironment } from "../dist/docs-env.js";
process.on("exit", enterBareEnvironment());
const { listReferenceTools, renderToolReference } = await import("../dist/tool-reference.js");

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "TOOLS.md");
const text = renderToolReference(await listReferenceTools());

if (process.argv.includes("--check")) {
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf-8") !== text) {
    console.error("docs/TOOLS.md: differs from the server's tool list; run `npm run docs:tools`.");
    process.exit(1);
  }
  console.log("docs/TOOLS.md: current.");
} else {
  fs.writeFileSync(file, text);
  console.log("docs/TOOLS.md: written.");
}
process.exit(0);
