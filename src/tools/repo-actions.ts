/**
 * Mutable repo operations: submodule update and commit.
 *
 * These are intentionally separate from repos.ts (read-only status)
 * to make the mutation surface explicit.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { getRepos, CROSSPAD_PC_ROOT, CROSSPAD_IDF_ROOT, findVendoredCopies, VendoredCopy } from "../config.js";
import { runArgvStream } from "../utils/exec.js";

/** Cancellation for the mutating repo operations (from the tool's extra.mcpReq.signal). */
export interface RepoActionOpts {
  signal?: AbortSignal;
}

/**
 * Run git in argv mode (no shell). Use for any git invocation that takes
 * user-controlled args (refs, paths).
 *
 * v10: spawn, not spawnSync — a `git fetch origin` over a slow network used to
 * freeze the whole server for its duration and could not be cancelled.
 */
async function git(args: string[], cwd: string, timeoutMs = 30_000, signal?: AbortSignal) {
  const r = await runArgvStream("git", args, cwd, () => {}, timeoutMs, signal);
  return { success: r.success, stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
}
import { getHead, listSubmodules, findSubmodulePath } from "../utils/git.js";

// ═══════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════

export interface SubmoduleUpdateResult {
  success: boolean;
  submodule: string;
  repo: string;
  old_sha: string | null;
  new_sha: string | null;
  commits_pulled: number;
  changed_files: string[];
  staged: boolean;
  error?: string;
}

export interface CommitResult {
  success: boolean;
  repo: string;
  commit_hash: string | null;
  message: string;
  files_committed: string[];
  error?: string;
}

// ═══════════════════════════════════════════════════════════════════════
// REPO RESOLUTION
// ═══════════════════════════════════════════════════════════════════════

interface RepoInfo {
  name: string;
  root: string;
}

const REPO_ALIASES: Record<string, string> = {
  idf: "platform-idf",
  pc: "crosspad-pc",
  arduino: "ESP32-S3",
  core: "crosspad-core",
  gui: "crosspad-gui",
};

const VENDORED_LIB_NAMES = new Set(["crosspad-core", "crosspad-gui"]);

/**
 * Resolve a repo name to a working directory. For "crosspad-core"/"crosspad-gui"
 * there is no single answer when no standalone $CROSSPAD_*_ROOT is
 * configured — those libs are vendored as separate checkouts inside each
 * platform repo (see config.ts findVendoredCopies). If exactly one vendored
 * copy exists on disk, resolve to it unambiguously. If more than one exists,
 * refuse to guess — return null so the caller surfaces
 * explainUnresolvedRepo()'s detailed, per-copy error instead of silently
 * committing to (or updating) the wrong checkout.
 */
function resolveRepo(repo: string): RepoInfo | null {
  const repos = getRepos();
  const canonical = REPO_ALIASES[repo] ?? repo;

  if (repos[canonical]) {
    return { name: canonical, root: repos[canonical] };
  }

  if (VENDORED_LIB_NAMES.has(canonical)) {
    const copies = findVendoredCopies(canonical as "crosspad-core" | "crosspad-gui");
    if (copies.length === 1) {
      return { name: canonical, root: copies[0].path };
    }
  }

  return null;
}

function getAvailableRepoNames(): string[] {
  return Object.keys(getRepos());
}

/**
 * Build a detailed error for a repo name that didn't resolve. For
 * crosspad-core/crosspad-gui with multiple vendored copies on disk, lists
 * every copy so the caller can pick precisely — instead of a bare "unknown
 * repo" that hides the real reason (ambiguity, not absence).
 */
function explainUnresolvedRepo(repo: string): string {
  const canonical = REPO_ALIASES[repo] ?? repo;
  const generic = `Unknown repo "${repo}". Available: ${getAvailableRepoNames().join(", ")}`;

  if (!VENDORED_LIB_NAMES.has(canonical)) return generic;

  const copies = findVendoredCopies(canonical as "crosspad-core" | "crosspad-gui");
  if (copies.length === 0) return generic;

  const list = copies.map((c: VendoredCopy) => `  - ${c.parentRepo}: ${c.path}`).join("\n");
  const envVar = canonical === "crosspad-core" ? "CROSSPAD_CORE_ROOT" : "CROSSPAD_GUI_ROOT";
  return (
    `"${canonical}" is not a standalone checkout on this machine — it's vendored ` +
    `as ${copies.length} separate, unlinked submodule checkouts:\n${list}\n` +
    `These can be at different commits (dev-mode divergence), so picking one ` +
    `automatically risks committing to the wrong copy. A parent repo's own ` +
    `commit (repo="${copies[0].parentRepo}") only stages the submodule POINTER, ` +
    `not file changes inside it — it cannot substitute for this. Set ${envVar} ` +
    `to the exact checkout you mean (one of the paths above) and retry with ` +
    `repo="${canonical}"; that commits inside the submodule itself. Afterwards, ` +
    `the parent repo will show the submodule pointing at a new commit — stage ` +
    `that pointer bump separately (\`crosspad_submodule_update\`, or a plain ` +
    `\`git add <submodule-path>\` commit in the parent) if you want the parent ` +
    `repo to track the update too.`
  );
}

// ═══════════════════════════════════════════════════════════════════════
// SUBMODULE PATH RESOLUTION — dynamic via .gitmodules
// ═══════════════════════════════════════════════════════════════════════

function getSubmodulePath(repoRoot: string, submodule: string): Promise<string | null> {
  return findSubmodulePath(repoRoot, submodule);
}

// ═══════════════════════════════════════════════════════════════════════
// SUBMODULE UPDATE
// ═══════════════════════════════════════════════════════════════════════

/**
 * Update a submodule in a parent repo to the latest commit on its tracking branch.
 *
 * Workflow:
 * 1. cd into submodule
 * 2. git fetch origin
 * 3. git checkout origin/<branch> (default: main)
 * 4. cd back to parent, git add <submodule>
 * 5. Report old→new SHA, commits pulled, files changed
 */
export async function crosspadSubmoduleUpdate(
  submodule: string,
  repo: string,
  branch: string = "main",
  opts: RepoActionOpts = {},
): Promise<SubmoduleUpdateResult> {
  const resolvedRepo = resolveRepo(repo);
  if (!resolvedRepo) {
    return {
      success: false,
      submodule,
      repo,
      old_sha: null,
      new_sha: null,
      commits_pulled: 0,
      changed_files: [],
      staged: false,
      error: explainUnresolvedRepo(repo),
    };
  }

  const subPath = await getSubmodulePath(resolvedRepo.root, submodule);
  if (!subPath) {
    const knownSubs = Object.keys(await listSubmodules(resolvedRepo.root));
    return {
      success: false,
      submodule,
      repo: resolvedRepo.name,
      old_sha: null,
      new_sha: null,
      commits_pulled: 0,
      changed_files: [],
      staged: false,
      error: `Submodule "${submodule}" not found in ${resolvedRepo.name}. Known: ${knownSubs.join(", ")}`,
    };
  }

  const fullSubPath = path.join(resolvedRepo.root, subPath);
  if (!fs.existsSync(fullSubPath)) {
    return {
      success: false,
      submodule,
      repo: resolvedRepo.name,
      old_sha: null,
      new_sha: null,
      commits_pulled: 0,
      changed_files: [],
      staged: false,
      error: `Submodule directory not found: ${fullSubPath}`,
    };
  }

  // Get current SHA
  const oldSha = await getHead(fullSubPath);

  // Fetch latest
  const fetchResult = await git(["fetch", "origin"], fullSubPath, 30_000, opts.signal);
  if (!fetchResult.success) {
    return {
      success: false,
      submodule,
      repo: resolvedRepo.name,
      old_sha: oldSha,
      new_sha: null,
      commits_pulled: 0,
      changed_files: [],
      staged: false,
      error: `git fetch failed: ${fetchResult.stderr}`,
    };
  }

  // Checkout target — argv mode keeps `branch` out of any shell.
  const checkoutResult = await git(["checkout", `origin/${branch}`], fullSubPath, 15_000, opts.signal);
  if (!checkoutResult.success) {
    return {
      success: false,
      submodule,
      repo: resolvedRepo.name,
      old_sha: oldSha,
      new_sha: null,
      commits_pulled: 0,
      changed_files: [],
      staged: false,
      error: `git checkout origin/${branch} failed: ${checkoutResult.stderr}`,
    };
  }

  // Get new SHA
  const newSha = await getHead(fullSubPath);

  // Count commits between old and new
  let commitsPulled = 0;
  let changedFiles: string[] = [];

  if (oldSha && newSha && oldSha !== newSha) {
    const range = `${oldSha}..${newSha}`;
    const countResult = await git(["rev-list", "--count", range], fullSubPath, 30_000, opts.signal);
    if (countResult.success) {
      commitsPulled = parseInt(countResult.stdout.trim(), 10) || 0;
    }

    const diffResult = await git(["diff", "--name-only", range], fullSubPath, 30_000, opts.signal);
    if (diffResult.success) {
      changedFiles = diffResult.stdout
        .trim()
        .split("\n")
        .filter((l) => l.length > 0);
    }
  }

  // Stage the submodule update in parent repo
  const addResult = await git(["add", "--", subPath], resolvedRepo.root, 10_000, opts.signal);

  return {
    success: true,
    submodule,
    repo: resolvedRepo.name,
    old_sha: oldSha,
    new_sha: newSha,
    commits_pulled: commitsPulled,
    changed_files: changedFiles,
    staged: addResult.success,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// COMMIT
// ═══════════════════════════════════════════════════════════════════════

/**
 * Commit changes in a specific repo.
 *
 * Safety:
 * - Refuses if working tree has merge conflicts
 * - If files specified, stages only those files
 * - If no files specified, commits whatever is currently staged
 * - Never pushes to remote
 */
export async function crosspadCommit(
  repo: string,
  message: string,
  files?: string[],
  opts: RepoActionOpts = {},
): Promise<CommitResult> {
  const resolvedRepo = resolveRepo(repo);
  if (!resolvedRepo) {
    return {
      success: false,
      repo,
      commit_hash: null,
      message,
      files_committed: [],
      error: explainUnresolvedRepo(repo),
    };
  }

  // Check for merge conflicts
  const statusResult = await git(["status", "--porcelain"], resolvedRepo.root, 30_000, opts.signal);
  if (statusResult.success) {
    const conflicted = statusResult.stdout
      .split("\n")
      .filter((l) => l.startsWith("UU") || l.startsWith("AA") || l.startsWith("DD"));
    if (conflicted.length > 0) {
      return {
        success: false,
        repo: resolvedRepo.name,
        commit_hash: null,
        message,
        files_committed: [],
        error: `Merge conflicts detected:\n${conflicted.join("\n")}\nResolve conflicts before committing.`,
      };
    }
  }

  // Use a private 0700 scratch dir for pathspec + commit-message tempfiles.
  // Default umask leaves files in os.tmpdir() world-readable on multi-user
  // hosts; mkdtemp creates a 0700 dir, and we write files with mode 0600.
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-"));
  const cleanup = () => {
    try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    // Stage specific files if provided — use --pathspec-from-file to avoid
    // shell-quoting issues (paths with spaces, quotes, backslashes).
    if (files && files.length > 0) {
      const pathspecFile = path.join(scratchDir, "pathspec");
      fs.writeFileSync(pathspecFile, files.join("\n"), { encoding: "utf-8", mode: 0o600 });
      const addResult = await git(
        ["add", `--pathspec-from-file=${pathspecFile}`],
        resolvedRepo.root,
        10_000,
        opts.signal,
      );
      if (!addResult.success) {
        return {
          success: false,
          repo: resolvedRepo.name,
          commit_hash: null,
          message,
          files_committed: [],
          error: `git add failed: ${addResult.stderr}`,
        };
      }
    }

    // Check something is staged
    const diffResult = await git(["diff", "--cached", "--name-only"], resolvedRepo.root, 30_000, opts.signal);
    const stagedFiles = diffResult.success
      ? diffResult.stdout.trim().split("\n").filter((l) => l.length > 0)
      : [];

    if (stagedFiles.length === 0) {
      return {
        success: false,
        repo: resolvedRepo.name,
        commit_hash: null,
        message,
        files_committed: [],
        error: "Nothing staged to commit. Stage files first or specify files parameter.",
      };
    }

    // Commit via tempfile to avoid shell-quoting issues (newlines, quotes,
    // backticks) on both bash and Windows cmd.
    const msgFile = path.join(scratchDir, "commit.msg");
    fs.writeFileSync(msgFile, message, { encoding: "utf-8", mode: 0o600 });
    const commitResult = await git(
      ["commit", "-F", msgFile],
      resolvedRepo.root,
      30_000,
      opts.signal,
    );

    if (!commitResult.success) {
      return {
        success: false,
        repo: resolvedRepo.name,
        commit_hash: null,
        message,
        files_committed: stagedFiles,
        error: `git commit failed: ${commitResult.stderr || commitResult.stdout}`,
      };
    }

    // Get the new commit hash
    const hashResult = await git(["rev-parse", "HEAD"], resolvedRepo.root, 30_000, opts.signal);
    const commitHash = hashResult.success ? hashResult.stdout.trim() : null;

    return {
      success: true,
      repo: resolvedRepo.name,
      commit_hash: commitHash,
      message,
      files_committed: stagedFiles,
    };
  } finally {
    cleanup();
  }
}
