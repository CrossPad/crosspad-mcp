// Fields the server adds to a tool's result beside what the tool itself built:
// `next` (what to call after this, at most two short steps) and `notice` (one
// sentence about the server or the environment). Added in one place — the
// registration pass — so no tool builds them and none can forget the schema.
import { z } from "zod";
import type { CallToolResult, RegisteredTool } from "@modelcontextprotocol/server";

/** Longest follow-up a tool supplies itself (the app manager's fullclean reminder is 170); rule hints stay within 160. */
export const NEXT_ITEM_MAX = 240;

export const EXTRA_OUTPUT = {
  next: z.array(z.string().max(NEXT_ITEM_MAX)).max(2).optional(),
  notice: z.string().max(400).optional(),
};

export interface Extras {
  next?: string[];
  notice?: string;
}

/**
 * Add `next` / `notice` to a result's structured content and to the text block
 * that mirrors it. A result is returned untouched when it is an error, has no
 * structured content (an `input_required` form, an image-only result), is a
 * confirmation (`outcome` set) or when there is nothing to add.
 */
export function withExtras<R extends CallToolResult>(result: R, extras: Extras): R {
  if (!result || result.isError) return result;
  if ((result as { resultType?: string }).resultType === "input_required") return result;
  const sc = result.structuredContent as Record<string, unknown> | undefined;
  if (!sc || typeof sc !== "object" || sc.outcome !== undefined) return result;

  // `next` is always an array. A tool's own follow-ups come first (a lone
  // string is made an array), then the rule's, without repeats, two in all.
  // Nothing a tool put in the result is overwritten.
  const own = typeof sc.next === "string" ? [sc.next] : Array.isArray(sc.next) ? (sc.next as unknown[]) : undefined;
  let next = own;
  if (own !== undefined || (extras.next && extras.next.length > 0)) {
    const merged = [...(own ?? [])].slice(0, 2);
    for (const n of extras.next ?? []) if (!merged.includes(n) && merged.length < 2) merged.push(n);
    next = merged;
  }
  const nextChanged = next !== undefined && (next.length !== own?.length || next.some((n, i) => n !== own?.[i]) || typeof sc.next === "string");
  const addNotice = !!extras.notice && sc.notice === undefined;
  if (!nextChanged && !addNotice) return result;

  // Find the text twin before the structured content changes: only a block
  // that holds exactly this JSON is rewritten; anything else is left alone.
  const before = JSON.stringify(sc);
  let twin: { text: string } | undefined;
  for (const block of result.content ?? []) {
    const b = block as { type: string; text?: string };
    if (b.type !== "text" || typeof b.text !== "string") continue;
    try {
      if (JSON.stringify(JSON.parse(b.text)) === before) { twin = b as { text: string }; break; }
    } catch { /* not JSON: not the twin */ }
  }
  const indented = twin ? twin.text.includes("\n") : false;

  if (nextChanged) sc.next = next;
  if (addNotice) sc.notice = extras.notice;
  if (twin) twin.text = JSON.stringify(sc, null, indented ? 2 : undefined);
  return result;
}

/**
 * The tool's output schema with the extras added (the caller installs it). A zod object is extended, which
 * keeps whatever it was (loose, strict). A tool with no output schema, or one
 * that cannot be extended (not an object), is left alone and returns undefined:
 * its results then get no extras either, since an undeclared key is rejected
 * by a strict schema and the validator runs on every result.
 */
export function extendedOutputSchema(tool: RegisteredTool): unknown | undefined {
  const schema = tool.outputSchema as unknown as
    | { extend?: (shape: object) => unknown; shape?: Record<string, unknown>; _zod?: { def?: { type?: string } } }
    | undefined;
  if (!schema || schema._zod?.def?.type !== "object" || typeof schema.extend !== "function") return undefined;
  // A tool that declares either field itself keeps its own meaning for it: no overwrite.
  if (schema.shape && ("next" in schema.shape || "notice" in schema.shape)) return undefined;
  try {
    return schema.extend(EXTRA_OUTPUT);
  } catch {
    return undefined;
  }
}
