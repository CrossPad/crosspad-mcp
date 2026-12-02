import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import {
  ClangdClient,
  ClangdError,
  findClangd,
  findClangdLocation,
  clangdCandidates,
  findCompileDb,
  compileDbCandidates,
  noCompileDbError,
  getClangdClient,
  seedFile,
  languageIdOf,
  uriToPath,
  _resetClangdForTest,
  _clangdClientCount,
  stopAllClangd,
  killAllClangd,
  installClangdShutdownHook,
  type ChildLike,
  type CompileDb,
} from "./clangd.js";

// ── A fake child that speaks LSP framing ─────────────────────────────────────

class FakeClangd extends EventEmitter implements ChildLike {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 909;
  killed: string[] = [];
  messages: Array<Record<string, unknown>> = [];
  private buf = Buffer.alloc(0);

  constructor() {
    super();
    this.stdin.on("data", (c: Buffer) => {
      this.buf = Buffer.concat([this.buf, c]);
      for (;;) {
        const sep = this.buf.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const len = Number(/Content-Length:\s*(\d+)/i.exec(this.buf.subarray(0, sep).toString())![1]);
        if (this.buf.length < sep + 4 + len) return;
        this.messages.push(JSON.parse(this.buf.subarray(sep + 4, sep + 4 + len).toString()));
        this.buf = this.buf.subarray(sep + 4 + len);
      }
    });
  }

  kill(sig?: string): boolean {
    this.killed.push(sig ?? "SIGTERM");
    return true;
  }

  /** Write one LSP message back, framed. */
  send(msg: unknown, opts: { split?: boolean } = {}): void {
    const body = JSON.stringify(msg);
    const framed = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    if (opts.split) {
      // Prove the reader carries a partial frame across chunks.
      const at = Math.floor(framed.length / 2);
      this.stdout.write(framed.slice(0, at));
      this.stdout.write(framed.slice(at));
    } else {
      this.stdout.write(framed);
    }
  }

  reply(id: number, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  async waitMessages(n: number): Promise<Array<Record<string, unknown>>> {
    for (let i = 0; i < 400 && this.messages.length < n; i++) await new Promise((r) => setTimeout(r, 1));
    return this.messages;
  }

  /** Answer `shutdown` the way a live clangd does, so stop() need not wait out
   *  its 2 s budget. */
  async answerShutdown(): Promise<void> {
    for (let i = 0; i < 400; i++) {
      const m = this.messages.find((x) => x.method === "shutdown");
      if (m) { this.reply(m.id as number, null); return; }
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  /** Answer the pending `initialize` so start() resolves. */
  async completeHandshake(): Promise<void> {
    const [init] = await this.waitMessages(1);
    expect(init.method).toBe("initialize");
    this.reply(init.id as number, { capabilities: {} });
  }
}

const DB: CompileDb = { project: "pc", root: "/repo", dir: "/repo/build", file: "/repo/build/compile_commands.json", mtimeMs: 1 };

function makeClient(over: Partial<ConstructorParameters<typeof ClangdClient>[0]> = {}): {
  client: ClangdClient;
  children: FakeClangd[];
  spawns: string[][];
} {
  const children: FakeClangd[] = [];
  const spawns: string[][] = [];
  const client = new ClangdClient({
    binary: "/usr/bin/clangd",
    db: DB,
    spawnFn: (cmd, args) => {
      spawns.push([cmd, ...args]);
      const c = new FakeClangd();
      children.push(c);
      return c;
    },
    ...over,
  });
  return { client, children, spawns };
}

async function started(h: ReturnType<typeof makeClient>): Promise<FakeClangd> {
  const p = h.client.start();
  const child = h.children[0];
  await child.completeHandshake();
  await p;
  return child;
}

afterEach(() => {
  _resetClangdForTest();
});

// ── Handshake and framing ────────────────────────────────────────────────────

describe("ClangdClient handshake", () => {
  it("spawns clangd pointed at the compile-commands dir and initializes", async () => {
    const h = makeClient();
    const child = await started(h);
    expect(h.spawns[0][0]).toBe("/usr/bin/clangd");
    expect(h.spawns[0]).toContain("--compile-commands-dir=/repo/build");
    expect(h.spawns[0]).toContain("--background-index");
    const msgs = await child.waitMessages(2);
    expect(msgs[1].method).toBe("initialized");
    expect(h.client.alive).toBe(true);
  });

  it("start() is idempotent — a second call spawns nothing new", async () => {
    const h = makeClient();
    await started(h);
    await h.client.start();
    expect(h.children).toHaveLength(1);
  });

  it("reads a reply split across two chunks", async () => {
    const h = makeClient();
    const child = await started(h);
    const p = h.client.request("textDocument/hover", {});
    const msgs = await child.waitMessages(3);
    child.send({ jsonrpc: "2.0", id: msgs[2].id, result: { contents: "ok" } }, { split: true });
    await expect(p).resolves.toEqual({ contents: "ok" });
  });

  it("answers server→client requests so clangd is never left waiting", async () => {
    const h = makeClient();
    const child = await started(h);
    child.send({ jsonrpc: "2.0", id: 77, method: "window/workDoneProgress/create", params: { token: "t" } });
    const msgs = await child.waitMessages(3);
    expect(msgs[2]).toMatchObject({ id: 77, result: null });
  });

  it("tracks background indexing from $/progress", async () => {
    const h = makeClient();
    const child = await started(h);
    expect(h.client.indexing).toBe(false);
    child.send({ jsonrpc: "2.0", method: "$/progress", params: { token: "bg", value: { kind: "begin", title: "indexing" } } });
    await child.waitMessages(2);
    await new Promise((r) => setTimeout(r, 5));
    expect(h.client.indexing).toBe(true);
    child.send({ jsonrpc: "2.0", method: "$/progress", params: { token: "bg", value: { kind: "end" } } });
    await new Promise((r) => setTimeout(r, 5));
    expect(h.client.indexing).toBe(false);
  });

  it("surfaces an LSP error reply as LSP_ERROR", async () => {
    const h = makeClient();
    const child = await started(h);
    const p = h.client.request("textDocument/definition", {});
    const msgs = await child.waitMessages(3);
    child.send({ jsonrpc: "2.0", id: msgs[2].id, error: { code: -32602, message: "bad position" } });
    await expect(p).rejects.toMatchObject({ code: "LSP_ERROR" });
  });
});

// ── The two failure modes that must never hang the server ────────────────────

describe("ClangdClient timeouts", () => {
  it("kills the process and rejects with CLANGD_TIMEOUT when a request goes unanswered", async () => {
    const h = makeClient({ firstRequestTimeoutMs: 20 });
    // Nobody answers `initialize`.
    const assertion = expect(h.client.start()).rejects.toMatchObject({
      code: "CLANGD_TIMEOUT",
      hint: expect.stringContaining("index"),
    });
    const child = h.children[0];
    await assertion;
    expect(child.killed).toContain("SIGKILL");
    expect(h.client.alive).toBe(false);
  });

  it("a warm request gets the short budget, and its hint says clangd was restarted", async () => {
    const h = makeClient({ firstRequestTimeoutMs: 30_000, requestTimeoutMs: 20 });
    const child = await started(h);
    // The handshake reply already marked the client warm.
    const assertion = expect(h.client.request("workspace/symbol", { query: "x" })).rejects.toMatchObject({
      code: "CLANGD_TIMEOUT",
      hint: expect.stringContaining("restarted"),
    });
    await child.waitMessages(3);
    await assertion;
  });

  it("rejects everything in flight when clangd dies", async () => {
    const h = makeClient();
    const child = await started(h);
    const assertion = expect(h.client.request("textDocument/references", {})).rejects.toMatchObject({
      code: "CLANGD_DIED",
      hint: "clangd: fatal",
    });
    await child.waitMessages(3);
    child.stderr.write("clangd: fatal\n");
    await new Promise((r) => setTimeout(r, 5));
    child.emit("exit", 1, null);
    await assertion;
  });

  it("a spawn failure (bad binary) becomes CLANGD_DIED, not an uncaught throw", async () => {
    const children: FakeClangd[] = [];
    const client = new ClangdClient({
      binary: "/nope/clangd",
      db: DB,
      spawnFn: () => {
        const c = new FakeClangd();
        children.push(c);
        setTimeout(() => c.emit("error", new Error("spawn ENOENT")), 1);
        return c;
      },
    });
    await expect(client.start()).rejects.toMatchObject({ code: "CLANGD_DIED" });
  });
});

// ── Locating clangd ──────────────────────────────────────────────────────────

describe("findClangd", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clangd-"));

  it("returns null when nothing on PATH or in a toolchain location looks like clangd", () => {
    // an empty home and the Linux list: the runner's own LLVM (Windows CI has one
    // in Program Files) or esp-clang must not answer for the fixture
    expect(findClangdLocation({ PATH: tmp, HOME: tmp } as NodeJS.ProcessEnv, "linux", tmp)).toBeNull();
  });

  it("finds a versioned clangd-N when there is no plain alias", () => {
    const bin = path.join(tmp, "clangd-18");
    fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
    expect(findClangd({ PATH: tmp } as NodeJS.ProcessEnv)).toBe(bin);
  });

  it("CROSSPAD_CLANGD wins, and a bogus one is null rather than a spawn attempt", () => {
    const bin = path.join(tmp, "clangd-18");
    expect(findClangd({ CROSSPAD_CLANGD: bin, PATH: "" } as NodeJS.ProcessEnv)).toBe(bin);
    expect(findClangd({ CROSSPAD_CLANGD: path.join(tmp, "absent"), PATH: tmp } as NodeJS.ProcessEnv)).toBeNull();
  });
});

describe("clangd discovery beyond PATH", () => {
  const mk = (...parts: string[]) => {
    const p = path.join(...parts);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "#!/bin/sh\n", { mode: 0o755 });
    return p;
  };
  const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
  const env = (e: Record<string, string>) => ({ PATH: "", ...e }) as NodeJS.ProcessEnv;

  it("reports env and PATH as the source", () => {
    const h = home();
    const bin = mk(h, "bin", "clangd");
    expect(findClangdLocation(env({ CROSSPAD_CLANGD: bin }), "linux", h)).toEqual({ path: bin, source: "env:CROSSPAD_CLANGD" });
    expect(findClangdLocation(env({ PATH: path.dirname(bin) }), "linux", h)).toEqual({ path: bin, source: "PATH" });
  });

  it("finds ESP-IDF's esp-clang under ~/.espressif, newest version first", () => {
    const h = home();
    mk(h, ".espressif", "tools", "esp-clang", "16.0.1-fe4f10a809", "esp-clang", "bin", "clangd");
    const newer = mk(h, ".espressif", "tools", "esp-clang", "20.1.1_20250829", "esp-clang", "bin", "clangd");
    expect(findClangdLocation(env({}), "linux", h)).toEqual({ path: newer, source: "esp-clang" });
  });

  it("IDF_TOOLS_PATH overrides ~/.espressif", () => {
    const h = home();
    const t = home();
    mk(h, ".espressif", "tools", "esp-clang", "1.0", "esp-clang", "bin", "clangd");
    const bin = mk(t, "tools", "esp-clang", "2.0", "esp-clang", "bin", "clangd");
    expect(findClangdLocation(env({ IDF_TOOLS_PATH: t }), "linux", h)?.path).toBe(bin);
  });

  it("finds emsdk through $EMSDK, then ~/emsdk", () => {
    const h = home();
    const viaHome = mk(h, "emsdk", "upstream", "bin", "clangd");
    expect(findClangdLocation(env({}), "linux", h)).toEqual({ path: viaHome, source: "emsdk" });
    const e = home();
    const viaEnv = mk(e, "upstream", "bin", "clangd");
    expect(findClangdLocation(env({ EMSDK: e }), "linux", h)?.path).toBe(viaEnv);
  });

  it("finds the VS Code clangd extension's download", () => {
    const h = home();
    const bin = mk(h, ".config", "Code", "User", "globalStorage", "llvm-vs-code-extensions.vscode-clangd", "install", "19.1.2", "clangd_19.1.2", "bin", "clangd");
    expect(findClangdLocation(env({}), "linux", h)).toEqual({ path: bin, source: "VS Code clangd extension" });
  });

  it("PATH beats the toolchain locations; nothing anywhere is null", () => {
    const h = home();
    expect(findClangdLocation(env({}), "linux", h)).toBeNull();
    mk(h, "emsdk", "upstream", "bin", "clangd");
    const onPath = mk(h, "p", "clangd");
    expect(findClangdLocation(env({ PATH: path.dirname(onPath) }), "linux", h)?.source).toBe("PATH");
  });

  it("builds the macOS list: Homebrew keg-only llvm, command line tools, Xcode, VS Code under Application Support", () => {
    const paths = clangdCandidates(env({}), "darwin", "/Users/x").map((c) => c.path);
    expect(paths).toContain("/opt/homebrew/opt/llvm/bin/clangd");
    expect(paths).toContain("/usr/local/opt/llvm/bin/clangd");
    expect(paths).toContain("/Library/Developer/CommandLineTools/usr/bin/clangd");
    expect(paths.some((p) => p.includes("XcodeDefault.xctoolchain/usr/bin/clangd"))).toBe(true);
    expect(clangdCandidates(env({}), "linux", "/home/x").map((c) => c.path)).not.toContain("/opt/homebrew/opt/llvm/bin/clangd");
  });

  it("builds the Windows list: Program Files LLVM, .exe names, %APPDATA%\\Code", () => {
    const appdata = home();
    const exe = mk(appdata, "Code", "User", "globalStorage", "llvm-vs-code-extensions.vscode-clangd", "install", "18.1.3", "clangd_18.1.3", "bin", "clangd.exe");
    const c = clangdCandidates(env({ APPDATA: appdata }), "win32", "C:\\Users\\x");
    expect(c.map((x) => x.path)).toContain("C:\\Program Files\\LLVM\\bin\\clangd.exe");
    expect(c.find((x) => x.source === "VS Code clangd extension")?.path).toBe(exe);
    expect(c.filter((x) => x.source === "emsdk").every((x) => x.path.endsWith("clangd.exe"))).toBe(true);
    // a folder at the root of C: is anyone's to create: never probed unless IDF_TOOLS_PATH names it
    expect(c.some((x) => x.path.startsWith("C:\\Espressif"))).toBe(false);
  });
});

describe("getClangdClient", () => {
  it("returns a typed CLANGD_MISSING error with an install line, and never spawns", async () => {
    // Pointing CROSSPAD_CLANGD at a path that does not exist is the one way to
    // force the miss on a machine that does have clangd installed.
    const before = process.env.CROSSPAD_CLANGD;
    process.env.CROSSPAD_CLANGD = path.join(os.tmpdir(), "definitely-not-clangd");
    try {
      const e = (await getClangdClient(DB).catch((x: unknown) => x)) as ClangdError;
      expect(e).toBeInstanceOf(ClangdError);
      expect(e.code).toBe("CLANGD_MISSING");
      expect(e.hint).toMatch(/clangd|LLVM/);
    } finally {
      if (before === undefined) delete process.env.CROSSPAD_CLANGD;
      else process.env.CROSSPAD_CLANGD = before;
    }
  });

  it("kills the clangd it spawned when the handshake fails", async () => {
    // Without this the map entry is dropped and the process is not: a clangd
    // that is already background-indexing ~1950 translation units, with the
    // only handle to it thrown away.
    const children: FakeClangd[] = [];
    const spawnFn = (): FakeClangd => {
      const c = new FakeClangd();
      children.push(c);
      // Answer `initialize` with an LSP error, so start() rejects.
      void c.waitMessages(1).then(([init]) =>
        c.send({ jsonrpc: "2.0", id: init.id, error: { code: -32603, message: "bad compile db" } }),
      );
      return c;
    };
    await expect(getClangdClient(DB, { binary: "/usr/bin/clangd", spawnFn })).rejects.toBeInstanceOf(ClangdError);
    expect(children).toHaveLength(1);
    expect(children[0].killed).toContain("SIGKILL");
    expect(_clangdClientCount()).toBe(0);
  });

  it("stops waiting on a startup the caller cancelled", async () => {
    // The handshake is minutes on a cold tree. The caller must be able to walk
    // away from it; the server itself keeps warming, because the index it is
    // building is what the next call wants.
    const children: FakeClangd[] = [];
    const spawnFn = (): FakeClangd => {
      const c = new FakeClangd();
      children.push(c);
      return c; // never answers `initialize`
    };
    const ac = new AbortController();
    const p = getClangdClient(DB, { binary: "/usr/bin/clangd", spawnFn }, ac.signal);
    const rejected = expect(p).rejects.toMatchObject({ code: "CANCELLED" });
    await children[0].waitMessages(1);
    ac.abort();
    await rejected;
    expect(children[0].killed).toHaveLength(0);
  });

  it("reuses one server per index root", async () => {
    const children: FakeClangd[] = [];
    const spawnFn = () => {
      const c = new FakeClangd();
      children.push(c);
      void c.completeHandshake();
      return c;
    };
    const a = await getClangdClient(DB, { binary: "/usr/bin/clangd", spawnFn });
    const b = await getClangdClient(DB, { binary: "/usr/bin/clangd", spawnFn });
    expect(b).toBe(a);
    expect(children).toHaveLength(1);
  });
});

// ── compile_commands.json discovery ──────────────────────────────────────────

describe("compile db discovery", () => {
  it("names the build that would produce the missing database", () => {
    const e = noCompileDbError("idf");
    expect(e.code).toBe("NO_COMPILE_COMMANDS");
    expect(e.hint).toContain("crosspad_build platform=idf");
    expect(noCompileDbError().hint).toContain("crosspad_build platform=pc");
  });

  it("picks the most recently built database when several exist", () => {
    // compileDbCandidates reads the real roots; whatever it finds must come
    // back newest-first, which is the rule the default `project` relies on.
    const idf = compileDbCandidates("idf");
    for (let i = 1; i < idf.length; i++) expect(idf[i - 1].mtimeMs).toBeGreaterThanOrEqual(idf[i].mtimeMs);
    const best = findCompileDb();
    if (best) expect(fs.existsSync(best.file)).toBe(true);
  });
});

// ── The cold-index trap ──────────────────────────────────────────────────────

describe("workspaceSymbol warm-up", () => {
  // Measured against a real clangd: --background-index does not start until a
  // document is open, so a name lookup on a fresh server answers "no such
  // symbol" instantly and forever. These two tests pin that fix.
  const seeded = (): { db: CompileDb; dir: string } => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdb-"));
    const src = path.join(dir, "seed.cpp");
    fs.writeFileSync(src, "int main() { return 0; }\n");
    fs.writeFileSync(
      path.join(dir, "compile_commands.json"),
      JSON.stringify([{ directory: dir, command: "c++ -c seed.cpp", file: src }]),
    );
    return { db: { project: "pc", root: dir, dir, file: path.join(dir, "compile_commands.json"), mtimeMs: 1 }, dir };
  };

  it("seedFile picks the first entry of the compilation database", () => {
    const { db, dir } = seeded();
    expect(seedFile(db)).toBe(path.join(dir, "seed.cpp"));
    expect(seedFile({ ...db, file: path.join(dir, "absent.json") })).toBeNull();
  });

  it("opens a seed translation unit before querying, so indexing actually starts", async () => {
    const { db } = seeded();
    const h = makeClient({ db });
    const child = await started(h);
    const p = h.client.workspaceSymbol("Anything");
    const msgs = await child.waitMessages(4);
    expect(msgs[2].method).toBe("textDocument/didOpen");
    child.reply(msgs[3].id as number, [{ name: "Anything", location: { uri: "file:///x.cpp", range: {} } }]);
    await expect(p).resolves.toHaveLength(1);
  });

  it("keeps re-asking while clangd reports indexing, then answers empty", async () => {
    const { db } = seeded();
    const h = makeClient({ db, indexWaitMs: 400, indexPollMs: 10, indexGraceMs: 10 });
    const child = await started(h);
    const p = h.client.workspaceSymbol("Later");
    // First answer is empty while the index is still building…
    const first = await child.waitMessages(4);
    child.send({ jsonrpc: "2.0", method: "$/progress", params: { token: "bg", value: { kind: "begin", title: "indexing" } } });
    child.reply(first[3].id as number, []);
    // …the second finds it, which only happens because the client asked again.
    const second = await child.waitMessages(5);
    child.reply(second[4].id as number, [{ name: "Later", location: { uri: "file:///x.cpp", range: {} } }]);
    await expect(p).resolves.toHaveLength(1);
  });

  it("gives up quickly when nothing is indexing — an empty answer is then the truth", async () => {
    const { db } = seeded();
    const h = makeClient({ db, indexWaitMs: 5000, indexPollMs: 5, indexGraceMs: 0 });
    const child = await started(h);
    const p = h.client.workspaceSymbol("Nope");
    const msgs = await child.waitMessages(4);
    child.reply(msgs[3].id as number, []);
    await expect(p).resolves.toEqual([]);
  });
});

describe("small helpers", () => {
  it("maps extensions to LSP language ids", () => {
    expect(languageIdOf("/a/b.cpp")).toBe("cpp");
    expect(languageIdOf("/a/b.h")).toBe("cpp");
    expect(languageIdOf("/a/b.c")).toBe("c");
  });

  it("converts file uris back to paths and leaves others alone", () => {
    expect(uriToPath(pathToFileURL(path.resolve("/repo/main.cpp")).href)).toBe(path.resolve("/repo/main.cpp"));
    expect(uriToPath("file:///C:/x/main.cpp")).toBe(process.platform === "win32" ? "C:\\x\\main.cpp" : "/C:/x/main.cpp");
    expect(uriToPath("not-a-uri")).toBe("not-a-uri");
  });
});

// ── Cancellation ─────────────────────────────────────────────────────────────

describe("ClangdClient cancellation", () => {
  it("rejects a request when the caller's signal aborts, and tells clangd to drop it", async () => {
    const h = makeClient();
    const child = await started(h);
    const ac = new AbortController();
    const p = h.client.request("textDocument/references", {}, 60_000, ac.signal);
    const rejected = expect(p).rejects.toMatchObject({ code: "CANCELLED" });
    const before = child.messages.length;
    ac.abort();
    await rejected;
    const cancel = child.messages.slice(before).find((m) => m.method === "$/cancelRequest");
    expect(cancel, "no $/cancelRequest reached clangd").toBeDefined();
  });

  it("refuses to send at all when the signal is already aborted", async () => {
    const h = makeClient();
    const child = await started(h);
    const sent = child.messages.length;
    await expect(h.client.request("textDocument/hover", {}, 60_000, AbortSignal.abort())).rejects.toMatchObject({
      code: "CANCELLED",
    });
    expect(child.messages).toHaveLength(sent);
  });

  it("drops the abort listener once the request has answered", async () => {
    // The listener outliving the request is how a long-lived signal accumulates
    // one dead closure per call.
    const h = makeClient();
    const child = await started(h);
    const ac = new AbortController();
    const off = vi.spyOn(ac.signal, "removeEventListener");
    const p = h.client.request("textDocument/hover", {}, 60_000, ac.signal);
    const [, , req] = await child.waitMessages(3);
    child.reply(req.id as number, { contents: "x" });
    await p;
    expect(off).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("gives up the index-wait poll as soon as the caller cancels", async () => {
    const h = makeClient({ indexWaitMs: 60_000, indexPollMs: 50, indexGraceMs: 60_000 });
    const child = await started(h);
    const ac = new AbortController();
    const p = h.client.workspaceSymbol("PadManager", ac.signal);
    const rejected = expect(p).rejects.toMatchObject({ code: "CANCELLED" });
    // Let the first workspace/symbol answer empty so the loop enters its sleep.
    const msgs = await child.waitMessages(3);
    const q = msgs.find((m) => m.method === "workspace/symbol")!;
    child.reply(q.id as number, []);
    await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    await rejected;
  });
});

// ── Shutdown ─────────────────────────────────────────────────────────────────

describe("clangd shutdown", () => {
  const spawnHandshaking = (children: FakeClangd[]) => (): FakeClangd => {
    const c = new FakeClangd();
    children.push(c);
    void c.completeHandshake();
    return c;
  };

  it("stopAllClangd stops every server and empties the registry", async () => {
    const children: FakeClangd[] = [];
    await getClangdClient(DB, { binary: "/usr/bin/clangd", spawnFn: spawnHandshaking(children) });
    expect(_clangdClientCount()).toBe(1);
    const answered = children[0].answerShutdown();
    await stopAllClangd();
    await answered;
    expect(_clangdClientCount()).toBe(0);
    const shutdown = children[0].messages.find((m) => m.method === "shutdown");
    expect(shutdown, "no LSP shutdown was sent").toBeDefined();
    // Let the client see the process go, so its SIGTERM/SIGKILL ladder does not
    // outlive the test.
    children[0].emit("exit", 0);
  });

  it("killAllClangd is the synchronous backstop", async () => {
    const children: FakeClangd[] = [];
    await getClangdClient(DB, { binary: "/usr/bin/clangd", spawnFn: spawnHandshaking(children) });
    killAllClangd();
    expect(children[0].killed).toContain("SIGKILL");
    expect(_clangdClientCount()).toBe(0);
  });

  it("the shutdown hook is what makes either of those run — nothing else calls them", async () => {
    const children: FakeClangd[] = [];
    await getClangdClient(DB, { binary: "/usr/bin/clangd", spawnFn: spawnHandshaking(children) });
    const target = new EventEmitter() as unknown as NodeJS.Process;
    const remove = installClangdShutdownHook(target);
    target.emit("exit", 0);
    expect(children[0].killed).toContain("SIGKILL");
    expect(_clangdClientCount()).toBe(0);
    remove();
    expect(target.listenerCount("exit")).toBe(0);
    expect(target.listenerCount("beforeExit")).toBe(0);
  });
});
