import fs from "fs";
import path from "path";
import { getRepos, getKnownRepos, BIN_EXE, CROSSPAD_PC_ROOT, CROSSPAD_IDF_ROOT } from "../config.js";
import { getRepoStatuses, getSubmodulePin, getHead, listSubmodules, findSubmodulePath, type GitOpts, RepoStatus } from "../utils/git.js";
import { mapLimit, DEFAULT_CONCURRENCY } from "../utils/async.js";

export interface SubmoduleSync {
  pinned: string | null;
  local_head: string | null;
  in_sync: boolean;
}

export interface KnownRepoEntry {
  name: string;
  role: string;
  /** A git checkout exists at `path`. */
  cloned: boolean;
  path: string;
  path_source: "env" | "default";
  /** Not cloned on its own but checked out as a submodule inside these cloned repos (crosspad-core, crosspad-gui). */
  submodule_in?: string[];
  /** Only for a cloned repo that has facts worth saying: see repoConfig(). */
  config?: Record<string, unknown>;
}

export interface ReposStatusResult {
  repos: RepoStatus[];
  known_repos: KnownRepoEntry[];
  summary: string;
  crosspad_pc_mode: "dev-mode" | "submodule-mode" | "unknown";
  submodule_sync: Record<string, SubmoduleSync>;
}

async function detectMode(rootPath: string, opts: GitOpts): Promise<"dev-mode" | "submodule-mode" | "unknown"> {
  const subs = await listSubmodules(rootPath, opts);
  const corePathRel = subs["crosspad-core"];
  if (!corePathRel) return "unknown";
  const corePath = path.join(rootPath, corePathRel);
  try {
    const stat = fs.lstatSync(corePath);
    if (stat.isSymbolicLink()) return "dev-mode";
    const gitPath = path.join(corePath, ".git");
    if (fs.existsSync(gitPath)) return "submodule-mode";
    return "unknown";
  } catch {
    return "unknown";
  }
}

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** Submodule paths named in .gitmodules, no git call. */
function gitmodulePaths(root: string): string[] {
  try {
    const text = fs.readFileSync(path.join(root, ".gitmodules"), "utf-8");
    return [...text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)].map((m) => m[1]);
  } catch {
    return [];
  }
}

/**
 * How a cloned repo is set up, from the filesystem alone (no git, no build):
 * platform-idf: its build_v* dirs, the board crosspad.local.json remembers and how many app
 * submodules it carries (crosspad-core and crosspad-gui are the framework, not apps);
 * crosspad-pc: the dev/submodule mode and whether the simulator binary is built;
 * stm32-r20: which CMake presets have a build dir. The others say nothing.
 */
function repoConfig(name: string, root: string, pcMode: string): Record<string, unknown> | undefined {
  if (name === "platform-idf") {
    const build_dirs = (() => {
      try { return fs.readdirSync(root).filter((d) => /^build_v\d+$/.test(d) && isDir(path.join(root, d))).sort(); } catch { return []; }
    })();
    let board: string | undefined;
    try {
      const local = JSON.parse(fs.readFileSync(path.join(root, "crosspad.local.json"), "utf-8"));
      if (typeof local?.board === "string" && local.board) board = local.board;
    } catch { /* no local file, or not JSON: no remembered board */ }
    const apps = gitmodulePaths(root).filter(
      (p) => (p.startsWith("components/crosspad-") && !/^components\/crosspad-(core|gui)$/.test(p)) || p.startsWith("main/app/"),
    ).length;
    return { build_dirs, ...(board ? { board } : {}), apps };
  }
  if (name === "crosspad-pc") {
    return { mode: pcMode, built: fs.existsSync(path.join(root, "bin", path.basename(BIN_EXE))) };
  }
  if (name === "stm32-r20") {
    return { build_presets: ["Debug", "Release"].filter((d) => isDir(path.join(root, "build", d))) };
  }
  return undefined;
}

function summaryLine(known: KnownRepoEntry[]): string {
  const missing = known.filter((k) => !k.cloned && !k.submodule_in).map((k) => k.name);
  const asSub = known.filter((k) => !k.cloned && k.submodule_in).map((k) => `${k.name} (in ${k.submodule_in!.join(", ")})`);
  const cloned = known.filter((k) => k.cloned).length;
  const parts = [...(missing.length > 0 ? [`missing: ${missing.join(", ")}`] : []), ...(asSub.length > 0 ? [`as submodules only: ${asSub.join(", ")}`] : [])];
  return `${cloned} of ${known.length} CrossPad repos cloned${parts.length > 0 ? ` (${parts.join("; ")})` : ""}`;
}

/** Cloned repos whose .gitmodules check `name` out (a path ending in /<name> with a .git inside). */
function submoduleHosts(name: string, known: KnownRepoEntry[]): string[] {
  return known
    .filter((k) => k.cloned)
    .filter((k) => gitmodulePaths(k.path).some((p) => path.basename(p) === name && fs.existsSync(path.join(k.path, p, ".git"))))
    .map((k) => k.name);
}

export async function crosspadReposStatus(opts: GitOpts = {}): Promise<ReposStatusResult> {
  const discovered = getRepos();

  // Every repo is walked concurrently (DEFAULT_CONCURRENCY gits in flight), so
  // a 6-repo workspace costs one repo's latency, not six. A repo that is not a
  // git checkout reports its own error rather than sinking the whole call.
  const names = Object.keys(discovered);
  const repos: RepoStatus[] = await mapLimit(
    names,
    DEFAULT_CONCURRENCY,
    async (name) => {
      const repoPath = discovered[name];
      try {
        const [status] = await getRepoStatuses({ [name]: repoPath }, { ...opts, limit: 1 });
        return status;
      } catch (err: any) {
        return { name, path: repoPath, branch: "", head: "", dirtyFiles: [`(error: ${err.message})`] };
      }
    },
    opts.signal,
  );

  const mode = fs.existsSync(CROSSPAD_PC_ROOT)
    ? await detectMode(CROSSPAD_PC_ROOT, opts)
    : "unknown";

  // Submodule sync info — check both crosspad-pc and platform-idf
  const submoduleSync: Record<string, SubmoduleSync> = {};

  const parentRepos = [
    { name: "crosspad-pc", root: CROSSPAD_PC_ROOT },
    { name: "platform-idf", root: CROSSPAD_IDF_ROOT },
  ];

  const pairs: Array<{ parent: string; root: string; sub: string }> = [];
  for (const parent of parentRepos) {
    if (!fs.existsSync(parent.root)) continue;
    for (const sub of ["crosspad-core", "crosspad-gui"]) {
      pairs.push({ parent: parent.name, root: parent.root, sub });
    }
  }

  const syncs = await mapLimit(
    pairs,
    DEFAULT_CONCURRENCY,
    async ({ parent, root, sub }) => {
      // findSubmodulePath handles both "<name>" and "<dir>/<name>" entries
      // in .gitmodules (e.g. platform-idf uses "components/crosspad-core").
      const relPath = await findSubmodulePath(root, sub, opts);
      if (!relPath) return null; // not a submodule in this parent

      const pinned = await getSubmodulePin(root, sub, opts);
      if (pinned === null) return null;

      let localHead: string | null = null;
      const fullSubPath = path.join(root, relPath);
      if (fs.existsSync(fullSubPath)) {
        localHead = await getHead(fullSubPath, opts);
      }

      return {
        key: `${parent}/${sub}`,
        value: {
          pinned,
          local_head: localHead,
          in_sync: pinned !== null && localHead !== null && localHead.startsWith(pinned.slice(0, 7)),
        },
      };
    },
    opts.signal,
  );

  for (const entry of syncs) {
    if (entry) submoduleSync[entry.key] = entry.value;
  }

  const known_repos: KnownRepoEntry[] = getKnownRepos().map((k) => {
    const cloned = fs.existsSync(path.join(k.path, ".git"));
    const config = cloned ? repoConfig(k.name, k.path, mode) : undefined;
    return { name: k.name, role: k.role, cloned, path: k.path, path_source: k.path_source, ...(config ? { config } : {}) } as KnownRepoEntry;
  });
  for (const k of known_repos) {
    if (k.cloned) continue;
    const hosts = submoduleHosts(k.name, known_repos);
    if (hosts.length > 0) k.submodule_in = hosts;
  }

  return { repos, known_repos, summary: summaryLine(known_repos), crosspad_pc_mode: mode, submodule_sync: submoduleSync };
}
