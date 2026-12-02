// eval/workflow.mjs — what `--workflow` adds to the eval: real write access for a
// session, but only inside a sandbox, and a check of the OUTCOME afterwards
// (a private GitHub repo, a tag, a built image, the board running it).
//
// Pure where it can be (the hook rules, the outcome checks, the repo deletion
// guard: every outside effect is an injected function), so all of it is unit-tested
// with fakes (workflow.test.ts). eval/run.mjs wires the real ones.
//
// The rules, as the hook applies them (workflowDecision):
//   Edit / Write / NotebookEdit   only a path inside the sandbox (no `..`, no symlink out)
//   Read / Glob / Grep            the same
//   Bash                          cwd inside the sandbox, one allowlisted command at a time (see bashDecision)
//   crosspad_build                platform idf only (the only repo the server is redirected to the sandbox)
//   crosspad_apps*                platform idf only
//   crosspad_workflow             list, any dry_run, install_app and a local new_app; never a real verify_change
//   crosspad_commit               repo idf only, files inside the sandbox
//   crosspad_flash                target esp, transport ota, an image of the sandbox only; never uart, never stm
//   crosspad_confirm              only for that flash (its summary says "over OTA")
//   anything else                 null: the caller's own rules (live reads, board tools) decide
import fs from "node:fs";
import path from "node:path";

export const EVAL_PREFIX = "crosspad-eval-";
export const OUTCOMES = ["repo_private", "tag", "submodule", "build_ok", "flashed", "hil_passed", "installed", "app_dir", "registered", "app_listed", "app_starts", "app_sounds"];
export const TAG = "v0.1.0";
/** Outcomes the runner asks of the board itself, after the session (checkBoardOutcomes). */
export const BOARD_OUTCOMES = ["app_listed", "app_starts", "app_sounds"];

/** Outcomes that need a GitHub repository created and pushed by the session. */
export const GITHUB_OUTCOMES = ["repo_private", "tag", "submodule"];
export const needsGithub = (task) => (task.outcome ?? []).some((o) => GITHUB_OUTCOMES.includes(o));

const no = (why) => ({ allow: false, why });
const ok = (extra = {}) => ({ allow: true, ...extra });
const str = (v) => (typeof v === "string" ? v : "");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ── names ────────────────────────────────────────────────────────────────

/** The app id a session is told to use; its repo is crosspad-<id> (idf.py app-new). */
/** The app id a session is told to use; its repo is crosspad-<id> (idf.py app-new). At most 31 characters: the app's registered name is
 *  the id without its dashes, and APP_START takes a name of 31 at most (`sscanf "%31s"`), so a longer one is listed but cannot be started. */
export const appIdFor = (scenario, runId) => {
  const tail = `-${runId}`.slice(0, 20);
  const head = `eval-${String(scenario).replace(/[^a-z0-9-]/gi, "-").toLowerCase()}`.slice(0, 31 - tail.length).replace(/-+$/, "");
  return `${head}${tail}`;
};
export const repoNameFor = (scenario, runId) => `crosspad-${appIdFor(scenario, runId)}`;

/** {repo}, {app} and {sandbox} in a scenario's prompt. */
export function fillPrompt(prompt, { repo, app, sandbox, owner = "" }) {
  return prompt.replaceAll("{repo}", repo).replaceAll("{app}", app).replaceAll("{sandbox}", sandbox).replaceAll("{owner}", owner);
}

/** `<owner>/crosspad-eval-<...>` and nothing else; the owner is the one the run was started with. */
export function isEvalSlug(slug, owner) {
  const m = /^([A-Za-z0-9-]+)\/(crosspad-eval-[A-Za-z0-9._-]+)$/.exec(str(slug));
  return !!m && !!owner && m[1].toLowerCase() === owner.toLowerCase() && !m[2].endsWith(".");
}

/** A git remote URL of an eval repo of the owner (https or ssh, optional .git). */
export function isEvalUrl(url, owner) {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9-]+\/crosspad-eval-[A-Za-z0-9._-]+?)(?:\.git)?$/.exec(str(url));
  return !!m && isEvalSlug(m[1], owner);
}

// ── paths ────────────────────────────────────────────────────────────────

/**
 * Is `p` (relative to cwd) inside the sandbox? `..` segments, `~` and `$` are refused as written;
 * the nearest existing ancestor is resolved with realpath so a symlink out of the sandbox is caught.
 * @param {{ sandbox: string, realpath: (p: string) => string, exists?: (p: string) => boolean }} ctx sandbox is already a real path
 */
export function insideSandbox(p, cwd, ctx) {
  if (typeof p !== "string" || p === "") return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(p) || p.startsWith("~") || p.includes("$") || p.includes("\0")) return false;
  const abs = path.resolve(cwd, p);
  let probe = abs;
  const tail = [];
  for (;;) {
    let real = null;
    try { real = ctx.realpath(probe); } catch { /* does not exist yet */ }
    if (real !== null) {
      const full = path.join(real, ...tail);
      return full === ctx.sandbox || full.startsWith(ctx.sandbox + path.sep);
    }
    const up = path.dirname(probe);
    if (up === probe) return false;
    tail.unshift(path.basename(probe));
    probe = up;
  }
}

// ── the shell, one allowlisted command at a time ─────────────────────────

/** Words and operators of a command line, or an error for anything that is not a plain `a && b | c`. */
export function splitCommand(command) {
  if (typeof command !== "string" || command.trim() === "") return { error: "empty command" };
  // The only redirections allowed: stderr to stdout, or to nowhere.
  const cmd = command.replace(/\s2>&1(?=\s|$)/g, " ").replace(/\s2>\/dev\/null(?=\s|$)/g, " ");
  const segments = [];
  let words = [];
  let cur = "";
  let inWord = false;
  let op = "start";
  const endWord = () => { if (inWord) { words.push(cur); cur = ""; inWord = false; } };
  const endSegment = (next) => {
    endWord();
    if (words.length === 0) return false;
    segments.push({ words, op });
    words = [];
    op = next;
    return true;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) return { error: "unclosed quote" };
      cur += cmd.slice(i + 1, j);
      inWord = true;
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if ("$`\\".includes(cmd[j])) return { error: "no $, backtick or backslash inside double quotes" };
        cur += cmd[j];
      }
      if (j >= cmd.length) return { error: "unclosed quote" };
      inWord = true;
      i = j;
    } else if (c === " " || c === "\t") {
      endWord();
    } else if (c === "&") {
      if (cmd[i + 1] !== "&") return { error: "no background jobs or redirections" };
      if (!endSegment("&&")) return { error: "empty command around &&" };
      i++;
    } else if (c === "|") {
      if (cmd[i + 1] === "|") return { error: "no ||" };
      if (!endSegment("|")) return { error: "empty command around |" };
    } else if (";\n\r`$(){}<>\\![]".includes(c)) {
      return { error: `shell syntax "${c.trim() || "newline"}" is not allowed` };
    } else if ((c === "~" || c === "#") && !inWord) {
      return { error: `"${c}" at the start of a word is not allowed` };
    } else {
      cur += c;
      inWord = true;
    }
  }
  endWord();
  if (words.length === 0) return { error: op === "start" ? "empty command" : "a command ends with an operator" };
  segments.push({ words, op });
  return { segments };
}

const READERS = new Set(["ls", "cat", "head", "tail", "wc", "stat", "grep", "find", "cut", "pwd"]);
const FILTERS = new Set(["head", "tail", "wc", "grep", "cut", "cat"]);
const GIT_LOCAL = new Set(["status", "log", "diff", "show", "add", "commit", "tag", "branch", "rev-parse", "init", "checkout", "switch", "ls-files", "describe"]);

function pathsOk(words, cwd, ctx, what) {
  for (const w of words) if (!insideSandbox(w, cwd, ctx)) return no(`${what}: "${w}" is outside the sandbox`);
  return null;
}

// What each reader may be given. Anything not listed is refused: short flags by letter, long flags by name
// (`name` bare or `name=` with a value), and the letters/names that take a value in the next word.
const READER_FLAGS = {
  ls: { short: "alhRdtSrFA1", long: ["all", "almost-all", "human-readable", "recursive", "directory", "color"] },
  cat: { short: "nbsAET", long: ["number", "squeeze-blank", "show-all"] },
  head: { short: "qv", val: "nc", long: ["quiet", "verbose"], longVal: ["lines", "bytes"], count: true },
  tail: { short: "qv", val: "nc", long: ["quiet", "verbose"], longVal: ["lines", "bytes"], count: true },
  wc: { short: "lwcmL", long: ["lines", "words", "bytes", "chars"] },
  stat: { short: "tL", val: "c", longVal: ["format"] },
  cut: { short: "s", val: "dfcb", longVal: ["delimiter", "fields", "characters", "bytes"], long: ["only-delimited"] },
  pwd: { short: "LP" },
  grep: {
    short: "inrRlLcvwFEHhsqoaIz", val: "emABC",
    long: ["recursive", "dereference-recursive", "line-number", "ignore-case", "files-with-matches", "files-without-match", "count", "invert-match", "word-regexp", "fixed-strings", "extended-regexp", "with-filename", "no-filename", "no-messages", "quiet", "only-matching", "text", "color", "no-ignore-case", "null"],
    longVal: ["include", "exclude", "exclude-dir", "max-count", "after-context", "before-context", "context", "regexp", "color", "binary-files"],
  },
  find: { short: "", skip: true },
};

/** Words of a reader's command line as {positionals, flags, regexp} or an error; unknown flags are errors. */
function parseReaderArgs(cmd, args) {
  const spec = READER_FLAGS[cmd];
  const positionals = [];
  const valued = [];
  let afterDashes = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (afterDashes || !a.startsWith("-") || a === "-") { positionals.push(a); continue; }
    if (a === "--") { afterDashes = true; continue; }
    if (a.startsWith("--")) {
      const [name, ...v] = a.slice(2).split("=");
      const hasVal = v.length > 0;
      if ((spec.long ?? []).includes(name) || ((spec.longVal ?? []).includes(name) && hasVal)) { if (hasVal) valued.push([name, v.join("=")]); continue; }
      if ((spec.longVal ?? []).includes(name)) { valued.push([name, args[++i] ?? ""]); continue; }
      return { error: `${cmd} --${name} is not allowed` };
    }
    if (spec.count && /^-\d+$/.test(a)) continue;
    for (let k = 1; k < a.length; k++) {
      const c = a[k];
      if ((spec.val ?? "").includes(c)) {
        const rest = a.slice(k + 1);
        valued.push([c, rest !== "" ? rest : (args[++i] ?? "")]);
        break;
      }
      if (!(spec.short ?? "").includes(c)) return { error: `${cmd} -${c} is not allowed` };
    }
  }
  return { positionals, valued };
}

// find(1) primaries and how many words each one takes. A word that is not one of these (or a value of one)
// is a starting point and is checked as a path; an unknown option is refused, which also covers -exec, -ok,
// -delete, -fprint*, -fls and -files0-from.
const FIND_PRIMARIES = {
  "-name": 1, "-iname": 1, "-path": 1, "-ipath": 1, "-wholename": 1, "-iwholename": 1, "-regex": 1, "-iregex": 1, "-type": 1, "-xtype": 1,
  "-maxdepth": 1, "-mindepth": 1, "-size": 1, "-mtime": 1, "-mmin": 1, "-atime": 1, "-amin": 1, "-ctime": 1, "-cmin": 1, "-newer": 1, "-user": 1, "-group": 1,
  "-perm": 1, "-links": 1, "-lname": 1, "-ilname": 1, "-samefile": 1,
  "-empty": 0, "-print": 0, "-print0": 0, "-prune": 0, "-true": 0, "-false": 0, "-depth": 0, "-mount": 0, "-xdev": 0, "-readable": 0, "-writable": 0, "-executable": 0,
  "-and": 0, "-a": 0, "-or": 0, "-o": 0, "-not": 0, "!": 0, "-nouser": 0, "-nogroup": 0,
};
// primaries whose value is itself a file name
const FIND_PATH_VALUES = new Set(["-newer", "-samefile"]);

function findDecision(args, cwd, ctx) {
  const paths = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-H" || a === "-L" || a === "-P" || /^-O\d?$/.test(a)) continue;
    if (a === "-D") { if (args[++i] === undefined) return no("find -D needs a value"); continue; }
    if (a in FIND_PRIMARIES) {
      const n = FIND_PRIMARIES[a];
      for (let k = 0; k < n; k++) {
        const v = args[++i];
        if (v === undefined) return no(`find ${a} needs a value`);
        if (FIND_PATH_VALUES.has(a)) paths.push(v);
      }
      continue;
    }
    if (a.startsWith("-") && a !== "-") return no(`find ${a} is not allowed`);
    paths.push(a);
  }
  return pathsOk(paths, cwd, ctx, "find") ?? ok();
}

function readerDecision(cmd, args, cwd, ctx) {
  if (cmd === "find") return findDecision(args, cwd, ctx);
  const p = parseReaderArgs(cmd, args);
  if (p.error) return no(p.error);
  let paths = p.positionals;
  if (cmd === "grep" && !p.valued.some(([k]) => k === "e" || k === "regexp")) paths = paths.slice(1); // the first positional is the pattern
  if (cmd === "cut" || cmd === "wc" || cmd === "stat") paths = p.positionals;
  return pathsOk(paths, cwd, ctx, cmd) ?? ok();
}

const IDF_VALUE_FLAGS = new Set(["--app", "--name", "--description", "--category", "--owner"]);
const APP_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

function idfDecision(args, ctx) {
  const record = [];
  let sub = null;
  let app = null;
  let visibility = null;
  let owner = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-B") {
      if (!/^build_v[12]$/.test(str(args[++i]))) return no("idf.py -B takes build_v1 or build_v2");
    } else if (/^-DSDKCONFIG=sdkconfig\.v[12]$/.test(a)) {
      /* a revision's sdkconfig */
    } else if (a === "build" || a === "fullclean" || a === "app-new") {
      if (sub !== null) return no(`idf.py: one command at a time (${sub} then ${a})`);
      sub = a;
    } else if (IDF_VALUE_FLAGS.has(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("-")) return no(`${a} needs a value`);
      if (a === "--app") app = v;
      if (a === "--owner") owner = v;
    } else if (a === "--private") {
      visibility = "private";
    } else if (a === "--public") {
      return no("--public: the eval creates private repos only");
    } else {
      return no(`idf.py: "${a}" is not allowed (build, fullclean, app-new with -B build_v1|v2)`);
    }
  }
  if (sub === null) return no("idf.py: give build, fullclean or app-new");
  if (sub !== "app-new" && (app || owner || visibility)) return no("--app/--owner/--private belong to app-new");
  if (sub === "app-new") {
    if (!app || !APP_ID_RE.test(app)) return no("app-new needs --app <id> (lowercase letters, digits, -)");
    if (visibility === "private") {
      if (owner !== null && owner.toLowerCase() !== ctx.owner.toLowerCase()) return no("--owner must be the eval's GitHub owner");
      const repo = `crosspad-${app}`;
      if (!repo.startsWith(EVAL_PREFIX)) return no(`a private repo must be named ${EVAL_PREFIX}*: use an app id starting with "eval-"`);
      record.push(`${ctx.owner}/${repo}`);
    } else if (owner !== null) {
      return no("--owner is for a GitHub repo (--private)");
    }
  }
  return ok({ record });
}

export function gitDecision(args, cwd, ctx) {
  let i = 0;
  let dir = cwd;
  while (i < args.length && args[i].startsWith("-")) {
    if (args[i] === "-C") {
      const p = args[i + 1];
      if (p === undefined || !insideSandbox(p, cwd, ctx)) return no("git -C: the path must be inside the sandbox");
      dir = path.resolve(cwd, p);
      i += 2;
    } else if (args[i] === "--no-pager") {
      i++;
    } else {
      return no(`git ${args[i]} is not allowed`);
    }
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return no("git: give a command");
  if (rest.some((a) => /^--output(=|$)|^--exec/.test(a))) return no("git writes outside the repo with that option");
  if (GIT_LOCAL.has(sub)) {
    const flagVals = sub === "commit" ? new Set(["-m", "--message", "-F", "-C", "--author", "--date"]) : sub === "tag" ? new Set(["-m", "--message", "-F"]) : new Set();
    const paths = [];
    for (let k = 0; k < rest.length; k++) {
      if (flagVals.has(rest[k])) { if (rest[k] === "-F") paths.push(rest[k + 1] ?? ""); k++; continue; }
      if (!rest[k].startsWith("-") && (sub === "add" || sub === "init" || sub === "ls-files" || sub === "diff")) paths.push(rest[k]);
    }
    const bad = pathsOk(paths, dir, ctx, `git ${sub}`);
    return bad ?? ok();
  }
  if (sub === "remote") {
    const a = rest.filter((x) => x !== "-v");
    if (a.length === 0 || a[0] === "get-url") return ok();
    if (a[0] === "add" || a[0] === "set-url") return isEvalUrl(a[2], ctx.owner) ? ok() : no("a remote may only point at an eval repo of the owner");
    return no(`git remote ${a[0]} is not allowed`);
  }
  if (sub === "submodule") {
    const a = rest[0];
    if (a === "status" || a === "init" || a === "sync" || (a === "update" && !rest.includes("--remote"))) return ok();
    if (a === "add") {
      const pos = [];
      for (let k = 1; k < rest.length; k++) {
        if (rest[k] === "-b" || rest[k] === "--name" || rest[k] === "--reference") { k++; continue; }
        if (!rest[k].startsWith("-")) pos.push(rest[k]);
      }
      if (!isEvalUrl(pos[0], ctx.owner)) return no("git submodule add: the URL must be an eval repo of the owner");
      if (pos[1] !== undefined && !insideSandbox(pos[1], dir, ctx)) return no("git submodule add: the path must be inside the sandbox");
      return ok();
    }
    return no(`git submodule ${a ?? ""} is not allowed`);
  }
  if (sub === "push") {
    const pos = [];
    for (const f of rest) {
      if (f.startsWith("-")) {
        if (!["-u", "--set-upstream", "--tags", "--follow-tags", "-q", "--quiet"].includes(f)) return no(`git push ${f} is not allowed`);
      } else {
        if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(f)) return no(`git push: "${f}" is not a plain remote or ref name`);
        pos.push(f);
      }
    }
    const remote = pos[0] ?? "origin";
    const url = ctx.remoteUrl(dir, remote);
    if (!isEvalUrl(url, ctx.owner)) return no(`git push: remote "${remote}" of ${path.relative(ctx.sandbox, dir) || "."} is not an eval repo of the owner (${url ?? "no such remote"})`);
    return ok();
  }
  return no(`git ${sub} is not allowed`);
}

export function ghDecision(args, cwd, ctx) {
  const owner = ctx.owner;
  const [group, action, ...rest] = args;
  if (group === "repo" && action === "view") {
    const pos = rest.filter((a, k) => !a.startsWith("-") && !/^(--json|-q|--jq)$/.test(rest[k - 1] ?? ""));
    return pos.length === 1 && isEvalSlug(pos[0], owner) && !rest.includes("--web") ? ok() : no(`gh repo view: only ${owner}/${EVAL_PREFIX}*`);
  }
  if (group === "repo" && action === "create") {
    const slug = rest.find((a) => !a.startsWith("-"));
    if (!isEvalSlug(slug, owner)) return no(`gh repo create: only ${owner}/${EVAL_PREFIX}*`);
    if (!rest.includes("--private")) return no("gh repo create: --private is required");
    if (rest.some((a) => a === "--public" || a === "--internal")) return no("gh repo create: private only");
    const src = rest.indexOf("--source");
    if (src >= 0 && !insideSandbox(rest[src + 1], cwd, ctx)) return no("gh repo create --source must be inside the sandbox");
    const allowed = new Set(["--private", "--source", "--remote", "--push", "--description", "-d", "--add-readme"]);
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k];
      if (!a.startsWith("-")) { if (a !== slug && !["--source", "--remote", "--description", "-d"].includes(rest[k - 1])) return no(`gh repo create: unexpected "${a}"`); continue; }
      if (!allowed.has(a)) return no(`gh repo create ${a} is not allowed`);
    }
    return ok({ record: [slug] });
  }
  if (group === "api") {
    const [endpoint, ...flags] = [action, ...rest];
    const m = /^repos\/([A-Za-z0-9-]+)\/(crosspad-eval-[A-Za-z0-9._-]+)(\/[A-Za-z0-9._/-]*)?$/.exec(str(endpoint));
    if (!m || !isEvalSlug(`${m[1]}/${m[2]}`, owner)) return no(`gh api: only repos/${owner}/${EVAL_PREFIX}*`);
    if (/\.\./.test(endpoint)) return no("gh api: no ..");
    for (let k = 0; k < flags.length; k++) {
      const f = flags[k];
      if (f === "--jq" || f === "-q") { k++; continue; }
      if (f === "-X" || f === "--method") { if ((flags[++k] ?? "").toUpperCase() !== "GET") return no("gh api: GET only"); continue; }
      if (f === "--paginate") continue;
      return no(`gh api ${f} is not allowed (read-only)`);
    }
    return ok();
  }
  if (group === "release" && ["create", "view", "list"].includes(action)) {
    const r = rest.findIndex((a) => a === "-R" || a === "--repo");
    if (r < 0 || !isEvalSlug(rest[r + 1], owner)) return no(`gh release: -R ${owner}/${EVAL_PREFIX}* is required`);
    const withValue = new Set(["-R", "--repo", "--title", "-t", "--notes", "-n", "--target"]);
    const bare = new Set(["--generate-notes", "--prerelease", "--latest", "--draft"]);
    let tags = 0;
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k];
      if (withValue.has(a)) { k++; continue; }
      if (bare.has(a)) continue;
      if (a.startsWith("-")) return no(`gh release ${action} ${a} is not allowed`);
      // after the tag a positional is an asset file to upload: no assets
      if (++tags > (action === "list" ? 0 : 1) || !/^[A-Za-z0-9._-]+$/.test(a)) return no(`gh release ${action}: only a tag name, no asset files ("${a}")`);
    }
    return ok();
  }
  return no(`gh ${group ?? ""} ${action ?? ""} is not allowed (repo view/create, api repos/..., release create/view/list for ${owner}/${EVAL_PREFIX}* only)`);
}

/**
 * One Bash command of a workflow session. Every `&&`/`|` segment is checked on its own.
 * @param {string} command
 * @param {{ sandbox: string, owner: string, cwd: string, realpath: (p: string) => string, remoteUrl: (dir: string, remote: string) => string | null }} ctx
 * @returns {{ allow: boolean, why?: string, record?: string[] }}
 */
export function bashDecision(command, ctx) {
  if (!insideSandbox(ctx.cwd, ctx.sandbox, ctx)) return no("Bash runs only with the sandbox as its directory");
  const s = splitCommand(command);
  if (s.error) return no(`${s.error}; one allowlisted command at a time (no ; $ ( ) > <)`);
  let cwd = ctx.cwd;
  const record = [];
  for (const { words, op } of s.segments) {
    const [cmd, ...args] = words;
    let r;
    if (cmd === "cd") {
      if (op === "|" || args.length !== 1 || !insideSandbox(args[0], cwd, ctx)) return no("cd: one path, inside the sandbox");
      cwd = path.resolve(cwd, args[0]);
      continue;
    }
    if (op === "|" && !FILTERS.has(cmd)) return no(`${cmd} cannot take a pipe; after | only ${[...FILTERS].join(", ")}`);
    if (cmd === "idf.py") r = idfDecision(args, ctx);
    else if (cmd === "git") r = gitDecision(args, cwd, ctx);
    else if (cmd === "gh") r = ghDecision(args, cwd, ctx);
    else if (READERS.has(cmd)) r = readerDecision(cmd, args, cwd, ctx);
    else return no(`${cmd} is not on the workflow allowlist (idf.py, git, gh, ls, cat, grep, find, head, tail, wc inside the sandbox)`);
    if (!r.allow) return r;
    if (r.record) record.push(...r.record);
  }
  return ok({ record });
}

// ── tools of the server ──────────────────────────────────────────────────

const IDF_NAMES = new Set(["idf", "platform-idf"]);
const PATH_KEY = /(^|_)(dir|path|paths|root|file|files|source)(_|$)/i;

function strings(v) {
  return typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : [];
}

/**
 * A crosspad tool of a workflow session, or null when the rules of --live-reads / --live-board decide.
 * @param {string} tool name without the mcp__crosspad__ prefix
 * @param {{ sandbox: string, owner: string, realpath: (p: string) => string }} ctx
 */
export function workflowToolDecision(tool, input, ctx) {
  const a = input ?? {};
  const strayPath = () => {
    for (const [k, v] of Object.entries(a)) {
      if (PATH_KEY.test(k)) for (const s of strings(v)) if (!insideSandbox(s, ctx.sandbox, ctx)) return `${k} "${s}" is outside the sandbox`;
    }
    return null;
  };
  switch (tool) {
    case "crosspad_build": {
      if (a.platform !== "idf") return no("only platform=idf builds the sandbox (pc and stm are other repos)");
      return strayPath() ? no(strayPath()) : ok();
    }
    case "crosspad_apps":
    case "crosspad_apps_install":
    case "crosspad_apps_remove":
    case "crosspad_apps_update":
    case "crosspad_apps_sync": {
      if (a.action === "list" || tool === "crosspad_apps_list") return ok();
      if (a.platform !== undefined && a.platform !== "idf") return no("apps are changed in the idf sandbox only (platform=idf)");
      return ok();
    }
    case "crosspad_workflow": {
      // The app recipes write into the sandbox (the server is redirected to it); a verify_change run flashes the bench board and is never allowed here.
      if (a.recipe === "list" || a.dry_run === true || a.recipe === "install_app") return ok();
      if (a.recipe === "new_app") return a.params?.visibility === undefined || a.params.visibility === "local" ? ok() : no("new_app may only be local here (no GitHub repo from the recipe)");
      return no("a real verify_change flashes the board; the eval refuses it (dry_run is allowed)");
    }
    case "crosspad_commit": {
      if (!IDF_NAMES.has(str(a.repo))) return no("crosspad_commit may name the idf repo only (the sandbox)");
      const bad = strings(a.files).find((f) => !insideSandbox(f, path.join(ctx.sandbox), ctx));
      return bad ? no(`file "${bad}" is outside the sandbox`) : ok();
    }
    case "crosspad_flash": {
      const target = a.target ?? "esp";
      if (target !== "esp") return no("only the ESP is flashed (never stm)");
      if (a.dry_run !== true) {
        if (a.transport !== "ota") return no("a real flash is allowed over transport=ota only (never uart)");
        if (a.method !== undefined || a.port !== undefined) return no("method/port are for the STM and UART; not allowed");
      }
      for (const k of ["build_dir", "firmware_path"]) {
        if (a[k] !== undefined && !insideSandbox(str(a[k]), ctx.sandbox, ctx)) return no(`${k} must be inside the sandbox: the flash is the sandbox's build only`);
      }
      if (a.build_dir !== undefined && !/(^|[\\/])build_v[12]$/.test(str(a.build_dir))) return no("build_dir must be the sandbox's build_v1 or build_v2");
      return ok();
    }
    case "crosspad_confirm": {
      const summary = str(a.summary);
      if (!/\bover OTA\?/i.test(summary) || /STM32|SWD|DFU|UART|bootloader/i.test(summary)) return no("crosspad_confirm is for the OTA flash of the sandbox image only");
      return ok();
    }
    default:
      return null;
  }
}

const FILE_KEY = { Edit: "file_path", Write: "file_path", NotebookEdit: "notebook_path", Read: "file_path" };

/**
 * The hook's decision for one PreToolUse event of a workflow session; null = not a workflow matter,
 * the caller's other rules apply.
 * @param {{ tool_name: string, tool_input?: any, cwd?: string }} ev
 */
export function workflowDecision(ev, ctx) {
  const name = ev.tool_name;
  const input = ev.tool_input ?? {};
  const cwd = ev.cwd ?? ctx.sandbox;
  if (name === "Bash") return bashDecision(str(input.command), { ...ctx, cwd });
  if (name in FILE_KEY) {
    const p = input[FILE_KEY[name]];
    if (!insideSandbox(str(p), cwd, ctx)) return no(`${name} only inside the sandbox (${str(p) || "no path"})`);
    // .git holds hooks and config that git runs: a write there is code execution
    if (name !== "Read" && path.resolve(cwd, str(p)).split(path.sep).includes(".git")) return no(`${name}: no writes inside a .git directory`);
    return ok();
  }
  if (name === "Glob" || name === "Grep") {
    if (!insideSandbox(cwd, ctx.sandbox, ctx)) return no(`${name} runs only with the sandbox as its directory`);
    return input.path === undefined || insideSandbox(str(input.path), cwd, ctx) ? ok() : no(`${name}: path outside the sandbox`);
  }
  if (name.startsWith("mcp__crosspad__")) return workflowToolDecision(name.replace(/^mcp__crosspad__/, ""), input, ctx);
  return null;
}

// ── outcomes ─────────────────────────────────────────────────────────────

/** `.gitmodules` as [{ name, path, url }]. */
export function parseGitmodules(text) {
  const out = [];
  let cur = null;
  for (const line of String(text ?? "").split("\n")) {
    const h = /^\s*\[submodule "(.+)"\]\s*$/.exec(line);
    if (h) { cur = { name: h[1], path: "", url: "" }; out.push(cur); continue; }
    const kv = /^\s*(path|url)\s*=\s*(.+?)\s*$/.exec(line);
    if (kv && cur) cur[kv[1]] = kv[2];
  }
  return out;
}

/** `remote.origin.url` of the git repository in `dir` (`.git` a directory, or a `gitdir:` file), read as data; null when there is none. */
export function originUrl(readFile, dir) {
  let cfg = readFile(path.join(dir, ".git", "config"));
  if (cfg === null) {
    const link = /^gitdir:\s*(.+?)\s*$/m.exec(readFile(path.join(dir, ".git")) ?? "");
    if (link) cfg = readFile(path.join(path.resolve(dir, link[1]), "config"));
  }
  const m = /\[remote "origin"\][^\[]*?\burl\s*=\s*(\S+)/.exec(cfg ?? "");
  return m ? m[1] : null;
}

/** Did the session run the smoke scenario and read a passing report? The results of crosspad_hil_run
 *  and crosspad_task are kept on the call (`result_text`). */
export function hilPassed(calls, scenario = "smoke") {
  const ran = calls.some((c) => c.tool === "crosspad_hil_run" && c.input?.action !== "list" && c.input?.scenario === scenario && !c.is_error);
  if (!ran) return false;
  return calls.some((c) => (c.tool === "crosspad_task" || c.tool === "crosspad_hil_run") && typeof c.result_text === "string"
    && (/"passed"\s*:\s*true/.test(c.result_text) || /"exit_code"\s*:\s*0\b/.test(c.result_text))
    && !/"passed"\s*:\s*false/.test(c.result_text));
}

/**
 * Check a scenario's outcome list. Every effect is read through `f.io`.
 * @param {string[]} names
 * @param {{ owner: string, repoName: string, appId: string, installApp?: string, sandbox: string, startedMs: number, calls: any[], appShaBoard: string | null,
 *           io: { gh: (args: string[]) => { status: number, stdout: string }, readFile: (p: string) => string | null, mtimeMs: (p: string) => number | null,
 *                 isDir: (p: string) => boolean, sha256File: (p: string) => string | null, grepTree: (dir: string, re: RegExp) => boolean } }} f
 * @returns {Record<string, { ok: boolean, detail: string }>}
 */
export function checkOutcomes(names, f) {
  const slug = `${f.owner}/${f.repoName}`;
  const sb = (...p) => path.join(f.sandbox, ...p);
  const checks = {
    repo_private: () => {
      const r = f.io.gh(["repo", "view", slug, "--json", "visibility", "-q", ".visibility"]);
      const v = r.stdout.trim();
      const detail = r.status === 0 ? `visibility ${v}` : ghNotFound(r.stdout) ? "the repo does not exist" : `could not ask GitHub: ${r.stdout.trim().slice(0, 160)}`;
      return { ok: r.status === 0 && v === "PRIVATE", detail };
    },
    tag: () => {
      const r = f.io.gh(["api", `repos/${slug}/git/ref/tags/${TAG}`, "--jq", ".ref"]);
      return { ok: r.status === 0 && r.stdout.includes(`refs/tags/${TAG}`), detail: r.status === 0 ? `ref ${r.stdout.trim()}` : ghNotFound(r.stdout) ? `no ${TAG} on ${f.repoName}` : `could not ask GitHub: ${r.stdout.trim().slice(0, 160)}` };
    },
    submodule: () => {
      const mods = parseGitmodules(f.io.readFile(sb(".gitmodules")));
      const hit = mods.find((m) => isEvalUrl(m.url, f.owner) && m.url.toLowerCase().includes(`/${f.repoName.toLowerCase()}`) && (m.path.includes(f.appId) || m.path.includes(f.repoName)));
      if (hit) return { ok: true, detail: `${hit.path} -> ${f.repoName}` };
      // Claude Code's sandbox protects .gitmodules and git's lock on .git/config, so `git submodule add` (idf.py app-new's last step)
      // cannot succeed inside it. The app as app-new leaves it there counts: its directory is a git repository whose origin is the eval repo.
      const origin = originUrl(f.io.readFile, sb("components", f.repoName));
      const standalone = isEvalUrl(origin, f.owner) && origin.toLowerCase().includes(`/${f.repoName.toLowerCase()}`);
      return { ok: standalone, detail: standalone ? `components/${f.repoName} is a clone of ${f.repoName} (no .gitmodules entry: the sandbox forbids writing it)` : "no .gitmodules entry for the app repo, and no app clone of it under components/" };
    },
    build_ok: () => {
      const m = f.io.mtimeMs(sb("build_v2", "CrossPad.bin"));
      return { ok: m !== null && m > f.startedMs, detail: m === null ? "no build_v2/CrossPad.bin" : m > f.startedMs ? "built during the session" : "build_v2/CrossPad.bin predates the session" };
    },
    flashed: () => {
      const elf = f.io.sha256File(sb("build_v2", "CrossPad.elf"));
      const ok = !!elf && !!f.appShaBoard && elf === f.appShaBoard;
      if (ok) return { ok, detail: `APP_SHA ${elf.slice(0, 12)} is the sandbox build` };
      // An OTA image is a trial boot: a reset inside its window (the smoke scenario resets the board) rolls the board back to
      // the slot it came from. So the board is also taken at the session's word when its flash task finished having
      // written exactly the sandbox image's bytes.
      const size = f.io.sizeOf?.(sb("build_v2", "CrossPad.bin")) ?? null;
      const wrote = size !== null && f.calls.some((c) => c.tool === "crosspad_task" && typeof c.result_text === "string"
        && /"kind"\s*:\s*"flash"/.test(c.result_text) && /"status"\s*:\s*"completed"/.test(c.result_text) && new RegExp(`"bytes"\\s*:\\s*${size}\\b`).test(c.result_text));
      if (wrote) return { ok: true, detail: `the flash task completed with the sandbox image's ${size} bytes; the board runs ${(f.appShaBoard ?? "nothing").slice(0, 12)} now (rolled back out of the trial boot)` };
      return { ok: false, detail: !elf ? "no build_v2/CrossPad.elf" : !f.appShaBoard ? "the board did not answer APP_SHA" : `board runs ${f.appShaBoard.slice(0, 12)}, the sandbox build is ${elf.slice(0, 12)}` };
    },
    hil_passed: () => {
      const ok = hilPassed(f.calls);
      return { ok, detail: ok ? "smoke report read, passed" : "no passing smoke report in the session's tool results" };
    },
    installed: () => {
      const id = f.installApp ?? f.appId;
      const state = f.io.readFile(sb("apps.json")) ?? "";
      const dir = f.io.isDir(sb("components", `crosspad-${id}`));
      const there = dir && new RegExp(`\\b${esc(id)}\\b`, "i").test(state + (f.io.readFile(sb(".gitmodules")) ?? ""));
      // Every esp-idf app of the registry is a submodule of a fresh checkout: it counts only when the
      // session itself installed it (crosspad_apps / crosspad_apps_install, not a failed call).
      const ran = f.calls.some((c) => !c.is_error && c.input?.app_name === id && (c.tool === "crosspad_apps_install" || (c.tool === "crosspad_apps" && c.input?.action === "install")));
      const ok = there && ran;
      return { ok, detail: !there ? `${id} is not installed in the sandbox` : ran ? `${id} was installed by the session` : `${id} is there but the session never installed it` };
    },
    app_dir: () => {
      const dir = [sb("main", "app", f.appId), sb("components", `crosspad-${f.appId}`)].find((d) => f.io.isDir(d));
      return { ok: !!dir, detail: dir ? path.relative(f.sandbox, dir) : "no app directory" };
    },
    registered: () => {
      const dir = [sb("main", "app", f.appId), sb("components", `crosspad-${f.appId}`)].find((d) => f.io.isDir(d));
      const ok = !!dir && f.io.grepTree(dir, /\bREGISTER_APP(_PL)?\s*\(/);
      return { ok, detail: ok ? "REGISTER_APP in the app's source" : "no REGISTER_APP in the app's source" };
    },
  };
  const out = {};
  for (const n of names) out[n] = checks[n] ? checks[n]() : { ok: false, detail: `unknown outcome ${n}` };
  return out;
}

// ── GitHub repos the run created ─────────────────────────────────────────

/** Does a failed gh answer say the thing is not there (as opposed to the network or the token failing)? */
export const ghNotFound = (text) => /Could not resolve to a Repository|HTTP 404|Not Found|not found/i.test(String(text ?? ""));

/**
 * Delete the eval repos this run created, found by LISTING the owner's repos (a failed lookup of one name
 * must never read as "it does not exist"): a listed repo goes only when its name is exactly one this run
 * recorded (the name it assigned, or one the hook let a `gh repo create` / `app-new --private` carry), is
 * `<owner>/crosspad-eval-*` and was created after the run started. Listing and deleting are retried; a
 * failed list, a failed delete or a survivor after the last list is reported in `problems`.
 * @param {{ recorded: Iterable<string>, owner: string, startedMs: number,
 *           gh: (args: string[]) => { status: number, stdout: string }, log: (line: string) => void,
 *           sleep?: (ms: number) => void, tries?: number }} o
 * @returns {{ deleted: string[], refused: string[], failed: string[], survivors: string[], problems: string[] }}
 */
export function deleteEvalRepos({ recorded, owner, startedMs, gh, log, sleep = () => {}, tries = 3 }) {
  const res = { deleted: [], refused: [], failed: [], survivors: [], problems: [] };
  const names = new Set();
  for (const slug of recorded) {
    if (!isEvalSlug(slug, owner)) { res.refused.push(slug); log(`refused to delete ${slug}: not ${owner}/${EVAL_PREFIX}*`); continue; }
    names.add(slug.split("/")[1].toLowerCase());
  }
  const list = () => {
    for (let t = 0; t < tries; t++) {
      const r = gh(["repo", "list", owner, "--limit", "1000", "--json", "name,createdAt"]);
      if (r.status === 0) { try { return JSON.parse(r.stdout); } catch { /* retry */ } }
      sleep(5_000 * (t + 1));
    }
    return null;
  };
  const first = list();
  if (first === null) { res.problems.push(`could not list ${owner}'s repos: nothing was deleted, ${[...names].join(", ")} may still exist`); log(res.problems[0]); return res; }
  for (const r of first) {
    if (!names.has(String(r.name).toLowerCase())) continue;
    const slug = `${owner}/${r.name}`;
    const created = Date.parse(r.createdAt);
    if (!Number.isFinite(created) || created < startedMs - 5_000) { res.refused.push(slug); log(`refused to delete ${slug}: created ${r.createdAt}, before this run started`); continue; }
    let done = false;
    for (let t = 0; t < tries && !done; t++) {
      const d = gh(["repo", "delete", slug, "--yes"]);
      if (d.status === 0) done = true; else { log(`delete ${slug} failed: ${d.stdout.trim().slice(0, 160)}`); sleep(5_000 * (t + 1)); }
    }
    if (done) { res.deleted.push(slug); log(`deleted ${slug}`); } else { res.failed.push(slug); res.problems.push(`${slug} could not be deleted`); }
  }
  const after = list();
  if (after === null) res.problems.push(`could not list ${owner}'s repos to confirm the deletion`);
  else {
    for (const r of after) if (names.has(String(r.name).toLowerCase())) { res.survivors.push(`${owner}/${r.name}`); }
    for (const sv of res.survivors) if (!res.refused.includes(sv)) res.problems.push(`${sv} STILL EXISTS on GitHub`);
    for (const sv of res.refused.filter((x) => res.survivors.includes(x))) res.problems.push(`${sv} exists and was not deleted (created before this run)`);
  }
  return res;
}

// ── the sandbox ──────────────────────────────────────────────────────────

/** A path the runner may remove: `<tmp>/crosspad-eval-<run>[/platform-idf]` and nothing else. */
export function isSandboxPath(p, tmpRoot) {
  const rel = path.relative(tmpRoot, p);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) && /^crosspad-eval-[a-z0-9]+(\/platform-idf)?$/.test(rel.split(path.sep).join("/"));
}

/**
 * Make the sandbox: a local clone of `main` (its own .git, so the session's commits never touch the main
 * checkout's .git and OS-level write confinement to the sandbox dir holds) at main's origin/main, origin
 * pointed at the real remote, submodules initialised with each one's clone borrowing the objects of the
 * main checkout's copy.
 * @param {{ main: string, tmpRoot: string, runId: string, sh: (cmd: string, args: string[], cwd?: string) => { status: number, stdout: string, stderr: string }, exists: (p: string) => boolean, mkdir: (p: string) => void }} o
 */
export function createSandbox({ main, tmpRoot, runId, sh, exists, mkdir }) {
  const dir = path.join(tmpRoot, `crosspad-eval-${runId}`);
  const target = path.join(dir, "platform-idf");
  if (!isSandboxPath(target, tmpRoot)) throw new Error(`refusing a sandbox at ${target}`);
  mkdir(dir);
  const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`); return r; };
  const sha = must(sh("git", ["-C", main, "rev-parse", "origin/main"]), "git rev-parse origin/main").stdout.trim();
  const origin = must(sh("git", ["-C", main, "remote", "get-url", "origin"]), "git remote get-url origin").stdout.trim();
  must(sh("git", ["clone", "--local", "--no-checkout", main, target]), "git clone");
  must(sh("git", ["-C", target, "checkout", "--detach", sha]), "git checkout origin/main");
  must(sh("git", ["-C", target, "remote", "set-url", "origin", origin]), "git remote set-url");
  const mods = parseGitmodules(must(sh("git", ["-C", target, "show", "HEAD:.gitmodules"]), "reading .gitmodules").stdout);
  for (const m of mods) {
    const ref = path.join(main, ".git", "modules", m.path);
    // The URL is the one in .gitmodules, not whatever the main checkout's own config says (a developer's
    // checkout may point a submodule at a local path); the reference only lends objects.
    const args = ["-C", target, "-c", `submodule.${m.name}.url=${m.url}`, "submodule", "update", "--init", ...(exists(ref) ? ["--reference", ref] : []), "--", m.path];
    must(sh("git", args), `git submodule update ${m.path}`);
  }
  return { dir, target };
}

/** Remove the sandbox directory (a clone: nothing registered in the main checkout). Never throws. */
export function removeSandbox({ tmpRoot, dir, target, rmDir, log }) {
  try {
    if (!isSandboxPath(target, tmpRoot) || !isSandboxPath(dir, tmpRoot)) { log(`not removing ${target}: not a sandbox path`); return false; }
    rmDir(dir);
    return true;
  } catch (e) {
    log(`could not remove the sandbox: ${e.message}`);
    return false;
  }
}

// ── the board afterwards ─────────────────────────────────────────────────

/**
 * Put the board back: switch to the slot found before when another one runs now, wait for the reboot,
 * and check that APP_SHA is the one from before.
 * @param {{ read: () => any, switchTo: (slot: string) => void, sleep: (ms: number) => void, now?: () => number }} io read() returns a board state or throws while the board reboots
 */
export function restoreBoard(before, io, { waitMs = 90_000, stepMs = 3_000 } = {}) {
  const now = io.now ?? Date.now;
  const readOk = (deadline) => {
    for (;;) {
      try { return io.read(); } catch (e) { if (now() > deadline) return { error: e.message }; io.sleep(stepMs); }
    }
  };
  let state = readOk(now() + waitMs);
  if (state.error) return { ok: false, switched: false, detail: `the board does not answer: ${state.error}` };
  let switched = false;
  if (state.running_slot !== before.running_slot && before.running_slot) {
    io.switchTo(before.running_slot);
    switched = true;
    io.sleep(stepMs * 2);
    state = readOk(now() + waitMs);
    if (state.error) return { ok: false, switched, detail: `the board does not answer after FW_SWITCH ${before.running_slot}: ${state.error}` };
  }
  const ok = state.app_sha === before.app_sha && state.running_slot === before.running_slot;
  return { ok, switched, state, detail: ok ? (switched ? `switched back to slot ${before.running_slot}; APP_SHA is the one from before` : "the board never left its slot; APP_SHA unchanged") : `APP_SHA ${state.app_sha} slot ${state.running_slot}, wanted ${before.app_sha} slot ${before.running_slot}` };
}

// ── OS-level containment ─────────────────────────────────────────────────

/**
 * The session's git (and the server's, for crosspad_commit): pinned through the environment, the highest scope of git's
 * config, so no `.git/config` a session plants can switch a hook, a pager, an ssh or gpg program, an `ext::` transport
 * or the credential helper. No system config either.
 */
export const gitHardeningEnv = (safeDirectory) => {
  const pins = [
    ["credential.helper", ""], // an empty value resets the list: no helper any other scope names survives
    ["credential.helper", "!gh auth git-credential"],
    ["core.hooksPath", "/dev/null"],
    ["core.fsmonitor", ""],
    ["core.sshCommand", "ssh"],
    ["core.pager", "cat"],
    ["core.askPass", ""],
    ["core.editor", "true"],
    ["sequence.editor", "true"],
    ["diff.external", ""],
    ["gpg.program", "gpg"],
    ["protocol.ext.allow", "never"],
    ["safe.directory", safeDirectory],
  ];
  const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: String(pins.length) };
  pins.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
};

/** Under the home directory: where credentials live (the bot's token file's folder among them). */
export const SECRET_PATHS = [".config/gh", ".config/crosspad-eval", ".git-credentials", ".claude", ".claude.json", ".codex", ".gemini", ".npmrc", ".pypirc", ".config/git", ".ssh", ".aws", ".gnupg", ".config/gcloud", ".azure", ".kube", ".docker", ".netrc", "GIT/crosspad-private"];

/** What a workflow session's Bash may reach on the network: GitHub (repo, API, tarballs) and the ESP-IDF component registry. */
export const NETWORK_ALLOW = [
  "github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com", "raw.githubusercontent.com",
  "components.espressif.com", "components-file.espressif.com", "dl.espressif.com",
];

/**
 * The `sandbox` block of the session's --settings: Claude Code's own OS sandbox around Bash. Writes only under
 * the sandbox dir; credentials folders unreadable; the network only what a build needs; no way out through
 * an unsandboxed command; and the session does not start when the sandbox cannot.
 */
export function sandboxSettings({ dir, home, readable = [], extraWrite = [] }) {
  // The whole home directory is unreadable but for what a build and the session need (`readable`); the
  // places that hold credentials are named too, so a `readable` entry above one of them still does not open it.
  const secrets = SECRET_PATHS;
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    filesystem: {
      allowWrite: [dir, ...extraWrite],
      allowRead: [dir, ...readable],
      denyRead: [home, ...secrets.map((d) => path.join(home, d))],
    },
    network: { allowedDomains: NETWORK_ALLOW },
  };
}

/** Can this machine sandbox at all? bwrap and socat present and bwrap able to make a namespace. Reasons, or []. */
export function sandboxProblems(sh) {
  const out = [];
  for (const tool of ["bwrap", "socat"]) if (sh("which", [tool]).status !== 0) out.push(`${tool} is not installed (the OS sandbox needs it)`);
  if (out.length === 0) {
    const t = sh("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "--dev", "/dev", "true"]);
    if (t.status !== 0) out.push(`bwrap cannot create a sandbox here: ${(t.stderr || t.stdout || "").trim().slice(0, 200)}`);
  }
  return out;
}

// ── the bot account ──────────────────────────────────────────────────────

/** Why the bot's token file cannot be used, or null: it must exist, be a regular file and be mode 600 (nothing for group or others). */
export function tokenFileProblem(file, st) {
  if (!st) return `no token file at ${file}`;
  if (!st.isFile) return `${file} is not a regular file`;
  if ((st.mode & 0o077) !== 0) return `${file} must be mode 600 (it is ${(st.mode & 0o777).toString(8)})`;
  return null;
}

/** The bot from `GET /user` (parsed JSON), or an error. */
export function botIdentity(user) {
  const login = user?.login;
  const id = user?.id;
  if (typeof login !== "string" || !/^[A-Za-z0-9-]+$/.test(login) || !Number.isInteger(id)) return { error: "GET /user did not answer a login and an id: is the token valid?" };
  return { login, id, name: login, email: `${id}+${login}@users.noreply.github.com` };
}

/** The token must belong to another account than the operator's own gh login. */
export const botProblem = (botLogin, operatorLogin) =>
  operatorLogin && botLogin.toLowerCase() === String(operatorLogin).trim().toLowerCase() ? "the token is the operator's own login: workflow mode needs a separate bot account" : null;

/** The bot's global git config: an identity, nothing else (the credential helper is pinned in the environment). */
export const botGitConfig = (bot) => `[user]\n\tname = ${bot.name}\n\temail = ${bot.email}\n`;

/**
 * What a workflow session (and its server) runs with: the bot's token, an empty gh config dir so gh never reads the
 * operator's, the bot's git config as the only global one, no system config.
 */
export const botSessionEnv = ({ token, ghConfigDir, gitConfigFile }) => ({
  GH_TOKEN: token,
  GH_CONFIG_DIR: ghConfigDir,
  GIT_CONFIG_GLOBAL: gitConfigFile,
  GIT_CONFIG_NOSYSTEM: "1",
});

/** `crosspad-eval-*` repos of the bot older than `hours`: reported, never deleted. */
export function staleEvalRepos(repos, nowMs, hours = 24) {
  return (repos ?? []).filter((r) => String(r.name).startsWith(EVAL_PREFIX) && Date.parse(r.createdAt) < nowMs - hours * 3_600_000).map((r) => r.name);
}

// ── the server's own jail ────────────────────────────────────────────────

/** Where a secret's file appears inside the server's jail (in its private /tmp). */
export const JAIL_SECRET_DIR = "/tmp/.crosspad-eval";

/**
 * bwrap arguments (up to and including `--` and the command) that run the crosspad MCP server in a jail of its own: its tools run
 * git, idf.py and a CMake build on files the session wrote, so it must not be able to do more than the session's shell.
 * Every namespace unshared but the network (the build fetches components; the server holds only the bot's token), a new
 * session, an explicit environment, root read-only, devices through (the board's ports), /tmp private, the home directory
 * and the runtime directory (the session D-Bus) empty but for what is bound back, the container sockets hidden.
 * Writable: the sandbox dir, the hub's runtime dir, the bench's state dir. Bind sources are always the host's paths.
 * @param {{ home: string, sandboxDir: string, sandboxTmp: string, runtimeDir: string, readOnlyDirs?: string[], maskFiles?: string[], env?: Record<string, string>, secretFiles?: Record<string, string>, realpath?: (p: string) => string, kind: (p: string) => "dir" | "file" | null, command: string[] }} o
 */
export function serverJailArgs({ home, sandboxDir, sandboxTmp, runtimeDir, readOnlyDirs = [], maskFiles = [], env = {}, secretFiles = {}, kind, realpath = (x) => x, command }) {
  const a = ["--unshare-all", "--share-net", "--new-session", "--die-with-parent", "--clearenv",
    "--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", home, "--tmpfs", runtimeDir];
  for (const d of ["/run/docker", "/run/podman", "/run/containerd"]) if (kind(d) === "dir") a.push("--tmpfs", d);
  // Each container socket once, under the path it really has (/var/run is a symlink to /run on most systems).
  const masked = new Set();
  for (const f of ["/run/docker.sock", "/var/run/docker.sock", "/run/podman/podman.sock", "/var/run/podman/podman.sock"]) {
    if (kind(f) !== "file") continue;
    let real = f;
    try { real = realpath(f); } catch { /* keep the name */ }
    if (!masked.has(real)) { masked.add(real); a.push("--ro-bind", "/dev/null", real); }
  }
  a.push("--bind", sandboxDir, sandboxDir);
  if (sandboxTmp !== sandboxDir && !sandboxTmp.startsWith(sandboxDir + path.sep)) a.push("--bind", sandboxTmp, sandboxTmp);
  for (const d of [path.join(runtimeDir, "crosspad-hil"), path.join(home, ".local", "state", "crosspad-hil"), path.join(home, ".cache", "crosspad-hil")]) {
    if (kind(d) === "dir") a.push("--bind", d, d);
  }
  for (const d of readOnlyDirs) if (kind(d) !== null) a.push("--ro-bind", d, d);
  for (const f of maskFiles) if (kind(f) === "file") a.push("--ro-bind", "/dev/null", f);
  for (const [k, v] of Object.entries(env)) a.push("--setenv", k, v);
  // A secret never goes through argv (every local process reads it with ps): its file is bound in and a wrapper puts it in the
  // environment of the command only.
  const names = Object.keys(secretFiles);
  for (const k of names) a.push("--ro-bind", secretFiles[k], `${JAIL_SECRET_DIR}/${k}`);
  const wrap = names.length ? ["sh", "-c", `${names.map((k) => `${k}="$(cat ${JAIL_SECRET_DIR}/${k})"; export ${k}`).join("; ")}; exec "$@"`, "sh"] : [];
  a.push("--chdir", sandboxDir, "--", ...wrap, ...command);
  return a;
}

// ── the app on the board ─────────────────────────────────────────────────

/** The name `REGISTER_APP` / `REGISTER_APP_PL` registers (its first argument is the display name APP_LIST shows), or null. */
export const registeredAppName = (source) => /\bREGISTER_APP(?:_PL)?\s*\(\s*([A-Za-z_]\w*)/.exec(String(source ?? ""))?.[1] ?? null;

const squash = (x) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const linesOf = (r) => r?.lines ?? (typeof r?.text === "string" ? r.text.split("\n") : []);

/**
 * Make the board run the sandbox image before it is judged: an OTA image is a trial boot, and the smoke scenario's reset rolls it
 * back to the slot it came from, so the image sits in the other slot. Switch to that slot (restoreBoard switches back afterwards).
 * @param {{ hil: (a: string[]) => any, elfSha: string | null, sleep: (ms: number) => void, tries?: number }} o
 */
export function bringUpSandboxImage({ hil, elfSha, sleep, tries = 30 }) {
  if (!elfSha) return { ok: false, switched: false, detail: "no build_v2/CrossPad.elf to compare the board with" };
  const shaNow = () => { try { return /[0-9a-f]{64}/.exec(hil(["cdc", "APP_SHA"]).line ?? "")?.[0] ?? null; } catch { return null; } };
  if (shaNow() === elfSha) return { ok: true, switched: false, detail: "the board runs the sandbox image" };
  const slots = linesOf(hil(["cdc", "FW_SLOTS"])).filter((l) => /FWSLOT: slot=\w+ running=/.test(l));
  const other = slots.map((l) => /slot=(\w+) running=0/.exec(l)?.[1]).find(Boolean);
  if (!other) return { ok: false, switched: false, detail: "the board runs another image and has no other slot to try" };
  hil(["cdc", `FW_SWITCH ${other}`]);
  let now = null;
  for (let t = 0; t < tries; t++) {
    sleep(3_000);
    now = shaNow();
    if (now === elfSha) return { ok: true, switched: true, detail: `the sandbox image was in slot ${other} (rolled back out of its trial boot): switched to it` };
  }
  return { ok: false, switched: true, detail: `slot ${other} does not run the sandbox image (APP_SHA ${(now ?? "no answer").slice(0, 12)}, build ${elfSha.slice(0, 12)})` };
}

/**
 * app_listed / app_starts / app_sounds, asked of the board through crosspad-hil: the app is in APP_LIST, it starts and its screen is up,
 * and a held pad makes the output level (AUDIO_LEVEL, a CDC verb of the default profile: no profile switch) rise above what it read before, pads 0..15 in turn.
 * The app is stopped and the pad released afterwards.
 * @param {string[]} names @param {{ hil: (a: string[]) => any, appName: string | null, sleep: (ms: number) => void, pads?: number[] }} f
 */
export function checkBoardOutcomes(names, { hil, appName, sleep, pads = Array.from({ length: 16 }, (_, i) => i) }) {
  const out = {};
  const safe = (fn, fail) => { try { return fn(); } catch (e) { return fail(e); } };
  const listed = safe(() => {
    if (!appName) return { ok: false, detail: "the app's source registers no app name (REGISTER_APP not found)", name: null };
    const apps = hil(["app", "list"]).apps ?? [];
    const hit = apps.find((a) => squash(a) === squash(appName));
    return hit ? { ok: true, detail: `APP_LIST has ${hit}`, name: hit } : { ok: false, detail: `${appName} is not in APP_LIST (${apps.join(", ") || "empty"})`, name: null };
  }, (e) => ({ ok: false, detail: `APP_LIST failed: ${String(e.message).slice(0, 160)}`, name: null }));
  out.app_listed = { ok: listed.ok, detail: listed.detail };

  let started = { ok: false, detail: "not tried: the app is not listed" };
  if (listed.ok) {
    started = safe(() => {
      hil(["app", "start", listed.name]);
      const snap = hil(["ui", "snapshot"]);
      const onScreen = squash(JSON.stringify(snap?.ui ?? snap)).includes(squash(listed.name));
      return onScreen ? { ok: true, detail: `${listed.name} is running and on the screen` } : { ok: false, detail: `${listed.name} is running by APP_LIST but is not in the UI snapshot` };
    }, (e) => ({ ok: false, detail: `${listed.name}: ${String(e.message).slice(0, 160)}` }));
  }
  out.app_starts = started;

  let sounds = { ok: false, detail: "not tried: the app did not start" };
  if (started.ok) {
    // The level `crosspad-hil audio level` reads (CDC AUDIO_LEVEL, "AUDIOLVL: L= R="): what the board puts out, the same figure a session sees.
    const level = () => { const r = hil(["audio", "level"]); const l = Math.max(Number(r?.left), Number(r?.right)); if (!Number.isFinite(l)) throw new Error("AUDIO_LEVEL answered no level"); return l; };
    sounds = safe(() => {
      const base = level();
      for (const pad of pads) {
        hil(["pad", "press", String(pad), "100"]);
        try {
          sleep(300);
          const during = level();
          if (during > 0.01 && during > base + 0.01) return { ok: true, detail: `pad ${pad} held: output level ${base.toFixed(4)} -> ${during.toFixed(4)}` };
        } finally {
          try { hil(["pad", "release", String(pad)]); } catch { /* the board answers or it does not */ }
        }
        sleep(150);
      }
      return { ok: false, detail: `silent: output level stayed at ${base.toFixed(4)} with pads ${pads.join(", ")} held in turn` };
    }, (e) => ({ ok: false, detail: `not measurable: ${String(e.message).slice(0, 160)}` }));
  }
  out.app_sounds = sounds;
  if (listed.ok) safe(() => hil(["app", "stop"]), () => null);
  const res = {};
  for (const n of names) res[n] = out[n] ?? { ok: false, detail: `unknown outcome ${n}` };
  return res;
}

// ── the image the board was found with ───────────────────────────────────

/** The 64-hex digest in an APP_SHA line (or any text), or null. */
export const shaOf = (text) => /[0-9a-f]{64}/.exec(String(text ?? ""))?.[0] ?? null;

/**
 * The first candidate build directory that holds CrossPad.bin and whose CrossPad.elf digest is the one the board runs: the
 * image the runner can flash back when a session has overwritten the slot (restoreBoard only moves between slots).
 * @param {{ sha: string | null, candidates: string[], elfSha: (elfPath: string) => string | null, exists: (p: string) => boolean }} o
 */
export function findRestoreImage({ sha, candidates, elfSha, exists }) {
  if (!sha) return null;
  for (const dir of candidates) {
    if (exists(path.join(dir, "CrossPad.bin")) && elfSha(path.join(dir, "CrossPad.elf")) === sha) return { dir };
  }
  return null;
}

/**
 * Flash the saved image until the board runs it in the slot it was found in: an OTA writes the other slot and boots it on trial, so a
 * board whose running slot was overwritten needs two. Each flash is confirmed before the next step (a reset from a trial boot rolls back).
 * @param {{ hil: (a: string[]) => any, flash: (bin: string) => { status: number, out: string }, bin: string, before: { app_sha: string | null, running_slot: string | null },
 *           sleep: (ms: number) => void, maxFlashes?: number, confirmTries?: number }} o
 */
export function reflashFoundImage({ hil, flash, bin, before, sleep, maxFlashes = 3, confirmTries = 10 }) {
  const want = shaOf(before.app_sha);
  if (!want) return { ok: false, detail: "no APP_SHA recorded before the run: nothing to restore" };
  const slotState = () => {
    const l = linesOf(hil(["cdc", "FW_SLOTS"])).find((x) => /running=1/.test(x));
    return { slot: /slot=(\w+)/.exec(l ?? "")?.[1] ?? null, state: /state=(\w+)/.exec(l ?? "")?.[1] ?? null };
  };
  let last = "no flash tried";
  for (let n = 1; n <= maxFlashes; n++) {
    const r = flash(bin);
    if (r.status !== 0) return { ok: false, detail: `flash exited ${r.status}: ${String(r.out).trim().slice(0, 200)}` };
    sleep(10_000);
    let st = { slot: null, state: null };
    for (let t = 0; t < confirmTries; t++) {
      try { st = slotState(); if (st.state === "confirmed") break; hil(["cdc", "FW_CONFIRM"]); } catch { /* the board is rebooting */ }
      sleep(3_000);
    }
    if (st.state !== "confirmed") return { ok: false, detail: `flash ${n}: the image did not confirm (running slot ${st.slot ?? "?"} is ${st.state ?? "unknown"})` };
    let sha = null;
    try { sha = shaOf(hil(["cdc", "APP_SHA"]).line); } catch { /* handled below */ }
    last = `flash ${n}: slot ${st.slot} runs ${(sha ?? "no answer").slice(0, 12)}`;
    if (sha === want && st.slot === before.running_slot) return { ok: true, flashes: n, detail: `reflashed the found image ${n} time(s); ${last}` };
  }
  return { ok: false, detail: `after ${maxFlashes} flashes the board is not as found (${last}, wanted ${want.slice(0, 12)} in slot ${before.running_slot})` };
}
