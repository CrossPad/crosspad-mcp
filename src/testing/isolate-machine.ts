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

// A tool result its advertised output schema refuses (a field the schema does not list) fails the
// test that produced it, instead of being repaired the way a user's machine repairs it.
process.env.CROSSPAD_MCP_STRICT_OUTPUT = "1";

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

// Reaches this machine: 127.0.0.0/8, ::1, the IPv4-mapped forms, localhost in any case,
// the unspecified addresses, and no host at all (Node then means localhost).
function isLocalHost(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === "") return true;
  if (typeof raw !== "string") return false;
  const h = raw.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (h === "localhost" || h === "::1" || h === "::" || h === "0.0.0.0") return true;
  const v4 = h.startsWith("::ffff:") ? h.slice(7) : h;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4) || v4 === "0.0.0.0";
}

// What Node's own normalisation sees: connect(port, host), connect("19840") (a numeric
// string is a port, not a path), connect({ port, host }), and the [options, cb] array
// that net.connect()/createConnection() pass on. A unix-socket path has no port.
function targetOf(args: unknown[]): { port: number; host: unknown } | null {
  let first = args[0];
  let host: unknown = typeof args[1] === "string" ? args[1] : undefined;
  if (Array.isArray(first)) first = first[0];
  if (typeof first === "string" && /^\d+$/.test(first.trim())) first = Number(first);
  if (typeof first === "number") return { port: first, host };
  if (first && typeof first === "object" && "port" in first) {
    const o = first as { port: unknown; host?: unknown };
    const port = typeof o.port === "string" ? Number(o.port) : o.port;
    if (typeof port !== "number" || Number.isNaN(port)) return null;
    host = o.host;
    return { port, host };
  }
  return null;
}

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const t = targetOf(args);
  if (t && isLocalHost(t.host) && !ownPorts.has(t.port)) {
    const where = `${typeof t.host === "string" && t.host ? t.host : "localhost"}:${t.port}`;
    blockedConnects.push(where);
    queueMicrotask(() => this.destroy(new Error(`a test connected to ${where}, a port it does not serve (a real simulator may listen there)`)));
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
