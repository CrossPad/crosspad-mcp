// eval/broker.mjs — the GitHub credentials of a workflow session never enter its sandbox, and no git command
// that holds them ever runs in a directory the session controls.
//
// Inside the OS sandbox `gh` and the network side of `git` are shims (shimSource) that leave a request in a
// mailbox directory the runner serves OUTSIDE the sandbox. The broker acts only for the few things a workflow
// scenario needs, for ITS repo (`crosspad-eval-<scenario>-<runid>*` of the owner), and answers anything else
// with a refusal the session sees (`crosspad-eval-denied: refused: ...`, which the grader reads as hook_refused):
//   gh repo view | create (private only) · gh release create|view|list · gh api repos/<repo>/... (GET)
//   git push <that repo's URL or its remote> <branch|tag> · git submodule add <that repo's URL> <path>
//
// What the broker does about the session's own files (it assumes any of them is hostile: a repo config with a
// pushurl, hooks, worktree config, an fsmonitor; a symlink where a request should be):
//   * a push never runs in the session's repository: the broker makes its own bare clone of it in a directory
//     the sandbox cannot write (git config from system and global files disabled, hooks off, only the file and
//     https protocols), and pushes FROM THAT CLONE to the validated URL string, with explicit refspecs;
//   * `submodule add` is a clone of the validated URL made by the broker and copied to the path; the shim then runs the real
//     git, which finds the repository already there and needs no network;
//   * gh runs in a broker-owned directory, never in the session's;
//   * the mailbox is a broker-owned directory: a request is a regular file of our uid with one link, opened
//     with O_NOFOLLOW; a reply is written with O_EXCL to a temporary name and renamed into place.
import fs from "node:fs";
import path from "node:path";
import { ghDecision, gitDecision, insideSandbox, isEvalUrl } from "./workflow.mjs";

export const REFUSAL = "crosspad-eval-denied: refused: ";
const MAX_REQUEST = 1 << 20;

// Names of eval repos an argument refers to; a file path (the sandbox is called crosspad-eval-<run>) is not one.
const slugsIn = (args) => args.filter((a) => !/^\.{0,2}\//.test(a)).flatMap((a) => a.match(/crosspad-eval-[A-Za-z0-9._-]*/g) ?? []);
const SEMVER_TAG = /^v\d+\.\d+\.\d+$/;
const PLAIN_REF = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/**
 * @param {{ cmd: string, args: string[], cwd: string }} req
 * @param {{ owner: string, repoPrefix: string, sandbox: string, realpath: (p: string) => string, remoteUrl: (dir: string, remote: string) => string | null }} ctx
 * @returns {{ allow: boolean, why?: string, dir?: string, url?: string, refs?: string[], source?: string, dest?: string }}
 */
export function brokerDecision(req, ctx) {
  const no = (why) => ({ allow: false, why });
  if (!req || typeof req.cmd !== "string" || !Array.isArray(req.args) || req.args.some((a) => typeof a !== "string") || typeof req.cwd !== "string") return no("malformed request");
  const pc = { sandbox: ctx.sandbox, realpath: ctx.realpath };
  if (!insideSandbox(req.cwd, ctx.sandbox, pc)) return no("the working directory is outside the sandbox");
  const sctx = { ...ctx, cwd: req.cwd };
  // every eval repo the command names must be THIS run's
  const stray = slugsIn(req.args).find((n) => !n.startsWith(ctx.repoPrefix));
  if (stray) return no(`${stray} is not this run's repo (${ctx.repoPrefix}*)`);
  if (req.cmd === "gh") {
    const [group, action, ...rest] = req.args;
    if (group === "repo" && action === "create") {
      const d = ghDecision(req.args, req.cwd, sctx);
      if (!d.allow) return no(d.why);
      const si = rest.indexOf("--source");
      return { allow: true, kind: "gh-create", slug: req.args[2], source: si >= 0 ? path.resolve(req.cwd, rest[si + 1]) : null, push: rest.includes("--push") };
    }
    if ((group === "repo" && action === "view") || group === "api" || group === "release") {
      const d = ghDecision(req.args, req.cwd, sctx);
      return d.allow ? { allow: true, kind: "gh" } : no(d.why);
    }
    return no(`gh ${group ?? ""} ${action ?? ""} is not brokered`);
  }
  if (req.cmd === "git") {
    let i = 0;
    let dir = req.cwd;
    while (i < req.args.length && req.args[i].startsWith("-")) {
      if (req.args[i] === "-C") {
        const p = req.args[i + 1];
        if (p === undefined || !insideSandbox(p, req.cwd, pc)) return no("git -C: the path must be inside the sandbox");
        dir = path.resolve(req.cwd, p);
        i += 2;
      } else return no(`git ${req.args[i]} is not brokered`);
    }
    const sub = req.args[i];
    const rest = req.args.slice(i + 1);
    if (sub === "submodule" && rest[0] === "add") {
      const d = gitDecision(req.args, req.cwd, sctx);
      if (!d.allow) return no(d.why);
      const pos = [];
      for (let k = 1; k < rest.length; k++) { if (rest[k] === "-b" || rest[k] === "--name") { k++; continue; } if (!rest[k].startsWith("-")) pos.push(rest[k]); }
      if (pos.length !== 2) return no("git submodule add: <url> <path>");
      return { allow: true, kind: "submodule-add", url: pos[0], dest: path.resolve(dir, pos[1]) };
    }
    if (sub === "push") {
      const flags = rest.filter((a) => a.startsWith("-"));
      if (flags.some((f) => !["-u", "--set-upstream", "-q", "--quiet"].includes(f))) return no("git push: only -u and -q");
      const pos = rest.filter((a) => !a.startsWith("-"));
      const target = pos[0] ?? "origin";
      const url = isEvalUrl(target, ctx.owner) ? target : ctx.remoteUrl(dir, target);
      if (!isEvalUrl(url, ctx.owner)) return no(`git push: "${target}" is not this run's repo (${url ?? "no such remote"})`);
      if (!url.includes(`/${ctx.repoPrefix}`)) return no(`git push: ${url} is not this run's repo`);
      const refs = pos.slice(1);
      if (refs.length === 0 || refs.some((r) => !PLAIN_REF.test(r))) return no("git push: name a branch or a tag (plain names, no refspecs)");
      return { allow: true, kind: "push", dir, url, refs };
    }
    return no(`git ${sub ?? ""} is not brokered (only push and submodule add reach the network through the broker)`);
  }
  return no(`${req.cmd} is not brokered`);
}

const refspec = (r) => (SEMVER_TAG.test(r) ? `refs/tags/${r}:refs/tags/${r}` : `refs/heads/${r}:refs/heads/${r}`);

/** The config the broker's own git commands run with: nothing but these, plus the credential helper where a push or clone needs one. */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "-c", "protocol.allow=never"];
const CRED = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

/**
 * One request: decide, then act. `ctx.workDir` is a directory only the runner can write; `ctx.emptyConfig` an empty file.
 * `io.exec(cmd, args, { cwd, env })` runs a real command (the env is the broker's overlay on the process's own).
 */
export function handleRequest(req, ctx, io) {
  const refuse = (why) => ({ status: 1, stdout: "", stderr: `${REFUSAL}${why}\n`, refused: why });
  let d;
  try { d = brokerDecision(req, ctx); } catch { return refuse("malformed request"); }
  if (!d.allow) return refuse(d.why);
  const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: ctx.emptyConfig, GIT_CONFIG_COUNT: "0", GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" };
  const git = (args, cwd) => io.exec("git", args, { cwd, env });
  const tmp = fs.mkdtempSync(path.join(ctx.workDir, "job-"));
  const cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } };
  try {
    if (d.kind === "gh") return io.exec("gh", req.args, { cwd: ctx.workDir, env });
    if (d.kind === "gh-create") {
      // the repository is made without --source/--push (those run git in the session's directory); the push is ours
      const a = [];
      for (let i = 0; i < req.args.length; i++) {
        const w = req.args[i];
        if (w === "--source" || w === "--remote") { i++; continue; }
        if (w === "--push") continue;
        a.push(w);
      }
      const r = io.exec("gh", a, { cwd: ctx.workDir, env });
      if (r.status !== 0 || !d.source || !d.push) return r;
      const p = pushFrom(d.source, `https://github.com/${d.slug}.git`, null, { ctx, git, tmp });
      return p.status === 0 ? { status: 0, stdout: r.stdout + p.stdout, stderr: r.stderr + p.stderr } : { status: p.status, stdout: r.stdout, stderr: r.stderr + p.stderr };
    }
    if (d.kind === "push") return pushFrom(d.dir, d.url, d.refs, { ctx, git, tmp });
    if (d.kind === "submodule-add") return prefetch(d.url, d.dest, { ctx, git, tmp });
    return refuse("not brokered");
  } catch (e) {
    return refuse(e instanceof RefusedError ? e.message : "the broker could not do that");
  } finally {
    cleanup();
  }
}

class RefusedError extends Error {}

/** The session's repository, read as data: a real .git directory of its own inside the sandbox, not a gitfile or a symlink. */
function standaloneRepo(dir, ctx) {
  const g = path.join(dir, ".git");
  let st;
  try { st = fs.lstatSync(g); } catch { throw new RefusedError(`${dir} is not a git repository`); }
  if (!st.isDirectory()) throw new RefusedError(`${dir}/.git is not a plain directory (a gitfile or a link): the broker pushes only from a repository of its own`);
  if (!insideSandbox(g, ctx.sandbox, { sandbox: ctx.sandbox, realpath: ctx.realpath })) throw new RefusedError(`${dir} is outside the sandbox`);
}

function pushFrom(srcDir, url, refs, { ctx, git, tmp }) {
  standaloneRepo(srcDir, ctx);
  const clone = path.join(tmp, "r.git");
  const c = git([...SAFE, "-c", "protocol.file.allow=always", "clone", "--bare", "--no-hardlinks", "--", srcDir, clone], tmp);
  if (c.status !== 0) return { status: 1, stdout: "", stderr: `${REFUSAL}the broker could not copy the repository\n` };
  let list = refs;
  if (list === null) {
    const h = git(["-C", clone, "symbolic-ref", "--short", "HEAD"], tmp);
    const branch = h.stdout.trim();
    if (h.status !== 0 || !PLAIN_REF.test(branch)) return { status: 1, stdout: "", stderr: `${REFUSAL}the repository has no branch to push\n` };
    list = [branch];
  }
  // explicit refspecs to the validated URL string; protocol.https only; credentials from gh's helper, for this command only
  return git(["-C", clone, ...SAFE, "-c", "protocol.https.allow=always", ...CRED, "push", "--", url, ...list.map(refspec)], tmp);
}

function prefetch(url, dest, { ctx, git, tmp }) {
  if (!insideSandbox(dest, ctx.sandbox, { sandbox: ctx.sandbox, realpath: ctx.realpath })) throw new RefusedError("the path is outside the sandbox");
  if (fs.existsSync(dest) && !(fs.statSync(dest).isDirectory() && fs.readdirSync(dest).length === 0)) throw new RefusedError("the path exists and is not an empty directory");
  const c = path.join(tmp, "c");
  const r = git([...SAFE, "-c", "protocol.https.allow=always", ...CRED, "clone", "--", url, c], tmp);
  if (r.status !== 0) return r;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(c, dest, { recursive: true, verbatimSymlinks: true });
  // the real git runs next, in the session's repository, and finds the clone there: no network, no credentials
  return { status: 0, stdout: "", stderr: "", exec: true };
}

/**
 * Serve a mailbox directory: the shim writes `req-<id>.json` (by rename), the broker answers with `res-<id>.json`.
 * A directory rather than a socket because Claude Code's Linux sandbox cannot allow a unix socket by path (only
 * all of them, which would reach the desktop keyring). The directory is the broker's own (the sandbox may write
 * INTO it, not replace it); an entry is trusted for nothing: regular file, our uid, one link, no symlink.
 */
export function startBroker({ dir, ctx, io, onRequest = () => {}, pollMs = 100 }) {
  fs.mkdirSync(dir, { recursive: true });
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  let busy = false;
  const readRequest = (file) => {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || (uid !== null && st.uid !== uid) || st.size > MAX_REQUEST) throw new Error("not a plain request file");
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st2 = fs.fstatSync(fd);
      if (!st2.isFile() || st2.ino !== st.ino || st2.nlink !== 1) throw new Error("the request file changed");
      return fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  };
  const tick = () => {
    if (busy) return;
    busy = true;
    try {
      for (const f of fs.readdirSync(dir)) {
        const m = /^req-([A-Za-z0-9-]{1,64})\.json$/.exec(f);
        if (!m) continue;
        const file = path.join(dir, f);
        let req = null;
        let reply;
        try {
          req = JSON.parse(readRequest(file));
          reply = handleRequest(req, ctx, io);
        } catch {
          reply = { status: 1, stdout: "", stderr: `${REFUSAL}malformed request\n`, refused: "malformed request" };
        }
        try { fs.unlinkSync(file); } catch { try { fs.rmSync(file, { recursive: true, force: true }); } catch { /* leave it */ } }
        try { onRequest(req, reply); } catch { /* the observer's trouble */ }
        const out = path.join(dir, `res-${m[1]}.json`);
        const part = path.join(dir, `res-${m[1]}.part`);
        try {
          // O_EXCL: a name the session made first (a symlink included) is never written through
          fs.writeFileSync(part, JSON.stringify(reply), { flag: "wx", mode: 0o600 });
          fs.renameSync(part, out);
        } catch { /* the session planted something there: it gets no answer */ }
      }
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, pollMs);
  return Promise.resolve({ close: () => { clearInterval(timer); tick(); return Promise.resolve(); } });
}

/** The shim a session finds as `gh` and `git` on its PATH. `git` runs the real git for everything but push and submodule add. */
export function shimSource(cmd, mailbox, realGit) {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const cmd = ${JSON.stringify(cmd)};
const mailbox = ${JSON.stringify(mailbox)};
const args = process.argv.slice(2);
const realGit = ${JSON.stringify(realGit)};
const brokered = () => {
  if (cmd === "gh") return true;
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += args[i] === "-C" || args[i] === "-c" ? 2 : 1;
  return args[i] === "push" || (args[i] === "submodule" && args[i + 1] === "add");
};
const runReal = () => { const r = spawnSync(realGit, args, { stdio: "inherit" }); process.exit(r.status === null ? 1 : r.status); };
if (!brokered()) runReal();
const id = process.pid + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
const part = path.join(mailbox, "part-" + id);
const req = path.join(mailbox, "req-" + id + ".json");
const res = path.join(mailbox, "res-" + id + ".json");
try {
  fs.writeFileSync(part, JSON.stringify({ cmd, args, cwd: process.cwd() }), { flag: "wx" });
  fs.renameSync(part, req);
} catch (e) { console.error("crosspad-eval broker unreachable: " + e.message); process.exit(1); }
const deadline = Date.now() + 6 * 60 * 1000;
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
while (Date.now() < deadline) {
  if (fs.existsSync(res)) {
    let r;
    try { r = JSON.parse(fs.readFileSync(res, "utf8")); } catch { console.error("crosspad-eval broker: unreadable reply"); process.exit(1); }
    try { fs.unlinkSync(res); } catch { /* gone */ }
    process.stdout.write(r.stdout || "");
    process.stderr.write(r.stderr || "");
    if (r.exec === true && r.status === 0) runReal();
    process.exit(typeof r.status === "number" ? r.status : 1);
  }
  wait(100);
}
try { fs.unlinkSync(req); } catch { /* taken */ }
console.error("crosspad-eval broker unreachable: no answer in 6 minutes");
process.exit(1);
`;
}
