import { describe, it, expect } from "vitest";
import { boardAnswers, boardAnswersDetailed, readBoardStateWaiting, withPortWait, diffBoardState, routeRestoreCalls, preflightProblems, readBoardState, releaseLeftLease } from "./board.mjs";

type Hil = (args: string[]) => any;

describe("readBoardState", () => {
  const fake: Hil = (a) => {
    const k = a.join(" ");
    if (k === "cdc APP_SHA") return { line: "APPSHA: abc" };
    if (k === "cdc FW_SLOTS") return { lines: ["FWSLOT: slot=A running=0 state=confirmed", "FWSLOT: slot=B running=1 state=confirmed", "FWSLOT: rollback=1"] };
    if (k === "cdc KIT_STATUS") return { line: "KITSTATUS: current=0" };
    if (k === "audio route") return { mic_src: 3 };
    if (k === "usb-mode get") return { usb_mode: "default" };
    throw new Error(k);
  };
  it("reads sha, slots, running slot, kit, route and profile", () => {
    const s = readBoardState(fake);
    expect(s).toMatchObject({ app_sha: "APPSHA: abc", running_slot: "B", kit: "KITSTATUS: current=0", usb_mode: "default" });
    expect(s.fw_slots.length).toBe(2);
  });
});

describe("diffBoardState", () => {
  const base = { app_sha: "a", fw_slots: ["x"], running_slot: "B", kit: "k0", route: "{}", usb_mode: "default" };
  it("after a flash the other slot differs by design: only the running slot's line is compared", () => {
    const s0 = { ...base, fw_slots: ["FWSLOT: slot=A running=0 ver=old", "FWSLOT: slot=B running=1 ver=keep", "FWSLOT: rollback=1"] };
    const flashed = { ...s0, fw_slots: ["FWSLOT: slot=A running=0 ver=sandbox-build", "FWSLOT: slot=B running=1 ver=keep", "FWSLOT: rollback=1"] };
    expect(diffBoardState(s0, flashed).fatal[0]).toMatch(/FW_SLOTS changed/);
    expect(diffBoardState(s0, flashed, { otherSlotMayDiffer: true })).toEqual({ fatal: [], soft: [] });
    const moved = { ...s0, fw_slots: ["FWSLOT: slot=A running=1 ver=sandbox-build", "FWSLOT: slot=B running=0 ver=keep", "FWSLOT: rollback=1"] };
    expect(diffBoardState(s0, moved, { otherSlotMayDiffer: true }).fatal.length).toBeGreaterThan(0);
  });
  it("identical state: nothing", () => expect(diffBoardState(base, { ...base })).toEqual({ fatal: [], soft: [] }));
  it("a different sha, slot or profile is fatal", () => {
    expect(diffBoardState(base, { ...base, app_sha: "b" }).fatal[0]).toMatch(/APP_SHA/);
    expect(diffBoardState(base, { ...base, running_slot: "A" }).fatal[0]).toMatch(/running slot/);
    expect(diffBoardState(base, { ...base, usb_mode: "audio" }).fatal[0]).toMatch(/USB profile/);
  });
  it("a different kit or route is only reported", () => {
    expect(diffBoardState(base, { ...base, kit: "k1", route: "{1}" })).toEqual({ fatal: [], soft: ["kit: k0 -> k1", "route: {} -> {1}"] });
  });
});

describe("preflightProblems", () => {
  const free = { devices: [{ lease: null }] };
  const one = { devices: [{ usb_mode: "default" }] };
  it("a free bench and one CDC board: no problems", () => expect(preflightProblems(free, one)).toEqual([]));
  it("names a held bench, no board, two boards, a profile without CDC", () => {
    expect(preflightProblems({ devices: [{ lease: { holder: "pulse", purpose: "x" } }] }, one)[0]).toMatch(/held by pulse/);
    expect(preflightProblems(free, { devices: [] })[0]).toMatch(/0 boards/);
    expect(preflightProblems(free, { devices: [{}, {}] })[0]).toMatch(/2 boards/);
    expect(preflightProblems(free, { devices: [{ usb_mode: "audio" }] })[0]).toMatch(/audio/);
  });
});

describe("releaseLeftLease", () => {
  it("releases a lease a session left, by force, naming its holder", () => {
    const calls: string[][] = [];
    const hil: Hil = (a) => { calls.push(a); return a[0] === "bench" && a[1] === "status" ? { devices: [{ lease: { holder: "haiku-1" } }] } : {}; };
    expect(releaseLeftLease(hil, null)).toBe("haiku-1");
    expect(calls[1]).toEqual(["--holder", "haiku-1", "--bench-force", "bench", "release", "unchanged (eval cleanup)"]);
  });
  it("leaves a lease that was there before the run, and a free bench, alone", () => {
    const held: Hil = () => ({ devices: [{ lease: { holder: "pulse" } }] });
    expect(releaseLeftLease(held, "pulse")).toBeNull();
    const free: Hil = () => ({ devices: [{ lease: null }] });
    expect(releaseLeftLease(free, null)).toBeNull();
  });
});

describe("boardAnswers", () => {
  it("true on a reply, false on an error", () => {
    expect(boardAnswers(() => ({ line: "APPSHA: x" }))).toBe(true);
    expect(boardAnswers(() => { throw new Error("no"); })).toBe(false);
  });
});

describe("routeRestoreCalls", () => {
  const found = JSON.stringify({ mic_src: 3, adc: [1, 1], out: [3, 3], vol: [85, 56] });
  it("puts mic_src and the changed ADC input back, nothing else", () => {
    const ready = JSON.stringify({ mic_src: 0, adc: [2, 1], out: [3, 3], vol: [90, 10] });
    expect(routeRestoreCalls(found, ready)).toEqual([["audio", "route", "mic_src", "3"], ["audio", "route", "adc_input", "0", "1"]]);
  });
  it("nothing to do when it is as found, or when a route cannot be read", () => {
    expect(routeRestoreCalls(found, found)).toEqual([]);
    expect(routeRestoreCalls("not json", found)).toEqual([]);
    expect(routeRestoreCalls(found, "")).toEqual([]);
  });
});

describe("a busy port is waited for", () => {
  const busy = () => new Error("crosspad-hil cdc APP_SHA exited 2: PORT_BUSY the board's port is held by crosspad-hil for scenario app_churn");
  it("retries PORT_BUSY every 10 s and succeeds when it clears, recording that it was busy", () => {
    let n = 0;
    const slept: number[] = [];
    const hil: Hil = () => { if (++n <= 3) throw busy(); return { line: "APPSHA: abc" }; };
    expect(boardAnswersDetailed(hil, { sleep: (ms) => slept.push(ms) })).toEqual({ answers: true, portLeftBusy: true, waitedMs: 30_000 });
    expect(slept).toEqual([10_000, 10_000, 10_000]);
  });
  it("gives up after 5 minutes of a held port", () => {
    let slept = 0;
    const hil: Hil = () => { throw busy(); };
    expect(boardAnswersDetailed(hil, { sleep: (ms) => { slept += ms; } })).toEqual({ answers: false, portLeftBusy: true, waitedMs: 300_000 });
    expect(slept).toBe(300_000);
    expect(boardAnswers(hil, { sleep: () => {} })).toBe(false);
  });
  it("any other failure is not retried, and a free port reports no wait", () => {
    let calls = 0;
    const dead: Hil = () => { calls++; throw new Error("exited 2: NO_DEVICE"); };
    expect(boardAnswersDetailed(dead, { sleep: () => { throw new Error("slept"); } })).toEqual({ answers: false, portLeftBusy: false, waitedMs: 0 });
    expect(calls).toBe(1);
    expect(boardAnswers(() => ({ line: "x" }))).toBe(true);
  });
  it("the pre-flight read waits too", () => {
    let n = 0;
    const hil: Hil = (a) => {
      if (++n === 1) throw busy();
      const k = a.join(" ");
      if (k === "cdc FW_SLOTS") return { lines: [] };
      if (k === "usb-mode get") return { usb_mode: "default" };
      return { line: "x" };
    };
    const r = readBoardStateWaiting(hil, { sleep: () => {} });
    expect(r).toMatchObject({ ok: true, portLeftBusy: true, waitedMs: 10_000 });
    expect(r.state?.usb_mode).toBe("default");
    expect(withPortWait(() => { throw busy(); }, { sleep: () => {} }).ok).toBe(false);
  });
});
