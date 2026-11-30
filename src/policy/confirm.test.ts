import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CLIENT_CAPABILITIES_META_KEY, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import {
  mintToken, verifyToken, consumeToken, resetSpentTokens, canonicalJson,
  requireConfirmation, formMessage, withHeadline, headline, clip, clipMiddle, HEADLINE_MAX, setServerEra, enforce, confirmStateCodec, confirmationUnresolved, confirmationDeclined, policyDenied, CONFIRM_TTL_S,
} from "./confirm.js";
import type { Policy } from "./policy.js";
import { toolDocsUrl } from "../docs-links.js";

const T0 = 1_700_000_000_000;
const ARGS = { target: "esp", transport: "ota", device: "dev_a001", delta: { base_fw: "old.bin" } };

function fakeServer(caps: Record<string, unknown> | undefined, elicit?: (p: unknown) => Promise<unknown>) {
  const elicitInput = vi.fn(elicit ?? (async () => ({ action: "decline" })));
  const server = { server: { getClientCapabilities: () => caps, elicitInput } } as unknown as McpServer;
  return { server, elicitInput };
}
const extra = {} as never;

// These fakes answer the form at once; a person answering is what they stand
// for, so the "nobody read it" threshold is off here (crosspad_confirm's tests
// cover the instant-decline path).
beforeEach(() => {
  resetSpentTokens();
  process.env.CROSSPAD_MCP_ELICIT_MIN_MS = "0";
});

describe("canonicalJson", () => {
  it("sorts keys recursively and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined } }))
      .toBe('{"a":{"d":[3,{"y":2,"z":1}]},"b":1}');
  });
});

describe("token round-trip", () => {
  it("verifies the token it minted", () => {
    const tok = mintToken("crosspad_flash", ARGS, null, T0);
    expect(tok).toMatch(/^cfm_\d+_[0-9a-f]{16}_[0-9a-f]{64}$/);
    expect(verifyToken(tok, "crosspad_flash", ARGS, null, T0 + 1000)).toBe(true);
  });
  it("ignores key order and a confirm_token inside args", () => {
    const tok = mintToken("crosspad_flash", ARGS, null, T0);
    const reordered = { delta: { base_fw: "old.bin" }, device: "dev_a001", transport: "ota", target: "esp", confirm_token: tok };
    expect(verifyToken(tok, "crosspad_flash", reordered, null, T0 + 1000)).toBe(true);
  });
  it("rejects tampered args, another tool, and a forged hex", () => {
    const tok = mintToken("crosspad_flash", ARGS, null, T0);
    expect(verifyToken(tok, "crosspad_flash", { ...ARGS, transport: "uart" }, null, T0 + 1000)).toBe(false);
    expect(verifyToken(tok, "crosspad_flash", { ...ARGS, delta: { base_fw: "new.bin" } }, null, T0 + 1000)).toBe(false);
    expect(verifyToken(tok, "crosspad_cdc", ARGS, null, T0 + 1000)).toBe(false);
    const forged = tok.slice(0, -1) + (tok.endsWith("0") ? "1" : "0");
    expect(verifyToken(forged, "crosspad_flash", ARGS, null, T0 + 1000)).toBe(false);
    expect(verifyToken("garbage", "crosspad_flash", ARGS, null, T0)).toBe(false);
    expect(verifyToken("cfm_notanumber_00", "crosspad_flash", ARGS, null, T0)).toBe(false);
  });
  it("expires after CONFIRM_TTL_S and rejects tokens from the future", () => {
    const tok = mintToken("crosspad_flash", ARGS, null, T0);
    expect(verifyToken(tok, "crosspad_flash", ARGS, null, T0 + CONFIRM_TTL_S * 1000)).toBe(true);
    expect(verifyToken(tok, "crosspad_flash", ARGS, null, T0 + CONFIRM_TTL_S * 1000 + 1)).toBe(false);
    expect(verifyToken(tok, "crosspad_flash", ARGS, null, T0 - 1)).toBe(false);
  });
});

describe("the token binds the resolved device (spec §4.2)", () => {
  it("a token approved against one board does not approve the same call on another", () => {
    const tok = mintToken("crosspad_flash", ARGS, "dev_a1", T0);
    expect(verifyToken(tok, "crosspad_flash", ARGS, "dev_a1", T0 + 1000)).toBe(true);
    // The implicit single-board selection landed on a different board in the
    // meantime — the arguments are byte-identical, the target is not.
    expect(verifyToken(tok, "crosspad_flash", ARGS, "dev_b7", T0 + 1000)).toBe(false);
    expect(verifyToken(tok, "crosspad_flash", ARGS, null, T0 + 1000)).toBe(false);
  });
});

describe("a confirmation approves exactly one call", () => {
  it("consumeToken spends the token: ok once, replayed after", () => {
    const tok = mintToken("crosspad_flash", ARGS, "dev_a1", T0);
    expect(consumeToken(tok, "crosspad_flash", ARGS, "dev_a1", T0 + 1)).toBe("ok");
    expect(consumeToken(tok, "crosspad_flash", ARGS, "dev_a1", T0 + 2)).toBe("replayed");
    expect(consumeToken(tok, "crosspad_flash", ARGS, "dev_a1", T0 + 3)).toBe("replayed");
  });

  it("a wrong token is invalid, not replayed, and never gets spent", () => {
    expect(consumeToken("cfm_1_0000000000000000_" + "0".repeat(64), "crosspad_flash", ARGS, null, T0)).toBe("invalid");
  });

  it("requireConfirmation approves a token once and asks again for the replay", async () => {
    const { server } = fakeServer({});
    const first = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "flash");
    if (first.status !== "token") throw new Error("expected a token result");
    const tok = (first.result.structuredContent as { confirmation: { token: string } }).confirmation.token;
    const withToken = { ...ARGS, confirm_token: tok };

    expect((await requireConfirmation(server, extra, "crosspad_flash", withToken, "flash")).status).toBe("approved");

    const replay = await requireConfirmation(server, extra, "crosspad_flash", withToken, "flash");
    expect(replay.status).toBe("token");
    if (replay.status !== "token") return;
    const sc = replay.result.structuredContent as { confirmation: { token: string }; hint: string };
    expect(sc.hint).toContain("already spent");
    // …and the fresh token it hands back is a different one.
    expect(sc.confirmation.token).not.toBe(tok);
  });

  it("a replay re-asks the human when the client can elicit", async () => {
    const { server, elicitInput } = fakeServer({ elicitation: {} }, async () => ({ action: "accept", content: { approve: true } }));
    const tok = mintToken("crosspad_flash", ARGS);
    const withToken = { ...ARGS, confirm_token: tok };
    expect((await requireConfirmation(server, extra, "crosspad_flash", withToken, "x")).status).toBe("approved");
    expect(elicitInput).not.toHaveBeenCalled();
    expect((await requireConfirmation(server, extra, "crosspad_flash", withToken, "x")).status).toBe("approved");
    expect(elicitInput).toHaveBeenCalledTimes(1);
  });
});

describe("requireConfirmation — token path (no elicitation capability)", () => {
  it("names the confirmation state `outcome`, never `resultType`", async () => {
    const { server } = fakeServer({});
    const r = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "Flash esp over OTA on dev_a001");
    expect(r.status).toBe("token");
    if (r.status !== "token") return;
    const sc = r.result.structuredContent as Record<string, unknown>;
    expect(sc.outcome).toBe("confirmation_required");
    expect(sc).not.toHaveProperty("resultType");
  });

  it("returns a confirmation_required result and performs nothing", async () => {
    const { server, elicitInput } = fakeServer({});
    const r = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "Flash esp over OTA on dev_a001");
    expect(r.status).toBe("token");
    if (r.status !== "token") return;
    expect(elicitInput).not.toHaveBeenCalled();
    expect(r.result.isError).toBeUndefined();
    const sc = r.result.structuredContent as { outcome: string; confirmation: { token: string; expires_in_s: number; summary: string } };
    expect(sc.outcome).toBe("confirmation_required");
    expect(sc.confirmation.expires_in_s).toBe(120);
    expect(sc.confirmation.summary).toBe("Flash esp over OTA on dev_a001");
    expect(sc.confirmation.token).toMatch(/^cfm_/);
    expect(JSON.parse((r.result.content[0] as { text: string }).text.split("\nDocs: ")[0]).outcome).toBe("confirmation_required");
    // the token it handed out approves the identical call
    const again = await requireConfirmation(server, extra, "crosspad_flash", { ...ARGS, confirm_token: sc.confirmation.token }, "x");
    expect(again.status).toBe("approved");
  });
  it("a valid confirm_token short-circuits even when elicitation is available", async () => {
    const { server, elicitInput } = fakeServer({ elicitation: {} });
    const tok = mintToken("crosspad_flash", ARGS);
    const r = await requireConfirmation(server, extra, "crosspad_flash", { ...ARGS, confirm_token: tok }, "x");
    expect(r.status).toBe("approved");
    expect(elicitInput).not.toHaveBeenCalled();
  });
  it("an invalid confirm_token falls back to a fresh token result", async () => {
    const { server } = fakeServer(undefined);
    const r = await requireConfirmation(server, extra, "crosspad_flash", { ...ARGS, confirm_token: "cfm_1_00" }, "x");
    expect(r.status).toBe("token");
  });
});

describe("requireConfirmation — elicitation path", () => {
  it("accept with approve=true → approved", async () => {
    const { server, elicitInput } = fakeServer({ elicitation: {} }, async () => ({ action: "accept", content: { approve: true } }));
    const r = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "Flash esp over OTA on dev_a001");
    expect(r.status).toBe("approved");
    expect(elicitInput).toHaveBeenCalledTimes(1);
    const params = elicitInput.mock.calls[0][0] as { message: string; requestedSchema: { properties: Record<string, unknown>; required: string[] } };
    expect(params.message).toContain("Flash esp over OTA on dev_a001");
    expect(params.requestedSchema.required).toEqual(["approve"]);
  });
  it("decline / accept without approve → declined", async () => {
    for (const res of [{ action: "decline" }, { action: "accept", content: { approve: false } }, { action: "accept" }]) {
      const { server } = fakeServer({ elicitation: {} }, async () => res);
      const r = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "x");
      expect(r.status).toBe("declined");
    }
  });
  it("cancel falls back to the token path — a dismissed form is nobody's refusal", async () => {
    for (const res of [{ action: "cancel" }, { action: "whatever-the-client-invented" }]) {
      const { server } = fakeServer({ elicitation: {} }, async () => res);
      const r = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "x");
      expect(r.status).toBe("token");
    }
  });
  it("CROSSPAD_MCP_CONFIRM=token skips elicitation entirely", async () => {
    vi.stubEnv("CROSSPAD_MCP_CONFIRM", "token");
    const { server, elicitInput } = fakeServer({ elicitation: {} }, async () => ({ action: "accept", content: { approve: true } }));
    const r = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "x");
    expect(r.status).toBe("token");
    expect(elicitInput).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
  it("an elicitInput failure falls back to the token path", async () => {
    const { server } = fakeServer({ elicitation: {} }, async () => { throw new Error("client went away"); });
    const r = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "x");
    expect(r.status).toBe("token");
  });
});

describe("enforce", () => {
  const strict: Policy = { mode: "strict", rules: [] };
  const readonly: Policy = { mode: "readonly", rules: [] };
  it("allow → null", async () => {
    const { server } = fakeServer({});
    expect(await enforce(server, extra, strict, "crosspad_devices", {}, "list devices")).toBeNull();
  });
  it("hidden → POLICY_DENIED error", async () => {
    const { server } = fakeServer({});
    const r = await enforce(server, extra, readonly, "crosspad_ui", { action: "press" }, "press");
    expect(r?.isError).toBe(true);
    expect((r?.structuredContent as { error: { code: string } }).error.code).toBe("POLICY_DENIED");
  });
  it("confirm without token → confirmation_required; declined → CANCELLED_BY_USER", async () => {
    const { server } = fakeServer({});
    const r = await enforce(server, extra, strict, "crosspad_flash", ARGS, "flash");
    expect((r?.structuredContent as { outcome: string }).outcome).toBe("confirmation_required");
    const declined = fakeServer({ elicitation: {} }, async () => ({ action: "decline" }));
    const d = await enforce(declined.server, extra, strict, "crosspad_flash", ARGS, "flash");
    expect(d?.isError).toBe(true);
    expect((d?.structuredContent as { error: { code: string } }).error.code).toBe("CANCELLED_BY_USER");
  });
  it("helpers carry code + hint", () => {
    expect((confirmationDeclined("crosspad_flash").structuredContent as { error: { code: string } }).error.code).toBe("CANCELLED_BY_USER");
    expect((policyDenied("crosspad_flash", "readonly").structuredContent as { error: { hint: string } }).error.hint).toContain("readonly");
  });
});

describe("requireConfirmation by protocol era", () => {
  it("modern: never calls elicitInput, even for a client that declares elicitation", async () => {
    const { server, elicitInput } = fakeServer({ elicitation: { form: {} } });
    setServerEra(server, "modern");
    const out = await requireConfirmation(server, modernCtx(), "crosspad_flash", ARGS, "Flash esp over ota");
    expect(elicitInput).not.toHaveBeenCalled();
    expect(out.status).toBe("input_required");
    expect(asResult(out).resultType).toBe("input_required");
  });

  it("modern without the capability: the token path, and the note says the client does not declare it", async () => {
    const { server } = fakeServer({ elicitation: {} });
    setServerEra(server, "modern");
    const out = await requireConfirmation(server, modernCtx({ declare: false }), "crosspad_flash", ARGS, "x");
    const sc = asResult(out).structuredContent as any;
    expect(sc.outcome).toBe("confirmation_required");
    expect(sc.confirmation.token).toMatch(/^cfm_/);
    expect(sc.elicitation).toMatchObject({ declared: false, why_token: "the client does not declare elicitation" });
  });

  it("legacy: asks the form exactly as before", async () => {
    const { server, elicitInput } = fakeServer({ elicitation: {} }, async () => ({ action: "accept", content: { approve: true } }));
    setServerEra(server, "legacy");
    expect((await requireConfirmation(server, extra, "crosspad_flash", ARGS, "x")).status).toBe("approved");
    expect(elicitInput).toHaveBeenCalledTimes(1);
  });

  it("modern still honours a token it issued", async () => {
    const { server } = fakeServer({ elicitation: {} });
    setServerEra(server, "modern");
    const first = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "x");
    const token = (first as { result: { structuredContent: any } }).result.structuredContent.confirmation.token;
    expect((await requireConfirmation(server, extra, "crosspad_flash", { ...ARGS, confirm_token: token }, "x")).status).toBe("approved");
  });
});

// ── 2026-07-28: the form is an input_required result ────────────────────────
const asResult = (o: unknown) => (o as { result: Record<string, any> }).result;
const SUMMARY = "Flash fw.bin (sha256 ab12cd) to board dev_a001 over ota";

/** A request context as a 2026-07-28 request carries it. */
function modernCtx(o: {
  declare?: boolean;
  answer?: Record<string, unknown>;
  state?: unknown;
} = {}): ServerContext {
  return {
    mcpReq: {
      envelope: o.declare === false ? {} : { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } } },
      inputResponses: o.answer ? { confirm: o.answer } : undefined,
      requestState: () => o.state,
    },
  } as unknown as ServerContext;
}

describe("modern: multi-round-trip confirmation", () => {
  const { server } = fakeServer(undefined);
  setServerEra(server, "modern");
  const ask = (ctx: ServerContext, args: Record<string, unknown> = ARGS, tool = "crosspad_flash") =>
    requireConfirmation(server, ctx, tool, args, SUMMARY);
  /** Round one: the form and the state the client would echo back, decoded as the SDK's verify hook does. */
  async function firstRound(args: Record<string, unknown> = ARGS, tool = "crosspad_flash") {
    const out = await ask(modernCtx(), args, tool);
    const r = asResult(out);
    const state = await confirmStateCodec.verify(r.requestState, modernCtx());
    return { out, r, state };
  }
  const accept = { action: "accept", content: { confirm: true } };

  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); vi.spyOn(console, "error").mockImplementation(() => {}); });
  afterEach(() => {
    vi.useRealTimers(); vi.restoreAllMocks();
    process.env.CROSSPAD_MCP_ELICIT_MIN_MS = "0"; // the file-wide baseline, set back after the guard tests
    delete process.env.CROSSPAD_MCP_CONFIRM;
  });

  it("(a) first call: input_required with the summary as the form's message and a signed state", async () => {
    const { out, r, state } = await firstRound();
    expect(out.status).toBe("input_required");
    expect(r.resultType).toBe("input_required");
    expect(r.inputRequests.confirm.params.message).toBe(`${SUMMARY}\n\nDocs: ${toolDocsUrl("crosspad_flash")}`);
    expect(state).toMatchObject({ tool: "crosspad_flash", issuedAt: T0 });
    expect(state.argsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(state.nonce).toMatch(/^[0-9a-f]{16}$/);
  });

  it("(b) an accept with the state it was minted with approves, once", async () => {
    const { state } = await firstRound();
    vi.setSystemTime(T0 + 3000);
    expect((await ask(modernCtx({ answer: accept, state }))).status).toBe("approved");
  });

  it("(h) the same accept replayed is no answer: a fresh form", async () => {
    const { state } = await firstRound();
    vi.setSystemTime(T0 + 3000);
    expect((await ask(modernCtx({ answer: accept, state }))).status).toBe("approved");
    const again = await ask(modernCtx({ answer: accept, state }));
    expect(again.status).toBe("input_required");
    expect(asResult(again).resultType).toBe("input_required");
  });

  it("(i) a state older than CONFIRM_TTL_S is not honoured: a fresh form", async () => {
    const { state } = await firstRound();
    vi.setSystemTime(T0 + CONFIRM_TTL_S * 1000 + 1);
    const out = await ask(modernCtx({ answer: accept, state }));
    expect(asResult(out).resultType).toBe("input_required");
    // exactly the TTL still counts, as it does for a token
    vi.setSystemTime(T0 + CONFIRM_TTL_S * 1000);
    const { state: edge } = await firstRound();
    vi.setSystemTime(T0 + 2 * CONFIRM_TTL_S * 1000);
    expect((await ask(modernCtx({ answer: accept, state: edge }))).status).toBe("approved");
  });

  it("a state older than 8 x the TTL (960 s) is still a fresh form, not a protocol error", async () => {
    const { state } = await firstRound();
    // the SDK's verify hook runs before the handler: a state this old must still pass it
    const aged = await confirmStateCodec.mint(state, modernCtx());
    vi.setSystemTime(T0 + 2000 * 1000);
    await expect(confirmStateCodec.verify(aged, modernCtx())).resolves.toMatchObject({ tool: "crosspad_flash" });
    expect(asResult(await ask(modernCtx({ answer: accept, state }))).resultType).toBe("input_required");
  });

  it("CROSSPAD_MCP_CONFIRM=form keeps a decline or cancel a decline whatever its timing: no token", async () => {
    process.env.CROSSPAD_MCP_ELICIT_MIN_MS = "500";
    process.env.CROSSPAD_MCP_CONFIRM = "form";
    for (const action of ["cancel", "decline"]) {
      vi.setSystemTime(T0);
      const { state } = await firstRound();
      vi.setSystemTime(T0 + 3);
      const out = await ask(modernCtx({ answer: { action }, state }));
      expect(out.status).toBe("declined");
      expect((out as { result?: unknown }).result).toBeUndefined();
    }
  });

  it("CROSSPAD_MCP_CONFIRM=form with a client that declares no elicitation: the token, as on a 2025 connection", async () => {
    process.env.CROSSPAD_MCP_CONFIRM = "form";
    const out = await ask(modernCtx({ declare: false }));
    expect(asResult(out).structuredContent.outcome).toBe("confirmation_required");
    const { server: legacy } = fakeServer({});
    setServerEra(legacy, "legacy");
    expect(asResult(await requireConfirmation(legacy, extra, "crosspad_flash", ARGS, "x")).structuredContent.outcome).toBe("confirmation_required");
  });

  it("an outcome of an unknown kind through enforce is never a pass", async () => {
    const unresolved = confirmationUnresolved("crosspad_flash");
    expect(unresolved.isError).toBe(true);
    expect((unresolved.structuredContent as { error: { code: string } }).error.code).toBe("CONFIRMATION_UNRESOLVED");
  });

  it("(g) an accept whose state was minted for other arguments is refused", async () => {
    const { state } = await firstRound({ ...ARGS, transport: "uart" });
    vi.setSystemTime(T0 + 3000);
    const out = await ask(modernCtx({ answer: accept, state }));
    expect(out.status).toBe("input_required");
    expect(asResult(out).resultType).toBe("input_required");
  });

  it("an accept whose state was minted for another tool or board is refused", async () => {
    const other = await firstRound(ARGS, "crosspad_cdc");
    vi.setSystemTime(T0 + 3000);
    expect(asResult(await ask(modernCtx({ answer: accept, state: other.state }))).resultType).toBe("input_required");
    const { state } = await firstRound();
    const out = await requireConfirmation(server, modernCtx({ answer: accept, state }), "crosspad_flash", ARGS, SUMMARY, "dev_b002");
    expect(asResult(out).resultType).toBe("input_required");
  });

  it("an accept with no state, or a raw unsigned string, is no answer", async () => {
    expect(asResult(await ask(modernCtx({ answer: accept }))).resultType).toBe("input_required");
    expect(asResult(await ask(modernCtx({ answer: accept, state: "v1.forged.sig" }))).resultType).toBe("input_required");
  });

  it("the codec refuses a tampered state", async () => {
    const { r } = await firstRound();
    const [v, body, mac] = (r.requestState as string).split(".");
    const forged = JSON.parse(Buffer.from(body, "base64url").toString());
    forged.p.tool = "crosspad_cdc";
    await expect(confirmStateCodec.verify([v, Buffer.from(JSON.stringify(forged)).toString("base64url"), mac].join("."), modernCtx()))
      .rejects.toThrow();
  });

  it("(c) a decline after the person had time to read is CANCELLED_BY_USER", async () => {
    process.env.CROSSPAD_MCP_ELICIT_MIN_MS = "500";
    const { state } = await firstRound();
    vi.setSystemTime(T0 + 4000);
    expect((await ask(modernCtx({ answer: { action: "decline" }, state }))).status).toBe("declined");
    const second = await firstRound();
    vi.setSystemTime(T0 + 9000);
    expect((await ask(modernCtx({ answer: { action: "cancel" }, state: second.state }))).status).toBe("declined");
  });

  it("(f) a decline or cancel inside the guard is not an answer: the token path", async () => {
    process.env.CROSSPAD_MCP_ELICIT_MIN_MS = "500";
    for (const action of ["cancel", "decline"]) {
      vi.setSystemTime(T0);
      const { state } = await firstRound();
      vi.setSystemTime(T0 + 3);
      const out = await ask(modernCtx({ answer: { action }, state }));
      expect(out.status).toBe("token");
      const sc = asResult(out).structuredContent;
      expect(sc.outcome).toBe("confirmation_required");
      expect(sc.confirmation.token).toMatch(/^cfm_/);
      expect(sc.elicitation).toMatchObject({ declared: true, action, ms: 3 });
      expect(sc.elicitation.why_token).toContain("nobody saw the form");
    }
  });

  it("an accept of the form with the box unticked is a decline", async () => {
    const { state } = await firstRound();
    vi.setSystemTime(T0 + 3000);
    expect((await ask(modernCtx({ answer: { action: "accept", content: { confirm: false } }, state }))).status).toBe("declined");
  });

  it("an accept with content of the wrong shape never approves", async () => {
    const { state } = await firstRound();
    vi.setSystemTime(T0 + 3000);
    expect((await ask(modernCtx({ answer: { action: "accept", content: { confirm: "yes" } }, state }))).status).toBe("declined");
  });

  it("(d) a client that does not declare elicitation gets the token path", async () => {
    const out = await ask(modernCtx({ declare: false }));
    expect(asResult(out).structuredContent.outcome).toBe("confirmation_required");
  });

  it("(e) CROSSPAD_MCP_CONFIRM=token forces the token path for a client that declares it", async () => {
    process.env.CROSSPAD_MCP_CONFIRM = "token";
    try {
      const out = await ask(modernCtx());
      const sc = asResult(out).structuredContent;
      expect(sc.outcome).toBe("confirmation_required");
      expect(sc.elicitation).toMatchObject({ declared: true, forced_token: true, why_token: "CROSSPAD_MCP_CONFIRM=token" });
    } finally { delete process.env.CROSSPAD_MCP_CONFIRM; }
  });

  it("a confirm_token is still honoured on a modern connection", async () => {
    const tok = asResult(await ask(modernCtx({ declare: false }))).structuredContent.confirmation.token;
    expect((await ask(modernCtx(), { ...ARGS, confirm_token: tok })).status).toBe("approved");
  });
});

// ── what the person reads first, and the safe default ───────────────────────
describe("the form leads with a headline and defaults to no", () => {
  it("legacy: the approve field declares default false, and a missing field is no approval", async () => {
    const { server, elicitInput } = fakeServer({ elicitation: {} }, async () => ({ action: "accept", content: {} }));
    const r = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "Flash a.bin to dev_a001?");
    expect(r.status).toBe("declined");
    const p = elicitInput.mock.calls[0][0] as { requestedSchema: { properties: Record<string, any>; required: string[] } };
    expect(p.requestedSchema.properties.approve.default).toBe(false);
    expect(p.requestedSchema.required).toEqual(["approve"]);
  });

  it("modern: the confirm field declares default false on the wire, and an accept without it is no approval", async () => {
    vi.useFakeTimers(); vi.setSystemTime(T0);
    try {
      const { server } = fakeServer(undefined);
      setServerEra(server, "modern");
      const ask = (ctx: ServerContext) => requireConfirmation(server, ctx, "crosspad_flash", ARGS, SUMMARY);
      const r = asResult(await ask(modernCtx()));
      const schema = r.inputRequests.confirm.params.requestedSchema;
      expect(schema.properties.confirm.default).toBe(false);
      expect(schema.required).toEqual(["confirm"]);
      const state = await confirmStateCodec.verify(r.requestState, modernCtx());
      vi.setSystemTime(T0 + 3000);
      expect((await ask(modernCtx({ answer: { action: "accept", content: {} }, state }))).status).toBe("declined");
    } finally { vi.useRealTimers(); }
  });

  it("formMessage keeps a summary whose first line is a headline, and derives one for a plain string", () => {
    const s = withHeadline("Flash a.bin to dev_a001?", "Flash /x/a.bin (sha256 ab12…) to dev_a001 over OTA.");
    expect(formMessage(s)).toBe(s);
    const plain = "Update the foo submodule on idf. It rewrites the checkout and runs git.";
    expect(formMessage(plain)).toBe(`Update the foo submodule on idf.\n\n${plain}`);
    expect(formMessage("Flash esp over OTA on dev_a001")).toBe("Flash esp over OTA on dev_a001");
    const long = "x".repeat(300);
    const m = formMessage(long);
    expect(m.split("\n")[0].length).toBeLessThanOrEqual(HEADLINE_MAX);
    expect(m.endsWith(long)).toBe(true);
  });

  it("the form's detail text ends with the tool's Docs link and the headline is unchanged", () => {
    const s = withHeadline("Flash a.bin to dev_a001?", "Flash /x/a.bin (sha256 ab12…) to dev_a001 over OTA.");
    const m = formMessage(s, "crosspad_flash");
    expect(m).toBe(`${s}\n\nDocs: ${toolDocsUrl("crosspad_flash")}`);
    expect(m.split("\n")[0]).toBe("Flash a.bin to dev_a001?");
    const long = formMessage("x".repeat(300), "crosspad_flash");
    expect(long.split("\n")[0].length).toBeLessThanOrEqual(HEADLINE_MAX);
    expect(long.endsWith(`Docs: ${toolDocsUrl("crosspad_flash")}`)).toBe(true);
    expect(formMessage(s, "crosspad_flash", "Approve to run it.")).toBe(`${s}\n\nApprove to run it.\n\nDocs: ${toolDocsUrl("crosspad_flash")}`);
    expect(formMessage(s)).toBe(s);
  });

  it("the 2025 form's message ends with the Docs link too", async () => {
    const { server, elicitInput } = fakeServer({ elicitation: {} }, async () => ({ action: "accept", content: { approve: true } }));
    await requireConfirmation(server, extra, "crosspad_flash", ARGS, "Flash esp over OTA on dev_a001");
    const msg = (elicitInput.mock.calls[0][0] as { message: string }).message;
    expect(msg.endsWith(`\n\nDocs: ${toolDocsUrl("crosspad_flash")}`)).toBe(true);
    expect(msg.split("\n")[0]).toBe("Flash esp over OTA on dev_a001");
  });

  it("the token-path result carries the visible link", async () => {
    const { server } = fakeServer({});
    const r = await requireConfirmation(server, extra, "crosspad_flash", ARGS, "Flash esp over OTA on dev_a001");
    if (r.status !== "token") throw new Error("expected token");
    const url = toolDocsUrl("crosspad_flash");
    expect((r.result.structuredContent as { docs?: string }).docs).toBe(url);
    expect((r.result.content.at(-1) as { text: string }).text.endsWith(`\nDocs: ${url}`)).toBe(true);
  });

  it("headline() holds the limit for any input and keeps the fixed ends", () => {
    for (const flex of ["", "a", "n".repeat(200)]) {
      const h = headline("Flash ", flex, " to dev_a001 over OTA?");
      expect(h.length).toBeLessThanOrEqual(HEADLINE_MAX);
      expect(h.startsWith("Flash ")).toBe(true);
      expect(h.endsWith(" to dev_a001 over OTA?")).toBe(true);
    }
  });

  it("a token carries the same summary the caller built, headline first", async () => {
    const { server } = fakeServer({});
    const s = withHeadline("Put dev_a001 into the ROM bootloader?", "BOOTLOADER_REQUEST on dev_a001: ...");
    const r = await requireConfirmation(server, extra, "crosspad_cdc", ARGS, s);
    expect((asResult(r).structuredContent as any).confirmation.summary).toBe(s);
  });
});

describe("shortening", () => {
  it("clipMiddle keeps the extension and the tail of a file name", () => {
    const n = "CrossPad_" + "x".repeat(100) + "_v20.bin";
    const c = clipMiddle(n, 40);
    expect(c.length).toBeLessThanOrEqual(40);
    expect(c.startsWith("CrossPad_")).toBe(true);
    expect(c.endsWith("_v20.bin")).toBe(true);
    expect(c).toContain("…");
  });
  it("clip and clipMiddle never split a surrogate pair", () => {
    const emoji = "😀".repeat(60);
    for (const out of [clip(emoji, 21), clipMiddle(emoji, 21), clipMiddle(emoji, 20)]) {
      expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expect(out).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
});
