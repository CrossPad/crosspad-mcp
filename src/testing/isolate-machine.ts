// Vitest setup: the suite never reads or writes this machine's own state. The shared
// bench lease lives in the crosspad-hil daemon (its state file, $CROSSPAD_HIL_BENCH or
// $XDG_STATE_HOME/crosspad-hil/bench.json), so a test that spawned the real daemon
// answered to whoever held the board at that moment. Here:
//  - the lease, state and config locations point at a per-run temp directory;
//  - getHilDaemon() hands out a daemon that answers every op "unknown", which the
//    bench gate reads as "no lease to honour"; a test wanting replies makes its own
//    (fake-daemon.ts);
//  - CROSSPAD_REMOTE_PORT is pinned to port 1 (a simulator binds 198xx, never a
//    privileged port), and a TCP connect to this machine on a port no server of this
//    test process listens on fails the test file: a test that needs a simulator
//    starts a fake of its own (remote-client.test.ts) or mocks the client;
//  - starting a real crosspad-hil daemon fails the test file, even when the code
//    under test swallows the error.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { afterAll, beforeEach } from "vitest";
import { HilDaemon, _setHilDaemonForTest } from "../hil/daemon.js";
import { fakeDaemon } from "./fake-daemon.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-mcp-test-"));
process.env.CROSSPAD_HIL_BENCH = path.join(dir, "state", "crosspad-hil", "bench.json");
process.env.XDG_STATE_HOME = path.join(dir, "state");
process.env.XDG_CONFIG_HOME = path.join(dir, "config");
process.env.XDG_CACHE_HOME = path.join(dir, "cache");

process.env.CROSSPAD_REMOTE_PORT = "1";
delete process.env.CROSSPAD_REMOTE_HOST;

export const blockedSpawns: string[] = [];
export const blockedConnects: string[] = [];

// Ports this process listens on are the test's own fakes; any other loopback port may be
// a developer's real simulator.
const ownPorts = new Set<number>();
const realListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
  this.once("listening", () => {
    const a = this.address();
    if (a && typeof a === "object") ownPorts.add(a.port);
  });
  return (realListen as (...a: unknown[]) => net.Server).apply(this, args);
} as typeof net.Server.prototype.listen;

const LOCAL = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0", "::", undefined]);
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const first = args[0];
  let port: number | undefined;
  let host: string | undefined;
  if (typeof first === "number") { port = first; host = typeof args[1] === "string" ? args[1] : undefined; }
  else if (first && typeof first === "object" && "port" in first) {
    port = Number((first as { port: unknown }).port);
    host = (first as { host?: string }).host;
  }
  if (port !== undefined && LOCAL.has(host) && !ownPorts.has(port)) {
    blockedConnects.push(`${host ?? "localhost"}:${port}`);
    queueMicrotask(() => this.destroy(new Error(`a test connected to ${host ?? "localhost"}:${port}, a port it does not serve (a real simulator may listen there)`)));
    return this;
  }
  return (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof net.Socket.prototype.connect;

const realStart = HilDaemon.prototype.start;
HilDaemon.prototype.start = function (this: HilDaemon): Promise<void> {
  // A daemon given a spawnFn is a test's own; only the default spawns a process.
  if (this.spawnsRealProcess) {
    blockedSpawns.push("crosspad_hil.serve");
    return Promise.reject(new Error("a test started the real crosspad-hil daemon (it reads the machine's bench lease); use fakeDaemon() or a spawnFn"));
  }
  return realStart.call(this);
};

// Also after a test's _resetHilDaemonForTest(): the next getHilDaemon() is the fake again,
// never a lazily built real one.
beforeEach(() => { _setHilDaemonForTest(fakeDaemon({})); });

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (blockedConnects.length) throw new Error(`the suite connected to ports it does not serve: ${[...new Set(blockedConnects)].join(", ")}`);
  if (blockedSpawns.length) throw new Error(`the suite started the real crosspad-hil daemon ${blockedSpawns.length} time(s)`);
});
