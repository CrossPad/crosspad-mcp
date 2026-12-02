#!/usr/bin/env node
// Writes the tool reference in docs/USAGE.md from the server's own tool list
// (the block between <!-- tools:begin --> and <!-- tools:end -->). With
// --check it writes nothing and exits 1 when the committed block differs.
// Reads the built server: run `npm run build` first (`npm run docs:tools` does).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// The bare environment first: nothing may read the machine's CrossPad checkouts before it is set.
import { enterBareEnvironment } from "../dist/docs-env.js";
process.on("exit", enterBareEnvironment());
const { extractBlock, listServerTools, renderToolTables, replaceBlock } = await import("../dist/tool-table.js");

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "USAGE.md");
const doc = fs.readFileSync(file, "utf-8");
const tables = renderToolTables(await listServerTools());

if (process.argv.includes("--check")) {
  if (extractBlock(doc) !== tables) {
    console.error("docs/USAGE.md: the tool reference differs from the server's tool list; run `npm run docs:tools`.");
    process.exit(1);
  }
  console.log("docs/USAGE.md: tool reference is current.");
} else {
  fs.writeFileSync(file, replaceBlock(doc, tables));
  console.log("docs/USAGE.md: tool reference written.");
}
process.exit(0);
