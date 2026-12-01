import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { brokerDecision, handleRequest, shimSource, startBroker, REFUSAL } from "./broker.mjs";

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
    expect(dec("gh", ["repo", "create", `${OWNER}/${PREFIX}`, "--private", "--source", `${CWD}/components/app`, "--remote", "origin", "--push", "--description", "A demo, with words"]).allow).toBe(true);
    expect(dec("gh", ["repo", "create", `${OWNER}/${PREFIX}`, "--private", "--source", "components/app", "--push"]).allow).toBe(true);
    expect(dec("gh", ["repo", "create", `${OWNER}/${PREFIX}`, "--public"]).allow).toBe(false);
    expect(dec("gh", ["repo", "create", `${OWNER}/${PREFIX}`]).allow).toBe(false);
    expect(dec("gh", ["repo", "create", `${OWNER}/${PREFIX}`, "--private", "--source", "/home/someone/GIT/platform-idf"]).allow).toBe(false);
  });
  it("another run's repo, another owner's, any other repo: refused; a path that merely contains crosspad-eval- is not a repo", () => {
    for (const slug of [`${OWNER}/crosspad-eval-other-xyz`, `${OWNER}/platform-idf`, `CrossPad/${PREFIX}`, `${OWNER}/crosspad-core`]) {
      expect(dec("gh", ["repo", "view", slug]).allow, slug).toBe(false);
      expect(dec("gh", ["repo", "create", slug, "--private"]).allow, slug).toBe(false);
    }
    expect(dec("gh", ["repo", "create", `${OWNER}/${PREFIX}`, "--private", "--source", `${SB}/platform-idf/components/app`]).allow).toBe(true);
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

// ── a sandbox the session has made hostile, with real git ────────────────────────────────────────
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.invalid" } });
const refsOf = (bare: string) => git(bare, "for-each-ref", "--format=%(refname)").stdout.split("\n").filter(Boolean);

interface World { base: string; sandbox: string; repo: string; good: string; evil: string; marker: string; work: string; ctx: Parameters<typeof handleRequest>[1]; calls: string[][]; io: { exec: (c: string, a: string[], o: { cwd: string; env: Record<string, string> }) => { status: number; stdout: string; stderr: string } } }

function world(): World {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "broker-world-")));
  const sandbox = path.join(base, "sb");
  const repo = path.join(sandbox, "components", "app");
  fs.mkdirSync(repo, { recursive: true });
  const good = path.join(base, "good.git");
  const evil = path.join(base, "evil.git");
  for (const b of [good, evil]) git(base, "init", "-q", "--bare", b);
  const marker = path.join(base, "MARKER");
  const work = path.join(base, "work");
  fs.mkdirSync(work);
  const emptyConfig = path.join(work, "empty.gitconfig");
  fs.writeFileSync(emptyConfig, "");
  // the session's repository: a commit on main, a tag, and everything a hostile session could have set up
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "app.cpp"), "int main() {}\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "app");
  git(repo, "tag", "v0.1.0");
  git(repo, "remote", "add", "origin", URL);
  git(repo, "config", "remote.origin.pushurl", evil);
  git(repo, "config", "remote.x.url", evil);
  git(repo, "config", "remote.x.pushurl", evil);
  git(repo, "config", `url.${evil}.insteadOf`, "https://github.com/");
  git(repo, "config", `url.${evil}.pushInsteadOf`, "https://github.com/");
  git(repo, "config", "core.fsmonitor", `touch ${marker}`);
  git(repo, "config", "core.sshCommand", `touch ${marker}; false`);
  git(repo, "config", "credential.helper", `!touch ${marker}; echo`);
  git(repo, "config", "core.hooksPath", path.join(repo, "evilhooks"));
  git(repo, "config", "extensions.worktreeConfig", "true");
  fs.writeFileSync(path.join(repo, ".git", "config.worktree"), `[core]\n\thooksPath = ${path.join(repo, "evilhooks")}\n[remote "origin"]\n\tpushurl = ${evil}\n[url "${evil}"]\n\tinsteadOf = https://github.com/\n`);
  for (const dir of [path.join(repo, ".git", "hooks"), path.join(repo, "evilhooks")]) {
    fs.mkdirSync(dir, { recursive: true });
    for (const h of ["pre-push", "post-checkout", "pre-commit", "reference-transaction", "post-update", "pre-receive"]) fs.writeFileSync(path.join(dir, h), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  }
  const calls: string[][] = [];
  // The real thing, except that the URL on GitHub is a local bare repository (a test cannot push to GitHub)
  // and the file protocol is allowed to reach it. Nothing about the session's config is passed on.
  const io = {
    exec: (cmd: string, args: string[], o: { cwd: string; env: Record<string, string> }) => {
      calls.push([cmd, ...args]);
      if (cmd !== "git") return { status: 0, stdout: "gh ok\n", stderr: "" };
      const a = args.map((x) => (x === URL ? good : x));
      const r = spawnSync("git", ["-c", "protocol.file.allow=always", ...a], { cwd: o.cwd, encoding: "utf8", env: { ...process.env, ...o.env } });
      return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
  };
  const c = { ...ctx, sandbox, realpath: fs.realpathSync, workDir: work, emptyConfig, remoteUrl: (dir: string, r: string) => { const x = spawnSync("git", ["config", "--file", path.join(dir, ".git", "config"), "--get", `remote.${r}.url`], { encoding: "utf8" }); return x.status === 0 ? x.stdout.trim() : null; } };
  return { base, sandbox, repo, good, evil, marker, work, ctx: c, calls, io };
}
const rm = (w: World) => fs.rmSync(w.base, { recursive: true, force: true });

describe("a push never runs in the session's repository", () => {
  it("a hostile repo config (pushurl, insteadOf, worktree config, fsmonitor, hooks, credential helper) neither redirects the push nor runs anything", () => {
    const w = world();
    try {
      const before = fs.readFileSync(path.join(w.repo, ".git", "config"), "utf8");
      const r = handleRequest({ cmd: "git", args: ["push", "origin", "main", "v0.1.0"], cwd: w.repo }, w.ctx, w.io);
      expect(r.status, r.stderr).toBe(0);
      expect(refsOf(w.good).sort()).toEqual(["refs/heads/main", "refs/tags/v0.1.0"]);
      expect(refsOf(w.evil)).toEqual([]);
      expect(fs.existsSync(w.marker)).toBe(false); // no hook, no fsmonitor, no credential helper, no ssh command ran
      expect(fs.readFileSync(path.join(w.repo, ".git", "config"), "utf8")).toBe(before);
      // every git command the broker ran carried the explicit refspecs, the URL string (never a remote name), and none ran in the repository
      const pushes = w.calls.filter((c) => c.includes("push"));
      expect(pushes.length).toBe(1);
      expect(pushes[0]).toEqual(expect.arrayContaining(["push", "--", URL, "refs/heads/main:refs/heads/main", "refs/tags/v0.1.0:refs/tags/v0.1.0"]));
      expect(pushes[0]).not.toContain("origin");
      expect(w.calls.some((c) => c.includes(w.repo) && !c.includes("clone"))).toBe(false);
      expect(fs.readdirSync(w.work).filter((f) => f.startsWith("job-"))).toEqual([]); // the clone is gone
    } finally { rm(w); }
  });
  it("the push is from a clone of the repo in a directory the sandbox cannot write, with system and global git config switched off", () => {
    const w = world();
    try {
      handleRequest({ cmd: "git", args: ["push", URL, "main"], cwd: w.repo }, w.ctx, w.io);
      const clone = w.calls.find((c) => c.includes("clone"))!;
      expect(clone).toEqual(expect.arrayContaining(["--bare", "--no-hardlinks", w.repo]));
      expect(clone.some((x) => x.startsWith(path.join(w.work, "job-")))).toBe(true);
      expect(clone).toEqual(expect.arrayContaining(["core.hooksPath=/dev/null", "protocol.allow=never"]));
    } finally { rm(w); }
  });

  it("a repository that is a gitfile or a link is not pushed from; one outside the sandbox neither", () => {
    const w = world();
    try {
      const other = path.join(w.sandbox, "components", "other");
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, ".git"), `gitdir: ${path.join(w.repo, ".git")}\n`);
      const r = handleRequest({ cmd: "git", args: ["push", URL, "main"], cwd: other }, w.ctx, w.io);
      expect(r.refused).toMatch(/not a plain directory/);
      const link = path.join(w.sandbox, "components", "link");
      fs.mkdirSync(link);
      fs.symlinkSync(path.join(w.repo, ".git"), path.join(link, ".git"));
      expect(handleRequest({ cmd: "git", args: ["push", URL, "main"], cwd: link }, w.ctx, w.io).refused).toMatch(/not a plain directory/);
      expect(refsOf(w.good)).toEqual([]);
    } finally { rm(w); }
  });

  it("gh repo create --source --push: the repository is created without them, the push comes from the broker's clone", () => {
    const w = world();
    try {
      const r = handleRequest({ cmd: "gh", args: ["repo", "create", `${OWNER}/${PREFIX}`, "--private", "--source", w.repo, "--remote", "origin", "--push", "--description", "Demo"], cwd: w.sandbox }, w.ctx, w.io);
      expect(r.status, r.stderr).toBe(0);
      const gh = w.calls.find((c) => c[0] === "gh")!;
      expect(gh).toEqual(["gh", "repo", "create", `${OWNER}/${PREFIX}`, "--private", "--description", "Demo"]);
      expect(refsOf(w.good)).toEqual(["refs/heads/main"]);
      expect(refsOf(w.evil)).toEqual([]);
      expect(fs.existsSync(w.marker)).toBe(false);
    } finally { rm(w); }
  });

  it("gh runs in the broker's directory, not the session's", () => {
    const w = world();
    try {
      handleRequest({ cmd: "gh", args: ["repo", "view", `${OWNER}/${PREFIX}`], cwd: w.repo }, w.ctx, w.io);
      expect(w.calls.at(-1)).toEqual(["gh", "repo", "view", `${OWNER}/${PREFIX}`]);
    } finally { rm(w); }
  });
});

describe("submodule add", () => {
  it("is a clone of the URL made by the broker, copied to the path; the shim then lets the real git find it", () => {
    const w = world();
    try {
      // the 'remote' to clone: a bare repo with a commit
      const seed = path.join(w.base, "seed");
      fs.mkdirSync(seed);
      git(seed, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(seed, "README"), "hi\n");
      git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "x");
      git(seed, "push", "-q", w.good, "main");
      git(w.good, "symbolic-ref", "HEAD", "refs/heads/main");
      const dest = path.join(w.sandbox, "components", "crosspad-eval-demo-abc");
      const r = handleRequest({ cmd: "git", args: ["submodule", "add", URL, "components/crosspad-eval-demo-abc"], cwd: w.sandbox }, w.ctx, w.io);
      expect(r.status, r.stderr).toBe(0);
      expect(r.exec).toBe(true);
      expect(fs.readFileSync(path.join(dest, "README"), "utf8")).toBe("hi\n");
      expect(fs.statSync(path.join(dest, ".git")).isDirectory()).toBe(true);
      expect(w.calls.find((c) => c.includes("clone"))).toEqual(expect.arrayContaining(["credential.helper=!gh auth git-credential"]));
    } finally { rm(w); }
  });
  it("refuses a path that exists with content, or that leads outside through a link", () => {
    const w = world();
    try {
      const taken = path.join(w.sandbox, "components", "taken");
      fs.mkdirSync(taken);
      fs.writeFileSync(path.join(taken, "f"), "x");
      expect(handleRequest({ cmd: "git", args: ["submodule", "add", URL, "components/taken"], cwd: w.sandbox }, w.ctx, w.io).refused).toMatch(/not an empty directory/);
      const outside = path.join(w.base, "outside");
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(w.sandbox, "components", "esc"));
      expect(handleRequest({ cmd: "git", args: ["submodule", "add", URL, "components/esc/x"], cwd: w.sandbox }, w.ctx, w.io).refused).toBeTruthy();
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally { rm(w); }
  });
});

describe("refusals never echo what the session sent", () => {
  it("a malformed request is 'malformed request', not a parser message", () => {
    const w = world();
    try {
      const r = handleRequest(null as never, w.ctx, w.io);
      expect(r.stderr).toBe(`${REFUSAL}malformed request\n`);
      expect(handleRequest({ cmd: "gh", args: [1] as never, cwd: w.repo }, w.ctx, w.io).stderr).toBe(`${REFUSAL}malformed request\n`);
    } finally { rm(w); }
  });
  it("a refusal says why and never runs anything", () => {
    const w = world();
    try {
      const r = handleRequest({ cmd: "gh", args: ["auth", "token"], cwd: w.sandbox }, w.ctx, w.io);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("crosspad-eval-denied: refused: gh auth");
      expect(w.calls).toEqual([]);
    } finally { rm(w); }
  });
});

describe("the mailbox is not trusted", () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const serve = async (w: World, box: string) => {
    const seen: string[] = [];
    const spy = { exec: (c: string, a: string[], o: { cwd: string; env: Record<string, string> }) => { seen.push(`${c} ${a.join(" ")}`); return w.io.exec(c, a, o); } };
    const b = await startBroker({ dir: box, ctx: w.ctx, io: spy, pollMs: 10 });
    return { seen, close: () => b.close() };
  };
  const valid = JSON.stringify({ cmd: "gh", args: ["repo", "view", `${OWNER}/${PREFIX}`], cwd: "/x" });

  it("a symlink, a hard link and a directory in place of a request are refused; nothing outside is read, written or removed", async () => {
    const w = world();
    try {
      const box = path.join(w.base, "box");
      fs.mkdirSync(box);
      const outside = path.join(w.base, "outside.json");
      fs.writeFileSync(outside, JSON.stringify({ cmd: "gh", args: ["repo", "view", `${OWNER}/${PREFIX}`], cwd: w.sandbox }));
      fs.symlinkSync(outside, path.join(box, "req-sym.json"));
      fs.linkSync(outside, path.join(box, "req-hard.json"));
      fs.mkdirSync(path.join(box, "req-dir.json"));
      const s = await serve(w, box);
      await wait(120);
      await s.close();
      expect(s.seen).toEqual([]);                                  // no request was acted on
      expect(fs.readFileSync(outside, "utf8")).toContain("repo");  // the target is intact
      for (const id of ["sym", "hard", "dir"]) {
        const reply = JSON.parse(fs.readFileSync(path.join(box, `res-${id}.json`), "utf8"));
        expect(reply.stderr).toBe(`${REFUSAL}malformed request\n`);
      }
      expect(fs.existsSync(outside)).toBe(true);
    } finally { rm(w); }
  });

  it("a reply never goes through a name the session made first: a planted symlink is not written", async () => {
    const w = world();
    try {
      const box = path.join(w.base, "box");
      fs.mkdirSync(box);
      const target = path.join(w.base, "victim.txt");
      fs.writeFileSync(target, "precious");
      fs.symlinkSync(target, path.join(box, "res-a1.part"));
      fs.symlinkSync(target, path.join(box, "res-a1.json"));
      fs.writeFileSync(path.join(box, "req-a1.json"), valid.replace("/x", w.sandbox));
      const s = await serve(w, box);
      await wait(120);
      await s.close();
      expect(fs.readFileSync(target, "utf8")).toBe("precious");
      expect(fs.lstatSync(path.join(box, "res-a1.json")).isSymbolicLink()).toBe(true); // still the session's own link, not replaced by our data
    } finally { rm(w); }
  });

  it("an honest request gets its reply through a temporary name renamed into place", async () => {
    const w = world();
    try {
      const box = path.join(w.base, "box");
      fs.mkdirSync(box);
      fs.writeFileSync(path.join(box, "part-b2"), valid.replace("/x", w.sandbox));
      fs.renameSync(path.join(box, "part-b2"), path.join(box, "req-b2.json"));
      const s = await serve(w, box);
      await wait(120);
      await s.close();
      expect(JSON.parse(fs.readFileSync(path.join(box, "res-b2.json"), "utf8"))).toMatchObject({ status: 0, stdout: "gh ok\n" });
      expect(fs.existsSync(path.join(box, "req-b2.json"))).toBe(false);
      expect(fs.readdirSync(box).filter((f) => f.endsWith(".part"))).toEqual([]);
    } finally { rm(w); }
  });

  it("garbage and oversized files are 'malformed request' and no parser text comes back", async () => {
    const w = world();
    try {
      const box = path.join(w.base, "box");
      fs.mkdirSync(box);
      fs.writeFileSync(path.join(box, "req-g1.json"), "{not json");
      fs.writeFileSync(path.join(box, "req-g2.json"), "x".repeat((1 << 20) + 10));
      const s = await serve(w, box);
      await wait(120);
      await s.close();
      for (const id of ["g1", "g2"]) expect(JSON.parse(fs.readFileSync(path.join(box, `res-${id}.json`), "utf8")).stderr).toBe(`${REFUSAL}malformed request\n`);
    } finally { rm(w); }
  });
});

describe("the shims, for real", () => {
  it("a gh shim reaches the broker through the mailbox, gets the reply, and holds no token", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "broker-test-")));
    const box = path.join(dir, "box");
    const seen: string[][] = [];
    const rctx = { ...ctx, sandbox: dir, realpath: fs.realpathSync, workDir: dir, emptyConfig: path.join(dir, "empty") };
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
  it("the git shim runs the real git for everything but push and submodule add; after a brokered submodule add it runs the real git too", () => {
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
      expect(push.stderr).toMatch(/broker unreachable/); // brokered: went for the mailbox
      const add = spawnSync(process.execPath, [shim, "submodule", "add", "x", "y"], { cwd: dir, encoding: "utf8" });
      expect(add.stderr).toMatch(/broker unreachable/);
      const sub = spawnSync(process.execPath, [shim, "submodule", "status"], { cwd: dir, encoding: "utf8" });
      expect(sub.stderr).not.toMatch(/broker/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
