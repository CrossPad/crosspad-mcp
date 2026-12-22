import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import {
  parseErrors,
  countWarnings,
  findCrosspadPids,
  crosspadKill,
  crosspadBuild,
  crosspadRun,
  canonicalize,
  stripDeletedSuffix,
  simLogPath,
  tailFile,
  RUN_LOG_TAIL_LINES,
} from "./build.js";
import { BIN_EXE } from "../config.js";
import * as remote from "../utils/remote-client.js";
import * as exec from "../utils/exec.js";
import * as portOwner from "../utils/port-owner.js";

describe("parseErrors (PC build)", () => {
  it("extracts MSVC-style errors", () => {
    const output = `
main.cpp(42): error C2065: 'foo': undeclared identifier
main.cpp(43): warning C4244: conversion from 'double' to 'int'
Build succeeded.
`;
    const errors = parseErrors(output);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("error C2065");
  });

  it("extracts GCC-style errors", () => {
    const output = `
src/main.cpp:42:10: error: use of undeclared identifier 'foo'
src/main.cpp:43:5: warning: unused variable 'bar'
`;
    const errors = parseErrors(output);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("error:");
  });

  it("excludes summary lines like '0 error(s)'", () => {
    const output = `
Build: 0 error(s), 2 warning(s)
`;
    expect(parseErrors(output)).toHaveLength(0);
  });

  it("caps at 20 errors", () => {
    const lines = Array.from({ length: 30 }, (_, i) =>
      `file.cpp(${i}): error C1234: problem ${i}`
    ).join("\n");
    expect(parseErrors(lines)).toHaveLength(20);
  });

  it("returns empty for clean output", () => {
    expect(parseErrors("Building...\nDone.\n")).toHaveLength(0);
  });
});

describe("countWarnings (PC build)", () => {
  it("counts compiler warnings (GCC/Clang style)", () => {
    const output = `
src/a.cpp:1:5: warning: implicit conversion
src/b.cpp:2:10: warning: unused variable
Build: 2 warning(s)
`;
    // "2 warning(s)" excluded, only real diagnostics counted
    expect(countWarnings(output)).toBe(2);
  });

  it("counts MSVC warnings", () => {
    const output = `main.cpp(42): warning C4244: conversion from 'double' to 'int'`;
    expect(countWarnings(output)).toBe(1);
  });

  it("returns 0 for clean output", () => {
    expect(countWarnings("Building...\nDone.")).toBe(0);
  });

  it("ignores bare 'warning' keyword without compiler-diagnostic context", () => {
    // Old loose matcher counted these — now we require :line:col: or (line):
    expect(countWarnings("WARNING: cmake found something\nNote: warning is expected"))
      .toBe(0);
  });
});

describe("parseErrors regression — false positives", () => {
  it("ignores 'error' as a substring in unrelated cmake/ninja output", () => {
    const output = `
-- Configuring done
-- Found error handling library at /usr/lib
[42/100] Building CXX object src/error_handler.cpp.o
Generated error_codes.h
`;
    expect(parseErrors(output)).toHaveLength(0);
  });

  it("captures linker undefined reference", () => {
    const output = `/usr/bin/ld: undefined reference to 'foo()'`;
    expect(parseErrors(output)).toHaveLength(1);
  });

  it("captures CMake Error", () => {
    const output = `CMake Error at CMakeLists.txt:42 (find_package): could not find Foo`;
    expect(parseErrors(output)).toHaveLength(1);
  });

  it("captures Ninja FAILED marker", () => {
    const output = `[42/100] Building foo.o\nFAILED: foo.o\nclang: ...`;
    expect(parseErrors(output)).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────
// Process-detection helpers — every Linux kill regression seen in the
// field traces back to one of these, so each gets its own test.
// ─────────────────────────────────────────────────────────────────────

describe("stripDeletedSuffix", () => {
  it("strips the kernel's ' (deleted)' marker after a rebuild", () => {
    expect(stripDeletedSuffix("/foo/CrossPad (deleted)")).toBe("/foo/CrossPad");
  });
  it("leaves clean paths untouched", () => {
    expect(stripDeletedSuffix("/foo/CrossPad")).toBe("/foo/CrossPad");
  });
  it("only strips a trailing marker (not embedded)", () => {
    expect(stripDeletedSuffix("/foo (deleted)/bar")).toBe("/foo (deleted)/bar");
  });
  it("strips only one occurrence (kernel never doubles it)", () => {
    expect(stripDeletedSuffix("/x (deleted) (deleted)")).toBe("/x (deleted)");
  });
});

describe("canonicalize", () => {
  it("returns realpath when target exists", () => {
    // /proc/self exists on Linux; realpath dereferences to /proc/<own-pid>.
    if (process.platform !== "linux") return;
    const r = canonicalize("/proc/self");
    expect(r).toMatch(/^\/proc\/\d+$/);
  });
  it("falls back to path.resolve when target doesn't exist", () => {
    const fake = "/definitely/not/a/real/path/CrossPad";
    expect(canonicalize(fake)).toBe(path.resolve(fake));
  });
});

// crosspadKill / findCrosspadPids — Linux /proc-based detection regression.
// Old code used `pgrep -x CrossPad`, which compares /proc/<pid>/comm. Qt and
// pthread routinely overwrite comm via prctl(PR_SET_NAME), so a sim launched
// as the CrossPad binary often shows up under a thread name like "QSGRender"
// and pgrep returns nothing — the agent reported "couldn't kill simulator".
// These tests pin the new /proc/<pid>/exe scan that's immune to comm renames.
const isLinux = process.platform === "linux";
const linuxDescribe = isLinux ? describe : describe.skip;

linuxDescribe("findCrosspadPids (Linux /proc scan)", () => {
  let readdirSpy: ReturnType<typeof vi.spyOn>;
  let readlinkSpy: ReturnType<typeof vi.spyOn>;
  let realpathSpy: ReturnType<typeof vi.spyOn>;
  const target = path.resolve(BIN_EXE);

  beforeEach(() => {
    readdirSpy = vi.spyOn(fs, "readdirSync") as any;
    readlinkSpy = vi.spyOn(fs, "readlinkSync") as any;
    // Force canonicalize() to fall through to path.resolve so tests use the
    // raw mocked paths instead of resolving against the real filesystem.
    realpathSpy = vi.spyOn(fs, "realpathSync") as any;
    realpathSpy.mockImplementation((p: any) => {
      throw Object.assign(new Error("test-stub: realpath disabled"), { code: "ENOENT" });
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockProc(map: Record<string, string | { code: string }>) {
    readdirSpy.mockImplementation((p: any) => {
      if (p === "/proc") return Object.keys(map);
      throw new Error(`unexpected readdir: ${p}`);
    });
    readlinkSpy.mockImplementation((p: any) => {
      const m = String(p).match(/^\/proc\/([^/]+)\/exe$/);
      if (!m) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      const v = map[m[1]];
      if (v === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      if (typeof v === "object") throw Object.assign(new Error(v.code), { code: v.code });
      return v;
    });
  }

  it("matches PIDs whose /proc/<pid>/exe resolves to BIN_EXE", () => {
    mockProc({ "1": "/usr/lib/systemd/systemd", "42": target, "100": target, cpuinfo: "x", self: "x" });
    expect(findCrosspadPids().sort((a, b) => a - b)).toEqual([42, 100]);
  });

  it("ignores non-numeric /proc entries (cpuinfo, self, version, 1abc)", () => {
    readdirSpy.mockReturnValue(["cpuinfo", "self", "version", "1abc"]);
    readlinkSpy.mockImplementation(() => {
      throw new Error("readlink should not be called for non-numeric entries");
    });
    expect(findCrosspadPids()).toEqual([]);
  });

  it("survives readlink ENOENT mid-scan (process exited between readdir and readlink)", () => {
    mockProc({ "10": { code: "ENOENT" }, "20": "/bin/bash", "30": target });
    expect(findCrosspadPids()).toEqual([30]);
  });

  it("survives readlink EACCES (containerized /proc with restricted perms)", () => {
    mockProc({ "10": { code: "EACCES" }, "30": target });
    expect(findCrosspadPids()).toEqual([30]);
  });

  it("returns [] when /proc unreadable (no Linux /proc mounted)", () => {
    readdirSpy.mockImplementation(() => {
      throw new Error("EACCES");
    });
    expect(findCrosspadPids()).toEqual([]);
  });

  it("strips ' (deleted)' suffix — REGRESSION: kill silently failed after every dev rebuild", () => {
    mockProc({ "55": `${target} (deleted)` });
    expect(findCrosspadPids()).toEqual([55]);
  });

  it("does NOT match a different binary at a different path (regression: pgrep false positive)", () => {
    mockProc({ "55": "/usr/local/bin/CrossPadFake" });
    expect(findCrosspadPids()).toEqual([]);
  });

  it("does NOT match the running Node process even if /proc/self/exe were spoofed to BIN_EXE", () => {
    // Defensive: BIN_EXE could in theory be misconfigured to /usr/bin/node
    // during a botched test run. Our own PID must never appear.
    mockProc({ [String(process.pid)]: target, "99": target });
    expect(findCrosspadPids()).toEqual([99]);
  });

  it("canonicalizes BIN_EXE through symlinks before comparing", () => {
    // Simulate: BIN_EXE = /home/u/GIT/crosspad-pc/bin/CrossPad (with /home/u/GIT
    // a symlink to /mnt/big/git). /proc returns /mnt/big/git/.../CrossPad.
    // Without realpath canonicalization, the string compare fails.
    realpathSpy.mockImplementation((p: any) => {
      const s = String(p);
      // Both BIN_EXE and the /proc readlink result canonicalize to the same
      // /mnt path.
      if (s === target) return "/mnt/big/git/crosspad-pc/bin/CrossPad";
      if (s === "/mnt/big/git/crosspad-pc/bin/CrossPad") return s;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    mockProc({ "77": "/mnt/big/git/crosspad-pc/bin/CrossPad" });
    expect(findCrosspadPids()).toEqual([77]);
  });
});

linuxDescribe("crosspadKill (orchestration)", () => {
  type KillCall = { pid: number; signal: NodeJS.Signals | number | undefined };

  let killCalls: KillCall[];
  let killSpy: ReturnType<typeof vi.spyOn>;
  let readlinkSpy: ReturnType<typeof vi.spyOn>;
  let realpathSpy: ReturnType<typeof vi.spyOn>;
  let owners: ReturnType<typeof vi.spyOn>;
  let tcpAlive: boolean;
  /** pid -> its /proc/<pid>/exe; a pid not in the map has no /proc entry (gone). */
  let procs: Map<number, string>;
  /** Which signal ends a process; null = nothing does. */
  let diesOn: NodeJS.Signals | null;
  const simExe = "/somewhere/bin/CrossPad";

  beforeEach(() => {
    killCalls = [];
    tcpAlive = false;
    procs = new Map();
    diesOn = "SIGTERM";

    killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      killCalls.push({ pid, signal });
      if (signal === diesOn) procs.delete(pid);
      return true;
    }) as any);

    vi.spyOn(remote, "isSimulatorRunning").mockImplementation(async () => tcpAlive);
    vi.spyOn(remote, "closeSimConnection").mockImplementation(() => {});
    owners = vi.spyOn(portOwner, "findPortOwnerPids");

    readlinkSpy = vi.spyOn(fs, "readlinkSync") as any;
    readlinkSpy.mockImplementation((p: any) => {
      const m = String(p).match(/^\/proc\/(\d+)\/exe$/);
      const exe = m ? procs.get(Number(m[1])) : undefined;
      if (!exe) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return exe;
    });
    realpathSpy = vi.spyOn(fs, "realpathSync") as any;
    realpathSpy.mockImplementation((p: any) => {
      throw Object.assign(new Error("test-stub"), { code: "ENOENT" });
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function simulators(...pids: number[]) {
    for (const pid of pids) procs.set(pid, simExe);
    owners.mockReturnValue(pids);
  }

  it("returns was_running=false when nothing owns the port and TCP is dead", async () => {
    owners.mockReturnValue([]);
    const r = await crosspadKill();
    expect(r).toEqual({ success: true, killed_pids: [], was_running: false });
    expect(killCalls).toEqual([]);
  });

  it("asks for the owner of the default port, or of the one it was given", async () => {
    owners.mockReturnValue([]);
    const pinned = process.env.CROSSPAD_REMOTE_PORT;
    delete process.env.CROSSPAD_REMOTE_PORT;   // the default is what is asserted; the suite pins the variable
    try { await crosspadKill(); } finally { if (pinned !== undefined) process.env.CROSSPAD_REMOTE_PORT = pinned; }
    await crosspadKill({ port: 20001 });
    expect(owners.mock.calls.map((c) => c[0])).toEqual([19840, 20001]);
  });

  it("SIGTERMs the port's owner and nothing else; succeeds when it exits", async () => {
    simulators(111);
    procs.set(222, simExe); // another simulator — the user's — on another port
    const r = await crosspadKill({ port: 20001 });
    expect(r.success).toBe(true);
    expect(r.was_running).toBe(true);
    expect(r.killed_pids).toEqual([111]);
    expect(killCalls).toEqual([{ pid: 111, signal: "SIGTERM" }]);
  });

  it("escalates to SIGKILL when SIGTERM doesn't clear within 3s", async () => {
    simulators(777);
    diesOn = "SIGKILL";
    const r = await crosspadKill();
    expect(r.success).toBe(true);
    expect(r.killed_pids).toEqual([777]);
    const signals = killCalls.map((k) => k.signal);
    expect(signals).toContain("SIGTERM");
    expect(signals).toContain("SIGKILL");
  }, 10000);

  it("reports failure with diagnostics when even SIGKILL leaves the sim alive", async () => {
    simulators(999);
    diesOn = null;
    const r = await crosspadKill();
    expect(r.success).toBe(false);
    expect(r.was_running).toBe(true);
    expect(r.error).toMatch(/SIGTERM\+SIGKILL/);
    expect(r.error).toMatch(/pids=999/);
  }, 10000);

  it("surfaces EPERM in the error message — REGRESSION: previous code swallowed it silently", async () => {
    simulators(5000);
    killSpy.mockImplementation(((_pid: number, signal?: NodeJS.Signals | number) => {
      killCalls.push({ pid: _pid, signal });
      const e: NodeJS.ErrnoException = new Error("operation not permitted") as any;
      e.code = "EPERM";
      throw e;
    }) as any);

    const r = await crosspadKill();
    expect(r.success).toBe(false);
    expect(r.killed_pids).toEqual([]); // none successfully signaled
    expect(r.error).toMatch(/EPERM/);
    expect(r.error).toMatch(/pid=5000/);
  }, 10000);

  it("treats ESRCH (PID already exited) as success — no spurious failure on race", async () => {
    simulators(42);
    killSpy.mockImplementation(((_pid: number, signal?: NodeJS.Signals | number) => {
      killCalls.push({ pid: _pid, signal });
      procs.delete(_pid);
      const e: NodeJS.ErrnoException = new Error("no such process") as any;
      e.code = "ESRCH";
      throw e;
    }) as any);

    const r = await crosspadKill();
    expect(r.success).toBe(true);
    expect(r.was_running).toBe(true);
    expect(r.killed_pids).toEqual([42]);
    expect(r.error).toBeUndefined();
  });

  it("reports a TCP answer with no owner it could find", async () => {
    // The port answers but /proc shows no owner (another user's process).
    tcpAlive = true;
    owners.mockReturnValue([]);
    const r = await crosspadKill();
    expect(r.was_running).toBe(true);
    expect(r.success).toBe(false);
    expect(r.killed_pids).toEqual([]);
    expect(r.error).toMatch(/tcp_alive=true/);
  });

  it("leaves a port holder that is not a CrossPad binary alone", async () => {
    procs.set(31, "/usr/bin/python3");
    owners.mockReturnValue([31]);
    const r = await crosspadKill();
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not a CrossPad simulator/);
    expect(killCalls).toEqual([]);
  });

  it("takes a worktree build for a simulator: same file name, other directory", async () => {
    procs.set(55, "/home/u/GIT/_wt/pc-x/bin/CrossPad");
    owners.mockReturnValue([55]);
    const r = await crosspadKill({ port: 20002 });
    expect(r.killed_pids).toEqual([55]);
  });

  it("kills an exact pid without asking about ports, after checking what it is", async () => {
    procs.set(66, simExe);
    const r = await crosspadKill({ pid: 66 });
    expect(r.success).toBe(true);
    expect(r.killed_pids).toEqual([66]);
    expect(owners).not.toHaveBeenCalled();

    procs.set(67, "/bin/sleep");
    const refused = await crosspadKill({ pid: 67 });
    expect(refused.success).toBe(false);
    expect(killCalls.some((k) => k.pid === 67)).toBe(false);
  });

  it("all=true sweeps every process running the built binary", async () => {
    const readdirSpy = vi.spyOn(fs, "readdirSync") as any;
    readdirSpy.mockImplementation((p: any) => (p === "/proc" ? ["10", "11"] : []));
    procs.set(10, path.resolve(BIN_EXE));
    procs.set(11, path.resolve(BIN_EXE));
    const r = await crosspadKill({ all: true });
    expect(r.killed_pids.sort()).toEqual([10, 11]);
    expect(owners).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────
// crosspad_run log capture. A simulator that dies during startup used to
// report only "the control port did not answer", which says nothing about
// the missing SDL2, the unreadable kit or whatever actually killed it.
// ─────────────────────────────────────────────────────────────────────

describe("tailFile", () => {
  it("returns the last n lines", () => {
    const f = path.join(os.tmpdir(), `crosspad-tail-${process.pid}.log`);
    fs.writeFileSync(f, Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n") + "\n");
    const tail = tailFile(f, 30);
    expect(tail).toHaveLength(30);
    expect(tail[29]).toBe("line 99");
    fs.rmSync(f, { force: true });
  });

  it("returns [] rather than throwing when there is no log", () => {
    expect(tailFile("/definitely/not/here.log", 30)).toEqual([]);
  });
});

describe("simLogPath", () => {
  it("names one file per launch, under hil_logs", () => {
    const a = simLogPath(Date.parse("2026-08-26T10:11:12Z"));
    expect(a).toMatch(/hil_logs[/\\]sim_20260826_101112\.log$/);
    expect(simLogPath(Date.parse("2026-08-26T10:11:13Z"))).not.toBe(a);
  });
});

describe("crosspadRun (log capture)", () => {
  const written: string[] = [];

  beforeEach(() => {
    // The binary is not built in CI; the launch path only needs it to exist.
    vi.spyOn(fs, "existsSync").mockReturnValue(true);
  });

  afterEach(() => {
    for (const f of written.splice(0)) fs.rmSync(f, { force: true });
    vi.restoreAllMocks();
  });

  /** Stand in for the spawn: write `output` where the real sim's stdio would go. */
  function fakeSpawn(pid: number | null, output: string) {
    vi.spyOn(exec, "spawnDetached").mockImplementation(((_e: string, _a: string[], _c: string, target?: string) => {
      if (target) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, output);
        written.push(target);
      }
      return pid;
    }) as any);
  }

  it("hands back the log path when the sim comes up", async () => {
    fakeSpawn(4242, "CrossPad ready\n");
    let calls = 0;
    vi.spyOn(remote, "isSimulatorRunning").mockImplementation(async () => ++calls > 1);
    vi.spyOn(remote, "closeSimConnection").mockImplementation(() => {});

    const r = await crosspadRun();
    expect(r.responsive).toBe(true);
    expect(r.log_path).toMatch(/hil_logs[/\\]sim_.*\.log$/);
    // Nothing went wrong, so nothing is inlined — the link is enough.
    expect(r.log_tail).toBeUndefined();
  }, 10000);

  it("brings back the sim's last words when it dies during the probe", async () => {
    const output = Array.from({ length: 50 }, (_, i) => `startup ${i}`).join("\n") +
      "\nerror while loading shared libraries: libSDL2-2.0.so.0\n";
    fakeSpawn(4243, output);
    vi.spyOn(remote, "isSimulatorRunning").mockResolvedValue(false);
    vi.spyOn(remote, "closeSimConnection").mockImplementation(() => {});
    // The process is gone by the first poll.
    vi.spyOn(process, "kill").mockImplementation(((_pid: number) => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    }) as any);

    const r = await crosspadRun();
    expect(r.responsive).toBe(false);
    expect(r.log_tail).toHaveLength(RUN_LOG_TAIL_LINES);
    expect(r.log_tail!.at(-1)).toMatch(/libSDL2/);
    expect(r.error).toMatch(/exited before the control port answered/);
  }, 10000);
});

describe("crosspadBuild configure line", () => {
  it("exports the compile database so crosspad_symbol has the project's own sources", async () => {
    const cmds: string[] = [];
    const ok = { success: true, stdout: "", stderr: "", exitCode: 0 };
    vi.spyOn(exec, "runBuild").mockImplementation(((cmd: string) => { cmds.push(cmd); return ok; }) as never);
    vi.spyOn(exec, "runBuildStream").mockImplementation((async (cmd: string) => { cmds.push(cmd); return ok; }) as never);
    try {
      await crosspadBuild("reconfigure");
      expect(cmds[0]).toContain("cmake -B build");
      expect(cmds[0]).toContain("-DCMAKE_EXPORT_COMPILE_COMMANDS=ON");
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("crosspadRun options", () => {
  afterEach(() => vi.restoreAllMocks());

  it("isolated: own port and profile, no sound, no MIDI, the view's flags", async () => {
    const own = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-run-"));
    const binary = path.join(own, "CrossPad");
    fs.writeFileSync(binary, "a build");
    let spawned: { args: string[]; env: NodeJS.ProcessEnv } | undefined;
    vi.spyOn(exec, "spawnDetached").mockImplementation(((_e: string, args: string[], _c: string, _l: string, env: NodeJS.ProcessEnv) => {
      spawned = { args, env };
      return 4244;
    }) as never);
    vi.spyOn(remote, "closeSimConnection").mockImplementation(() => {});
    let calls = 0;
    vi.spyOn(remote, "isSimulatorRunning").mockImplementation(async () => ++calls > 1);

    const profileDir = path.join(own, "profile");
    const r = await crosspadRun({ binary, isolated: true, profileDir, view: "fullscreen", hires: true, fakeBattery: "57+" });

    expect(spawned!.args).toEqual(["--fullscreen", "--hires"]);
    expect(spawned!.env).toMatchObject({ CROSSPAD_AUDIO: "off", CROSSPAD_NO_MIDI: "1", CROSSPAD_FAKE_BATTERY: "57+", CROSSPAD_PROFILE_DIR: profileDir });
    expect(r.port).not.toBe(19840);
    expect(JSON.parse(fs.readFileSync(path.join(profileDir, "preferences.json"), "utf-8"))).toEqual({ "cfg_system/usb_autoconn": 0 });
  }, 10000);
});
