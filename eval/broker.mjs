// eval/broker.mjs — the GitHub credentials of a workflow session never enter its sandbox.
//
// Inside the OS sandbox `gh` and the network side of `git` are shims (shimSource) that send their argv to a
// broker the runner serves OUTSIDE the sandbox, through a mailbox directory in the sandbox's tmp. The broker runs
// the real command, with the operator's login, only when it matches the few things a workflow scenario needs
// for ITS repo (`crosspad-eval-<scenario>-<runid>*` of the owner):
//   gh repo view | create (private only)      gh release create|view|list      gh api repos/<repo>/... (GET)
//   git push <that repo's URL or its remote> <branch|tag>      git submodule add <that repo's URL> <path>
// Everything else is answered with a refusal the session sees (`crosspad-eval-denied: refused: ...`, which the
// grader reads as hook_refused, not as a model failure). The decision is pure (brokerDecision); the rest is
// plumbing with injected effects, tested with fakes and a real socket.
import fs from "node:fs";
import path from "node:path";
import { ghDecision, gitDecision, insideSandbox, isEvalUrl } from "./workflow.mjs";

export const REFUSAL = "crosspad-eval-denied: refused: ";

/** Repo-local git config that changes what a push or a clone runs, or where it goes. The broker refuses to act in such a repo. */
export const UNSAFE_CONFIG = /^(url\..*\.(pushinsteadof|insteadof)|credential\.|core\.(sshcommand|hookspath|fsmonitor|gitproxy|askpass|pager|editor|attributesfile|excludesfile)|http\.|https\.|remote\.[^.]+\.(pushurl|proxy|receivepack|uploadpack|vcs)|include\.|includeif\.|protocol\.|alias\.|filter\.|diff\..*\.(command|textconv)|gpg\.|ssh\.|sequence\.editor|submodule\.[^.]+\.(url|update)=?)/i;

/** The offending keys of `git config --local --list` output (`key=value` lines); remote.<n>.url and fetch refspecs are fine. */
export function unsafeLocalConfig(listing) {
  return String(listing ?? "").split("\n").map((l) => l.split("=")[0].trim()).filter((k) => k && UNSAFE_CONFIG.test(k) && !/^submodule\.[^.]+\.url$/i.test(k));
}

const slugsIn = (args) => args.flatMap((a) => a.match(/crosspad-eval-[A-Za-z0-9._-]*/g) ?? []);

/**
 * @param {{ cmd: string, args: string[], cwd: string }} req
 * @param {{ owner: string, repoPrefix: string, sandbox: string, realpath: (p: string) => string, remoteUrl: (dir: string, remote: string) => string | null }} ctx
 * @returns {{ allow: boolean, why?: string, dir?: string }} dir: where the real command runs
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
      const dirIdx = rest.indexOf("--source");
      const dir = dirIdx >= 0 ? path.resolve(req.cwd, rest[dirIdx + 1] ?? "") : req.cwd;
      const d = ghDecision(req.args, req.cwd, sctx);
      return d.allow ? { allow: true, dir } : no(d.why);
    }
    if ((group === "repo" && action === "view") || group === "api" || group === "release") {
      const d = ghDecision(req.args, req.cwd, sctx);
      return d.allow ? { allow: true, dir: req.cwd } : no(d.why);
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
      } else if (req.args[i] === "-c") {
        return no("git -c is not brokered");
      } else return no(`git ${req.args[i]} is not brokered`);
    }
    const sub = req.args[i];
    const rest = req.args.slice(i + 1);
    if (sub === "submodule" && rest[0] === "add") {
      const d = gitDecision(req.args, req.cwd, sctx);
      return d.allow ? { allow: true, dir } : no(d.why);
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
      if (refs.length === 0 || refs.some((r) => !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(r))) return no("git push: name a branch or a tag (plain names, no refspecs)");
      return { allow: true, dir };
    }
    return no(`git ${sub ?? ""} is not brokered (only push and submodule add reach the network through the broker)`);
  }
  return no(`${req.cmd} is not brokered`);
}

/** Environment for the real command: no system git config, no hooks, no fsmonitor, nothing to ask on a terminal. */
export const brokerEnv = (base, hardening) => ({ ...base, ...hardening, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" });

/**
 * One request: decide, check the repo's own config, run the real command.
 * @param {{ exec: (cmd: string, args: string[], opts: { cwd: string }) => { status: number, stdout: string, stderr: string } }} io
 */
export function handleRequest(req, ctx, io) {
  const d = brokerDecision(req, ctx);
  if (!d.allow) return { status: 1, stdout: "", stderr: `${REFUSAL}${d.why}\n`, refused: d.why };
  if (req.cmd === "git" || (req.cmd === "gh" && req.args[1] === "create")) {
    const cfg = io.exec("git", ["config", "--local", "--list"], { cwd: d.dir });
    const bad = unsafeLocalConfig(cfg.stdout);
    if (bad.length) { const why = `the repository's own git config sets ${bad.join(", ")}`; return { status: 1, stdout: "", stderr: `${REFUSAL}${why}\n`, refused: why }; }
  }
  // relative paths in the arguments (-C, --source) are the session's: run where it ran
  const r = io.exec(req.cmd, req.args, { cwd: req.cwd });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Serve a mailbox directory: the shim writes `req-<id>.json` (atomically, by rename), the broker answers with
 * `res-<id>.json`. A directory rather than a socket because Claude Code's Linux sandbox cannot allow a unix
 * socket by path (only all of them, which would reach the desktop keyring); it can allow a write inside the
 * sandbox, which is all this needs. Requests are handled one at a time, in the runner's process.
 */
export function startBroker({ dir, ctx, io, onRequest = () => {}, pollMs = 100 }) {
  fs.mkdirSync(dir, { recursive: true });
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    try {
      for (const f of fs.readdirSync(dir)) {
        const m = /^req-([A-Za-z0-9._-]+)\.json$/.exec(f);
        if (!m) continue;
        const file = path.join(dir, f);
        let req = null;
        let reply;
        try { req = JSON.parse(fs.readFileSync(file, "utf8")); reply = handleRequest(req, ctx, io); } catch (e) { reply = { status: 1, stdout: "", stderr: `${REFUSAL}${e.message}\n`, refused: e.message }; }
        try { fs.unlinkSync(file); } catch { /* gone */ }
        try { onRequest(req, reply); } catch { /* the observer's trouble */ }
        const out = path.join(dir, `res-${m[1]}.json`);
        fs.writeFileSync(`${out}.tmp`, JSON.stringify(reply));
        fs.renameSync(`${out}.tmp`, out);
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
const brokered = () => {
  if (cmd === "gh") return true;
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += args[i] === "-C" || args[i] === "-c" ? 2 : 1;
  return args[i] === "push" || (args[i] === "submodule" && args[i + 1] === "add");
};
if (!brokered()) {
  const r = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
  process.exit(r.status === null ? 1 : r.status);
}
const id = process.pid + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
const req = path.join(mailbox, "req-" + id + ".json");
const res = path.join(mailbox, "res-" + id + ".json");
try {
  fs.writeFileSync(req + ".tmp", JSON.stringify({ cmd, args, cwd: process.cwd() }));
  fs.renameSync(req + ".tmp", req);
} catch (e) { console.error("crosspad-eval broker unreachable: " + e.message); process.exit(1); }
const deadline = Date.now() + 6 * 60 * 1000;
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
while (Date.now() < deadline) {
  if (fs.existsSync(res)) {
    try {
      const r = JSON.parse(fs.readFileSync(res, "utf8"));
      try { fs.unlinkSync(res); } catch { /* gone */ }
      process.stdout.write(r.stdout || "");
      process.stderr.write(r.stderr || "");
      process.exit(typeof r.status === "number" ? r.status : 1);
    } catch { console.error("crosspad-eval broker: unreadable reply"); process.exit(1); }
  }
  wait(100);
}
try { fs.unlinkSync(req); } catch { /* taken */ }
console.error("crosspad-eval broker unreachable: no answer in 6 minutes");
process.exit(1);
`;
}
