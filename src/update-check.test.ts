import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _setUpdateForTest, checkForUpdate, fetchLatestFromRegistry, ciSet, inNpxCache, installKind, isNewer, isSafePath, quote, samePath, markNoticeSent,
  pendingUpdateNotice, startUpdateCheck, updateInstructions, commandPath,
} from "./update-check.js";
import { releaseNotesUrl } from "./docs-links.js";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const HOUR = 3_600_000;
let tmp: string;
let cacheFile: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upd-"));
  cacheFile = path.join(tmp, "cfg", "update-check.json");
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  _setUpdateForTest(null);
});

const opts = (fetchLatest: () => Promise<string>, over: Record<string, unknown> = {}) =>
  ({ current: "11.0.0", cacheFile, now: () => NOW, fetchLatest, env: {}, ...over });
const writeCache = (o: object) => { fs.mkdirSync(path.dirname(cacheFile), { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(o)); };

/** <tmp>/<name>/{package.json,dist/index.js}, optionally under node_modules */
function layout(rel: string, git = false): string {
  const dir = path.join(tmp, rel);
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  fs.writeFileSync(path.join(dir, "dist", "index.js"), "");
  if (git) fs.mkdirSync(path.join(dir, ".git"));
  return path.join(dir, "dist", "index.js");
}

describe("isNewer", () => {
  it("compares plain releases and ignores everything else", () => {
    expect(isNewer("11.1.0", "11.0.0")).toBe(true);
    expect(isNewer("12.0.0", "11.9.9")).toBe(true);
    expect(isNewer("11.0.0", "11.0.0")).toBe(false);
    expect(isNewer("10.9.9", "11.0.0")).toBe(false);
    expect(isNewer("11.1.0-beta.1", "11.0.0")).toBe(false);
    expect(isNewer("11.1.0+build", "11.0.0")).toBe(false);
    expect(isNewer("11.0.1", "11.0.0-dev")).toBe(true);
    expect(isNewer("11.0.0", "11.0.0-dev")).toBe(false);
    expect(isNewer("garbage", "11.0.0")).toBe(false);
    expect(isNewer("11.1.0", "")).toBe(false);
    expect(isNewer(undefined, "11.0.0")).toBe(false);
  });
});

describe("checkForUpdate", () => {
  it("uses a fresh cache without fetching", async () => {
    writeCache({ checked_at: new Date(NOW - HOUR).toISOString(), latest: "11.1.0", ok: true });
    const f = vi.fn(async () => "99.0.0");
    const r = await checkForUpdate(opts(f));
    expect(f).not.toHaveBeenCalled();
    expect(r?.latest).toBe("11.1.0");
  });

  it("fetches once on a stale cache and rewrites it", async () => {
    writeCache({ checked_at: new Date(NOW - 25 * HOUR).toISOString(), latest: "11.0.0", ok: true });
    const f = vi.fn(async () => "11.2.0");
    const r = await checkForUpdate(opts(f));
    expect(f).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ current: "11.0.0", latest: "11.2.0", checked_at: new Date(NOW).toISOString() });
    expect(JSON.parse(fs.readFileSync(cacheFile, "utf8"))).toEqual({ checked_at: new Date(NOW).toISOString(), latest: "11.2.0", ok: true, confirmed_at: new Date(NOW).toISOString() });
    expect(fs.readdirSync(path.dirname(cacheFile))).toEqual(["update-check.json"]);
  });

  it("a rejected fetch resolves null, and is not retried within an hour", async () => {
    const f = vi.fn(async (): Promise<string> => { throw new Error("offline"); });
    expect(await checkForUpdate(opts(f))).toBeNull();
    expect(JSON.parse(fs.readFileSync(cacheFile, "utf8"))).toMatchObject({ ok: false, latest: null });
    expect(await checkForUpdate(opts(f, { now: () => NOW + 30 * 60_000 }))).toBeNull();
    expect(f).toHaveBeenCalledTimes(1);
    expect(await checkForUpdate(opts(f, { now: () => NOW + 61 * 60_000 }))).toBeNull();
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("an answer that is not a version counts as failed", async () => {
    expect(await checkForUpdate(opts(async () => "<html>"))).toBeNull();
    expect(JSON.parse(fs.readFileSync(cacheFile, "utf8")).ok).toBe(false);
  });

  it.each([["equal", "11.0.0"], ["lower", "10.5.0"], ["pre-release", "12.0.0-rc.1"]])("latest %s -> null", async (_n, latest) => {
    expect(await checkForUpdate(opts(async () => latest))).toBeNull();
  });

  it("a corrupt cache is stale", async () => {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, "{not json");
    const f = vi.fn(async () => "11.1.0");
    expect((await checkForUpdate(opts(f)))?.latest).toBe("11.1.0");
    expect(f).toHaveBeenCalledTimes(1);
    writeCache({ checked_at: 5, latest: 3, ok: "yes" });
    await checkForUpdate(opts(f));
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("a cache from the future (clock moved back) is stale", async () => {
    writeCache({ checked_at: new Date(NOW + 5 * HOUR).toISOString(), latest: "11.1.0", ok: true });
    const f = vi.fn(async () => "11.3.0");
    expect((await checkForUpdate(opts(f)))?.latest).toBe("11.3.0");
  });

  it("an unwritable cache directory does not fail the check", async () => {
    const blocker = path.join(tmp, "file");
    fs.writeFileSync(blocker, "");
    const r = await checkForUpdate(opts(async () => "11.1.0", { cacheFile: path.join(blocker, "x", "update-check.json") }));
    expect(r?.latest).toBe("11.1.0");
  });

  it("two processes writing at once leave a readable cache", async () => {
    const f = async () => "11.1.0";
    await Promise.all([checkForUpdate(opts(f)), checkForUpdate(opts(f)), checkForUpdate(opts(f))]);
    expect(JSON.parse(fs.readFileSync(cacheFile, "utf8")).latest).toBe("11.1.0");
    expect(fs.readdirSync(path.dirname(cacheFile))).toEqual(["update-check.json"]);
  });

  it("gives `how` for each install kind", async () => {
    const entry = layout("pkg");
    const r = await checkForUpdate(opts(async () => "11.1.0", { entryFile: entry, env: { CROSSPAD_MCP_INSTALL: "plugin" } }));
    expect(r?.how).toMatch(/plugin/);
    const g = layout("co", true);
    fs.rmSync(cacheFile);
    expect((await checkForUpdate(opts(async () => "11.1.0", { entryFile: g })))?.how).toContain("git pull && npm ci && npm run build");
    const n = layout("p/node_modules/crosspad-mcp-server");
    fs.rmSync(cacheFile);
    expect((await checkForUpdate(opts(async () => "11.1.0", { entryFile: n })))?.how).toContain("npm install --prefix");
  });
});

describe("installKind / updateInstructions", () => {
  it("tells the three layouts and the plugin marker apart", () => {
    expect(installKind(layout("a", true), {})).toBe("checkout");
    expect(installKind(layout("b/node_modules/crosspad-mcp-server"), {})).toBe("npm");
    expect(installKind(layout("c", true), { CROSSPAD_MCP_INSTALL: "plugin" })).toBe("plugin");
  });

  it("npm in a prefix names that prefix, quoted", () => {
    const entry = layout("my prefix/node_modules/crosspad-mcp-server");
    const how = updateInstructions("npm", entry, "/usr/bin/node");
    expect(how).toBe(`npm install --prefix ${quote(path.join(tmp, "my prefix"))} crosspad-mcp-server@latest, then restart the MCP connection`);
  });

  it("npm in the global prefix of the running node says -g", () => {
    // npm's global modules: <prefix>/lib/node_modules beside bin/ on POSIX, <prefix>/node_modules beside node.exe on Windows
    const win = process.platform === "win32";
    const entry = layout(win ? "node22/node_modules/crosspad-mcp-server" : "node22/lib/node_modules/crosspad-mcp-server");
    const binDir = win ? path.join(tmp, "node22") : path.join(tmp, "node22", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const how = updateInstructions("npm", entry, path.join(binDir, win ? "node.exe" : "node"));
    expect(how).toBe("npm install -g crosspad-mcp-server@latest, then restart the MCP connection");
  });

  it("checkout and plugin texts", () => {
    const co = layout("my co", true);
    expect(updateInstructions("checkout", co)).toBe(`in ${quote(path.join(tmp, "my co"))} run git pull && npm ci && npm run build, then restart the MCP connection`);
    expect(updateInstructions("plugin", co)).toMatch(/^update the crosspad plugin from the marketplace.*restart the MCP connection$/);
  });
});

describe("the notice", () => {
  const info = (how: string) => ({ current: "11.0.0", latest: "11.1.0", checked_at: "x", how });

  it("has the documented shape and goes once", () => {
    _setUpdateForTest(info("npm install -g crosspad-mcp-server@latest, then restart the MCP connection"));
    expect(pendingUpdateNotice()).toBe("crosspad-mcp 11.1.0 is available (this is 11.0.0). Tell the user; do not update by yourself. To update: npm install -g crosspad-mcp-server@latest, then restart the MCP connection. Release notes: https://github.com/CrossPad/crosspad-mcp/releases/tag/v11.1.0");
    markNoticeSent();
    expect(pendingUpdateNotice()).toBeNull();
  });

  it("a notice about a newer version links its release notes", () => {
    _setUpdateForTest(info("npm install -g crosspad-mcp-server@latest, then restart the MCP connection"));
    const n = pendingUpdateNotice()!;
    expect(n).toContain(releaseNotesUrl("11.1.0"));
    expect(n.length).toBeLessThanOrEqual(400);
  });

  it("when the link does not fit, the instruction stays and the link goes, never a cut URL", () => {
    const head = "crosspad-mcp 11.1.0 is available (this is 11.0.0). Tell the user; do not update by yourself. To update: ";
    const link = `. Release notes: ${releaseNotesUrl("11.1.0")}`;
    const how = "x".repeat(400 - head.length - 5); // fits alone, not with the link
    expect((head + how).length + link.length).toBeGreaterThan(400);
    _setUpdateForTest(info(how));
    const n = pendingUpdateNotice()!;
    expect(n).toBe(head + how);
    expect(n).not.toContain("github.com");
  });

  it("stays within the 400-character schema limit with a 300-character install path, without cutting the command", () => {
    const long = layout(`${"d".repeat(100)}/${"e".repeat(100)}/${"f".repeat(100)}/node_modules/crosspad-mcp-server`);
    const how = updateInstructions("npm", long, "/usr/bin/node");
    expect(how.length).toBeGreaterThan(300);
    _setUpdateForTest(info(how));
    const n = pendingUpdateNotice()!;
    expect(n.length).toBeLessThanOrEqual(400);
    expect(n).toContain("crosspad_doctor");
    expect(n).not.toContain("ddd");
  });
});

describe("startUpdateCheck", () => {
  const deps = (fetchLatest: () => Promise<string>) => ({ current: "11.0.0", cacheFile, now: () => NOW, fetchLatest });

  it("CROSSPAD_MCP_UPDATE_CHECK=0 does nothing", async () => {
    const f = vi.fn(async () => "11.1.0");
    startUpdateCheck({ CROSSPAD_MCP_UPDATE_CHECK: "0" }, deps(f));
    await new Promise((r) => setTimeout(r, 20));
    expect(f).not.toHaveBeenCalled();
    expect(fs.existsSync(cacheFile)).toBe(false);
  });

  it("without an injected fetch it does nothing under a test runner or CI (no real request)", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    startUpdateCheck({});
    startUpdateCheck({ CI: "true", VITEST: "" });
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).not.toHaveBeenCalled();
  });

  it("runs detached, keeps the result, and writes nothing to stdout", async () => {
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let release!: (v: string) => void;
    const f = () => new Promise<string>((r) => { release = r; });
    startUpdateCheck({}, { ...deps(f), entryFile: layout("x/node_modules/crosspad-mcp-server") });
    expect(pendingUpdateNotice()).toBeNull(); // returned without waiting
    release("11.1.0");
    await vi.waitFor(() => expect(pendingUpdateNotice()).toContain("11.1.0 is available"));
    expect(err).toHaveBeenCalledTimes(1);
    expect(out).not.toHaveBeenCalled();
  });

  it("CROSSPAD_MCP_DEBUG names a failed check on stderr, one line", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    startUpdateCheck({ CROSSPAD_MCP_DEBUG: "1" }, deps(async () => { throw new Error("ENOTFOUND"); }));
    await vi.waitFor(() => expect(err).toHaveBeenCalledTimes(1));
    expect(err.mock.calls[0][0]).toBe("crosspad-mcp: update check failed: ENOTFOUND");
  });

  it("a failing check is silent and leaks no rejection", async () => {
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    startUpdateCheck({}, deps(async () => { throw new Error("boom"); }));
    await new Promise((r) => setTimeout(r, 30));
    expect(pendingUpdateNotice()).toBeNull();
    expect(err).not.toHaveBeenCalled();
    expect(out).not.toHaveBeenCalled();
  });
});

describe("fetchLatestFromRegistry", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (status: number, body: string) => vi.fn(async () => new Response(body, { status }));

  it("is one GET with an accept and a user-agent, nothing else", async () => {
    const f = answer(200, JSON.stringify({ name: "crosspad-mcp-server", version: "11.2.0" }));
    vi.stubGlobal("fetch", f);
    expect(await fetchLatestFromRegistry("11.0.0")).toBe("11.2.0");
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://registry.npmjs.org/crosspad-mcp-server/latest");
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({ accept: "application/json", "user-agent": "crosspad-mcp-server/11.0.0" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.body).toBeUndefined();
    expect(init.credentials).toBeUndefined();
  });

  it.each([[404, "{}"], [200, "<html>not json</html>"], [200, "{}"], [200, '{"version":5}']])("status %s body %s fails", async (s, b) => {
    vi.stubGlobal("fetch", answer(s as number, b as string));
    await expect(fetchLatestFromRegistry("11.0.0")).rejects.toThrow();
  });
});

describe("a known update survives an offline re-check", () => {
  const stale = () => writeCache({ checked_at: new Date(NOW - 25 * HOUR).toISOString(), latest: "11.1.0", ok: true });
  const fail = vi.fn(async (): Promise<string> => { throw new Error("offline"); });

  it("reports it after a failed fetch, keeps latest in the cache and does not retry within the hour", async () => {
    stale();
    fail.mockClear();
    expect((await checkForUpdate(opts(fail)))?.latest).toBe("11.1.0");
    expect(JSON.parse(fs.readFileSync(cacheFile, "utf8"))).toMatchObject({ ok: false, latest: "11.1.0" });
    expect((await checkForUpdate(opts(fail, { now: () => NOW + 30 * 60_000 })))?.latest).toBe("11.1.0");
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it("reports nothing once current has caught up", async () => {
    stale();
    await checkForUpdate(opts(fail));
    expect(await checkForUpdate(opts(fail, { current: "11.1.0" }))).toBeNull();
  });

  it("never had a success: nothing; an old-shape cache still reads", async () => {
    expect(await checkForUpdate(opts(fail))).toBeNull();
    expect(JSON.parse(fs.readFileSync(cacheFile, "utf8")).latest).toBeNull();
    writeCache({ checked_at: new Date(NOW - HOUR).toISOString(), latest: null, ok: false });
    expect(await checkForUpdate(opts(fail))).toBeNull();
  });
});

describe("npx installs", () => {
  it("are told by the _npx path segment, after the plugin marker and before checkout", () => {
    expect(installKind(layout("cache/_npx/ab12cd/node_modules/crosspad-mcp-server"), {})).toBe("npx");
    expect(installKind(layout("cache/_npx/ab12cd/node_modules/crosspad-mcp-server"), { CROSSPAD_MCP_INSTALL: "plugin" })).toBe("plugin");
    expect(installKind(layout("cache2/_npx/ab12cd/node_modules/crosspad-mcp-server", true), {})).toBe("npx");
  });
  it("a directory that merely contains the letters is not one", () => {
    expect(installKind(layout("my_npx_cache/node_modules/crosspad-mcp-server"), {})).toBe("npm");
    expect(installKind(layout("x_npx/ab/node_modules/crosspad-mcp-server"), {})).toBe("npm");
  });
  it("says what to run", () => {
    const how = updateInstructions("npx", layout("c/_npx/h/node_modules/crosspad-mcp-server"));
    expect(how).toContain("npx -y crosspad-mcp-server@latest");
    expect(how).toContain("skills/crosspad/reference/install.md");
    expect(how).not.toContain(tmp);
  });
});

describe("quoting and length of the instruction", () => {
  const how = (rel: string) => updateInstructions("npm", layout(rel), "/usr/bin/node");
  const PATH_FREE_NPM = "npm install crosspad-mcp-server@latest in the directory that holds this server's node_modules, then restart the MCP connection";
  const PATH_FREE_GIT = "in the directory this server was checked out in run git pull && npm ci && npm run build, then restart the MCP connection";
  const withPlatform = <T,>(platform: string, fn: () => T): T => {
    const was = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: platform });
    try { return fn(); } finally { Object.defineProperty(process, "platform", was); }
  };
  const rooted = (dir: string) => (dir.startsWith("/") ? dir : "/" + dir); // a relative path would resolve against the cwd
  const entryIn = (dir: string) => `${rooted(dir)}/node_modules/crosspad-mcp-server/dist/index.js`;
  const checkoutEntry = (dir: string) => `${rooted(dir)}/dist/index.js`;

  it.each([
    "/tmp/x\\y$(reboot)", '/a"b', "/it's", "/a`id`b", "/a b;rm -rf x", "C:\\a$(calc)\\b", "C:\\a%PATH%\\b", "/a\nb", "/home/zażółć/x", "/a&b", "/a|b", "/a!b", "/a*b", "/a#b",
  ])("an unsafe path %j never reaches a command", (dir) => {
    expect(isSafePath(dir)).toBe(false);
    const npm = updateInstructions("npm", entryIn(dir), "/usr/bin/node");
    expect(npm).toBe(PATH_FREE_NPM);
    // a checkout directory is the package dir itself; the entry is dist/index.js under it
    const git = updateInstructions("checkout", checkoutEntry(dir));
    expect(git).toBe(PATH_FREE_GIT);
    for (const out of [npm, git]) {
      expect(out).not.toContain(dir);
      // beyond the separator we write ourselves, nothing shell-active
      expect(out.replace("git pull && npm ci && npm run build", "").replace("server's", "")).not.toMatch(/[$`%;|&"']/);
    }
  });

  it("a path that ends in a separator never leaves a quote swallowed", () => {
    // `--prefix "X:\"` would read \" as an escaped quote
    expect(isSafePath("X:\\")).toBe(false);
    expect(isSafePath("C:\\tools\\")).toBe(false);
    expect(commandPath("X:\\")).toBeNull();
    expect(commandPath("C:\\tools\\")).toBeNull();
    expect(commandPath("/opt/x/")).toBe("/opt/x");
    expect(commandPath("/opt/x")).toBe("/opt/x");
    expect(commandPath("/")).toBe("/");
    expect(commandPath("C:/")).toBe("C:/"); // "C:" alone would mean the current directory on drive C
    expect(commandPath("c:/tools/")).toBe("c:/tools");
    expect(commandPath("C:\\tools")).toBe("C:\\tools");
  });

  it("a safe POSIX path is single-quoted, a Windows one double-quoted, and needs no escaping", () => {
    const dir = "/home/dev/My Projects/crosspad-mcp";
    expect(isSafePath(dir)).toBe(true);
    withPlatform("linux", () => {
      expect(updateInstructions("checkout", checkoutEntry(dir))).toBe(`in '${dir}' run git pull && npm ci && npm run build, then restart the MCP connection`);
      expect(quote(dir)).toBe(`'${dir}'`);
    });
    withPlatform("win32", () => {
      const win = "C:\\Users\\dev\\crosspad mcp";
      expect(isSafePath(win)).toBe(true);
      expect(quote(win)).toBe(`"${win}"`);
    });
    // the quoted form is the path itself: no character of the safe set needs an escape in either form
    for (const ch of "abcXYZ019_.-/\\:@+,=~ ") expect(isSafePath(`/p${ch}q`)).toBe(true);
  });

  it("a backslash alone does not decide the flavour", () => {
    withPlatform("linux", () => expect(quote("/tmp/x\\y")).toBe("'/tmp/x\\y'"));
  });

  it("compares Windows paths without case or trailing separator, POSIX paths exactly", () => {
    expect(samePath("C:\\Program Files\\nodejs\\node_modules", "c:\\program files\\NodeJS\\node_modules\\", "win32")).toBe(true);
    expect(samePath("C:\\a\\node_modules", "C:\\b\\node_modules", "win32")).toBe(false);
    expect(samePath("/opt/Node/lib", "/opt/node/lib", "linux")).toBe(false);
    expect(samePath("/opt/node/lib", "/opt/node/lib", "linux")).toBe(true);
  });

  it("matches the _npx segment on both separators only", () => {
    expect(inNpxCache("C:\\Users\\me\\AppData\\npm-cache\\_npx\\ab12\\node_modules\\crosspad-mcp-server")).toBe(true);
    expect(inNpxCache("/home/me/.npm/_npx/ab12/node_modules/crosspad-mcp-server")).toBe(true);
    expect(inNpxCache("C:\\Users\\me\\my_npx\\node_modules\\crosspad-mcp-server")).toBe(false);
  });
  it("a path of 4000 characters still gives text within the schema limit", () => {
    const h = updateInstructions("npm", "/" + "d".repeat(4000) + "/node_modules/crosspad-mcp-server/dist/index.js", "/usr/bin/node");
    expect(h.length).toBeLessThanOrEqual(600);
  });
});

describe("CI and the response cap", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([[undefined, false], ["", false], ["0", false], ["false", false], ["FALSE", false], ["1", true], ["true", true]])("CI=%j is set: %s", (ci, set) => {
    expect(ciSet(ci === undefined ? {} : { CI: ci })).toBe(set);
  });
  it("refuses a body over 64 kB, announced or streamed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-length": "70000" } })));
    await expect(fetchLatestFromRegistry("11.0.0")).rejects.toThrow(/too large/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ version: "11.1.0", pad: "x".repeat(70000) }), { status: 200 })));
    await expect(fetchLatestFromRegistry("11.0.0")).rejects.toThrow(/too large/);
  });
});

describe("the plugin launcher", () => {
  it("marks the server it spawns", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "plugin", "launch.mjs"), "utf8");
    expect(src).toMatch(/spawn\(process\.execPath[\s\S]*env: \{ \.\.\.env, CROSSPAD_MCP_INSTALL: "plugin" \}/);
  });
});

describe("checked_at is when latest was confirmed", () => {
  const week = 7 * 24 * HOUR;
  const fail = async (): Promise<string> => { throw new Error("offline"); };
  it("an offline week keeps the old confirmation time while the attempt time moves", async () => {
    const t0 = new Date(NOW - week).toISOString();
    writeCache({ checked_at: t0, latest: "11.1.0", ok: true });
    const r = await checkForUpdate(opts(fail));
    expect(r?.checked_at).toBe(t0);
    const c = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    expect(c).toMatchObject({ checked_at: new Date(NOW).toISOString(), confirmed_at: t0, ok: false, latest: "11.1.0" });
    expect((await checkForUpdate(opts(fail, { now: () => NOW + 10 * 60_000 })))?.checked_at).toBe(t0);
  });
  it("a success sets it; an old file without it falls back to checked_at", async () => {
    writeCache({ checked_at: new Date(NOW - 25 * HOUR).toISOString(), latest: "11.0.0", ok: true });
    expect((await checkForUpdate(opts(async () => "11.2.0")))?.checked_at).toBe(new Date(NOW).toISOString());
    const old = new Date(NOW - HOUR).toISOString();
    writeCache({ checked_at: old, latest: "11.2.0", ok: true });
    expect((await checkForUpdate(opts(fail)))?.checked_at).toBe(old);
  });
});
