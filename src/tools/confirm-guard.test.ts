import { describe, it, expect, vi } from "vitest";

// A confirmation outcome no caller knows (a future variant) must not run the tool.
vi.mock("../policy/confirm.js", async (orig) => ({
  ...(await orig<typeof import("../policy/confirm.js")>()),
  requireConfirmation: vi.fn(async () => ({ status: "something_new" })),
}));

import { registerHilRunTool } from "./hil-run.js";
import { fakeServer, fakeExtra } from "../testing/fake-server.js";
import { fakeDaemon } from "../testing/fake-daemon.js";
import { HandleRegistry } from "../handles.js";
import { JobRegistry } from "../tasks.js";
import type { ToolContext } from "../tool-context.js";

describe("an outcome nobody handles never runs the tool", () => {
  it("hil_run answers CONFIRMATION_UNRESOLVED and starts nothing", async () => {
    const fs = fakeServer();
    const daemon = fakeDaemon({ "scenario.run": () => ({ task: "task_9" }) });
    const ctx: ToolContext = {
      daemon: () => daemon as never,
      policy: { mode: "strict", rules: [{ tool: "crosspad_hil_run", confirm: true }] },
      jobs: new JobRegistry(), handles: new HandleRegistry(),
    };
    registerHilRunTool(fs.server, ctx);
    const res = await fs.tools.get("crosspad_hil_run")!.cb({ action: "run", scenario: "smoke" }, fakeExtra());
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.structuredContent)).toContain("CONFIRMATION_UNRESOLVED");
    expect(daemon.calls.some((c: { op: string }) => c.op === "scenario.run")).toBe(false);
  });
});
