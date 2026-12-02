import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeDaemon } from "./testing/fake-daemon.js";
import { JobRegistry } from "./tasks.js";
import { endSessionWork, SESSION_END_BOUND_MS } from "./session-end.js";
import type { HolderSlot } from "./tools/bench.js";

/** A daemon with a scenario that keeps working until task.cancel arrives. */
function scenarioDaemon(opts: { answerCancel: boolean }) {
  let cancelled = false;
  const d = fakeDaemon({
    "task.status": () => ({ task: "task_9", status: cancelled ? "cancelled" : "working" }),
    "task.cancel": () => { if (!opts.answerCancel) return new Promise(() => {}); cancelled = true; return { ok: true }; },
    "bench.release": () => ({ released: true }),
  });
  (d as unknown as HolderSlot).benchHolder = null;
  return d;
}

describe("endSessionWork", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("cancels a working scenario job on the daemon, waits for it, and releases the lease", async () => {
    const d = scenarioDaemon({ answerCancel: true });
    (d as unknown as HolderSlot).benchHolder = "session-a";
    const jobs = new JobRegistry();
    const id = jobs.mirror(d, "task_9", "hil_run", 50);
    const done = endSessionWork({ jobs, daemon: () => d });
    await vi.advanceTimersByTimeAsync(200);
    const r = await done;
    expect(d.calls.some((c) => c.op === "task.cancel" && c.args.task === "task_9")).toBe(true);
    expect(jobs.status(id).status).toBe("cancelled");
    const rel = d.calls.find((c) => c.op === "bench.release");
    expect(rel?.args).toMatchObject({ holder: "session-a", firmware_left: "unchanged (session ended)" });
    expect(r).toMatchObject({ cancelled: [id], released: true, timedOut: false });
  });

  it("leaves finished jobs alone and does not touch a lease it never claimed", async () => {
    const d = scenarioDaemon({ answerCancel: true });
    const jobs = new JobRegistry();
    jobs.create("build", async () => "ok");
    await vi.advanceTimersByTimeAsync(10);
    const r = await endSessionWork({ jobs, daemon: () => d });
    expect(d.calls).toEqual([]);
    expect(r).toMatchObject({ cancelled: [], released: false, timedOut: false });
  });

  it("does not start a daemon that was never started", async () => {
    const jobs = new JobRegistry();
    const r = await endSessionWork({ jobs, daemon: () => null });
    expect(r).toMatchObject({ cancelled: [], released: false });
  });

  it("returns after the bound when the daemon never answers", async () => {
    const d = scenarioDaemon({ answerCancel: false });
    (d as unknown as HolderSlot).benchHolder = "session-a";
    // a release that never answers either
    (d as unknown as { request: unknown }).request = () => new Promise(() => {});
    const jobs = new JobRegistry();
    const id = jobs.mirror(d, "task_9", "hil_run", 50);
    let settled = false;
    const done = endSessionWork({ jobs, daemon: () => d }).then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(SESSION_END_BOUND_MS - 100);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(true);
    expect((await done).timedOut).toBe(true);
    expect(jobs.status(id).status).toBe("working");
  });
});
