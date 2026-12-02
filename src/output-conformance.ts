// A tool result must pass the JSON Schema `tools/list` advertises for the tool. The server's own
// check (zod, which strips unknown keys) does not enforce that, and a validating client
// (@modelcontextprotocol/client, Claude Code) refuses the whole result when it does not: the
// advertised schema is closed (`additionalProperties: false`) at every object. This module
// compares a result with that advertised schema using the engine the client library uses
// (Ajv, 2020-12, `allErrors`), so "refused by a client" and "a mismatch here" are one thing.
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { CONFIRMATION_OUTPUT } from "./policy/confirm.js";

export interface Mismatch { path: string; kind: "undeclared" | "invalid"; message: string }

interface AjvError {
  keyword: string;
  instancePath: string;
  schemaPath: string;
  message?: string;
  params: Record<string, unknown>;
}
type Compiled = ((data: unknown) => boolean) & { errors?: AjvError[] | null };

// The client's own validator class; its engine is what compiles an advertised schema there.
const provider = new AjvJsonSchemaValidator() as unknown as { ajv: { compile(schema: unknown): Compiled } };
const compiled = new WeakMap<object, Compiled>();

function compile(schema: unknown): Compiled {
  if (typeof schema === "object" && schema !== null) {
    const hit = compiled.get(schema);
    if (hit) return hit;
    const fn = provider.ajv.compile(schema);
    compiled.set(schema, fn);
    return fn;
  }
  return provider.ajv.compile(schema);
}

const PLAIN_KEY = /^[A-Za-z_$][\w$-]*$/;

/** `a.b[0].c`; a key that is not a plain identifier is written `["json string"]`. */
function pathOf(pointer: string, extraKey?: string): string {
  const segments = pointer === "" ? [] : pointer.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (extraKey !== undefined) segments.push(extraKey);
  let out = "";
  segments.forEach((seg, i) => {
    // A pointer cannot tell an array index from an all-digit record key; both read as an index.
    if (i > 0 && /^\d+$/.test(seg)) out += `[${seg}]`;
    else if (PLAIN_KEY.test(seg)) out += out === "" ? seg : `.${seg}`;
    else out += `[${JSON.stringify(seg)}]`;
  });
  return out === "" ? "(root)" : out;
}

/** Inside a union (or `not`, `if`) a failed branch's `additionalProperties` is not proof the key is the culprit. */
const AMBIGUOUS = /\/(anyOf|oneOf|not|if|then|else)(\/|$)/;

/** Compare a structured result with the JSON Schema the server advertises for the tool. */
export function findMismatches(advertisedSchema: unknown, structured: unknown): Mismatch[] {
  const validate = compile(advertisedSchema);
  if (validate(structured)) return [];
  const out: Mismatch[] = [];
  for (const e of validate.errors ?? []) {
    if (e.keyword === "additionalProperties" && !AMBIGUOUS.test(e.schemaPath)) {
      const key = String(e.params.additionalProperty);
      out.push({ path: pathOf(e.instancePath, key), kind: "undeclared", message: `${pathOf(e.instancePath, key)} is not declared by the output schema` });
    } else {
      out.push({ path: pathOf(e.instancePath), kind: "invalid", message: `${e.message ?? "does not match"}${e.keyword === "additionalProperties" ? ` (${String(e.params.additionalProperty)})` : ""}` });
    }
  }
  // Invalid by the engine's own verdict but no error reported: still a mismatch.
  return out.length ? out : [{ path: "(root)", kind: "invalid", message: "does not match the output schema" }];
}

function parsePath(p: string): string[] {
  const segs: string[] = [];
  const re = /\[(\d+)\]|\[("(?:[^"\\]|\\.)*")\]|(?:^|\.)([A-Za-z_$][\w$-]*)/g;
  for (let m = re.exec(p); m; m = re.exec(p)) segs.push(m[1] ?? (m[2] !== undefined ? JSON.parse(m[2]) : m[3]));
  return segs;
}

/** Remove the undeclared keys named by `mismatches` from a copy of `structured`. */
export function withoutUndeclared(structured: Record<string, unknown>, mismatches: Mismatch[]): Record<string, unknown> {
  const copy = structuredClone(structured);
  for (const m of mismatches) {
    if (m.kind !== "undeclared") continue;
    const segs = parsePath(m.path);
    let node: unknown = copy;
    for (const s of segs.slice(0, -1)) node = (node as Record<string, unknown> | undefined)?.[s];
    if (node && typeof node === "object") delete (node as Record<string, unknown>)[segs[segs.length - 1]];
  }
  return copy;
}

const advertised = new WeakMap<object, unknown>();

/**
 * The JSON Schema `tools/list` serves for a tool's output schema: the SDK converts it the same way
 * (Standard Schema's `jsonSchema.output`, draft 2020-12). Undefined when it cannot be converted.
 */
export function advertisedOutputSchema(outputSchema: unknown): unknown {
  if (typeof outputSchema !== "object" || outputSchema === null) return undefined;
  if (advertised.has(outputSchema)) return advertised.get(outputSchema);
  let json: unknown;
  try {
    const std = (outputSchema as { "~standard"?: { jsonSchema?: { output(o: { target: string }): unknown } } })["~standard"];
    json = std?.jsonSchema?.output({ target: "draft-2020-12" });
  } catch { json = undefined; }
  advertised.set(outputSchema, json);
  return json;
}

const reported = new Set<string>();

/** @internal Tests: forget what was already said on stderr. */
export function _resetConformanceLogForTest(): void { reported.clear(); }

function sayOnce(key: string, line: string): void {
  if (reported.has(key)) return;
  reported.add(key);
  console.error(line);
}

/** The keys a confirmation result is made of: the token and the rest are never repaired away, whatever a schema says. */
const CONFIRMATION_KEYS = new Set(Object.keys(CONFIRMATION_OUTPUT));

/** Array indexes collapse, so `items[0].x` and `items[1].x` are one report. */
const collapse = (paths: string[]): string => [...new Set(paths.map((p) => p.replace(/\[\d+\]/g, "[]")))].join(", ");

/**
 * Check a result that is about to be sent. Nothing to check for an `input_required` protocol result,
 * an error (a client skips those) or a result without `structuredContent`.
 * `CROSSPAD_MCP_STRICT_OUTPUT=1` (the test suite) throws on any mismatch, and on a schema that does not
 * compile; otherwise undeclared keys leave `structuredContent` (the text keeps them) with one stderr line
 * per tool and key set, and an invalid result is passed on unchanged with one stderr line (the SDK then answers what its own zod check refuses with an "Output validation error" error result; a validating client refuses the rest).
 * An undeclared key inside a nullable or union object (`anyOf`) is reported as invalid, never repaired:
 * removal cannot be shown to fix it, and no schema has one. A confirmation's own top-level keys (not keys nested inside them) are never removed.
 */
export function conformResult<R extends CallToolResult>(toolName: string, advertisedSchema: unknown, result: R): R {
  if (!result || (result as { resultType?: string }).resultType === "input_required" || result.isError) return result;
  const sc = result.structuredContent;
  if (sc === undefined || sc === null || typeof sc !== "object" || advertisedSchema === undefined) return result;
  const strict = process.env.CROSSPAD_MCP_STRICT_OUTPUT === "1";
  let mismatches: Mismatch[];
  try { mismatches = findMismatches(advertisedSchema, sc); } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if (strict) throw new Error(`${toolName}: its advertised output schema does not compile: ${why}`);
    sayOnce(`${toolName}\0compile`, `crosspad-mcp: ${toolName}: its advertised output schema does not compile (${why}) — results are not checked.`);
    return result;
  }
  if (mismatches.length === 0) return result;
  if (strict) {
    throw new Error(`${toolName} returned a result its advertised output schema refuses: ${mismatches.map((m) => `${m.path} (${m.kind}: ${m.message})`).join("; ")}`);
  }
  const isConfirmation = (sc as Record<string, unknown>).outcome === "confirmation_required";
  const protectedKey = (m: Mismatch) => {
    const segs = parsePath(m.path);
    return isConfirmation && segs.length === 1 && CONFIRMATION_KEYS.has(segs[0]);
  };
  const undeclared = mismatches.filter((m) => m.kind === "undeclared");
  const invalid = mismatches.filter((m) => m.kind === "invalid");
  if (undeclared.length) {
    const names = collapse(undeclared.map((m) => m.path));
    const removable = undeclared.filter((m) => !protectedKey(m));
    const kept = undeclared.length - removable.length;
    sayOnce(`${toolName}\0u\0${names}`, `crosspad-mcp: ${toolName} returned fields its schema does not declare: ${names} — ${kept ? "kept (a confirmation's own fields; a validating client will refuse the result)" : "removed from structuredContent, still in the text"}${kept && removable.length ? "; the rest removed from structuredContent, still in the text" : ""}. Please report this.`);
    if (removable.length) result.structuredContent = withoutUndeclared(sc as Record<string, unknown>, removable);
  }
  if (invalid.length) {
    const names = collapse(invalid.map((m) => `${m.path} (${m.message})`));
    sayOnce(`${toolName}\0i\0${names}`, `crosspad-mcp: ${toolName} returned a result its schema refuses: ${names} — passed on as it is: the SDK's own check answers it with an "Output validation error" error result when the server's schema refuses it too, and otherwise a validating client will refuse it. Please report this.`);
  }
  return result;
}
