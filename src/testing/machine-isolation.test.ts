// The suite must not depend on who is using this machine's bench. The lease lives in
// the crosspad-hil daemon (its state file, $CROSSPAD_HIL_BENCH or
// $XDG_STATE_HOME/crosspad-hil/bench.json); the server reaches it through
// getHilDaemon(), whose daemon a test used to spawn for real.
import { vi, describe, it, expect, afterAll } from "vitest";

const env = vi.hoisted(() => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  // What the shared setup chose, read before this file plays a machine whose own lease is held.
  const suite = {
    bench: process.env.CROSSPAD_HIL_BENCH,
    config: process.env.XDG_CONFIG_HOME,
    state: process.env.XDG_STATE_HOME,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-lease-"));
  fs.mkdirSync(path.join(dir, "state", "crosspad-hil"), { recursive: true });
  fs.writeFileSync(path.join(dir, "state", "crosspad-hil", "bench.json"), JSON.stringify({ holder: "someone-else" }));
  // A stand-in for `python -m crosspad_hil.serve` that answers bench.check from that file.
  const fake = path.join(dir, "fake-hil.mjs");
  fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from "node:fs"; import path from "node:path";
import os from "node:os"; import readline from "node:readline";
const bench = process.env.CROSSPAD_HIL_BENCH
  || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "crosspad-hil", "bench.json");
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  const { id, op, args } = JSON.parse(l);
  const reply = (o) => console.log(JSON.stringify({ id, ...o }));
  if (op !== "bench.check") return reply({ ok: true, result: { version: "fake" } });
  let lease = null; try { lease = JSON.parse(fs.readFileSync(bench, "utf8")); } catch {}
  if (lease && lease.holder && lease.holder !== args.holder)
    return reply({ ok: false, error: { code: "BENCH_BUSY", message: "held by " + lease.holder, details: { holder: lease.holder } } });
  reply({ ok: true, result: {} });
});
`, { mode: 0o755 });
  delete process.env.CROSSPAD_HIL_BENCH;       // the machine's default location, held by somebody else
  process.env.XDG_STATE_HOME = path.join(dir, "state");
  process.env.XDG_CONFIG_HOME = path.join(dir, "cfg");
  process.env.CROSSPAD_HIL_PYTHON = fake;
  return { suite, dir };
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getHilDaemon, HilDaemon } from "../hil/daemon.js";
import { benchGate } from "../tools/bench.js";
import net from "node:net";
import { isSimulatorRunning } from "../utils/remote-client.js";
import { userConfigPath } from "../utils/userConfig.js";
import { blockedConnects, blockedSpawns } from "./isolate-machine.js";

describe("the suite does not read the machine's bench lease", () => {
  it("a bench check through the server's daemon is not refused by a lease held at the default location", async () => {
    await expect(benchGate(getHilDaemon(), "crosspad_trace start")).resolves.toBeUndefined();
  });

  it("the shared setup points the lease, the state and the config at a per-run temp dir", () => {
    const tmp = os.tmpdir() + path.sep;
    expect(env.suite.bench?.startsWith(tmp)).toBe(true);
    expect(env.suite.state?.startsWith(tmp)).toBe(true);
    expect(env.suite.config?.startsWith(tmp)).toBe(true);
    expect(userConfigPath().startsWith(env.dir)).toBe(true);
  });

  it("a real crosspad-hil daemon cannot be started by a test", async () => {
    const real = new HilDaemon({ python: "/nonexistent/python" });
    await expect(real.start()).rejects.toThrow(/real crosspad-hil daemon/);
    expect(blockedSpawns.splice(0)).toHaveLength(1);
  });

  it("a tool that would talk to the simulator finds none and attempts no connection to 19840", async () => {
    expect(process.env.CROSSPAD_REMOTE_PORT).toBe("1");
    await expect(isSimulatorRunning()).resolves.toBe(false);
    delete process.env.CROSSPAD_REMOTE_PORT;   // the client's default, where a real simulator would be
    await expect(isSimulatorRunning()).resolves.toBe(false);
    process.env.CROSSPAD_REMOTE_PORT = "1";
    expect(blockedConnects.splice(0)).toEqual(["127.0.0.1:1", "127.0.0.1:19840"]);
  });

  const forms: Array<[string, (host: string | undefined, port: number) => net.Socket]> = [
    ["net.connect(port, host)", (h, p) => (h ? net.connect(p, h) : net.connect({ port: p }))],
    ["net.createConnection({ port })", (h, p) => net.createConnection(h ? { port: p, host: h } : { port: p })],
    ["new Socket().connect(\"port\")", (h, p) => (h ? new net.Socket().connect(p, h) : new net.Socket().connect(String(p)))],
  ];

  it.each([
    [undefined, "localhost:19840"], ["127.0.0.1", "127.0.0.1:19840"], ["::ffff:127.0.0.1", "::ffff:127.0.0.1:19840"],
    ["LOCALHOST", "LOCALHOST:19840"], ["127.0.0.2", "127.0.0.2:19840"],
  ])("a connect to %s on 19840 is blocked and recorded, whatever the call form", async (host, recorded) => {
    for (const [, make] of forms) {
      const sock = make(host, 19840);
      const err = await new Promise<Error>((res) => sock.once("error", res));
      expect(err.message).toMatch(/does not serve/);
    }
    expect(blockedConnects.splice(0)).toEqual([recorded, recorded, recorded]);
  });

  it("a server the test starts itself is reachable through every call form", async () => {
    const server = net.createServer((c) => c.end("hi"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    try {
      for (const host of ["127.0.0.1", undefined] as const) {
        for (const [name, make] of forms) {
          const sock = make(host, port);
          const got = await new Promise<string>((res, rej) => { sock.once("error", rej); sock.once("data", (d) => res(String(d))); });
          expect(got, name).toBe("hi");
          sock.destroy();
        }
      }
    } finally { server.close(); }
    expect(blockedConnects).toEqual([]);
  });
});

afterAll(() => { fs.rmSync(env.dir, { recursive: true, force: true }); });
