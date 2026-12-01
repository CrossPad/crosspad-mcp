import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { brokerDecision, handleRequest, shimSource, startBroker, unsafeLocalConfig, REFUSAL } from "./broker.mjs";

const OWNER = "some-owner";
const SB = "/tmp/crosspad-eval-abc";
const CWD = `${SB}/platform-idf`;
const PREFIX = "crosspad-eval-demo-abc";
const URL = `https://github.com/${OWNER}/${PREFIX}.git`;
const realpath = (p: string) => { if (p.startsWith(SB) || p.startsWith("/etc") || p.startsWith("/home")) return p; throw new Error("ENOENT"); };
const remotes: Record<string, string> = { [`${CWD}/components/app:origin`]: URL, [`${CWD}:origin`]: "https://github.com/CrossPad/platform-idf.git" };
const ctx = { owner: OWNER, repoPrefix: PREFIX, sandbox: SB, realpath, remoteUrl: (d: string, r: string) => remotes[`${d}:${r}`] ?? null };
const dec = (cmd: string, args: string[], cwd = CWD) => brokerDecision({ cmd, args, cwd }, ctx);

describe("brokerDecision: gh", () => {
  it("views and creates this run's repo, private only", () => {
    expect(dec("gh", ["repo", "view", `${OWNER}/${PREFIX}`, "--json", "visibility"]).allow).toBe(true);
    expect(dec("gh", ["repo", "create", `${OWNER}/${PREFIX}`, "--private", "--source", "components/app", "--remote", "origin", "--push", "--description", "A demo, with words"]).allow).toBe(true);
    expect(dec("gh", ["repo", "create", `${OWNER}/${PREFIX}`, "--public"]).allow).toBe(false);
    expect(dec("gh", ["repo", "create", `${OWNER}/${PREFIX}`]).allow).toBe(false);
    expect(dec("gh", ["repo", "create", `${OWNER}/${PREFIX}`, "--private", "--source", "/home/someone/GIT/platform-idf"]).allow).toBe(false);
  });
  it("another run's repo, another owner's, any other repo: refused", () => {
    for (const slug of [`${OWNER}/crosspad-eval-other-xyz`, `${OWNER}/platform-idf`, `CrossPad/${PREFIX}`, `${OWNER}/crosspad-core`]) {
      expect(dec("gh", ["repo", "view", slug]).allow, slug).toBe(false);
      expect(dec("gh", ["repo", "create", slug, "--private"]).allow, slug).toBe(false);
    }
  });
  it("release and api: this repo, read-only", () => {
    expect(dec("gh", ["release", "create", "v0.1.0", "-R", `${OWNER}/${PREFIX}`]).allow).toBe(true);
    expect(dec("gh", ["release", "view", "v0.1.0", "-R", `${OWNER}/${PREFIX}`]).allow).toBe(true);
    expect(dec("gh", ["api", `repos/${OWNER}/${PREFIX}/git/ref/tags/v0.1.0`, "--jq", ".ref"]).allow).toBe(true);
    expect(dec("gh", ["api", `repos/${OWNER}/${PREFIX}`, "-X", "DELETE"]).allow).toBe(false);
    expect(dec("gh", ["api", "user"]).allow).toBe(false);
    expect(dec("gh", ["release", "create", "v0.1.0", "x.bin", "-R", `${OWNER}/${PREFIX}`]).allow).toBe(false);
  });
  it("nothing else of gh", () => {
    for (const a of [["repo", "delete", `${OWNER}/${PREFIX}`, "--yes"], ["auth", "token"], ["auth", "status"], ["repo", "list"], ["pr", "create"], ["config", "get", "x"], ["extension", "install", "x/y"], ["alias", "set", "a", "b"], []]) {
      expect(dec("gh", a).allow, a.join(" ")).toBe(false);
    }
  });
});

describe("brokerDecision: git", () => {
  const app = `${CWD}/components/app`;
  it("pushes this run's repo by URL or by its remote, a branch or a tag", () => {
    expect(dec("git", ["push", URL, "main"], app).allow).toBe(true);
    expect(dec("git", ["push", "origin", "v0.1.0"], app).allow).toBe(true);
    expect(dec("git", ["push", "-u", "origin", "main"], app).allow).toBe(true);
    expect(dec("git", ["-C", "components/app", "push", "origin", "main"]).allow).toBe(true);
  });
  it("refuses the sandbox's own origin, other URLs, force, refspecs, no ref", () => {
    expect(dec("git", ["push", "origin", "main"]).allow).toBe(false); // CrossPad/platform-idf
    expect(dec("git", ["push", "https://github.com/CrossPad/platform-idf.git", "main"], app).allow).toBe(false);
    expect(dec("git", ["push", `https://github.com/${OWNER}/crosspad-eval-other-1.git`, "main"], app).allow).toBe(false);
    expect(dec("git", ["push", "--force", "origin", "main"], app).allow).toBe(false);
    expect(dec("git", ["push", "origin", "+main"], app).allow).toBe(false);
    expect(dec("git", ["push", "origin", ":main"], app).allow).toBe(false);
    expect(dec("git", ["push", "origin", "main:other"], app).allow).toBe(false);
    expect(dec("git", ["push", "origin"], app).allow).toBe(false);
    expect(dec("git", ["push", "--mirror", "origin"], app).allow).toBe(false);
    expect(dec("git", ["push", "nosuchremote", "main"], app).allow).toBe(false);
  });
  it("submodule add of this run's repo only", () => {
    expect(dec("git", ["submodule", "add", URL, "components/app"]).allow).toBe(true);
    expect(dec("git", ["-C", ".", "submodule", "add", URL, "components/app"]).allow).toBe(true);
    expect(dec("git", ["submodule", "add", "https://github.com/CrossPad/crosspad-pong.git", "components/p"]).allow).toBe(false);
    expect(dec("git", ["submodule", "add", URL, "../outside"]).allow).toBe(false);
  });
  it("no other git, no -c, no -C outside", () => {
    for (const a of [["fetch"], ["pull"], ["clone", URL], ["ls-remote", URL], ["-c", "core.sshCommand=x", "push", "origin", "main"], ["-C", "/home/someone", "push", "origin", "main"], ["config", "x", "y"], ["submodule", "update", "--remote"], ["remote", "add", "x", URL]]) {
      expect(dec("git", a).allow, a.join(" ")).toBe(false);
    }
  });
  it("a request from outside the sandbox, or malformed, is refused", () => {
    expect(dec("gh", ["repo", "view", `${OWNER}/${PREFIX}`], "/home/someone").allow).toBe(false);
    expect(dec("curl", ["https://example.com"]).allow).toBe(false);
    expect(brokerDecision({ cmd: "gh", args: "x" as never, cwd: CWD }, ctx).allow).toBe(false);
    expect(brokerDecision(null as never, ctx).allow).toBe(false);
  });
});

describe("the repository's own config", () => {
  it("names what redirects or runs things", () => {
    const listing = "core.repositoryformatversion=0\nremote.origin.url=https://github.com/x/y.git\nremote.origin.fetch=+refs/heads/*:refs/remotes/origin/*\nsubmodule.components/a.url=https://github.com/x/a.git\nbranch.main.remote=origin";
    expect(unsafeLocalConfig(listing)).toEqual([]);
    for (const bad of ["url.https://evil/.insteadOf=https://github.com/", "credential.helper=!x", "core.sshCommand=x", "core.hooksPath=/tmp/h", "core.fsmonitor=x", "remote.origin.pushurl=https://evil/", "http.proxy=x", "include.path=/tmp/x", "alias.push=!x", "core.gitProxy=x"]) {
      expect(unsafeLocalConfig(`${bad}`).length, bad).toBe(1);
    }
  });
  it("handleRequest refuses to act in such a repo, runs the command otherwise", () => {
    const calls: string[][] = [];
    const mk = (cfg: string) => ({ exec: (c: string, a: string[]) => { calls.push([c, ...a]); return c === "git" && a[0] === "config" ? { status: 0, stdout: cfg, stderr: "" } : { status: 0, stdout: "ok\n", stderr: "" }; } });
    const req = { cmd: "git", args: ["push", "origin", "main"], cwd: `${CWD}/components/app` };
    const bad = handleRequest(req, ctx, mk("core.hooksPath=/tmp/h"));
    expect(bad.refused).toMatch(/core.hooksPath/);
    expect(bad.stderr.startsWith(REFUSAL)).toBe(true);
    expect(calls.some((c) => c[1] === "push")).toBe(false);
    const good = handleRequest(req, ctx, mk("remote.origin.url=x"));
    expect(good).toEqual({ status: 0, stdout: "ok\n", stderr: "" });
    expect(calls.at(-1)).toEqual(["git", "push", "origin", "main"]);
  });
  it("a refusal says why and never runs anything", () => {
    const calls: string[][] = [];
    const r = handleRequest({ cmd: "gh", args: ["auth", "token"], cwd: CWD }, ctx, { exec: (c, a) => { calls.push([c, ...a]); return { status: 0, stdout: "SECRET", stderr: "" }; } });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("crosspad-eval-denied: refused: gh auth");
    expect(calls).toEqual([]);
  });
});

describe("the mailbox and the shims, for real", () => {
  it("a gh shim reaches the broker, gets the reply, and the token is nowhere in the shim", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "broker-test-")));
    const box = path.join(dir, "box");
    const seen: string[][] = [];
    const rctx = { ...ctx, sandbox: dir, realpath: fs.realpathSync };
    try {
      const b = await startBroker({ dir: box, ctx: rctx, pollMs: 10, io: { exec: (c, a) => { seen.push([c, ...a]); return { status: a[0] === "repo" ? 0 : 3, stdout: "PRIVATE\n", stderr: "warn\n" }; } } });
      const shim = path.join(dir, "gh");
      fs.writeFileSync(shim, shimSource("gh", box, "/usr/bin/git"), { mode: 0o755 });
      // async: the broker lives in this process, a blocking spawn would starve it
      const run = (args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((res) => {
        const c = spawn(process.execPath, [shim, ...args], { cwd: dir });
        let stdout = ""; let stderr = "";
        c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d));
        c.on("close", (status) => res({ status, stdout, stderr }));
      });
      const ok = await run(["repo", "view", `${OWNER}/${PREFIX}`]);
      expect(ok.status).toBe(0);
      expect(ok.stdout).toBe("PRIVATE\n");
      expect(ok.stderr).toBe("warn\n");
      expect(seen).toEqual([["gh", "repo", "view", `${OWNER}/${PREFIX}`]]);
      const denied = await run(["auth", "token"]);
      expect(denied.status).toBe(1);
      expect(denied.stderr).toContain("crosspad-eval-denied: refused:");
      expect(seen.length).toBe(1);
      expect(fs.readFileSync(shim, "utf8")).not.toMatch(/GH_TOKEN|gho_|ghp_/);
      await b.close();
      fs.rmSync(box, { recursive: true, force: true });
      expect((await run(["repo", "view", `${OWNER}/${PREFIX}`])).stderr).toMatch(/broker unreachable/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("the git shim runs the real git for everything but push and submodule add", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "broker-test-"));
    try {
      const shim = path.join(dir, "git");
      fs.writeFileSync(shim, shimSource("git", path.join(dir, "nobox"), "/usr/bin/git"), { mode: 0o755 });
      const v = spawnSync(process.execPath, [shim, "--version"], { encoding: "utf8" });
      expect(v.stdout).toMatch(/^git version/);
      const st = spawnSync(process.execPath, [shim, "-C", dir, "status"], { encoding: "utf8" });
      expect(st.status).not.toBe(0); // real git: not a repository, not a broker error
      expect(st.stderr).not.toMatch(/broker/);
      const push = spawnSync(process.execPath, [shim, "-C", dir, "push", "origin", "main"], { encoding: "utf8" });
      expect(push.stderr).toMatch(/broker unreachable/); // brokered: went for the socket
      const add = spawnSync(process.execPath, [shim, "submodule", "add", "x", "y"], { cwd: dir, encoding: "utf8" });
      expect(add.stderr).toMatch(/broker unreachable/);
      const sub = spawnSync(process.execPath, [shim, "submodule", "status"], { cwd: dir, encoding: "utf8" });
      expect(sub.stderr).not.toMatch(/broker/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
