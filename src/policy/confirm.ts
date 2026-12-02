import { z } from "zod";
// Confirmation that does not depend on the client (spec §4.2).
//  1. Client declares `elicitation` and a person answers the form → approve runs,
//     decline → CANCELLED_BY_USER. A 2025 connection is sent `elicitation/create`;
//     a 2026-07-28 one gets an `input_required` result (confirmModern), the answer
//     coming back on the retry. A decline inside CROSSPAD_MCP_ELICIT_MIN_MS is not
//     a person's and falls through to 2.
//  2. Otherwise → {outcome:"confirmation_required", confirmation:{token,…}},
//     nothing performed. The model calls `crosspad_confirm(token)`, a destructive
//     tool of its own, so the client's own permission prompt is where the person
//     approves (the clients that declare elicitation and answer "decline" at
//     once without showing it: older Claude Code releases, and Antigravity CLI and
//     headless runs today; Claude Code 2.1.332 shows the form on the 2026-07-28
//     handshake). Re-issuing the
//     identical call with confirm_token still works too.
// The token is an HMAC-SHA256 over (tool, canonical args, device, issuedAt,
// nonce) with a per-process random secret, so any argument change, a different
// board, or a server restart invalidates it. It is also good for exactly one
// call: see `consumeToken`.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import {
  CLIENT_CAPABILITIES_META_KEY, acceptedContent, createRequestStateCodec, inputRequired, inputResponse,
  type McpServer, type CallToolResult, type ServerContext,
} from "@modelcontextprotocol/server";
import { jsonResponse, errorResult } from "../response.js";
import { decide, type Policy, type PolicyMode } from "./policy.js";
import { toolDocsUrl } from "../docs-links.js";
import { addVisibleDocs, DOCS_FIELD } from "../result-extras.js";

export const CONFIRM_TTL_S = 120;
const TOKEN_ARG = "confirm_token";
const SECRET = randomBytes(32);

/** Deterministic JSON: object keys sorted recursively, undefined dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v === undefined ? null : v)).join(",") + "]";
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}

function canonicalArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) if (k !== TOKEN_ARG) out[k] = v;
  return out;
}

/**
 * `device` is the device the call was *resolved* to, not the `device` argument
 * — omitting the argument is the normal case with one board attached, and
 * without this a "yes" given for board A would still be valid once board B is
 * what the implicit selection lands on (spec §4.2).
 */
function mac(
  tool: string,
  args: Record<string, unknown>,
  device: string | null,
  issuedAt: number,
  nonce: string,
): string {
  return createHmac("sha256", SECRET)
    .update([tool, canonicalJson(canonicalArgs(args)), device ?? "", String(issuedAt), nonce].join("\n"))
    .digest("hex");
}

const TOKEN_RE = /^cfm_(\d{1,16})_([0-9a-f]{16})_([0-9a-f]{64})$/;

export function mintToken(
  tool: string,
  args: Record<string, unknown>,
  device: string | null = null,
  now?: number,
): string {
  const issuedAt = Math.floor(now ?? Date.now());
  // The nonce makes two approvals of the identical call distinct tokens, which
  // the single-use registry below needs to tell one from the other.
  const nonce = randomBytes(8).toString("hex");
  return `cfm_${issuedAt}_${nonce}_${mac(tool, args, device, issuedAt, nonce)}`;
}

export function verifyToken(
  token: string,
  tool: string,
  args: Record<string, unknown>,
  device: string | null = null,
  now?: number,
): boolean {
  if (typeof token !== "string") return false;
  const m = TOKEN_RE.exec(token);
  if (!m) return false;
  const issuedAt = Number(m[1]);
  if (!Number.isFinite(issuedAt)) return false;
  const t = now ?? Date.now();
  if (t < issuedAt || t - issuedAt > CONFIRM_TTL_S * 1000) return false;
  const expected = Buffer.from(mac(tool, args, device, issuedAt, m[2]), "hex");
  const given = Buffer.from(m[3], "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// One human approval is one call. Without a spent-token registry the model can
// replay the same "yes" for the whole TTL — flashing twice, or re-issuing
// BOOTLOADER_REQUEST — off a single confirmation nobody gave twice.
const spent = new Map<string, number>();

export type TokenCheck = "ok" | "invalid" | "replayed";

/** Verify and spend in one step. `replayed` means the token was already used. */
export function consumeToken(
  token: string,
  tool: string,
  args: Record<string, unknown>,
  device: string | null = null,
  now?: number,
): TokenCheck {
  const t = now ?? Date.now();
  if (!verifyToken(token, tool, args, device, t)) return "invalid";
  // A token past its TTL can never verify again, so forgetting it is safe and
  // keeps the registry bounded by the confirmation rate, not by uptime.
  for (const [old, issuedAt] of spent) if (t - issuedAt > CONFIRM_TTL_S * 1000) spent.delete(old);
  if (spent.has(token)) return "replayed";
  spent.set(token, Number(TOKEN_RE.exec(token)![1]));
  return "ok";
}

/** @internal vitest only — the registry outlives a single test otherwise. */
export function resetSpentTokens(): void {
  spent.clear();
  spentForms.clear();
}

// ── multi-round-trip confirmation (2026-07-28) ──────────────────────────────
// The form's `requestState` is what an accept is checked against: signed with a
// key derived from the process secret (a restart voids every open form, as it
// voids every token), bound to the tool and the exact arguments, good for one
// accept, for CONFIRM_TTL_S.

/** What a minted `requestState` says; the client can read it, not change it. */
export interface FormState {
  tool: string;
  argsHash: string;
  issuedAt: number;
  nonce: string;
}

/**
 * Goes into McpServer's `requestState.verify`. The codec's own expiry is only a
 * ceiling past our CONFIRM_TTL_S, which `requireConfirmation` enforces itself so
 * that an old form is answered with a fresh one, not with a -32602 error (24 h:
 * no realistic client holds a form longer; a tampered or unsigned state is still -32602).
 */
export const confirmStateCodec = createRequestStateCodec<FormState>({
  key: createHmac("sha256", SECRET).update("crosspad-mcp requestState v1").digest(),
  ttlSeconds: 24 * 3600,
  bind: (ctx) => ctx.http?.authInfo?.clientId ?? "",
});

const spentForms = new Map<string, number>();

/** The tool, its arguments (without confirm_token) and the board they were resolved to, as one digest. */
function argsHash(args: Record<string, unknown>, device: string | null): string {
  return createHash("sha256").update(canonicalJson(canonicalArgs(args)) + "\n" + (device ?? "")).digest("hex");
}

/** The state the retry carries when it is signed, shaped as ours; undefined otherwise (raw strings, other shapes). */
function readFormState(ctx: ServerContext): FormState | undefined {
  let st: unknown;
  try { st = ctx.mcpReq?.requestState?.(); } catch { return undefined; }
  if (!st || typeof st !== "object") return undefined;
  const o = st as Record<string, unknown>;
  return typeof o.tool === "string" && typeof o.argsHash === "string"
    && typeof o.nonce === "string" && typeof o.issuedAt === "number" && Number.isFinite(o.issuedAt)
    ? { tool: o.tool, argsHash: o.argsHash, issuedAt: o.issuedAt, nonce: o.nonce }
    : undefined;
}

/** True only for a request that itself says it can show a form: the 2026-07-28 envelope carries the capabilities. */
function modernDeclaresElicitation(ctx: ServerContext): boolean {
  const caps = ctx.mcpReq?.envelope?.[CLIENT_CAPABILITIES_META_KEY as never] as Record<string, unknown> | undefined;
  return !!caps && caps.elicitation !== undefined && caps.elicitation !== null;
}

// `default: false` goes on the wire so a client that pre-fills a form from its
// schema pre-fills "no" (Codex had "True" selected, Enter approved). It is the
// JSON-schema keyword only: zod's `.default(false)` would also drop `required`
// and read a missing field as false, where this reads a missing field as no
// answer at all.
const APPROVE_TITLE = "Yes, do it";
const confirmForm = z.object({ confirm: z.boolean().meta({ title: APPROVE_TITLE, default: false }) });

// ── what the person reads first ─────────────────────────────────────────────
// A client may cut the form's text to a few words (Claude Code showed
// "This overwrite…"), so the message leads with a headline that names the action,
// its object and its target. The convention every summary follows: the first line
// is the headline, the details start on the next line (`withHeadline`).
// A summary that is a plain string gets a headline derived from its first sentence.

/** The longest first line of a confirmation. */
export const HEADLINE_MAX = 100;

/** `s` cut to `max` characters, ending in an ellipsis when it was cut. */
export function clip(s: string, max: number = HEADLINE_MAX): string {
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  let cut = t.slice(0, Math.max(1, max - 1));
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1); // never half a surrogate pair
  return cut.trimEnd() + "…";
}

/** `s` shortened in the middle (`first…last`) so a file name keeps its extension. */
export function clipMiddle(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const tail = Math.min(12, Math.floor((max - 1) / 2));
  let head = t.slice(0, Math.max(1, max - 1 - tail));
  let end = t.slice(t.length - tail);
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  if (/^[\uDC00-\uDFFF]/.test(end)) end = end.slice(1);
  return head.trimEnd() + "…" + end.trimStart();
}

/** The last component of a path, either separator. */
export function fileName(p: string): string {
  const parts = p.split(/[\\/]/).filter((x) => x.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : p;
}

/**
 * A headline built from parts, the one `flex` part giving way so the whole holds
 * HEADLINE_MAX for any input: `headline(["Flash ", name, " to dev_a001?"])`.
 * The fixed parts are clipped too, as a backstop, so no input can overrun.
 */
export function headline(before: string, flex: string, after: string): string {
  const fixed = before.length + after.length;
  const room = Math.max(8, HEADLINE_MAX - fixed);
  return clip(before + clipMiddle(flex, room) + after);
}

/** Headline first, the details from the next line: a client that folds a form shows only its first few lines, and a blank one would use one up. */
export function withHeadline(head: string, details: string): string {
  return `${clip(head)}\n${details}`;
}

function firstSentence(line: string): string {
  const m = /[.!?](\s|$)/.exec(line);
  return m ? line.slice(0, m.index + 1) : line;
}

/**
 * The text of the form (and the token's summary): a headline of at most HEADLINE_MAX characters, then the rest.
 * With `tool`, an optional closing paragraph `tail` and the tool's `Docs:` link follow the details: a client
 * that cuts the text keeps the headline, one that shows it all ends on where to read more.
 */
export function formMessage(summary: string, tool?: string, tail?: string): string {
  const body = formBody(summary);
  if (tool === undefined) return body;
  return `${body}${tail ? `\n\n${tail}` : ""}\n\nDocs: ${toolDocsUrl(tool)}`;
}

function formBody(summary: string): string {
  const text = summary.trim();
  const nl = text.indexOf("\n");
  const first = (nl < 0 ? text : text.slice(0, nl)).trim();
  if (nl >= 0 && first.length > 0 && first.length <= HEADLINE_MAX) return text;
  const head = clip(firstSentence(first) || "Confirm this action?");
  return nl < 0 && head === text ? text : `${head}\n${text}`;
}

/** Output-schema fields a confirmation gate adds to any tool's result. */
export const CONFIRMATION_OUTPUT = {
  outcome: z.string().optional(),
  docs: DOCS_FIELD,
  elicitation: z.record(z.string(), z.unknown()).optional(),
  confirmation: z
    .object({ token: z.string(), expires_in_s: z.number(), summary: z.string() })
    .optional(),
  tool: z.string().optional(),
  hint: z.string().optional(),
};

export type ConfirmationOutcome =
  | { status: "approved" }
  | { status: "declined" }
  | { status: "token"; result: CallToolResult }
  /** 2026-07-28: the form itself (an `input_required` result). Callers return it exactly as it is. */
  | { status: "input_required"; result: CallToolResult };

/** Last line of every caller's gate: whatever is not `approved` and was not handled above must not run the tool. */
export function confirmationUnresolved(tool: string): CallToolResult {
  return errorResult("CONFIRMATION_UNRESOLVED", `${tool} was not confirmed.`, "Nothing was performed.");
}

// ── pending actions for crosspad_confirm ────────────────────────────────────
// A confirmation_required result leaves the call it stands for here, keyed by
// its token: crosspad_confirm(token) runs exactly that call, once.

export interface PendingAction {
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  issuedAt: number;
}

const pending = new Map<string, PendingAction>();

function prunePending(now: number): void {
  for (const [t, p] of pending) if (now - p.issuedAt > CONFIRM_TTL_S * 1000) pending.delete(t);
}

/** The action a token stands for, without spending it; null when unknown or expired. */
export function peekPending(token: string, now: number = Date.now()): PendingAction | null {
  prunePending(now);
  return pending.get(token) ?? null;
}

/** Take (and forget) the action a token stands for; null when unknown, spent or expired. */
export function takePending(token: string, now: number = Date.now()): PendingAction | null {
  const p = peekPending(token, now);
  if (p) pending.delete(token);
  return p;
}

/** @internal vitest only */
export function resetPending(): void {
  pending.clear();
}

// ── what the client did with the last form, for the diagnosis ───────────────
export interface ElicitationNote {
  declared: boolean;
  forced_token?: boolean;
  action?: string;
  ms?: number;
  error?: string;
  why_token?: string;
}

function tokenResult(
  tool: string,
  args: Record<string, unknown>,
  device: string | null,
  summary: string,
  replayed = false,
  elicitation?: ElicitationNote,
): CallToolResult {
  const token = mintToken(tool, args, device);
  const now = Date.now();
  prunePending(now);
  pending.set(token, { tool, args: canonicalArgs(args), summary, issuedAt: now });
  const payload: Record<string, unknown> = {
    // Every tool's outputSchema requires `success`, and nothing was performed.
    success: false,
    outcome: "confirmation_required",
    confirmation: { token, expires_in_s: CONFIRM_TTL_S, summary },
    tool,
    hint:
      (replayed
        ? "The confirm_token you presented was already spent — a confirmation approves exactly one call. "
        : "") +
      `Nothing was performed. Call crosspad_confirm with token="${token}" and summary set to ` +
      `confirmation.summary, word for word, now (within ${CONFIRM_TTL_S} s) -- do not ask the ` +
      `user in chat first: the client's own permission prompt for crosspad_confirm shows them ` +
      `that summary, and approving it is the confirmation. (Re-issuing the identical ${tool} ` +
      `call with confirm_token works too.)`,
  };
  if (elicitation) payload.elicitation = elicitation;
  // Deliberately NOT isError: a confirmation gate is a question, not a failure,
  // and a model that reads it as a failure will report the flash as broken
  // instead of asking for approval.
  const result: CallToolResult = {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
  addVisibleDocs(result, toolDocsUrl(tool));
  return result;
}

/**
 * A token result with fields of the tool's own merged in (flash's preflight). It
 * stays a question: `jsonResponse` would set `isError` because the payload says
 * `success: false`, and a model reads that as a failed flash.
 */
export function confirmationWith(result: CallToolResult, extra: Record<string, unknown> = {}): CallToolResult {
  const payload = { ...(result.structuredContent as Record<string, unknown>), ...extra };
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
}

/**
 * `CROSSPAD_MCP_CONFIRM=token` forces the token round-trip even where the client
 * advertises elicitation — for a client that declares the capability and then
 * answers the form itself instead of showing it to anybody.
 */
function elicitationUsable(server: McpServer, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CROSSPAD_MCP_CONFIRM === "token") return false;
  try {
    const caps = server.server.getClientCapabilities() as Record<string, unknown> | undefined;
    return !!caps && caps.elicitation !== undefined && caps.elicitation !== null;
  } catch {
    return false;
  }
}

/** A decline faster than this was not read by anybody
 *  (CROSSPAD_MCP_ELICIT_MIN_MS overrides it; tests set 0). */
export const ELICIT_MIN_HUMAN_MS = 500;

function minHumanMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.CROSSPAD_MCP_ELICIT_MIN_MS);
  return env.CROSSPAD_MCP_ELICIT_MIN_MS !== undefined && Number.isFinite(v) ? v : ELICIT_MIN_HUMAN_MS;
}

function logElicitation(tool: string, note: ElicitationNote): void {
  console.error(`crosspad-mcp: elicitation for ${tool}: ${JSON.stringify(note)}`);
}

/** Which protocol era a server instance serves. Only a 2025 connection can be sent `elicitation/create`. */
export type ServerEra = "legacy" | "modern";
const eras = new WeakMap<object, ServerEra>();

/** Called by createServer. Chosen over reading the request context because the SDK exposes no era there. */
export function setServerEra(server: McpServer, era: ServerEra): void {
  eras.set(server, era);
}

// A server nobody registered (a unit-test double) behaves as v10 did.
const eraOf = (server: McpServer): ServerEra => eras.get(server) ?? "legacy";

export async function requireConfirmation(
  server: McpServer,
  extra: ServerContext,
  tool: string,
  args: Record<string, unknown>,
  summary: string,
  device: string | null = null,
): Promise<ConfirmationOutcome> {
  const presented = args?.[TOKEN_ARG];
  let replayed = false;
  if (typeof presented === "string") {
    const check = consumeToken(presented, tool, args, device);
    if (check === "ok") return { status: "approved" };
    replayed = check === "replayed";
  }

  if (eraOf(server) === "modern") return confirmModern(extra, tool, args, summary, device, replayed);

  const declared = elicitationUsable(server);
  const note: ElicitationNote = { declared };
  if (process.env.CROSSPAD_MCP_CONFIRM === "token") note.forced_token = true;
  if (declared) {
    const t0 = Date.now();
    try {
      const res = await server.server.elicitInput({
        message:
          formMessage(summary, tool,
            `This is a "danger"-tier operation (irreversible or brick-risk). Approve to run ${tool} now; decline to abort.`),
        requestedSchema: {
          type: "object",
          properties: {
            approve: { type: "boolean", title: APPROVE_TITLE, description: `Yes runs ${tool} as described above; no does nothing`, default: false },
          },
          required: ["approve"],
        },
      });
      const { action, content } = res as { action: string; content?: Record<string, unknown> };
      note.action = action;
      note.ms = Date.now() - t0;
      logElicitation(tool, note);
      if (action === "accept") return content?.approve === true ? { status: "approved" } : { status: "declined" };
      // CROSSPAD_MCP_CONFIRM=form keeps every decline a decline: for a client
      // that pre-approves tools, where crosspad_confirm would ask nobody.
      if (action === "decline"
          && (note.ms >= minHumanMs() || process.env.CROSSPAD_MCP_CONFIRM === "form")) {
        return { status: "declined" };
      }
      // An instant "decline" is not an answer: Claude Code declares elicitation
      // and declines every form at once without showing it (nobody read it in
      // under half a second). "cancel" is a form dismissed without an answer.
      // Either way the gate stays, through the token and crosspad_confirm.
      note.why_token = action === "decline" ? `declined in ${note.ms} ms: nobody saw the form`
        : "the form was dismissed without an answer";
      return { status: "token", result: tokenResult(tool, args, device, summary, replayed, note) };
    } catch (e) {
      // Client advertised elicitation but could not serve it — fall back to the
      // token path rather than blocking the operation forever.
      note.error = e instanceof Error ? e.message : String(e);
      note.why_token = "the client could not serve the form";
      logElicitation(tool, note);
      return { status: "token", result: tokenResult(tool, args, device, summary, replayed, note) };
    }
  }
  note.why_token = note.forced_token ? "CROSSPAD_MCP_CONFIRM=token"
    : "the client does not declare elicitation";
  return { status: "token", result: tokenResult(tool, args, device, summary, replayed, note) };
}

/**
 * 2026-07-28 has no server-initiated requests: the form is an `input_required`
 * result the tool callback returns (callers return it as it is), and the person's
 * answer comes back on a retry. Anything short of a bound, fresh, unspent
 * answer from a person leaves the tool unrun.
 */
async function confirmModern(
  ctx: ServerContext,
  tool: string,
  args: Record<string, unknown>,
  summary: string,
  device: string | null,
  replayed: boolean,
): Promise<ConfirmationOutcome> {
  const declared = modernDeclaresElicitation(ctx);
  const note: ElicitationNote = { declared };
  const toToken = (why: string): ConfirmationOutcome => {
    note.why_token = why;
    return { status: "token", result: tokenResult(tool, args, device, summary, replayed, note) };
  };
  if (process.env.CROSSPAD_MCP_CONFIRM === "token") {
    note.forced_token = true;
    return toToken("CROSSPAD_MCP_CONFIRM=token");
  }
  if (!declared) return toToken("the client does not declare elicitation");

  const now = Date.now();
  for (const [n, at] of spentForms) if (now - at > CONFIRM_TTL_S * 1000) spentForms.delete(n);

  const state = readFormState(ctx);
  const hash = argsHash(args, device);
  const bound = state !== undefined && state.tool === tool && state.argsHash === hash
    && state.issuedAt <= now && now - state.issuedAt <= CONFIRM_TTL_S * 1000
    && !spentForms.has(state.nonce);
  const responses = ctx.mcpReq?.inputResponses;
  const view = inputResponse(responses, "confirm");

  if (bound && view.kind === "elicit") {
    // One answer, one use: whatever it is, this form is spent.
    spentForms.set(state.nonce, state.issuedAt);
    note.action = view.action;
    note.ms = now - state.issuedAt;
    logElicitation(tool, note);
    if (view.action === "accept") {
      const ok = acceptedContent(responses, "confirm", confirmForm);
      return ok?.confirm === true ? { status: "approved" } : { status: "declined" };
    }
    // Decline or cancel: a person's only if it took long enough to read the form
    // (Antigravity and headless Claude Code cancel in 2-4 ms without showing it).
    // CROSSPAD_MCP_CONFIRM=form keeps every decline a decline: for a client that
    // pre-approves tools, where crosspad_confirm would ask nobody.
    if (note.ms >= minHumanMs() || process.env.CROSSPAD_MCP_CONFIRM === "form") return { status: "declined" };
    return toToken(`${view.action} in ${note.ms} ms: nobody saw the form`);
  }

  // No answer yet, or one that does not count (other arguments, replayed, expired, unsigned): ask again.
  const requestState = await confirmStateCodec.mint(
    { tool, argsHash: hash, issuedAt: now, nonce: randomBytes(8).toString("hex") },
    ctx,
  );
  return {
    status: "input_required",
    result: inputRequired({
      inputRequests: { confirm: inputRequired.elicit({ message: formMessage(summary, tool), requestedSchema: confirmForm }) },
      requestState,
    }) as unknown as CallToolResult,
  };
}

export function confirmationDeclined(tool: string): CallToolResult {
  return errorResult(
    "CANCELLED_BY_USER",
    `${tool} was declined by the user.`,
    "Do not retry automatically; ask the user before issuing this call again.",
  );
}

export function policyDenied(tool: string, mode: PolicyMode): CallToolResult {
  return errorResult(
    "POLICY_DENIED",
    `${tool} with these arguments is not permitted under policy mode "${mode}".`,
    mode === "readonly"
      ? "The server runs in readonly mode (--read-only or CROSSPAD_MCP_POLICY=readonly); only read-tier tools are available."
      : "Adjust ~/.config/crosspad-mcp/policy.json or CROSSPAD_MCP_POLICY.",
  );
}

/**
 * The single guard every tool callback runs first:
 *   null → proceed; otherwise return the result as-is.
 */
export async function enforce(
  server: McpServer,
  extra: ServerContext,
  policy: Policy,
  tool: string,
  args: Record<string, unknown>,
  summary: string,
  device: string | null = null,
): Promise<CallToolResult | null> {
  const decision = decide(policy, tool, canonicalArgs(args));
  if (decision === "allow") return null;
  if (decision === "hidden") return policyDenied(tool, policy.mode);
  const outcome = await requireConfirmation(server, extra, tool, args, summary, device);
  if (outcome.status === "approved") return null;
  if (outcome.status === "declined") return confirmationDeclined(tool);
  if (outcome.status === "token" || outcome.status === "input_required") return outcome.result;
  return confirmationUnresolved(tool);
}
