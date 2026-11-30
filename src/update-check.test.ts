import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _setUpdateForTest, checkForUpdate, fetchLatestFromRegistry, installKind, isNewer, markNoticeSent,
  pendingUpdateNotice, startUpdateCheck, updateInstructions,
} from "./update-check.js";
import type { SharedState } from "./index.js";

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
    expect(JSON.parse(fs.readFileSync(cacheFile, "utf8"))).toEqual({ checked_at: new Date(NOW).toISOString(), latest: "11.2.0", ok: true });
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
    expect(how).toBe(`npm install --prefix "${path.join(tmp, "my prefix")}" crosspad-mcp-server@latest, then restart the MCP connection`);
  });

  it("npm in the global prefix of the running node says -g", () => {
    const entry = layout("node22/lib/node_modules/crosspad-mcp-server");
    fs.mkdirSync(path.join(tmp, "node22", "bin"), { recursive: true });
    const how = updateInstructions("npm", entry, path.join(tmp, "node22", "bin", "node"));
    expect(how).toBe("npm install -g crosspad-mcp-server@latest, then restart the MCP connection");
  });

  it("checkout and plugin texts", () => {
    const co = layout("my co", true);
    expect(updateInstructions("checkout", co)).toBe(`in "${path.join(tmp, "my co")}" run git pull && npm ci && npm run build, then restart the MCP connection`);
    expect(updateInstructions("plugin", co)).toMatch(/^update the crosspad plugin from the marketplace.*restart the MCP connection$/);
  });
});

describe("the notice", () => {
  const info = (how: string) => ({ current: "11.0.0", latest: "11.1.0", checked_at: "x", how });

  it("has the documented shape and goes once", () => {
    _setUpdateForTest(info("npm install -g crosspad-mcp-server@latest, then restart the MCP connection"));
    expect(pendingUpdateNotice()).toBe("crosspad-mcp 11.1.0 is available (this is 11.0.0). Tell the user; do not update by yourself. To update: npm install -g crosspad-mcp-server@latest, then restart the MCP connection");
    markNoticeSent();
    expect(pendingUpdateNotice()).toBeNull();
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
  const shared = {} as SharedState;
  const deps = (fetchLatest: () => Promise<string>) => ({ current: "11.0.0", cacheFile, now: () => NOW, fetchLatest });

  it("CROSSPAD_MCP_UPDATE_CHECK=0 does nothing", async () => {
    const f = vi.fn(async () => "11.1.0");
    startUpdateCheck(shared, { CROSSPAD_MCP_UPDATE_CHECK: "0" }, deps(f));
    await new Promise((r) => setTimeout(r, 20));
    expect(f).not.toHaveBeenCalled();
    expect(fs.existsSync(cacheFile)).toBe(false);
  });

  it("without an injected fetch it does nothing under a test runner or CI (no real request)", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    startUpdateCheck(shared, {});
    startUpdateCheck(shared, { CI: "true", VITEST: "" });
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).not.toHaveBeenCalled();
  });

  it("runs detached, keeps the result, and writes nothing to stdout", async () => {
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let release!: (v: string) => void;
    const f = () => new Promise<string>((r) => { release = r; });
    startUpdateCheck(shared, {}, { ...deps(f), entryFile: layout("x/node_modules/crosspad-mcp-server") });
    expect(pendingUpdateNotice()).toBeNull(); // returned without waiting
    release("11.1.0");
    await vi.waitFor(() => expect(pendingUpdateNotice()).toContain("11.1.0 is available"));
    expect(err).toHaveBeenCalledTimes(1);
    expect(out).not.toHaveBeenCalled();
  });

  it("CROSSPAD_MCP_DEBUG names a failed check on stderr, one line", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    startUpdateCheck(shared, { CROSSPAD_MCP_DEBUG: "1" }, deps(async () => { throw new Error("ENOTFOUND"); }));
    await vi.waitFor(() => expect(err).toHaveBeenCalledTimes(1));
    expect(err.mock.calls[0][0]).toBe("crosspad-mcp: update check failed: ENOTFOUND");
  });

  it("a failing check is silent and leaks no rejection", async () => {
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    startUpdateCheck(shared, {}, deps(async () => { throw new Error("boom"); }));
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
