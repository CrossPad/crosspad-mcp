// The documentation stays current: the tool reference in docs/USAGE.md is what
// the server lists, every relative link resolves (and a file the npm package
// ships links only to files it ships too), and the two entry pages keep their size.
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { extractBlock, firstSentence, listServerTools, needsOf, renderToolTables, replaceBlock, tierLabel } from "./tool-table.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf-8");

function mdFiles(dir: string): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    const rel = path.posix.join(dir, e.name);
    if (e.isDirectory()) return mdFiles(rel);
    return e.name.endsWith(".md") ? [rel] : [];
  });
}

const DOCS = ["README.md", ...mdFiles("docs").filter((f) => !f.slice(5).includes("/")), ...mdFiles("skills")];

/** Relative link targets in a markdown file: [x](t), <img src>, <a href>; code is skipped. */
function relativeLinks(md: string): string[] {
  const prose = md.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  const targets = [
    ...[...prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((m) => m[1]),
    ...[...prose.matchAll(/<(?:img|a|source)\b[^>]*?\s(?:src|href|srcset)="([^"]+)"/g)].map((m) => m[1]),
  ];
  return targets
    .filter((t) => !/^[a-z][a-z0-9+.-]*:/i.test(t) && !t.startsWith("#"))
    .map((t) => decodeURIComponent(t.split("#")[0].split("?")[0]))
    .filter((t) => t.length > 0);
}

/** Whether `rel` (posix, repo-relative) is in the npm package, per package.json `files`. */
function shipped(rel: string): boolean {
  const pkg = JSON.parse(read("package.json")) as { files: string[] };
  // npm always packs these, whatever `files` says.
  if (["package.json", "README.md", "LICENSE"].includes(rel)) return true;
  const match = (pattern: string) => {
    const p = pattern.replace(/^\.\//, "");
    if (p.endsWith("/")) return rel.startsWith(p);
    if (p.includes("*")) return new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`).test(rel);
    return rel === p || rel.startsWith(`${p}/`);
  };
  let inside = false;
  for (const f of pkg.files) {
    if (f.startsWith("!")) { if (match(f.slice(1))) inside = false; }
    else if (match(f)) inside = true;
  }
  return inside;
}

describe("docs/USAGE.md tool reference", () => {
  it("reads the tag, the first sentence and the tier of a tool", () => {
    expect(needsOf("[PC | ESP HW] Do a thing. More.")).toBe("PC | ESP HW");
    expect(needsOf("Untagged.")).toBe("—");
    expect(firstSentence("[STM HW] Trace vars (like v1.2). Then more.")).toBe("Trace vars (like v1.2).");
    expect(tierLabel("crosspad_flash")).toBe("danger");
    expect(tierLabel("crosspad_cdc")).toBe("by action");
  });

  it("escapes what would break a table cell", () => {
    const md = renderToolTables([{ name: "crosspad_build", description: "[PC] Builds build_<rev> a|b." }]);
    expect(md).toContain("| `crosspad_build` | PC | by action | Builds build_&lt;rev&gt; a\\|b. |");
  });

  it("replaces only the block between the markers", () => {
    const doc = "a\n<!-- tools:begin -->\nold\n<!-- tools:end -->\nb";
    expect(replaceBlock(doc, "new")).toBe("a\n<!-- tools:begin -->\nnew\n<!-- tools:end -->\nb");
    expect(extractBlock(replaceBlock(doc, "new"))).toBe("new");
  });

  it("is what the server lists (run `npm run docs:tools` after changing a tool)", async () => {
    const generated = renderToolTables(await listServerTools());
    expect(extractBlock(read("docs/USAGE.md"))).toBe(generated);
  });
});

describe("links", () => {
  it("finds the markdown files it checks", () => {
    expect(DOCS).toContain("docs/USAGE.md");
    expect(DOCS).toContain("skills/crosspad/reference/install.md");
  });

  it("the link reader sees links and skips code", () => {
    expect(relativeLinks("[a](x/y.md#z) `[b](no.md)` <img src=\"i.png\"> [c](https://e.org) [d](#top)")).toEqual(["x/y.md", "i.png"]);
  });

  for (const file of DOCS) {
    it(`every relative link in ${file} resolves`, () => {
      const dir = path.posix.dirname(file);
      const missing = relativeLinks(read(file)).filter((t) => !fs.existsSync(path.join(ROOT, dir, t)));
      expect(missing, `${file} links to missing files`).toEqual([]);
    });
  }

  for (const file of DOCS.filter(shipped)) {
    it(`${file} ships, and so does everything it links to`, () => {
      const dir = path.posix.dirname(file);
      const absent = relativeLinks(read(file))
        .map((t) => path.posix.normalize(path.posix.join(dir, t)))
        .filter((t) => !t.startsWith("..") && !shipped(t) && !(fs.existsSync(path.join(ROOT, t)) && fs.statSync(path.join(ROOT, t)).isDirectory() && shipped(`${t}/`)));
      expect(absent, `${file} is in the npm package but links to files that are not`).toEqual([]);
    });
  }
});

describe("size", () => {
  it("README.md is at most 140 lines", () => {
    expect(read("README.md").trimEnd().split("\n").length).toBeLessThanOrEqual(140);
  });
  it("docs/USAGE.md is at most 340 lines", () => {
    expect(read("docs/USAGE.md").trimEnd().split("\n").length).toBeLessThanOrEqual(340);
  });
});
