// Vitest setup: the suite never reads or writes this machine's own state. The shared
// bench lease lives in the crosspad-hil daemon (its state file, $CROSSPAD_HIL_BENCH or
// $XDG_STATE_HOME/crosspad-hil/bench.json), so a test that spawned the real daemon
// answered to whoever held the board at that moment. Here:
//  - the lease, state and config locations point at a per-run temp directory;
//  - getHilDaemon() hands out a daemon that answers every op "unknown", which the
//    bench gate reads as "no lease to honour"; a test wanting replies makes its own
//    (fake-daemon.ts);
//  - starting a real crosspad-hil daemon fails the test file, even when the code
//    under test swallows the error.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { HilDaemon, _setHilDaemonForTest } from "../hil/daemon.js";
import { fakeDaemon } from "./fake-daemon.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-mcp-test-"));
process.env.CROSSPAD_HIL_BENCH = path.join(dir, "state", "crosspad-hil", "bench.json");
process.env.XDG_STATE_HOME = path.join(dir, "state");
process.env.XDG_CONFIG_HOME = path.join(dir, "config");
process.env.XDG_CACHE_HOME = path.join(dir, "cache");

export const blockedSpawns: string[] = [];

const realStart = HilDaemon.prototype.start;
HilDaemon.prototype.start = function (this: HilDaemon): Promise<void> {
  // A daemon given a spawnFn is a test's own; only the default spawns a process.
  if ((this as unknown as { opts: { spawnFn?: unknown } }).opts.spawnFn === undefined) {
    blockedSpawns.push("crosspad_hil.serve");
    return Promise.reject(new Error("a test started the real crosspad-hil daemon (it reads the machine's bench lease); use fakeDaemon() or a spawnFn"));
  }
  return realStart.call(this);
};

_setHilDaemonForTest(fakeDaemon({}));

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (blockedSpawns.length) throw new Error(`the suite started the real crosspad-hil daemon ${blockedSpawns.length} time(s)`);
});
