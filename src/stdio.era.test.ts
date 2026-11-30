// The built server, started the way a client starts it, opened with a 2025 initialize.
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const children: ChildProcessWithoutNullStreams[] = [];

beforeAll(() => {
  // dist/ is what `bin` points at; compile it fresh so the test never runs a stale build.
  execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc")], { cwd: root });
}, 120_000);

afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
});

function spawnServer(): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, [join(root, "dist/index.js")], {
    cwd: root,
    env: { ...process.env, HOME: "/nonexistent-crosspad-test", CROSSPAD_TOOLSETS: "all" },
  });
  children.push(child);
  return child;
}

function sendRaw(child: ChildProcessWithoutNullStreams, msg: { id: number }): Promise<any> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: child.stdout });
    const timer = setTimeout(() => reject(new Error("no reply in 20 s")), 20_000);
    rl.on("line", (line) => {
      const m = JSON.parse(line);
      if (m.id === msg.id) { clearTimeout(timer); rl.close(); resolve(m); }
    });
    child.stdin.write(JSON.stringify(msg) + "\n");
  });
}

describe("stdio, 2025 opening", () => {
  it("a real 2025 initialize is served", async () => {
    const child = spawnServer();
    const reply = await sendRaw(child, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "0" } },
    } as never);
    expect(reply.result.serverInfo.name).toBe("crosspad");
    expect(reply.result.capabilities.logging).toBeUndefined();
    expect(child.exitCode).toBeNull();
  }, 60_000);
});
