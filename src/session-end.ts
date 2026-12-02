// src/session-end.ts — what a server process does with its own work when its
// session ends (stdin closed, SIGTERM/SIGINT, HTTP server closed): cancel every
// job still working and give the bench lease it claimed back. Without it a
// session that runs out of turns in the middle of a HIL scenario leaves the
// scenario driving the board, and the crosspad-hil hub's exclusive op held, for
// whoever comes next.
import type { JobRegistry } from "./tasks.js";
import type { HilDaemon } from "./hil/daemon.js";
import type { HolderSlot } from "./tools/bench.js";

/** How long the process waits for its jobs to stop and the lease to be freed. */
export const SESSION_END_BOUND_MS = 5_000;
export const SESSION_END_FIRMWARE_LEFT = "unchanged (session ended)";

export interface SessionEndResult {
  cancelled: string[];
  released: boolean;
  timedOut: boolean;
}

export interface SessionEndOpts {
  jobs: JobRegistry;
  /** The daemon this process already has, or null — never starts one. */
  daemon: () => HilDaemon | null;
  boundMs?: number;
}

export async function endSessionWork(opts: SessionEndOpts): Promise<SessionEndResult> {
  const bound = opts.boundMs ?? SESSION_END_BOUND_MS;
  const deadline = Date.now() + bound;
  const left = (): number => Math.max(0, deadline - Date.now());
  const result: SessionEndResult = { cancelled: [], released: false, timedOut: false };

  const work = (async (): Promise<void> => {
    const working = opts.jobs.list().filter((j) => j.status === "working").map((j) => j.task);
    for (const id of working) if (opts.jobs.cancel(id)) result.cancelled.push(id);
    await Promise.all(result.cancelled.map((id) => opts.jobs.wait(id, left()).catch(() => undefined)));

    const daemon = opts.daemon();
    const holder = daemon ? (daemon as HolderSlot).benchHolder : null;
    if (daemon && holder) {
      try {
        await daemon.request("bench.release", { holder, firmware_left: SESSION_END_FIRMWARE_LEFT }, { timeoutMs: Math.max(1, left()) });
        result.released = true;
      } catch { /* the lease expires on its own TTL; nobody is left to tell */ }
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(() => { result.timedOut = true; resolve(); }, bound);
  });
  await Promise.race([work, expired]);
  if (timer) clearTimeout(timer);
  return { ...result };
}
