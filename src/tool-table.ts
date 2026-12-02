// The tool reference in docs/USAGE.md, generated from the server's own tool
// list: one table per toolset, in TOOLSETS order. `npm run docs:tools` writes
// it, `src/docs.test.ts` fails when the committed block differs.
//
// Development only: it talks to the server through the MCP client, a dev
// dependency, so package.json keeps this file out of the published package.
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { enterBareEnvironment } from "./docs-env.js";
import { toolsetOf, toolsetOrder, toolOrder } from "./toolsets.js";
import { TOOL_TIERS } from "./policy/tiers.js";

export const BLOCK_BEGIN = "<!-- tools:begin -->";
export const BLOCK_END = "<!-- tools:end -->";

export interface ListedTool {
  name: string;
  description?: string;
}

const TAG = /^\[([^\]]+)\]\s*/;

/** The leading hardware tag (`[ESP HW]` …) of a description, or "—". */
export function needsOf(description: string): string {
  const m = description.match(TAG);
  return m ? m[1] : "—";
}

/** The first sentence of a description, tag removed. A period ends it only
 *  when whitespace or the end follows, so `e.g.`-free dotted names survive. */
export function firstSentence(description: string): string {
  const text = description.replace(TAG, "").replace(/\s+/g, " ").trim();
  const m = text.match(/^.*?[.!?](?=\s|$)/);
  return (m ? m[0] : text).trim();
}

/** Fixed tier, or "by action" when the tier depends on the call's arguments. */
export function tierLabel(tool: string): string {
  const entry = TOOL_TIERS[tool];
  if (entry === undefined) return "danger";
  return typeof entry === "function" ? "by action" : entry;
}

// A table cell: `|` would end it, and `<rev>` would be read as an HTML tag and vanish.
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The markdown between the markers (markers excluded). */
export function renderToolTables(tools: ListedTool[]): string {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const sets = [...new Set(tools.map((t) => toolsetOf(t.name) ?? "other"))].sort(
    (a, b) => toolsetOrder(a) - toolsetOrder(b),
  );
  const out: string[] = [];
  for (const set of sets) {
    const names = tools
      .map((t) => t.name)
      .filter((n) => (toolsetOf(n) ?? "other") === set)
      .sort((a, b) => toolOrder(a) - toolOrder(b) || a.localeCompare(b));
    out.push(`### \`${set}\``, "| Tool | Needs | Tier | What it does |", "|---|---|---|---|");
    for (const n of names) {
      const d = byName.get(n)?.description ?? "";
      out.push(`| [\`${n}\`](TOOLS.md#${n}) | ${cell(needsOf(d))} | ${tierLabel(n)} | ${cell(firstSentence(d))} |`);
    }
    out.push("");
  }
  return out.join("\n").trimEnd();
}

/** Every tool as `tools/list` answers a client of the default (modern) protocol era,
 *  with default flags and no user policy file: schemas and annotations included. */
export async function listServerToolsRaw() {
  // Descriptions embed what the server discovers on start (settings groups, ...): the server is
  // loaded and listed on a bare machine, so the text is the same wherever the docs are generated.
  const leave = enterBareEnvironment();
  try {
    const { loadShared, createServer } = await import("./index.js");
    // An env of its own: no toolset filter, no read-only, no policy file of this machine.
    const shared = await loadShared([], { CROSSPAD_MCP_POLICY_FILE: "/nonexistent/crosspad-mcp/policy.json" });
    const server = createServer(shared);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "crosspad-docs", version: "0.0.0" });
    await client.connect(ct);
    try {
      return (await client.listTools()).tools;
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    leave();
  }
}

/** Name and description of every tool the server lists. */
export async function listServerTools(): Promise<ListedTool[]> {
  return (await listServerToolsRaw()).map((t) => ({ name: t.name, description: t.description }));
}

/** `doc` with the block between the markers replaced by `tables`. */
export function replaceBlock(doc: string, tables: string): string {
  const start = doc.indexOf(BLOCK_BEGIN);
  const end = doc.indexOf(BLOCK_END);
  if (start < 0 || end < start) throw new Error(`markers ${BLOCK_BEGIN} / ${BLOCK_END} not found in order`);
  return `${doc.slice(0, start + BLOCK_BEGIN.length)}\n${tables}\n${doc.slice(end)}`;
}

/** The block between the markers, as `replaceBlock` writes it. */
export function extractBlock(doc: string): string {
  const start = doc.indexOf(BLOCK_BEGIN);
  const end = doc.indexOf(BLOCK_END);
  if (start < 0 || end < start) throw new Error(`markers ${BLOCK_BEGIN} / ${BLOCK_END} not found in order`);
  return doc.slice(start + BLOCK_BEGIN.length, end).replace(/^\n/, "").replace(/\n$/, "");
}
