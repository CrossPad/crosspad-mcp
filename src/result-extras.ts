// Fields the server adds to a tool's result beside what the tool itself built:
// `next` (what to call after this, at most two short steps) and `notice` (one
// sentence about the server or the environment). Added in one place — the
// registration pass — so no tool builds them and none can forget the schema.
import { z } from "zod";
import type { CallToolResult, RegisteredTool } from "@modelcontextprotocol/server";
import { DOCS_META_KEY } from "./docs-links.js";

/** Longest follow-up a tool supplies itself (the app manager's fullclean reminder is 170); rule hints stay within 160. */
export const NEXT_ITEM_MAX = 240;

/** The one `docs` field every schema shares; a schema holding this very object (the confirmation gate's fields do) has not claimed `docs` for itself. */
export const DOCS_FIELD = z.string().url().max(200).optional();

export const EXTRA_OUTPUT = {
  next: z.array(z.string().max(NEXT_ITEM_MAX)).max(2).optional(),
  notice: z.string().max(400).optional(),
  docs: DOCS_FIELD,
};

export interface Extras {
  next?: string[];
  notice?: string;
  /** The tool's reference link: in `_meta` of every result, and said out loud in an error or a confirmation. */
  docs?: string;
  /** False when the tool's output schema cannot take a `docs` field: the link then rides in `_meta` only. */
  docsField?: boolean;
}

/** The text twin of `sc`: the block that holds exactly this JSON (found before `sc` changes). */
function findTwin(result: CallToolResult, sc: Record<string, unknown>): { text: string } | undefined {
  const before = JSON.stringify(sc);
  for (const block of result.content ?? []) {
    const b = block as { type: string; text?: string };
    if (b.type !== "text" || typeof b.text !== "string") continue;
    try {
      if (JSON.stringify(JSON.parse(b.text)) === before) return b as { text: string };
    } catch { /* not JSON: not the twin */ }
  }
  return undefined;
}

/**
 * The link where a person reads it: `docs` in the structured content and in its JSON text twin. A text
 * block is never given a trailing line (a client parses an error's text as JSON); a result whose text is
 * not that JSON keeps its text, the link then being in `structuredContent.docs` and `_meta` only.
 */
export function addVisibleDocs(result: CallToolResult, url: string): void {
  const sc = result.structuredContent as Record<string, unknown> | undefined;
  if (!sc || typeof sc !== "object" || sc.docs !== undefined) return;
  const twin = findTwin(result, sc);
  const indented = twin ? twin.text.includes("\n") : false;
  sc.docs = url;
  if (twin) twin.text = JSON.stringify(sc, null, indented ? 2 : undefined);
}

/**
 * Add `next` / `notice` to a result's structured content and to the text block
 * that mirrors it. A result is returned untouched when it is an error, has no
 * structured content (an `input_required` form, an image-only result), is a
 * confirmation (`outcome` set) or when there is nothing to add. What `extras.docs`
 * adds is separate: every result of a tool but an `input_required` form gets it in
 * `_meta` (merged, a key it has is kept), and an error or a confirmation also says it
 * in `docs` (structured content and its JSON text).
 */
export function withExtras<R extends CallToolResult>(result: R, extras: Extras): R {
  if (!result) return result;
  if ((result as { resultType?: string }).resultType === "input_required") return result;
  if (extras.docs) {
    const meta = (result as { _meta?: Record<string, unknown> })._meta ?? {};
    if (meta[DOCS_META_KEY] === undefined) (result as { _meta?: Record<string, unknown> })._meta = { ...meta, [DOCS_META_KEY]: extras.docs };
  }
  const sc = result.structuredContent as Record<string, unknown> | undefined;
  if (extras.docs && extras.docsField !== false && (result.isError || sc?.outcome === "confirmation_required")) addVisibleDocs(result, extras.docs);
  if (result.isError) return result;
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
  const twin = findTwin(result, sc);
  const indented = twin ? twin.text.includes("\n") : false;

  if (nextChanged) sc.next = next;
  if (addNotice) sc.notice = extras.notice;
  if (twin) twin.text = JSON.stringify(sc, null, indented ? 2 : undefined);
  return result;
}

/**
 * The tool's output schema with the extras added (the caller installs it). A zod object is extended, which
 * keeps whatever it was (loose, strict). The link part and the `next`/`notice` part are separate: a tool that
 * declares `next` or `notice` itself keeps its meaning for them and gets `docs` only, a tool that declares
 * `docs` too keeps that field (`own.docs`). A schema that is not an extendable object is left alone and
 * returns `schema: undefined`: its results then get no structured extras, since an undeclared key is
 * rejected by a strict schema and the validator runs on every result.
 */
export interface ExtendedSchema {
  schema: unknown | undefined;
  /** `next` / `notice` are added to this tool's results. */
  hints: boolean;
  /** A result may carry `docs`: the schema has it, or there is no schema to refuse it. */
  docs: boolean;
  /** The tool declared a `docs` field of its own, left alone. */
  ownDocs: boolean;
}

export function extendOutputSchema(tool: RegisteredTool): ExtendedSchema {
  const schema = tool.outputSchema as unknown as
    | { extend?: (shape: object) => unknown; shape?: Record<string, unknown>; _zod?: { def?: { type?: string } } }
    | undefined;
  const none = { schema: undefined, hints: false, docs: false, ownDocs: false };
  // No output schema: nothing validates a result, so `docs` may ride in it; the hints stay out.
  if (!schema) return { ...none, docs: true };
  if (!schema || schema._zod?.def?.type !== "object" || typeof schema.extend !== "function") return none;
  const shape = schema.shape ?? {};
  const ownHints = "next" in shape || "notice" in shape;
  const hasDocs = "docs" in shape;
  const ownDocs = hasDocs && shape.docs !== DOCS_FIELD;
  const add: Record<string, unknown> = {};
  if (!ownHints) { add.next = EXTRA_OUTPUT.next; add.notice = EXTRA_OUTPUT.notice; }
  if (!hasDocs) add.docs = DOCS_FIELD;
  if (Object.keys(add).length === 0) return { schema: undefined, hints: false, docs: !ownDocs, ownDocs };
  try {
    return { schema: schema.extend(add), hints: !ownHints, docs: !ownDocs, ownDocs };
  } catch {
    return none;
  }
}

/** The tool's output schema with all the extras, or undefined when it keeps its own `next`/`notice` or cannot be extended. */
export function extendedOutputSchema(tool: RegisteredTool): unknown | undefined {
  const e = extendOutputSchema(tool);
  return e.hints && e.docs ? e.schema : undefined;
}
