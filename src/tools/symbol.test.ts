import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import {
  crosspadSymbol,
  parseHover,
  rankCandidates,
  kindName,
  flattenDocumentSymbols,
  registerSymbolTool,
  SYMBOL_ACTIONS,
} from "./symbol.js";
import { compileDbCoversProject } from "../utils/clangd.js";
import { textFallback, type TextDeps } from "./symbol.js";
import { ClangdError, type ClangdClient, type CompileDb } from "../utils/clangd.js";
import { fakeServer } from "../testing/fake-server.js";
import type { ToolContext } from "../tool-context.js";

// ── A stand-in for clangd: canned LSP replies, no process anywhere ───────────

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "symbol-"));
const SRC = path.join(ROOT, "pad_manager.cpp");
fs.writeFileSync(
  SRC,
  [
    "#include \"PadManager.hpp\"",
    "",
    "void PadManager::handlePadPress(uint8_t idx) {",
    "    active_ = idx;",
    "}",
  ].join("\n"),
);
const SRC_URI = pathToFileURL(SRC).href;

const DB: CompileDb = { project: "pc", root: ROOT, dir: path.join(ROOT, "build"), file: path.join(ROOT, "build", "compile_commands.json"), mtimeMs: 7 };

const FOUND = { path: "/opt/clangd", source: "PATH" };

const range = (line: number, character = 5) => ({ start: { line, character }, end: { line, character: character + 4 } });

interface FakeOpts {
  replies?: Record<string, unknown>;
  indexing?: boolean;
  opened?: string[];
}

function fakeClient(opts: FakeOpts = {}): { client: ClangdClient; asked: Array<{ method: string; params: unknown }> } {
  const asked: Array<{ method: string; params: unknown }> = [];
  const opened = opts.opened ?? [];
  const client = {
    root: ROOT,
    alive: true,
    warmed: true,
    indexing: opts.indexing ?? false,
    openFile: (f: string) => opened.push(f),
    request: async (method: string, params: unknown) => {
      asked.push({ method, params });
      if (!(method in (opts.replies ?? {}))) throw new ClangdError("LSP_ERROR", `no canned reply for ${method}`);
      return opts.replies![method];
    },
    // The real client waits out the background index here; the tool only cares
    // that it gets a list back.
    workspaceSymbol: async (query: string) => {
      asked.push({ method: "workspace/symbol", params: { query } });
      return (opts.replies?.["workspace/symbol"] as unknown[]) ?? [];
    },
  } as unknown as ClangdClient;
  return { client, asked };
}

const call = (args: Parameters<typeof crosspadSymbol>[0], opts: FakeOpts = {}, db: CompileDb | null = DB) =>
  crosspadSymbol(
    args,
    async () => fakeClient(opts).client,
    () => db,
    undefined,
    () => FOUND,
  );

const structured = async (r: Awaited<ReturnType<typeof crosspadSymbol>>) => r.structuredContent;

// ── Pure helpers ─────────────────────────────────────────────────────────────

describe("rankCandidates", () => {
  const sym = (name: string, containerName?: string) => ({ name, containerName, location: { uri: SRC_URI, range: range(0) } });

  it("puts an exact qualified match first", () => {
    const ranked = rankCandidates([sym("handlePadPressLater"), sym("handlePadPress", "PadManager")], "PadManager::handlePadPress");
    expect(ranked[0].name).toBe("handlePadPress");
  });

  it("prefers the exact bare name over a fuzzy prefix match", () => {
    const ranked = rankCandidates([sym("PadManagerTest"), sym("PadManager")], "PadManager");
    expect(ranked[0].name).toBe("PadManager");
  });
});

describe("parseHover", () => {
  it("pulls the declaration out of the code block and keeps the doc comment", () => {
    const h = parseHover({ kind: "markdown", value: "```cpp\nvoid handlePadPress(uint8_t idx)\n```\nFires the pad." });
    expect(h?.signature).toBe("void handlePadPress(uint8_t idx)");
    expect(h?.text).toContain("Fires the pad.");
  });

  it("is null for an empty hover rather than an empty object", () => {
    expect(parseHover(null)).toBeNull();
    expect(parseHover([])).toBeNull();
  });
});

describe("kindName", () => {
  it("names LSP SymbolKind numbers", () => {
    expect(kindName(5)).toBe("class");
    expect(kindName(12)).toBe("function");
    expect(kindName(undefined)).toBeUndefined();
    expect(kindName(99)).toBe("kind-99");
  });
});

describe("flattenDocumentSymbols", () => {
  it("flattens the tree, indenting by depth and keeping 1-based lines", () => {
    const out = flattenDocumentSymbols(
      [
        {
          name: "PadManager",
          kind: 5,
          range: range(2),
          selectionRange: range(2),
          children: [{ name: "handlePadPress", kind: 6, range: range(3), selectionRange: range(3) }],
        },
      ],
      SRC,
      new Map(),
    );
    expect(out.map((s) => s.name)).toEqual(["PadManager", "  handlePadPress"]);
    expect(out[0].line).toBe(3);
    expect(out[1].kind).toBe("method");
  });
});

// ── The tool ─────────────────────────────────────────────────────────────────

describe("crosspad_symbol actions", () => {
  const workspaceSymbol = [{ name: "handlePadPress", kind: 6, containerName: "PadManager", location: { uri: SRC_URI, range: range(2, 18) } }];

  it("resolves a name through workspace/symbol, then answers definition", async () => {
    const r = await call(
      { action: "definition", symbol: "PadManager::handlePadPress" },
      { replies: { "workspace/symbol": workspaceSymbol, "textDocument/definition": { uri: SRC_URI, range: range(2, 18) } } },
    );
    const s = (await structured(r)) as Record<string, any>;
    expect(s.success).toBe(true);
    expect(s.project).toBe("pc");
    expect(s.resolved).toMatchObject({ file: SRC, line: 3, character: 19, name: "handlePadPress", kind: "method" });
    expect(s.locations).toHaveLength(1);
    // 1-based line, with the source line as a preview.
    expect(s.locations[0]).toMatchObject({ file: SRC, line: 3, preview: "void PadManager::handlePadPress(uint8_t idx) {" });
  });

  it("references asks with includeDeclaration false — the caller already has the declaration", async () => {
    const { client, asked } = fakeClient({
      replies: { "workspace/symbol": workspaceSymbol, "textDocument/references": [{ uri: SRC_URI, range: range(3) }] },
    });
    const r = await crosspadSymbol({ action: "references", symbol: "handlePadPress" }, async () => client, () => DB, undefined, () => FOUND);
    const s = (await structured(r)) as Record<string, any>;
    expect(s.count).toBe(1);
    const ref = asked.find((a) => a.method === "textDocument/references")!;
    expect((ref.params as any).context).toEqual({ includeDeclaration: false });
  });

  it("hover returns the parsed card under its own field", async () => {
    const r = await call(
      { action: "hover", symbol: "handlePadPress" },
      {
        replies: {
          "workspace/symbol": workspaceSymbol,
          "textDocument/hover": { contents: { kind: "markdown", value: "```cpp\nvoid handlePadPress(uint8_t)\n```\ndocs" } },
        },
      },
    );
    const s = (await structured(r)) as Record<string, any>;
    expect(s.hover.signature).toBe("void handlePadPress(uint8_t)");
    expect(s.locations).toBeUndefined();
  });

  it("implementations uses textDocument/implementation", async () => {
    const { client, asked } = fakeClient({
      replies: { "workspace/symbol": workspaceSymbol, "textDocument/implementation": [{ uri: SRC_URI, range: range(2) }] },
    });
    const r = await crosspadSymbol({ action: "implementations", symbol: "IPadLogicHandler" }, async () => client, () => DB, undefined, () => FOUND);
    expect((await structured(r)).success).toBe(true);
    expect(asked.map((a) => a.method)).toContain("textDocument/implementation");
  });

  it("call_hierarchy prepares an item, then lists incoming callers with their call lines", async () => {
    const item = { name: "handlePadPress", kind: 6, uri: SRC_URI, range: range(2), selectionRange: range(2) };
    const r = await call(
      { action: "call_hierarchy", symbol: "handlePadPress" },
      {
        replies: {
          "workspace/symbol": workspaceSymbol,
          "textDocument/prepareCallHierarchy": [item],
          "callHierarchy/incomingCalls": [
            { from: { name: "onPadEvent", kind: 12, uri: SRC_URI, range: range(9), selectionRange: range(9) }, fromRanges: [range(11), range(14)] },
          ],
        },
      },
    );
    const s = (await structured(r)) as Record<string, any>;
    expect(s.calls).toEqual([
      { caller: "onPadEvent", kind: "function", detail: undefined, file: SRC, line: 10, call_lines: [12, 15] },
    ]);
  });

  it("document_symbols needs no position, only a file", async () => {
    const { client, asked } = fakeClient({
      replies: {
        "textDocument/documentSymbol": [
          { name: "PadManager", kind: 5, range: range(2), selectionRange: range(2), children: [] },
        ],
      },
    });
    const r = await crosspadSymbol({ action: "document_symbols", file: SRC }, async () => client, () => DB, undefined, () => FOUND);
    const s = (await structured(r)) as Record<string, any>;
    expect(s.symbols[0]).toMatchObject({ name: "PadManager", kind: "class", line: 3 });
    // No name to resolve, so the index was never queried.
    expect(asked.map((a) => a.method)).toEqual(["textDocument/documentSymbol"]);
  });

  it("document_symbols without a file is a typed BAD_INPUT, not a crash", async () => {
    const s = (await structured(await call({ action: "document_symbols" }, { replies: {} }))) as Record<string, any>;
    expect(s.success).toBe(false);
    expect(s.error.code).toBe("BAD_INPUT");
    expect(s.error.hint).toContain("file=");
  });

  it("an explicit file+line skips the index and converts to 0-based LSP coordinates", async () => {
    const { client, asked } = fakeClient({ replies: { "textDocument/definition": [] } });
    await crosspadSymbol({ action: "definition", file: SRC, line: 4, character: 9 }, async () => client, () => DB, undefined, () => FOUND);
    const def = asked.find((a) => a.method === "textDocument/definition")!;
    expect((def.params as any).position).toEqual({ line: 3, character: 8 });
    expect(asked.some((a) => a.method === "workspace/symbol")).toBe(false);
  });

  it("reports every candidate when a name was ambiguous", async () => {
    const s = (await structured(
      await call(
        { action: "definition", symbol: "Pad" },
        {
          replies: {
            "workspace/symbol": [
              { name: "PadManager", kind: 5, location: { uri: SRC_URI, range: range(2) } },
              { name: "PadAnimator", kind: 5, location: { uri: SRC_URI, range: range(4) } },
            ],
            "textDocument/definition": [{ uri: SRC_URI, range: range(2) }],
          },
        },
      ),
    )) as Record<string, any>;
    expect(s.candidates).toHaveLength(2);
    expect(s.resolved.name).toBe("PadManager");
  });

  it("truncates at `limit` and says so", async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ uri: SRC_URI, range: range(i) }));
    const s = (await structured(
      await call({ action: "references", symbol: "handlePadPress", limit: 2 }, { replies: { "workspace/symbol": workspaceSymbol, "textDocument/references": many } }),
    )) as Record<string, any>;
    expect(s.count).toBe(2);
    expect(s.truncated).toBe(true);
  });
});

describe("crosspad_symbol environment errors", () => {
  it("no compile_commands.json names the build that would create one", async () => {
    const s = (await structured(await call({ symbol: "x" }, {}, null))) as Record<string, any>;
    expect(s.success).toBe(false);
    expect(s.error.code).toBe("NO_COMPILE_COMMANDS");
    expect(s.error.hint).toContain("crosspad_build");
  });

  it("a missing clangd is a typed error carrying the install line", async () => {
    const r = await crosspadSymbol(
      { symbol: "x" },
      async () => {
        throw new ClangdError("CLANGD_MISSING", "clangd is not installed (or not on PATH)", "sudo apt install clangd");
      },
      () => DB,
      undefined,
      () => FOUND,
    );
    const s = (await structured(r)) as Record<string, any>;
    expect(s.success).toBe(false);
    expect(s.error).toMatchObject({ code: "CLANGD_MISSING", hint: "sudo apt install clangd" });
    expect(r.isError).toBe(true);
  });

  it("a timeout comes back as an error envelope, not a rejected promise", async () => {
    const r = await crosspadSymbol(
      { symbol: "x" },
      async () => {
        throw new ClangdError("CLANGD_TIMEOUT", "clangd workspace/symbol did not answer within 20000 ms", "retry", { method: "workspace/symbol" });
      },
      () => DB,
      undefined,
      () => FOUND,
    );
    const s = (await structured(r)) as Record<string, any>;
    expect(s.error).toMatchObject({ code: "CLANGD_TIMEOUT", details: { method: "workspace/symbol" } });
  });

  it("an unindexed name suggests the grep-based tool instead", async () => {
    const s = (await structured(await call({ symbol: "NoSuchThing" }, { replies: { "workspace/symbol": [] } }))) as Record<string, any>;
    expect(s.error.code).toBe("NOT_FOUND");
    expect(s.error.hint).toContain("crosspad_search_symbols");
  });

  it("while the index is still building, the hint says to retry", async () => {
    const s = (await structured(
      await call({ symbol: "NoSuchThing" }, { replies: { "workspace/symbol": [] }, indexing: true }),
    )) as Record<string, any>;
    expect(s.error.hint).toContain("index");
  });
});

describe("crosspad_symbol cancellation", () => {
  const HIT = [{ name: "handlePadPress", kind: 6, containerName: "PadManager", location: { uri: SRC_URI, range: range(2, 18) } }];

  it("hands the caller's signal to the clangd lookup and to every request", async () => {
    // A cold platform-idf index is minutes of clangd time. If the signal stops
    // at this function, "cancel" means nothing at all downstream.
    const ac = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const client = {
      root: ROOT,
      alive: true,
      warmed: true,
      indexing: false,
      openFile: () => {},
      workspaceSymbol: async (_q: string, sig?: AbortSignal) => { seen.push(sig); return HIT; },
      request: async (_m: string, _p: unknown, _t?: number, sig?: AbortSignal) => { seen.push(sig); return []; },
    } as unknown as ClangdClient;
    let connectSignal: AbortSignal | undefined;
    await crosspadSymbol(
      { action: "references", symbol: "handlePadPress" },
      async (_db, sig) => { connectSignal = sig; return client; },
      () => DB,
      ac.signal,
      () => FOUND,
    );
    expect(connectSignal).toBe(ac.signal);
    expect(seen).toEqual([ac.signal, ac.signal]);
  });

  it("the registered callback forwards extra.mcpReq.signal", async () => {
    // The registration used to be `async (args) => crosspadSymbol(args)`, which
    // silently threw `extra` — and with it the only handle a client has on a
    // call that runs for minutes.
    vi.resetModules();
    let seen: AbortSignal | undefined = undefined;
    vi.doMock("../utils/clangd.js", async (orig) => {
      const real = await orig<typeof import("../utils/clangd.js")>();
      return {
        ...real,
        findCompileDb: () => DB,
        findClangdLocation: () => ({ path: "/opt/clangd", source: "PATH" }),
        getClangdClient: async (_db: unknown, _opts: unknown, sig?: AbortSignal) => {
          seen = sig;
          throw new real.ClangdError("CLANGD_MISSING", "no clangd in this test");
        },
      };
    });
    try {
      const { registerSymbolTool: register } = await import("./symbol.js");
      const { fakeServer: fs2, fakeExtra } = await import("../testing/fake-server.js");
      const h = fs2();
      register(h.server, {} as ToolContext);
      const ac = new AbortController();
      await h.tools.get("crosspad_symbol")!.cb({ symbol: "PadManager" }, { mcpReq: { ...fakeExtra().mcpReq, signal: ac.signal } });
      expect(seen).toBe(ac.signal);
    } finally {
      vi.doUnmock("../utils/clangd.js");
      vi.resetModules();
    }
  });
});

describe("crosspad_symbol registration", () => {
  it("registers as a read-only tool whose description warns about the cold first call", () => {
    const h = fakeServer();
    registerSymbolTool(h.server, {} as ToolContext);
    const t = h.tools.get("crosspad_symbol")!;
    expect(t).toBeDefined();
    expect(t.config.annotations.readOnlyHint).toBe(true);
    expect(t.config.description).toMatch(/clangd/);
    expect(t.config.description).toMatch(/compile_commands\.json/);
    expect(t.config.description).toMatch(/FIRST call/);
    for (const a of SYMBOL_ACTIONS) expect(t.config.description).toContain(a);
  });
});

// ── compile database coverage ────────────────────────────────────────────────

describe("compile database coverage", () => {
  const dbWith = (entries: Array<{ file: string }>): CompileDb => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cov-"));
    fs.mkdirSync(path.join(dir, "build"));
    const file = path.join(dir, "build", "compile_commands.json");
    fs.writeFileSync(file, JSON.stringify(entries.map((e) => ({ directory: path.join(dir, "build"), command: "c++", file: e.file }))));
    return { project: "pc", root: dir, dir: path.join(dir, "build"), file, mtimeMs: 1 };
  };

  it("is false when every entry is a dependency (build/_deps, build*/ or outside the repo)", () => {
    const db = dbWith([{ file: "x" }]);
    const r = db.root;
    const only = { ...db };
    fs.writeFileSync(db.file, JSON.stringify([
      { directory: db.dir, command: "c", file: path.join(r, "build", "_deps", "simpleble", "a.cpp") },
      { directory: db.dir, command: "c", file: path.join(r, "build_v2", "gen.cpp") },
      { directory: db.dir, command: "c", file: path.join(r, "vendor", "_deps", "b.cpp") },
      { directory: db.dir, command: "c", file: "/elsewhere/c.cpp" },
    ]));
    expect(compileDbCoversProject(only)).toBe(false);
  });

  it("is true with one entry of the project's own, relative paths resolved against `directory`", () => {
    const db = dbWith([{ file: "../src/main.cpp" }]);
    expect(compileDbCoversProject(db)).toBe(true);
  });

  it("is read once per write: a rebuilt database (new mtime) is checked again", () => {
    const db = dbWith([{ file: "/elsewhere/c.cpp" }]);
    expect(compileDbCoversProject(db)).toBe(false);
    fs.writeFileSync(db.file, JSON.stringify([{ directory: db.dir, command: "c", file: path.join(db.root, "src", "a.cpp") }]));
    const t = new Date(Date.now() - 60_000);
    fs.utimesSync(db.file, t, t); // pin an mtime: the same one again must come from the cache
    expect(compileDbCoversProject(db)).toBe(true);
    fs.writeFileSync(db.file, "[]");
    fs.utimesSync(db.file, t, t);
    expect(compileDbCoversProject(db)).toBe(true); // unchanged mtime: cached
    const t2 = new Date(Date.now() - 30_000);
    fs.utimesSync(db.file, t2, t2);
    expect(compileDbCoversProject(db)).toBe(false); // new mtime: read again
  });

  it("a database of dependencies only answers NO_COMPILE_COMMANDS with the rebuild, never NOT_FOUND", async () => {
    const db = dbWith([{ file: "/elsewhere/c.cpp" }]);
    const r = await crosspadSymbol({ symbol: "PadManager" }, async () => fakeClient().client, () => db, undefined, () => FOUND);
    const s = (await structured(r)) as Record<string, any>;
    expect(s.success).toBe(false);
    expect(s.error.code).toBe("NO_COMPILE_COMMANDS");
    expect(s.error.message).toMatch(/only dependency files/);
    expect(s.error.hint).toContain("crosspad_build platform=pc");
  });
});

// ── engine reporting and the text fallback ───────────────────────────────────

describe("engine reporting", () => {
  it("names the clangd that answered", async () => {
    const s = (await structured(
      await call({ action: "definition", symbol: "PadManager::handlePadPress" }, { replies: { "workspace/symbol": [{ name: "handlePadPress", containerName: "PadManager", location: { uri: SRC_URI, range: range(2) } }], "textDocument/definition": [{ uri: SRC_URI, range: range(2) }] } }),
    )) as Record<string, any>;
    expect(s.engine).toBe("clangd");
    expect(s.clangd).toEqual(FOUND);
    expect(s.approximate).toBeUndefined();
  });
});

describe("text fallback (no clangd)", () => {
  const defHit = { symbol: "handlePadPress", kind: "function" as const, file: "/r/pad.cpp", line: 3, context: "void PadManager::handlePadPress(uint8_t idx) {", repo: "r" };
  const deps = (searchSeen: string[] = []): TextDeps => ({
    search: async (name) => {
      searchSeen.push(name);
      return { query: name, kind_filter: "all", results: [defHit, { ...defHit, symbol: "handlePadPressLater", line: 9 }], total_matches: 2, truncated: false };
    },
    repos: () => ({ r: "/r" }),
    grep: async () =>
      [
        "pad.cpp:3:void PadManager::handlePadPress(uint8_t idx) {",
        "app.cpp:10:    pads.handlePadPress(2);",
        "app.cpp:11:    handlePadPressLater();",
        "lvgl/x.c:1:handlePadPress();",
        "app.cpp:12:    other.handlePadPress(3);",
      ].join("\n"),
  });
  const run = (args: Parameters<typeof crosspadSymbol>[0], d: TextDeps = deps()) =>
    crosspadSymbol(args, async () => { throw new Error("must not connect"); }, () => null, undefined, () => null, d);

  it("definition answers from the text index, labelled approximate", async () => {
    const seen: string[] = [];
    const s = (await structured(await run({ action: "definition", symbol: "PadManager::handlePadPress" }, deps(seen)))) as Record<string, any>;
    expect(s).toMatchObject({ success: true, engine: "text", approximate: true, count: 1 });
    expect(s.note).toMatch(/overloads, macros/);
    expect(s.install_hint).toContain("esp-clang");
    expect(s.locations[0]).toMatchObject({ file: "/r/pad.cpp", line: 3 });
    expect(seen).toEqual(["handlePadPress"]);
  });

  it("references are whole-word hits, minus the definition line and vendored files, capped by limit", async () => {
    const s = (await structured(await run({ action: "references", symbol: "handlePadPress" }))) as Record<string, any>;
    expect(s.engine).toBe("text");
    expect(s.locations.map((l: any) => `${l.file}:${l.line}`)).toEqual(["/r/app.cpp:10", "/r/app.cpp:12"]);
    const capped = (await structured(await run({ action: "references", symbol: "handlePadPress", limit: 1 }))) as Record<string, any>;
    expect(capped.count).toBe(1);
    expect(capped.truncated).toBe(true);
  });

  it("works on a real temp git tree through the default grep, skipping comment-only lines", async () => {
    const { execSync } = await import("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-"));
    fs.writeFileSync(path.join(dir, "a.cpp"), "void foo() {}\nvoid bar() { foo(); }\n// foobar\n// calls foo() first\n * foo() in a block comment\nint x = foo(); // foo\n");
    execSync("git init -q && git add -A", { cwd: dir });
    const d: TextDeps = {
      search: async (name) => ({ query: name, kind_filter: "all", results: [{ symbol: "foo", kind: "function", file: `${dir}/a.cpp`, line: 1, context: "void foo() {}", repo: "t" }], total_matches: 1, truncated: false }),
      repos: () => ({ t: dir }),
      grep: (await import("./symbol.js")).textFallbackGrepForTest,
    };
    const r = await textFallback({ symbol: "foo" }, "references", 30, d);
    const s = r.structuredContent as Record<string, any>;
    expect(s.locations.map((l: any) => l.line)).toEqual([2, 6]); // comment-only lines 4, 5 are not uses
  });

  it("hover (a compiler question) is still CLANGD_MISSING", async () => {
    const s = (await structured(await run({ action: "hover", symbol: "x" }, deps()))) as Record<string, any>;
    // a database is needed first; give it one so the missing clangd is what answers
    expect(["CLANGD_MISSING", "NO_COMPILE_COMMANDS"]).toContain(s.error.code);
    const r2 = await crosspadSymbol({ action: "hover", symbol: "x" }, async () => { throw new Error("no"); }, () => DB_OWN, undefined, () => null);
    expect(((await structured(r2)) as Record<string, any>).error.code).toBe("CLANGD_MISSING");
  });

  it("a name that is not a plain C/C++ identifier is refused, not grepped", async () => {
    const s = (await structured(await run({ action: "references", symbol: 'x"; rm -rf /' }))) as Record<string, any>;
    expect(s.success).toBe(false);
    expect(s.error.message).toMatch(/plain C\/C\+\+ name/);
  });

  it("a position without a symbol cannot be answered by text", async () => {
    const s = (await structured(await run({ action: "references", file: "a.cpp", line: 3 }))) as Record<string, any>;
    expect(s.error.code).toBe("CLANGD_MISSING");
  });
});

const DB_OWN: CompileDb = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-"));
  fs.mkdirSync(path.join(dir, "build"));
  const file = path.join(dir, "build", "compile_commands.json");
  fs.writeFileSync(file, JSON.stringify([{ directory: dir, command: "c", file: path.join(dir, "src", "a.cpp") }]));
  return { project: "pc", root: dir, dir: path.join(dir, "build"), file, mtimeMs: 1 };
})();
