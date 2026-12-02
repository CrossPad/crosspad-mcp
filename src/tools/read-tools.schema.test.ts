// The read tools that report on the workspace returned keys their advertised output schema did not
// list (crosspad_repo_status: crosspad_pc_mode, submodule_sync; the search, interface, capability and
// diff tools likewise). The schema is closed, so a validating client refused the whole result. These
// go through a real client over a fixture workspace; the client validates only against schemas it
// has listed, hence the listTools().
import { vi } from "vitest";

const ws = vi.hoisted(() => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-mcp-ws-"));
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, stdio: "ignore" });
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const pc = path.join(root, "crosspad-pc");
  const core = path.join(root, "crosspad-core");
  write(path.join(core, "include/crosspad/IFoo.hpp"), "class IFoo { public: virtual ~IFoo() = default; };\n");
  write(path.join(core, "include/crosspad/platform/PlatformCapabilities.hpp"), "enum class Capability {\n  None = 0,\n  Audio = 1,\n  Haptics = 2,\n  All = 3,\n};\n");
  write(path.join(core, "src/FooImpl.cpp"), "class FooImpl : public IFoo {};\n");
  git(core, "init", "-q"); git(core, "add", "-A"); git(core, "commit", "-q", "-m", "core");
  // dev-mode: crosspad-core inside crosspad-pc is a symlink to the sibling checkout.
  write(path.join(pc, ".gitmodules"), '[submodule "crosspad-core"]\n\tpath = crosspad-core\n\turl = ../crosspad-core\n');
  git(pc, "init", "-q");
  fs.symlinkSync(core, path.join(pc, "crosspad-core"));
  git(pc, "add", ".gitmodules"); git(pc, "commit", "-q", "-m", "pc");
  process.env.CROSSPAD_MCP_POLICY_FILE = "/nonexistent/crosspad-mcp/policy.json";
  process.env.CROSSPAD_TOOLSETS = "all";
  delete process.env.CROSSPAD_MCP_POLICY;
  return { root, pc, core };
});

// The setup files have loaded config.js already, with this machine's paths: the tools get a config of their own.
vi.mock("../config.js", async (orig) => ({
  ...(await orig<typeof import("../config.js")>()),
  CROSSPAD_PC_ROOT: ws.pc,
  CROSSPAD_IDF_ROOT: ws.root + "/absent-idf",
  getRepos: () => ({ "crosspad-pc": ws.pc, "crosspad-core": ws.core }),
  getKnownRepos: () => [
    { name: "crosspad-pc", role: "PC simulator", path: ws.pc, path_source: "env" },
    { name: "crosspad-core", role: "portable core", path: ws.core, path_source: "default" },
    { name: "platform-idf", role: "ESP-IDF firmware", path: ws.root + "/absent-idf", path_source: "default" },
  ],
  resolveCrosspadCore: () => ws.core,
}));

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, type McpServer } from "@modelcontextprotocol/server";
import { createServer, loadShared } from "../index.js";

afterAll(() => fs.rmSync(ws.root, { recursive: true, force: true }));

describe("read tools answer a validating client", () => {
  let server: McpServer;
  let client: Client;
  beforeAll(async () => {
    server = createServer(await loadShared([], {}));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    client = new Client({ name: "t", version: "0" });
    await client.connect(ct);
    await client.listTools();
  });
  afterAll(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as any;
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    return r.structuredContent as Record<string, any>;
  };

  it("crosspad_repo_status: the mode and the submodule sync", async () => {
    const r = await call("crosspad_repo_status");
    expect(r.crosspad_pc_mode).toBe("dev-mode");
    expect(r.submodule_sync).toEqual({});
    expect(r.repos.map((x: any) => x.name).sort()).toEqual(["crosspad-core", "crosspad-pc"]);
  });
  it("crosspad_repo_status: the workspace overview passes the strict output schema", async () => {
    const r = await call("crosspad_repo_status");
    expect(r.summary).toBe("2 of 3 CrossPad repos cloned (missing: platform-idf)");
    expect(r.known_repos.map((k: any) => [k.name, k.cloned])).toEqual([["crosspad-pc", true], ["crosspad-core", true], ["platform-idf", false]]);
    expect(r.known_repos[0].config).toEqual({ mode: "dev-mode", built: false });
  });
  it("crosspad_repo_diff: the parent repo", async () => {
    const r = await call("crosspad_repo_diff", { submodule: "crosspad-core", parent: "crosspad-pc" });
    expect(r.parent_repo).toBe("crosspad-pc");
    expect(r.submodules).toHaveLength(1);
  });
  it("crosspad_search_symbols: query, filter, results and the total", async () => {
    const r = await call("crosspad_search_symbols", { query: "IFoo", kind: "class", repos: ["crosspad-core"] });
    expect(r.query).toBe("IFoo");
    expect(r.kind_filter).toBe("class");
    expect(r.results.length).toBeGreaterThan(0);
    expect(r.total_matches).toBe(r.results.length);
    expect(r.truncated).toBe(false);
  });
  it("crosspad_list_interfaces", async () => {
    expect((await call("crosspad_list_interfaces")).interfaces.map((i: any) => i.name)).toEqual(["IFoo"]);
  });
  it("crosspad_interface_implementations: the interface, where it is declared, who implements it", async () => {
    const r = await call("crosspad_interface_implementations", { interface_name: "IFoo" });
    expect(r.interface).toBe("IFoo");
    expect(r.defined_in).toContain("IFoo.hpp");
    expect(r.implementations.map((i: any) => i.className)).toContain("FooImpl");
  });
  it("crosspad_capabilities: the flags", async () => {
    expect((await call("crosspad_capabilities")).flags).toEqual(["Audio", "Haptics"]);
  });
});
