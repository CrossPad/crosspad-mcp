// Fields the server adds to a tool's result beside what the tool itself built:
// `next` (what to call after this, at most two short steps) and `notice` (one
// sentence about the server or the environment). Added in one place — the
// registration pass — so no tool builds them and none can forget the schema.
import { z } from "zod";
import type { CallToolResult, RegisteredTool } from "@modelcontextprotocol/server";

export const EXTRA_OUTPUT = {
  next: z.array(z.string().max(160)).max(2).optional(),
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

  const add: Extras = {};
  if (extras.next && extras.next.length > 0) add.next = extras.next.slice(0, 2);
  if (extras.notice) add.notice = extras.notice;
  if (!add.next && !add.notice) return result;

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

  Object.assign(sc, add);
  if (twin) twin.text = JSON.stringify(sc, null, indented ? 2 : undefined);
  return result;
}

/**
 * Let a tool's output schema carry the extras. A zod object is extended, which
 * keeps whatever it was (loose, strict). A tool with no output schema, or one
 * that cannot be extended (not an object), is left alone and reports false:
 * its results then get no extras either, since an undeclared key is rejected
 * by a strict schema and the validator runs on every result.
 */
export function extendOutputSchema(tool: RegisteredTool): boolean {
  const schema = tool.outputSchema as unknown as
    | { extend?: (shape: object) => unknown; _zod?: { def?: { type?: string } } }
    | undefined;
  if (!schema || schema._zod?.def?.type !== "object" || typeof schema.extend !== "function") return false;
  try {
    tool.update({ outputSchema: schema.extend(EXTRA_OUTPUT) as never });
    return true;
  } catch {
    return false;
  }
}
