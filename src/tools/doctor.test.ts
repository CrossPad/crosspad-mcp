import { describe, it, expect, vi } from "vitest";
import { O_Doctor, runDoctorChecks, compareVersions, registerDoctorTool, type DoctorProbe } from "./doctor.js";
import { fakeDaemon } from "../testing/fake-daemon.js";
import { fakeServer, fakeExtra, modernExtra } from "../testing/fake-server.js";
import { setServerEra } from "../policy/confirm.js";
import { HandleRegistry } from "../handles.js";
import { JobRegistry } from "../tasks.js";
import { HilError } from "../hil/daemon.js";
import type { ToolContext } from "../tool-context.js";
import { _setUpdateForTest, updateInstructions } from "../update-check.js";

const NOW = 1_700_000_000_000;

function probe(over: Partial<DoctorProbe> = {}): DoctorProbe {
  return {
    hilPython: () => "/venv/bin/python",
    pythonRunnable: async () => true,
    hilVersion: async () => "1.0.0",
    requiredHilVersion: () => "1.0.0",
    idfRoot: () => "/git/platform-idf",
    idfExportExists: () => true,
    pcRoot: () => "/git/crosspad-pc",
    // the doctor joins paths with the platform separator; the fixture lists them with "/"
    exists: (p) => ["/git/platform-idf", "/git/crosspad-pc", "/git/platform-idf/build_v2", "/git/platform-idf/build_v2/CrossPad.bin", "/git/crosspad-pc/bin/CrossPad"].includes(p.replace(/\\/g, "/")),
    mtimeMs: (p) => (p.endsWith("CrossPad") || p.endsWith("CrossPad.bin") ? NOW - 60_000 : null),
    newestSourceMtimeMs: () => NOW - 120_000,
    simBinary: () => "/git/crosspad-pc/bin/CrossPad",
    clangdPath: () => ({ path: "/usr/bin/clangd", source: "PATH" }),
    knownRepos: () => [],
    readText: () => null,
    ...over,
  };
}

const byName = (checks: Array<{ name: string; ok: boolean; detail: string; fix: string }>) =>
  Object.fromEntries(checks.map((c) => [c.name, c]));

describe("compareVersions", () => {
  it("orders semver numerically", () => {
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.10.0", "1.9.3")).toBeGreaterThan(0);
    expect(compareVersions("0.9.0", "1.0.0")).toBeLessThan(0);
  });
});

describe("repos check", () => {
  const known = [
    { name: "crosspad-core", role: "portable core", path: "/git/crosspad-core", path_source: "default" as const },
    { name: "crosspad-pc", role: "PC simulator", path: "/git/crosspad-pc", path_source: "default" as const },
    { name: "platform-idf", role: "ESP-IDF firmware", path: "/git/platform-idf", path_source: "env" as const },
    { name: "ESP32-S3", role: "Arduino firmware", path: "/git/ESP32-S3", path_source: "default" as const },
  ];
  const present = ["/git/crosspad-pc/.git", "/git/platform-idf/.git", "/git/platform-idf/components/crosspad-core/.git"];
  const files: Record<string, string> = {
    "/git/platform-idf/.gitmodules": '[submodule "core"]\n\tpath = components/crosspad-core\n\turl = ../x\n',
    "/git/platform-idf/crosspad.local.json": JSON.stringify({ board: "v2" }),
  };
  const p = () => probe({
    knownRepos: () => known,
    exists: (q) => present.includes(q.replace(/\\/g, "/")) || probe().exists(q),
    readText: (q) => files[q.replace(/\\/g, "/")] ?? null,
  });

  it("names the cloned repos, the ones only checked out as submodules and the missing ones", async () => {
    const m = byName(await runDoctorChecks(p(), async () => []));
    expect(m.repos.ok).toBe(true);
    expect(m.repos.detail).toBe(
      "2 of 4 CrossPad repos cloned: crosspad-pc, platform-idf (env path); as submodules only: crosspad-core (in platform-idf); missing: ESP32-S3 (Arduino firmware)",
    );
    expect(m.repos.fix).toContain("clone ESP32-S3");
  });

  it("a missing repo does not fail the doctor", async () => {
    const checks = await runDoctorChecks(p(), async () => []);
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  it("build_dirs says which board crosspad.local.json remembers", async () => {
    const m = byName(await runDoctorChecks(p(), async () => []));
    expect(m.build_dirs.detail).toContain("board v2 remembered (crosspad.local.json)");
  });

  it("no known repos (a fake probe): no repos check", async () => {
    expect(byName(await runDoctorChecks(probe(), async () => [])).repos).toBeUndefined();
  });
});

describe("runDoctorChecks", () => {
  it("is all-ok with a healthy probe and merges daemon checks", async () => {
    const checks = await runDoctorChecks(probe(), async () => [{ name: "udev_dialout", ok: true, detail: "in dialout", fix: "" }]);
    const m = byName(checks);
    expect(m.hil_python.ok).toBe(true);
    expect(m.hil_version.ok).toBe(true);
    expect(m.idf_root.ok).toBe(true);
    expect(m.idf_env.ok).toBe(true);
    expect(m.pc_root.ok).toBe(true);
    expect(m.build_dirs.ok).toBe(true);
    expect(m.sim_binary.ok).toBe(true);
    expect(m.udev_dialout.ok).toBe(true);
    expect(checks.every((c) => c.ok)).toBe(true);
  });
  it("fails hil_version when crosspad_hil is older than package.json hilVersion", async () => {
    const checks = await runDoctorChecks(probe({ hilVersion: async () => "0.9.0", requiredHilVersion: () => "1.0.0" }), async () => []);
    const m = byName(checks);
    expect(m.hil_version.ok).toBe(false);
    expect(m.hil_version.fix).toContain("crosspad-hil");
  });
  it("fails hil_python when the interpreter cannot run and skips the version check", async () => {
    const checks = await runDoctorChecks(probe({ pythonRunnable: async () => false }), async () => []);
    const m = byName(checks);
    expect(m.hil_python.ok).toBe(false);
    expect(m.hil_version.ok).toBe(false);
    expect(m.hil_version.detail).toContain("skipped");
  });
  it("reports a stale sim binary", async () => {
    const checks = await runDoctorChecks(probe({ newestSourceMtimeMs: () => NOW }), async () => []);
    expect(byName(checks).sim_binary.ok).toBe(false);
    expect(byName(checks).sim_binary.fix).toContain("crosspad_build");
  });
  it("reports no build dir at all", async () => {
    const checks = await runDoctorChecks(probe({ exists: (p) => ["/git/platform-idf", "/git/crosspad-pc"].includes(p) }), async () => []);
    const m = byName(checks);
    expect(m.build_dirs.ok).toBe(false);
    expect(m.sim_binary.ok).toBe(false);
  });
  it("turns a daemon failure into a single failed 'daemon' check", async () => {
    const checks = await runDoctorChecks(probe(), async () => { throw new HilError("DAEMON_DIED", "exit 1", "reinstall"); });
    const m = byName(checks);
    expect(m.daemon.ok).toBe(false);
    expect(m.daemon.detail).toContain("exit 1");
  });
});

describe("crosspad_doctor tool", () => {
  it("returns ok=false when any check fails", async () => {
    const daemon = fakeDaemon({ "devices.doctor": () => ({ checks: [{ name: "port_locks", ok: false, detail: "/dev/ttyACM0 held by pid 4242 (console)", fix: "kill 4242" }] }) });
    const ctx: ToolContext = { daemon: () => daemon, policy: { mode: "lab", rules: [] }, jobs: new JobRegistry(), handles: new HandleRegistry() };
    const fs = fakeServer();
    registerDoctorTool(fs.server, ctx, probe());
    const res = await fs.tools.get("crosspad_doctor")!.cb({}, fakeExtra());
    expect(res.structuredContent.success).toBe(true);
    expect(res.structuredContent.ok).toBe(false);
    const names = (res.structuredContent.checks as any[]).map((c) => c.name);
    expect(names).toContain("port_locks");
    expect(names).toContain("hil_python");
  });
});

describe("clangd check", () => {
  it("names the install line when the language server is not there", async () => {
    // Only crosspad_symbol needs it, so its absence must read as an absent
    // binary rather than as a broken tool.
    const checks = await runDoctorChecks(probe({ clangdPath: () => null }), async () => []);
    const c = byName(checks).clangd;
    expect(c.ok).toBe(false);
    expect(c.fix).toContain("CROSSPAD_CLANGD");
    expect(c.fix).toContain("esp-clang");
  });

  it("says where it found one", async () => {
    const checks = await runDoctorChecks(probe({ clangdPath: () => ({ path: "/x/clangd", source: "esp-clang" }) }), async () => []);
    expect(byName(checks).clangd.detail).toBe("/x/clangd (esp-clang)");
  });
});


// ── the daemon as a process ─────────────────────────────────────────────────

import { knowledgeCache } from "../resources/knowledge.js";

const DSTATS = {
  version: "1.1.0", pid: 1973262, uptime_s: 7200, ops_total: 431,
  handles: {}, handles_total: 0, threads: 6, open_fds: 31, alsa_seq_clients: 4,
};

function ctxWith(daemon: ReturnType<typeof fakeDaemon>): ToolContext {
  return { daemon: () => daemon, policy: { mode: "lab", rules: [] }, jobs: new JobRegistry(), handles: new HandleRegistry() };
}

describe("hil_daemon check", () => {
  it("reports uptime, ops, handles and the resources held", async () => {
    const checks = await runDoctorChecks(probe(), async () => [], async () => ({ ...DSTATS, handles: { con: 1 }, handles_total: 1 }));
    const c = byName(checks).hil_daemon;
    expect(c.ok).toBe(true);
    expect(c.detail).toContain("pid 1973262");
    expect(c.detail).toContain("431 ops");
    expect(c.detail).toContain("conx1");
    expect(c.detail).toContain("4 ALSA seq clients");
  });

  it("fails and names the repair once the ALSA clients are over budget", async () => {
    const checks = await runDoctorChecks(probe(), async () => [], async () => ({ ...DSTATS, alsa_seq_clients: 40 }));
    const c = byName(checks).hil_daemon;
    expect(c.ok).toBe(false);
    expect(c.fix).toContain("restart_daemon");
  });

  it("does not fail a daemon that predates serve.stats, but says to upgrade", async () => {
    const checks = await runDoctorChecks(probe(), async () => [], async () => { throw new HilError("BAD_ARGS", "unknown op 'serve.stats'"); });
    const c = byName(checks).hil_daemon;
    expect(c.ok).toBe(true);
    expect(c.detail).toContain("predates serve.stats");
    expect(c.fix).toContain("Upgrade crosspad-hil");
  });

  it("fails on any other serve.stats error", async () => {
    const checks = await runDoctorChecks(probe(), async () => [], async () => { throw new HilError("DAEMON_DIED", "exit 1"); });
    const c = byName(checks).hil_daemon;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain("exit 1");
  });

  it("is absent when no stats source is given", async () => {
    const checks = await runDoctorChecks(probe(), async () => []);
    expect(byName(checks).hil_daemon).toBeUndefined();
  });
});

describe("crosspad_doctor action=restart_daemon under --read-only", () => {
  const ro: ToolContext["policy"] = { mode: "readonly", rules: [] };
  const ctxRo = (daemon: ReturnType<typeof fakeDaemon>): ToolContext => ({ ...ctxWith(daemon), policy: ro });
  it("is refused, with or without a confirm_token, and the daemon is left alone", async () => {
    const daemon = fakeDaemon({ "serve.stats": () => DSTATS });
    const fs = fakeServer();
    registerDoctorTool(fs.server, ctxRo(daemon), probe());
    for (const args of [{ action: "restart_daemon" }, { action: "restart_daemon", confirm_token: "cfm_1_0000000000000000_" + "0".repeat(64) }]) {
      const res = await fs.tools.get("crosspad_doctor")!.cb(args, fakeExtra());
      expect(res.structuredContent.success).toBe(false);
      expect(res.structuredContent.error.code).toBe("HIDDEN");
    }
    expect(daemon.calls).toEqual([]);
  });
  it("the default check still runs", async () => {
    const daemon = fakeDaemon({ "devices.doctor": () => ({ checks: [] }), "serve.stats": () => DSTATS });
    const fs = fakeServer();
    registerDoctorTool(fs.server, ctxRo(daemon), probe());
    const res = await fs.tools.get("crosspad_doctor")!.cb({}, fakeExtra());
    expect(res.structuredContent.success).toBe(true);
  });
});

describe("crosspad_doctor action=restart_daemon", () => {
  it("restarts and reports the daemon it came back as", async () => {
    const daemon = fakeDaemon({ "serve.stats": () => DSTATS });
    const fs = fakeServer();
    registerDoctorTool(fs.server, ctxWith(daemon), probe());
    const res = await fs.tools.get("crosspad_doctor")!.cb({ action: "restart_daemon" }, fakeExtra());
    expect(res.structuredContent.success).toBe(true);
    expect(res.structuredContent.action).toBe("restart_daemon");
    expect(res.structuredContent.dropped_handles).toBe(0);
    expect((res.structuredContent.daemon as { pid: number }).pid).toBe(1973262);
  });

  it("asks first when the restart would drop open handles", async () => {
    const daemon = fakeDaemon({ "serve.stats": () => ({ ...DSTATS, handles: { con: 1, task: 1 }, handles_total: 2 }) });
    const fs = fakeServer();
    registerDoctorTool(fs.server, ctxWith(daemon), probe());
    const res = await fs.tools.get("crosspad_doctor")!.cb({ action: "restart_daemon" }, fakeExtra());
    expect(res.structuredContent.outcome).toBe("confirmation_required");
    const token = (res.structuredContent.confirmation as { token: string }).token;
    const go = await fs.tools.get("crosspad_doctor")!.cb({ action: "restart_daemon", confirm_token: token }, fakeExtra());
    expect(go.structuredContent.success).toBe(true);
    expect(go.structuredContent.dropped_handles).toBe(2);
  });

  it("still restarts when the daemon cannot answer serve.stats", async () => {
    const daemon = fakeDaemon({});
    const fs = fakeServer();
    registerDoctorTool(fs.server, ctxWith(daemon), probe());
    const res = await fs.tools.get("crosspad_doctor")!.cb({ action: "restart_daemon" }, fakeExtra());
    expect(res.structuredContent.success).toBe(true);
    expect(res.structuredContent.dropped_handles).toBe(0);
  });

  it("default action still runs the checks and now includes hil_daemon", async () => {
    const daemon = fakeDaemon({ "devices.doctor": () => ({ checks: [] }), "serve.stats": () => DSTATS });
    const fs = fakeServer();
    registerDoctorTool(fs.server, ctxWith(daemon), probe());
    const res = await fs.tools.get("crosspad_doctor")!.cb({}, fakeExtra());
    const names = (res.structuredContent.checks as Array<{ name: string }>).map((c) => c.name);
    expect(names).toContain("hil_daemon");
    expect(res.structuredContent.action).toBe("check");
  });
});

describe("crosspad_doctor restart vs the cached scenario catalog", () => {
  it("clears the knowledge cache, so a new scenario is visible after a restart", async () => {
    knowledgeCache.set("crosspad://hil/catalog", { scenarios: [] });
    const daemon = fakeDaemon({ "serve.stats": () => DSTATS });
    const fs = fakeServer();
    registerDoctorTool(fs.server, ctxWith(daemon), probe());
    await fs.tools.get("crosspad_doctor")!.cb({ action: "restart_daemon" }, fakeExtra());
    expect(knowledgeCache.get("crosspad://hil/catalog")).toBeUndefined();
  });

  it("leaves the cache alone on an ordinary check", async () => {
    knowledgeCache.set("crosspad://hil/catalog", { scenarios: [] });
    const daemon = fakeDaemon({ "devices.doctor": () => ({ checks: [] }), "serve.stats": () => DSTATS });
    const fs = fakeServer();
    registerDoctorTool(fs.server, ctxWith(daemon), probe());
    await fs.tools.get("crosspad_doctor")!.cb({}, fakeExtra());
    expect(knowledgeCache.get("crosspad://hil/catalog")).toBeDefined();
    knowledgeCache.clear();
  });
});

describe("update in the result", () => {
  const info = { current: "11.0.0", latest: "11.1.0", checked_at: "2026-11-30T00:00:00.000Z", how: "npm install -g crosspad-mcp-server@latest, then restart the MCP connection" };
  const run = async () => {
    const daemon = fakeDaemon({ "devices.doctor": () => ({ checks: [] }) });
    const ctx: ToolContext = { daemon: () => daemon, policy: { mode: "lab", rules: [] }, jobs: new JobRegistry(), handles: new HandleRegistry() };
    const fs = fakeServer();
    registerDoctorTool(fs.server, ctx, probe());
    return fs.tools.get("crosspad_doctor")!.cb({}, fakeExtra());
  };

  it("an instruction for a 300-character path validates against the output schema", async () => {
    const how = updateInstructions("npm", "/" + "d".repeat(300) + "/node_modules/crosspad-mcp-server/dist/index.js", "/usr/bin/node");
    expect(O_Doctor.update.safeParse({ ...info, how }).success).toBe(true);
  });

  it("shows the update every time while one is known, and omits it otherwise", async () => {
    expect((await run()).structuredContent.update).toBeUndefined();
    _setUpdateForTest(info);
    expect((await run()).structuredContent.update).toEqual(info);
    expect((await run()).structuredContent.update).toEqual(info);
    _setUpdateForTest(null);
    expect("update" in (await run()).structuredContent).toBe(false);
  });
});

describe("a token result is a question, not a failure (crosspad_doctor)", () => {
  it.each(["legacy", "modern"] as const)("%s era in token mode: no isError, passes the schema, carries the docs field", async (era) => {
    vi.stubEnv("CROSSPAD_MCP_CONFIRM", "token");
    try {
      const fs = fakeServer();
      registerDoctorTool(fs.server, ctxWith(fakeDaemon({ "serve.stats": () => ({ ...DSTATS, handles: { con: 1 }, handles_total: 1 }) })), probe());
      if (era === "modern") setServerEra(fs.server, "modern");
      const res = await fs.tools.get("crosspad_doctor")!.cb({ action: "restart_daemon" }, era === "modern" ? modernExtra() : fakeExtra());
      expect(res.structuredContent.outcome).toBe("confirmation_required");
      expect(res.isError).not.toBe(true);
      expect(String(res.structuredContent.docs)).toContain("crosspad_doctor");
      expect(res.content[0].text).toContain("crosspad_doctor");
    } finally { vi.unstubAllEnvs(); }
  });
});
