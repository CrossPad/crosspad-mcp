// What a long-running tool does with the lines its subprocess prints. The
// notifications/message channel is deprecated in 2026-07-28 and not used at all:
// progress goes out only when the request carries a token, and the last lines
// always travel in the result as `log_tail`.
import type { CallToolResult, ServerContext } from "@modelcontextprotocol/server";
import type { OnLine } from "./utils/exec.js";

export const LOG_TAIL_LINES = 40;

/** Cache hint for lists that never change while the process runs. */
export const CACHE_HINT = { ttlMs: 60_000, cacheScope: "private" } as const;

export interface LineStream {
  onLine: OnLine;
  tail: () => string[];
}

export function streamLines(extra: ServerContext): LineStream {
  const token = extra.mcpReq._meta?.progressToken as string | number | undefined;
  const kept: string[] = [];
  let counter = 0;
  return {
    onLine: (_stream, line) => {
      if (!line.trim()) return;
      kept.push(line);
      if (kept.length > LOG_TAIL_LINES) kept.shift();
      if (token === undefined || token === null) return;
      counter++;
      extra.mcpReq
        .notify({
          method: "notifications/progress",
          params: { progressToken: token, progress: counter, message: line.slice(0, 200) },
        })
        .catch(() => {});
    },
    tail: () => [...kept],
  };
}

/** Add `log_tail` to a tool result's structured content (and its text twin). */
export function withLogTail<R extends CallToolResult>(result: R, lines: LineStream): R {
  const sc = result.structuredContent as Record<string, unknown> | undefined;
  if (!sc) return result;
  sc.log_tail = lines.tail();
  const first = result.content?.[0] as { type: string; text?: string } | undefined;
  if (first && first.type === "text") first.text = JSON.stringify(sc, null, 2);
  return result;
}
