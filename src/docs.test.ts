// The documentation stays current: the tool reference in docs/USAGE.md is what
// the server lists, every relative link resolves (and a file the npm package
// ships links only to files it ships too), and the two entry pages keep their size.
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { renderToolReference, listReferenceTools } from "./tool-reference.js";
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

/** Links that carry a fragment: [x](t#f), [x](#f), <a href="t#f">, with t "" for the same file; code is skipped. */
function fragmentLinks(md: string): { target: string; fragment: string }[] {
  const prose = md.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  const raw = [
    ...[...prose.matchAll(/\]\(\s*<?([^)\s>]*#[^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((m) => m[1]),
    ...[...prose.matchAll(/<a\b[^>]*?\shref="([^"]*#[^"]+)"/g)].map((m) => m[1]),
  ];
  return raw
    .filter((t) => !/^[a-z][a-z0-9+.-]*:/i.test(t))
    .map((t) => ({ target: decodeURIComponent(t.slice(0, t.indexOf("#"))), fragment: decodeURIComponent(t.slice(t.indexOf("#") + 1)) }));
}

/** GitHub's heading anchor: the rendered text, lower-case, punctuation dropped, each space a hyphen. */
function slug(heading: string): string {
  const text = heading
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*]/g, "");
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M} _-]/gu, "").replace(/ /g, "-");
}

/** Every anchor a markdown file has, duplicates numbered as GitHub does (-1, -2). */
function anchors(md: string): Set<string> {
  const lines = md.replace(/```[\s\S]*?```/g, "").split("\n");
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const line of lines) {
    const atx = line.match(/^#{1,6}\s+(.*?)\s*#*\s*$/);
    const html = line.match(/<h[1-6][^>]*>(.*?)<\/h[1-6]>/i);
    const text = atx?.[1] ?? html?.[1];
    if (text === undefined) continue;
    const base = slug(text);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${n}`);
  }
  return out;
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

/** Images package.json `files` leaves out by name: the GitHub README shows them, the package does not need them. */
function githubOnly(rel: string): boolean {
  const pkg = JSON.parse(read("package.json")) as { files: string[] };
  return pkg.files.some((f) => f.startsWith("!docs/img/") && f.slice(1) === rel);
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
    expect(md).toContain("| [`crosspad_build`](TOOLS.md#crosspad_build) | PC | by action | Builds build_&lt;rev&gt; a\\|b. |");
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

  it("docs/TOOLS.md is the generated reference (run `npm run docs:tools` after changing a tool or an example)", async () => {
    expect(read("docs/TOOLS.md")).toBe(renderToolReference(await listReferenceTools()));
  });

  it("every catalog row links to an existing anchor in docs/TOOLS.md", () => {
    const rows = [...extractBlock(read("docs/USAGE.md")).matchAll(/^\| \[`(crosspad_\w+)`\]\(TOOLS\.md#([^)]+)\)/gm)];
    expect(rows).toHaveLength(52);
    const have = anchors(read("docs/TOOLS.md"));
    expect(rows.filter((m) => m[1] !== m[2] || !have.has(m[2])).map((m) => m[1])).toEqual([]);
    expect(have.has("crosspad_flash")).toBe(true);
  });

  it("the first sentence of every tool description says what it does in 60-180 characters", async () => {
    const tools = await listServerTools();
    expect(tools).toHaveLength(52);
    const off = tools.map((t) => ({ name: t.name, n: firstSentence(t.description ?? "").length })).filter((t) => t.n < 60 || t.n > 180);
    expect(off).toEqual([]);
  });

  it("the descriptions that name what they accept match the code", async () => {
    const by = new Map((await listServerTools()).map((t) => [t.name, t.description ?? ""]));
    // force never overrides the two refusals UNFORCEABLE_BLOCKERS lists
    expect(by.get("crosspad_flash")).toMatch(/except the port-role refusal \(PORT_ROLE\) and the no-board refusal \(NO_BOARD\)/);
    // the scenario names ride near the top, after the first sentence
    const hil = by.get("crosspad_hil_run") ?? "";
    const rest = hil.slice(firstSentence(hil).length, firstSentence(hil).length + 300);
    for (const name of ["smoke", "stability", "rt_glitch", "app_churn", "kit_churn"]) expect(rest).toContain(name);
    // crosspad_log's target enum is pc | idf
    expect(by.get("crosspad_log")).toContain("target='pc'");
    expect(by.get("crosspad_log")).toContain("target='idf'");
  });
});

describe("links", () => {
  it("finds the markdown files it checks", () => {
    expect(DOCS).toContain("docs/USAGE.md");
    expect(DOCS).toContain("docs/TOOLS.md");
    expect(DOCS).toContain("skills/crosspad/reference/install.md");
  });

  it("the link reader sees links and skips code", () => {
    expect(relativeLinks("[a](x/y.md#z) `[b](no.md)` <img src=\"i.png\"> [c](https://e.org) [d](#top)")).toEqual(["x/y.md", "i.png"]);
  });

  it("slugs headings as GitHub does", () => {
    expect(slug("Configuration, transports, updating")).toBe("configuration-transports-updating");
    expect(slug("`core`")).toBe("core");
    expect(slug("crosspad-mcp — reference")).toBe("crosspad-mcp--reference");
    expect(slug("Before you start (every client)")).toBe("before-you-start-every-client");
    expect(slug("T3 Code")).toBe("t3-code");
    expect(slug("What it asks before doing")).toBe("what-it-asks-before-doing");
    expect([...anchors("# A\n## Install\n```\n# not\n```\n## Install\n<h1 align=\"center\">crosspad-mcp</h1>")])
      .toEqual(["a", "install", "install-1", "crosspad-mcp"]);
  });

  it("the fragment reader sees same-file and cross-file anchors", () => {
    expect(fragmentLinks("[a](x.md#one) [b](#two) `[c](#no)` [d](https://e.org/#x)")).toEqual([
      { target: "x.md", fragment: "one" }, { target: "", fragment: "two" }]);
  });

  for (const file of DOCS) {
    it(`every anchor ${file} links to exists`, () => {
      const dir = path.posix.dirname(file);
      const broken = fragmentLinks(read(file))
        .filter(({ target }) => target === "" || target.endsWith(".md"))
        .filter(({ target, fragment }) => {
          const abs = target === "" ? path.join(ROOT, file) : path.join(ROOT, dir, target);
          return !fs.existsSync(abs) || !anchors(fs.readFileSync(abs, "utf-8")).has(fragment);
        })
        .map(({ target, fragment }) => `${target}#${fragment}`);
      expect(broken, `${file} links to anchors that do not exist`).toEqual([]);
    });
  }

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
        .filter((t) => !t.startsWith("..") && !shipped(t) && !(fs.existsSync(path.join(ROOT, t)) && fs.statSync(path.join(ROOT, t)).isDirectory() && shipped(`${t}/`)))
        // npmjs.com shows README images from the repository, so the README alone may name a GitHub-only image.
        .filter((t) => !(file === "README.md" && githubOnly(t)));
      expect(absent, `${file} is in the npm package but links to files that are not`).toEqual([]);
    });
  }
});

describe("package", () => {
  it("keeps the README's demo images out of the npm package and ships the ones the docs need", () => {
    for (const img of ["docs/img/demo.gif", "docs/img/demo-sim.png"]) {
      expect(fs.existsSync(path.join(ROOT, img)), img).toBe(true);
      expect(shipped(img), img).toBe(false);
    }
    for (const img of ["docs/img/crosspad-logo.png", "docs/img/crosspad-device.png", "docs/img/hero.svg"]) expect(shipped(img), img).toBe(true);
  });
});

describe("size", () => {
  it("README.md is at most 140 lines", () => {
    expect(read("README.md").trimEnd().split("\n").length).toBeLessThanOrEqual(140);
  });
  it("docs/USAGE.md is at most 340 lines", () => {
    expect(read("docs/USAGE.md").trimEnd().split("\n").length).toBeLessThanOrEqual(340);
  });

  it("TOOLS.md says raw CDC lines and HIL scenarios are otherwise sent as given", () => {
    const tools = read("docs/TOOLS.md");
    const section = (name: string) => tools.slice(tools.indexOf(`### \`${name}\``)).split("\n### ")[0];
    expect(section("crosspad_cdc")).toMatch(/Every other raw line is sent as given, .*`STM_FW_UPDATE`/);
    expect(section("crosspad_hil_run")).toMatch(/Every other scenario runs as given/);
    expect(tools).toMatch(/raw CDC lines and HIL scenarios are otherwise sent as given/);
  });

  it("USAGE.md and TOOLS.md name exactly the tools that honour a confirm rule", async () => {
    const { CONFIRM_RULE_TOOLS } = await import("./policy/policy.js");
    const usage = read("docs/USAGE.md");
    const sentence = usage.slice(usage.indexOf("A `confirm: true` rule"), usage.indexOf("In `lab` mode"));
    const named = [...sentence.matchAll(/`(crosspad_[a-z_]+)`/g)].map((m) => m[1]);
    expect(named.sort()).toEqual([...CONFIRM_RULE_TOOLS].sort());
    const intro = read("docs/TOOLS.md").slice(0, 3000);
    for (const t of CONFIRM_RULE_TOOLS) expect(intro, t).toContain(`\`${t}\``);
    expect(intro).not.toContain("a policy rule can add a confirmation to any tool");
  });

  it("the Codex HTTP example in USAGE.md is valid TOML: a table header alone on its line, one key per line", () => {
    const usage = read("docs/USAGE.md");
    const start = usage.indexOf("# Codex CLI, ~/.codex/config.toml");
    const block = usage.slice(usage.indexOf("\n", start) + 1).split("\n").filter((l) => l.startsWith("#   "));
    const toml = block.slice(0, 3).map((l) => l.slice(4));
    expect(toml[0]).toMatch(/^\[[A-Za-z0-9_.-]+\]$/);
    for (const line of toml.slice(1)) expect(line).toMatch(/^[A-Za-z0-9_-]+ = "[^"]*"$/);
    expect(toml.map((l) => l.split(" = ")[0])).toEqual(["[mcp_servers.crosspad]", "url", "bearer_token_env_var"]);
  });

  it("crosspad_confirm's Returns names the confirmed action's own result, not text only", () => {
    const tools = read("docs/TOOLS.md");
    const section = tools.slice(tools.indexOf("### `crosspad_confirm`")).split("\n### ")[0];
    expect(section).toContain("**Returns:** the confirmed action's own result");
    expect(section).not.toContain("text only");
  });
});
