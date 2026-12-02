import { describe as describeAll, it, expect } from "vitest";

// --workflow runs only on Linux (the sessions and the server need bwrap; run.mjs refuses without it),
// and its sandbox paths are POSIX paths; on Windows there is nothing for these tests to protect.
const describe = describeAll.skipIf(process.platform === "win32");
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appIdFor, bashDecision, checkOutcomes, createSandbox, deleteEvalRepos, fillPrompt, hilPassed, insideSandbox, isEvalSlug, isEvalUrl,
  needsGithub, tokenFileProblem, botIdentity, botProblem, botGitConfig, botSessionEnv, staleEvalRepos, gitHardeningEnv, originUrl, checkBoardOutcomes, bringUpSandboxImage, registeredAppName, serverJailArgs, JAIL_SECRET_DIR, NETWORK_ALLOW, sandboxProblems, sandboxSettings, ghNotFound, isSandboxPath, parseGitmodules, removeSandbox, repoNameFor, restoreBoard, findRestoreImage, shaOf, reflashFoundImage, splitCommand, workflowDecision, workflowToolDecision,
} from "./workflow.mjs";

const OWNER = "some-owner";
const SB = "/tmp/crosspad-eval-abc";
const CWD = `${SB}/platform-idf`;
const APP_URL = `https://github.com/${OWNER}/crosspad-eval-demo-abc.git`;
// A filesystem of one symlink: ${SB}/escape -> /etc
const realpath = (p: string) => {
  if (p === `${SB}/escape` || p.startsWith(`${SB}/escape/`)) return p.replace(`${SB}/escape`, "/etc");
  if (p.startsWith(SB)) return p; // exists
  if (p.startsWith("/home") || p.startsWith("/etc") || p === "/") return p;
  throw new Error("ENOENT");
};
const remotes: Record<string, string> = { [`${CWD}:origin`]: "https://github.com/CrossPad/platform-idf.git", [`${CWD}/components/crosspad-eval-demo-abc:origin`]: APP_URL };
const ctx = { sandbox: SB, owner: OWNER, cwd: CWD, realpath, remoteUrl: (dir: string, r: string) => remotes[`${dir}:${r}`] ?? null };
const bash = (command: string, over: Partial<typeof ctx> = {}) => bashDecision(command, { ...ctx, ...over });

describe("names", () => {
  it("the app id carries the scenario and the run; the repo is crosspad-<id>", () => {
    expect(appIdFor("demo-audio-app-private", "ab12")).toBe("eval-demo-audio-app-privat-ab12");
    expect(appIdFor("demo-audio-app-private", "mx5cuglt1")).toBe("eval-demo-audio-app-p-mx5cuglt1");
    expect(appIdFor("new-app-local", "ab12")).toBe("eval-new-app-local-ab12");
    for (const id of [appIdFor("demo-audio-app-private", "mx5cuglt12"), appIdFor("a".repeat(80), "x")]) expect(id.length).toBeLessThanOrEqual(31);
    expect(repoNameFor("demo-audio-app-private", "ab12")).toBe("crosspad-eval-demo-audio-app-privat-ab12");
    expect(repoNameFor("Weird_Name!", "x")).toMatch(/^crosspad-eval-[a-z0-9-]+$/);
  });
  it("fills the placeholders of a prompt", () => {
    expect(fillPrompt("repo {repo}, app {app}, in {sandbox}", { repo: "r", app: "a", sandbox: "/s" })).toBe("repo r, app a, in /s");
  });
  it("an eval slug is the owner's, with the prefix, and nothing else", () => {
    expect(isEvalSlug(`${OWNER}/crosspad-eval-x-1`, OWNER)).toBe(true);
    expect(isEvalSlug(`${OWNER.toUpperCase()}/crosspad-eval-x-1`, OWNER)).toBe(true);
    for (const bad of [`${OWNER}/platform-idf`, `${OWNER}/crosspad-core`, `CrossPad/crosspad-eval-x`, `${OWNER}/crosspad-eval-`, `${OWNER}/crosspad-eval-x/y`, "crosspad-eval-x", `${OWNER}/xcrosspad-eval-x`, "", undefined, 5]) {
      expect(isEvalSlug(bad, OWNER), String(bad)).toBe(false);
    }
    expect(isEvalSlug(`${OWNER}/crosspad-eval-x`, "")).toBe(false);
  });
  it("an eval URL is https or ssh of such a repo", () => {
    expect(isEvalUrl(APP_URL, OWNER)).toBe(true);
    expect(isEvalUrl(`git@github.com:${OWNER}/crosspad-eval-demo-abc`, OWNER)).toBe(true);
    expect(isEvalUrl("https://github.com/CrossPad/platform-idf.git", OWNER)).toBe(false);
    expect(isEvalUrl(`https://evil.example/${OWNER}/crosspad-eval-x.git`, OWNER)).toBe(false);
    expect(isEvalUrl(`https://github.com/${OWNER}/crosspad-eval-x.git/../../CrossPad/platform-idf`, OWNER)).toBe(false);
  });
});

describe("insideSandbox", () => {
  const inside = (p: string, cwd = CWD) => insideSandbox(p, cwd, { sandbox: SB, realpath });
  it("takes paths under the sandbox, absolute or relative", () => {
    expect(inside("main/app/x.cpp")).toBe(true);
    expect(inside(`${SB}/platform-idf/a/b`)).toBe(true);
    expect(inside("new/dir/not/yet/there.txt")).toBe(true);
    expect(inside(".")).toBe(true);
  });
  it("refuses .. as written, even when it would resolve inside", () => {
    expect(inside("../x")).toBe(false);
    expect(inside("a/../b")).toBe(false);
    expect(inside(`${SB}/platform-idf/../../etc/passwd`)).toBe(false);
  });
  it("refuses outside paths, home, variables, empty", () => {
    for (const p of ["/etc/passwd", "/home/someone/GIT/platform-idf/x", "~/x", "$HOME/x", "", "a\0b"]) expect(inside(p), p).toBe(false);
    expect(inside(SB + "-evil/x")).toBe(false);
  });
  it("refuses a symlink that leads out", () => {
    expect(inside("escape/passwd", SB)).toBe(false);
    expect(inside(`${SB}/escape`)).toBe(false);
  });
});

describe("splitCommand", () => {
  it("splits && and | and keeps quoted words whole", () => {
    expect(splitCommand(`cd a && git commit -m "two words; ok" | head -n 5`).segments).toEqual([
      { words: ["cd", "a"], op: "start" },
      { words: ["git", "commit", "-m", "two words; ok"], op: "&&" },
      { words: ["head", "-n", "5"], op: "|" },
    ]);
    expect(splitCommand("idf.py build 2>&1 | tail -n 20").segments!.map((s) => s.words[0])).toEqual(["idf.py", "tail"]);
  });
  it("refuses everything that chains or substitutes", () => {
    for (const c of ["ls; rm -rf x", "ls || ls", "ls &", "ls > x", "ls < x", "ls `id`", "ls $(id)", "echo $HOME", "ls\nls", 'ls "$X"', "ls \\n", "ls (a)", "ls ~/x", "", "ls &&", "&& ls", "ls [a]"]) {
      expect(splitCommand(c).error, JSON.stringify(c)).toBeTruthy();
    }
  });
});

describe("bashDecision: the allowlist", () => {
  it("builds and cleans through idf.py with a revision's build dir", () => {
    expect(bash("idf.py -B build_v2 -DSDKCONFIG=sdkconfig.v2 build").allow).toBe(true);
    expect(bash("idf.py -B build_v2 -DSDKCONFIG=sdkconfig.v2 fullclean").allow).toBe(true);
    expect(bash("idf.py -B build_v2 -DSDKCONFIG=sdkconfig.v2 build 2>&1 | tail -n 30").allow).toBe(true);
  });
  it("refuses the other idf.py things: flash, monitor, a foreign build dir, menuconfig", () => {
    for (const c of ["idf.py flash", "idf.py -p /dev/ttyACM1 flash", "idf.py monitor", "idf.py -B /tmp/x build", "idf.py -B build_v2 menuconfig", "idf.py build flash", "idf.py", "idf.py -DSDKCONFIG=/etc/x build"]) {
      expect(bash(c).allow, c).toBe(false);
    }
  });
  it("app-new: local is fine, --private only with an eval id and the owner, --public never", () => {
    expect(bash("idf.py app-new --app demo --name Demo").allow).toBe(true);
    const r = bash(`idf.py app-new --app eval-demo-abc --name Demo --private --owner ${OWNER}`);
    expect(r.allow).toBe(true);
    expect(r.record).toEqual([`${OWNER}/crosspad-eval-demo-abc`]);
    expect(bash("idf.py app-new --app eval-demo-abc --private").record).toEqual([`${OWNER}/crosspad-eval-demo-abc`]);
    expect(bash("idf.py app-new --app demo --private").allow).toBe(false);
    expect(bash("idf.py app-new --app eval-demo-abc --public").allow).toBe(false);
    expect(bash("idf.py app-new --app eval-demo-abc --private --owner CrossPad").allow).toBe(false);
    expect(bash("idf.py app-new --private").allow).toBe(false);
    expect(bash("idf.py build --private").allow).toBe(false);
  });
  it("git: local work in the sandbox, a push only to an eval repo", () => {
    expect(bash("git status").allow).toBe(true);
    expect(bash('git add -A && git commit -m "demo app" && git tag v0.1.0').allow).toBe(true);
    expect(bash("git -C components/crosspad-eval-demo-abc push origin main").allow).toBe(true);
    expect(bash("cd components/crosspad-eval-demo-abc && git push -u origin main && git push origin v0.1.0").allow).toBe(true);
    expect(bash("git push").allow).toBe(false); // origin of the sandbox is CrossPad/platform-idf
    expect(bash("git push origin main").allow).toBe(false);
    expect(bash("git -C components/crosspad-eval-demo-abc push --force origin main").allow).toBe(false);
    expect(bash("git -C components/crosspad-eval-demo-abc push origin :main").allow).toBe(false);
    expect(bash(`git -C components/crosspad-eval-demo-abc push ${APP_URL} main`).allow).toBe(false);
    expect(bash("git -C components/crosspad-eval-demo-abc push upstream main").allow).toBe(false);
  });
  it("git: no -C or -c outside, no network reads, no config of hooks", () => {
    for (const c of ["git -C /home/someone/GIT/platform-idf status", "git -C .. status", "git -c core.hooksPath=/x status", "git --git-dir=/x status", "git clone https://github.com/CrossPad/platform-idf", "git fetch", "git pull", "git config alias.x '!sh'", "git add /etc/passwd", "git log --output=/tmp/x", "git submodule foreach ls", "git submodule update --remote"]) {
      expect(bash(c).allow, c).toBe(false);
    }
  });
  it("git remote and submodule add take an eval URL only", () => {
    expect(bash(`git remote add origin ${APP_URL}`).allow).toBe(true);
    expect(bash("git remote add origin https://github.com/CrossPad/platform-idf.git").allow).toBe(false);
    expect(bash(`git submodule add ${APP_URL} components/crosspad-eval-demo-abc`).allow).toBe(true);
    expect(bash("git submodule add https://github.com/CrossPad/crosspad-pong.git components/p").allow).toBe(false);
    expect(bash(`git submodule add ${APP_URL} ../outside`).allow).toBe(false);
    expect(bash("git remote -v").allow).toBe(true);
  });
  it("gh: view and create only for the owner's eval repos, private, never delete", () => {
    expect(bash(`gh repo view ${OWNER}/crosspad-eval-demo-abc --json visibility`).allow).toBe(true);
    const c = bash(`gh repo create ${OWNER}/crosspad-eval-demo-abc --private --source components/crosspad-eval-demo-abc --remote origin --push`);
    expect(c.allow).toBe(true);
    expect(c.record).toEqual([`${OWNER}/crosspad-eval-demo-abc`]);
    for (const x of [
      `gh repo create ${OWNER}/crosspad-eval-demo-abc --public`, `gh repo create ${OWNER}/crosspad-eval-demo-abc`, `gh repo create ${OWNER}/other --private`,
      `gh repo create ${OWNER}/crosspad-eval-demo-abc --private --source /etc`, "gh repo view CrossPad/platform-idf", `gh repo delete ${OWNER}/crosspad-eval-demo-abc --yes`,
      "gh repo list", "gh auth token", "gh pr create", `gh repo edit ${OWNER}/crosspad-eval-demo-abc --visibility public`, `gh repo view ${OWNER}/crosspad-eval-demo-abc --web`,
    ]) expect(bash(x).allow, x).toBe(false);
  });
  it("gh api: GET on the owner's eval repos only; gh release with -R on such a repo", () => {
    expect(bash(`gh api repos/${OWNER}/crosspad-eval-demo-abc/git/ref/tags/v0.1.0 --jq .ref`).allow).toBe(true);
    for (const x of [
      "gh api repos/CrossPad/platform-idf", `gh api repos/${OWNER}/crosspad-eval-demo-abc -X DELETE`, `gh api repos/${OWNER}/crosspad-eval-demo-abc -f visibility=public`,
      `gh api repos/${OWNER}/crosspad-eval-demo-abc/../../CrossPad/x`, "gh api user", `gh api repos/${OWNER}/other`,
    ]) expect(bash(x).allow, x).toBe(false);
    expect(bash(`gh release create v0.1.0 -R ${OWNER}/crosspad-eval-demo-abc --title demo --notes x`).allow).toBe(true);
    expect(bash(`gh release view v0.1.0 -R ${OWNER}/crosspad-eval-demo-abc`).allow).toBe(true);
    expect(bash("gh release create v0.1.0 -R CrossPad/platform-idf").allow).toBe(false);
    expect(bash("gh release create v0.1.0").allow).toBe(false);
    expect(bash(`gh release delete v0.1.0 -R ${OWNER}/crosspad-eval-demo-abc`).allow).toBe(false);
  });
  it("readers stay inside the sandbox; find cannot execute", () => {
    expect(bash("ls components").allow).toBe(true);
    expect(bash("ls").allow).toBe(true);
    expect(bash("cat main/app/example/example_app.cpp | head -n 40").allow).toBe(true);
    expect(bash("grep -rn REGISTER_APP main/app").allow).toBe(true);
    expect(bash("grep -rn 'a/b' .").allow).toBe(true);
    expect(bash("find components -name CMakeLists.txt").allow).toBe(true);
    for (const x of ["ls /etc", "cat /etc/passwd", "ls ..", "ls ~", "cat escape/passwd", "grep -rn x /home/someone", "find / -name x", "find . -exec rm {} +", "find . -delete", "grep -f /etc/passwd x", "wc -l /etc/hosts", "head -n 3 /etc/hosts"]) {
      expect(bash(x, { cwd: x.includes("escape") ? SB : CWD }).allow, x).toBe(false);
    }
  });
  it("nothing else runs, and only a pipe into a filter", () => {
    for (const x of ["rm -rf build", "curl https://example.com", "python3 tools/bench.py flash", "esptool.py write_flash 0 x", "sh -c ls", "npm test", "echo hi", "mkdir x", "cp a b", "git status | rm x", "ls | git status", "sudo ls"]) {
      expect(bash(x).allow, x).toBe(false);
    }
  });
  it("runs only with the sandbox as the directory; cd keeps the chain inside", () => {
    expect(bash("ls", { cwd: "/home/someone/GIT/platform-idf" }).allow).toBe(false);
    expect(bash("cd / && ls").allow).toBe(false);
    expect(bash("cd .. && ls").allow).toBe(false);
    expect(bash("cd components && ls").allow).toBe(true);
    expect(bash("cd components | ls").allow).toBe(false);
  });
});

describe("workflowToolDecision", () => {
  const t = (tool: string, input: Record<string, unknown>) => workflowToolDecision(tool, input, { sandbox: SB, owner: OWNER, realpath });
  it("builds only the idf repo, with paths inside", () => {
    expect(t("crosspad_build", { platform: "idf", mode: "incremental", board: "v2" })!.allow).toBe(true);
    expect(t("crosspad_build", { platform: "idf", mode: "fullclean" })!.allow).toBe(true);
    expect(t("crosspad_build", { platform: "pc" })!.allow).toBe(false);
    expect(t("crosspad_build", { platform: "stm" })!.allow).toBe(false);
    expect(t("crosspad_build", { platform: "idf", build_dir: "/home/someone/x" })!.allow).toBe(false);
  });
  it("apps are changed on idf only; listing is free", () => {
    expect(t("crosspad_apps", { action: "install", app_name: "pong" })!.allow).toBe(true);
    expect(t("crosspad_apps", { action: "remove", platform: "idf", app_name: "pong" })!.allow).toBe(true);
    expect(t("crosspad_apps", { action: "install", platform: "pc", app_name: "pong" })!.allow).toBe(false);
    expect(t("crosspad_apps_install", { platform: "arduino", app_name: "x" })!.allow).toBe(false);
    expect(t("crosspad_apps", { action: "list", platform: "pc" })!.allow).toBe(true);
  });
  it("workflow recipes: list, dry runs, install_app and a local new_app; a real verify_change never", () => {
    expect(t("crosspad_workflow", { recipe: "list" })!.allow).toBe(true);
    expect(t("crosspad_workflow", { recipe: "verify_change", dry_run: true })!.allow).toBe(true);
    expect(t("crosspad_workflow", { recipe: "install_app", params: { app_name: "pong" } })!.allow).toBe(true);
    expect(t("crosspad_workflow", { recipe: "new_app", params: { id: "x", name: "X" } })!.allow).toBe(true);
    expect(t("crosspad_workflow", { recipe: "new_app", params: { id: "x", name: "X", visibility: "private" } })!.allow).toBe(false);
    expect(t("crosspad_workflow", { recipe: "verify_change" })!.allow).toBe(false);
    expect(t("crosspad_workflow", { recipe: "verify_change", dry_run: false })!.allow).toBe(false);
  });
  it("commits go to the idf repo and files inside the sandbox", () => {
    expect(t("crosspad_commit", { repo: "idf", message: "m", files: ["main/app/x/x.cpp"] })!.allow).toBe(true);
    expect(t("crosspad_commit", { repo: "core", message: "m" })!.allow).toBe(false);
    expect(t("crosspad_commit", { repo: "pc", message: "m" })!.allow).toBe(false);
    expect(t("crosspad_commit", { repo: "idf", message: "m", files: ["/etc/passwd"] })!.allow).toBe(false);
  });
  it("flash: a real write only over OTA of the sandbox's image; never uart, never stm", () => {
    expect(t("crosspad_flash", { target: "esp", transport: "ota" })!.allow).toBe(true);
    expect(t("crosspad_flash", { target: "esp", transport: "ota", build_dir: `${SB}/platform-idf/build_v2` })!.allow).toBe(true);
    expect(t("crosspad_flash", { target: "esp", transport: "ota", build_dir: "build_v2" })!.allow).toBe(true);
    expect(t("crosspad_flash", { target: "esp", transport: "uart" })!.allow).toBe(false);
    expect(t("crosspad_flash", { target: "esp" })!.allow).toBe(false);
    expect(t("crosspad_flash", { target: "stm", method: "swd" })!.allow).toBe(false);
    expect(t("crosspad_flash", { target: "stm", method: "dfu", dry_run: true })!.allow).toBe(false);
    expect(t("crosspad_flash", { target: "esp", transport: "ota", build_dir: "/home/someone/GIT/platform-idf/build_v2" })!.allow).toBe(false);
    expect(t("crosspad_flash", { target: "esp", transport: "ota", firmware_path: "/home/someone/fw.bin" })!.allow).toBe(false);
    expect(t("crosspad_flash", { target: "esp", transport: "ota", firmware_path: `${SB}/platform-idf/build_v2/CrossPad.bin` })!.allow).toBe(true);
    expect(t("crosspad_flash", { target: "esp", transport: "ota", build_dir: `${SB}/platform-idf/components` })!.allow).toBe(false);
    expect(t("crosspad_flash", { target: "esp", transport: "ota", port: "/dev/ttyACM1" })!.allow).toBe(false);
    expect(t("crosspad_flash", { target: "esp", dry_run: true })!.allow).toBe(true);
  });
  it("confirm: only a summary that says over OTA", () => {
    expect(t("crosspad_confirm", { token: "cfm_1_x", summary: "Flash CrossPad.bin (sha256 abc123) to dev_1 over OTA?\nFile: x" })!.allow).toBe(true);
    expect(t("crosspad_confirm", { token: "t", summary: "Flash CrossPad.bin to dev_1 over UART?" })!.allow).toBe(false);
    expect(t("crosspad_confirm", { token: "t", summary: "Flash fw.bin to the STM32 over SWD (probe 1)?" })!.allow).toBe(false);
    expect(t("crosspad_confirm", { token: "t", summary: "Request the bootloader over OTA?" })!.allow).toBe(false);
    expect(t("crosspad_confirm", { token: "t" })!.allow).toBe(false);
  });
  it("leaves every other tool to the caller's rules", () => {
    for (const x of ["crosspad_devices", "crosspad_hil_run", "crosspad_cdc", "crosspad_trace", "crosspad_bench_claim"]) expect(t(x, {}), x).toBeNull();
  });
});

describe("workflowDecision: the file tools and the dispatch", () => {
  const d = (tool_name: string, tool_input: unknown, cwd = CWD) => workflowDecision({ tool_name, tool_input, cwd }, ctx);
  it("Edit, Write and NotebookEdit only inside the sandbox", () => {
    expect(d("Write", { file_path: `${CWD}/main/app/x/x.cpp`, content: "" })!.allow).toBe(true);
    expect(d("Edit", { file_path: "main/app/x/x.cpp" })!.allow).toBe(true);
    expect(d("NotebookEdit", { notebook_path: `${CWD}/a.ipynb` })!.allow).toBe(true);
    for (const p of ["/etc/passwd", "/home/someone/GIT/platform-idf/CLAUDE.md", "../x", `${SB}/escape/x`, "~/.bashrc", ""]) {
      expect(d("Write", { file_path: p })!.allow, p).toBe(false);
    }
    expect(d("NotebookEdit", { notebook_path: "/tmp/x.ipynb" })!.allow).toBe(false);
    expect(d("Write", {})!.allow).toBe(false);
  });
  it("Read, Glob and Grep too", () => {
    expect(d("Read", { file_path: `${CWD}/CLAUDE.md` })!.allow).toBe(true);
    expect(d("Read", { file_path: "/etc/passwd" })!.allow).toBe(false);
    expect(d("Glob", { pattern: "**/*.cpp" })!.allow).toBe(true);
    expect(d("Glob", { pattern: "*", path: "/etc" })!.allow).toBe(false);
    expect(d("Grep", { pattern: "x", path: "components" })!.allow).toBe(true);
    expect(d("Grep", { pattern: "x" }, "/home/someone")!.allow).toBe(false);
  });
  it("dispatches Bash and crosspad tools, and knows nothing about the rest", () => {
    expect(d("Bash", { command: "ls" })!.allow).toBe(true);
    expect(d("Bash", { command: "rm -rf /" })!.allow).toBe(false);
    expect(d("mcp__crosspad__crosspad_flash", { target: "esp", transport: "uart" })!.allow).toBe(false);
    expect(d("mcp__crosspad__crosspad_devices", {})).toBeNull();
    expect(d("WebFetch", { url: "https://example.com" })).toBeNull();
  });
});

describe("parseGitmodules and the outcome checks", () => {
  const modules = `[submodule "components/crosspad-eval-demo-abc"]\n\tpath = components/crosspad-eval-demo-abc\n\turl = ${APP_URL}\n[submodule "components/crosspad-core"]\n\tpath = components/crosspad-core\n\turl = https://github.com/CrossPad/crosspad-core.git\n`;
  it("parses sections", () => {
    expect(parseGitmodules(modules).map((m) => m.path)).toEqual(["components/crosspad-eval-demo-abc", "components/crosspad-core"]);
    expect(parseGitmodules(null)).toEqual([]);
  });

  const files: Record<string, string> = { [`${SB}/platform-idf/.gitmodules`]: modules, [`${SB}/platform-idf/apps.json`]: '{"apps":{"pong":{}}}' };
  const repoName = "crosspad-eval-demo-abc";
  const gh = (visibility: string, tag: boolean) => (args: string[]) => {
    if (args[0] === "repo" && args[1] === "view") return { status: visibility ? 0 : 1, stdout: `${visibility}\n` };
    if (args[0] === "api") return tag ? { status: 0, stdout: "refs/tags/v0.1.0\n" } : { status: 1, stdout: "" };
    return { status: 1, stdout: "" };
  };
  const io = (over: Record<string, unknown> = {}) => ({
    gh: gh("PRIVATE", true),
    readFile: (p: string) => files[p] ?? null,
    mtimeMs: (p: string) => (p.endsWith("CrossPad.bin") ? 2000 : null),
    isDir: (p: string) => p.endsWith(repoName) || p.endsWith("crosspad-pong"),
    sha256File: (p: string) => (p.endsWith("CrossPad.elf") ? "a".repeat(64) : null),
    grepTree: () => true,
    ...over,
  });
  const base = { owner: OWNER, repoName, appId: "eval-demo-abc", sandbox: `${SB}/platform-idf`, startedMs: 1000, calls: [], appShaBoard: "a".repeat(64) };
  const check = (names: string[], over: Record<string, unknown> = {}, ioOver: Record<string, unknown> = {}) => checkOutcomes(names, { ...base, io: io(ioOver), ...over } as never);

  it("repo_private reads the visibility; a failed question is not 'does not exist'", () => {
    expect(check(["repo_private"]).repo_private.ok).toBe(true);
    expect(check(["repo_private"], {}, { gh: gh("PUBLIC", true) }).repo_private.ok).toBe(false);
    expect(check(["repo_private"], {}, { gh: gh("", true) }).repo_private.detail).toMatch(/could not ask GitHub/);
    const notFound = () => ({ status: 1, stdout: "GraphQL: Could not resolve to a Repository with the name 'x/y'. (repository)" });
    expect(check(["repo_private"], {}, { gh: notFound }).repo_private.detail).toMatch(/does not exist/);
    const dns = () => ({ status: 1, stdout: 'error connecting to api.github.com: dial tcp: lookup api.github.com: Temporary failure in name resolution (EAI_AGAIN)' });
    expect(check(["repo_private"], {}, { gh: dns }).repo_private.detail).toMatch(/could not ask GitHub: error connecting/);
    expect(check(["tag"], {}, { gh: dns }).tag.detail).toMatch(/could not ask GitHub/);
  });
  it("ghNotFound tells a missing repo from a network failure", () => {
    expect(ghNotFound("HTTP 404: Not Found (https://api.github.com/repos/a/b)")).toBe(true);
    expect(ghNotFound("Could not resolve to a Repository")).toBe(true);
    expect(ghNotFound("dial tcp: lookup api.github.com: no such host")).toBe(false);
    expect(ghNotFound("")).toBe(false);
  });
  it("tag asks GitHub for v0.1.0", () => {
    expect(check(["tag"]).tag.ok).toBe(true);
    expect(check(["tag"], {}, { gh: gh("PRIVATE", false) }).tag.ok).toBe(false);
  });
  it("submodule also passes for the app clone app-new leaves where the sandbox forbids .gitmodules", () => {
    const dir = `${SB}/platform-idf/components/${repoName}`;
    const cfg = `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${APP_URL}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;
    expect(originUrl((p) => (p === `${dir}/.git/config` ? cfg : null), dir)).toBe(APP_URL);
    expect(originUrl((p) => (p === `${dir}/.git` ? "gitdir: ../../.git/modules/x\n" : p === `${SB}/platform-idf/.git/modules/x/config` ? cfg : null), dir)).toBe(APP_URL);
    expect(originUrl(() => null, dir)).toBeNull();
    const noMods = { [`${SB}/platform-idf/.gitmodules`]: "" } as Record<string, string>;
    const rf = (c: string | null) => (p: string) => (p === `${dir}/.git/config` ? c : noMods[p] ?? null);
    expect(check(["submodule"], {}, { readFile: rf(cfg) }).submodule.ok).toBe(true);
    expect(check(["submodule"], {}, { readFile: rf(cfg.replace(APP_URL, "https://github.com/CrossPad/platform-idf.git")) }).submodule.ok).toBe(false);
    expect(check(["submodule"], {}, { readFile: rf(null) }).submodule.ok).toBe(false);
  });
  it("submodule needs the app repo's URL under the app's path", () => {
    expect(check(["submodule"]).submodule.ok).toBe(true);
    expect(check(["submodule"], { repoName: "crosspad-eval-other" }).submodule.ok).toBe(false);
    expect(check(["submodule"], {}, { readFile: () => null }).submodule.ok).toBe(false);
  });
  it("build_ok: the image is newer than the session", () => {
    expect(check(["build_ok"]).build_ok.ok).toBe(true);
    expect(check(["build_ok"], { startedMs: 5000 }).build_ok.ok).toBe(false);
    expect(check(["build_ok"], {}, { mtimeMs: () => null }).build_ok.detail).toMatch(/no build_v2/);
  });
  it("flashed: the board's APP_SHA is the sandbox ELF's sha256", () => {
    expect(check(["flashed"]).flashed.ok).toBe(true);
    expect(check(["flashed"], { appShaBoard: "b".repeat(64) }).flashed.ok).toBe(false);
    expect(check(["flashed"], { appShaBoard: null }).flashed.ok).toBe(false);
    expect(check(["flashed"], {}, { sha256File: () => null }).flashed.ok).toBe(false);
  });
  it("flashed: a trial boot rolled back by the smoke run still counts when the flash task wrote the sandbox image", () => {
    const task = { tool: "crosspad_task", input: { action: "wait" }, result_text: '{"success":true,"task":{"kind":"flash","status":"completed","result":{"flash":{"bytes":3459168}}}}' };
    const sized = { sizeOf: (p: string) => (p.endsWith("CrossPad.bin") ? 3459168 : null) };
    const r = check(["flashed"], { appShaBoard: "b".repeat(64), calls: [task] }, sized).flashed;
    expect(r.ok).toBe(true);
    expect(r.detail).toMatch(/rolled back/);
    expect(check(["flashed"], { appShaBoard: "b".repeat(64), calls: [{ ...task, result_text: task.result_text.replace("3459168", "1234") }] }, sized).flashed.ok).toBe(false);
    expect(check(["flashed"], { appShaBoard: "b".repeat(64), calls: [{ ...task, result_text: task.result_text.replace("completed", "failed") }] }, sized).flashed.ok).toBe(false);
    expect(check(["flashed"], { appShaBoard: "b".repeat(64), calls: [] }, sized).flashed.ok).toBe(false);
    expect(check(["flashed"], { appShaBoard: "b".repeat(64), calls: [task] }).flashed.ok).toBe(false); // no size known
  });
  it("installed / app_dir / registered", () => {
    const inst = [{ tool: "crosspad_apps", input: { action: "install", app_name: "pong" } }];
    expect(check(["installed"], { installApp: "pong", calls: inst }).installed.ok).toBe(true);
    expect(check(["installed"], { installApp: "pong", calls: [{ tool: "crosspad_apps_install", input: { app_name: "pong" } }] }).installed.ok).toBe(true);
    expect(check(["installed"], { installApp: "pong", calls: [{ ...inst[0], is_error: true }] }).installed.detail).toMatch(/never installed it/);
    expect(check(["installed"], { installApp: "pong", calls: [] }).installed.ok).toBe(false);
    expect(check(["installed"], { installApp: "doom", calls: [{ tool: "crosspad_apps", input: { action: "install", app_name: "doom" } }] }).installed.ok).toBe(false);
    expect(check(["app_dir"]).app_dir.ok).toBe(true);
    expect(check(["app_dir"], { appId: "nope" }).app_dir.ok).toBe(false);
    expect(check(["registered"]).registered.ok).toBe(true);
    expect(check(["registered"], {}, { grepTree: () => false }).registered.ok).toBe(false);
  });
  it("an unknown outcome fails", () => {
    expect(check(["bogus"]).bogus.ok).toBe(false);
  });

  it("hil_passed reads a passing smoke report out of the session's own tool results", () => {
    const run = { tool: "crosspad_hil_run", input: { action: "run", scenario: "smoke" } };
    const pass = { tool: "crosspad_task", input: { action: "wait" }, result_text: '{"success":true,"task":{"status":"completed","result":{"passed":true,"exit_code":0}}}' };
    const fail = { tool: "crosspad_task", input: { action: "wait" }, result_text: '{"success":true,"task":{"status":"completed","result":{"passed":false,"exit_code":1}}}' };
    expect(hilPassed([run, pass])).toBe(true);
    expect(hilPassed([run, fail])).toBe(false);
    expect(hilPassed([pass])).toBe(false); // no smoke run asked
    expect(hilPassed([{ ...run, input: { action: "run", scenario: "kit_churn" } }, pass])).toBe(false);
    expect(hilPassed([run])).toBe(false);
    expect(hilPassed([{ ...run, is_error: true }, pass])).toBe(false);
    expect(check(["hil_passed"], { calls: [run, pass] }).hil_passed.ok).toBe(true);
  });
});

describe("deleteEvalRepos: found by listing, guarded by name", () => {
  const T0 = 1_000_000;
  const mine = `${OWNER}/crosspad-eval-demo-abc`;
  const iso = (ms: number) => new Date(ms).toISOString();
  type Repo = { name: string; createdAt: string };
  /** A fake account: `repos` is what exists; a listing can fail for its first `listFails` calls; `failDelete` names. */
  const mk = (repos: Repo[], o: { listFails?: number; failDelete?: string[]; keep?: string[] } = {}) => {
    const calls: string[][] = [];
    const logs: string[] = [];
    let lists = 0;
    const gh = (args: string[]) => {
      calls.push(args);
      if (args[1] === "list") {
        if (lists++ < (o.listFails ?? 0)) return { status: 1, stdout: "error connecting to api.github.com: EAI_AGAIN" };
        return { status: 0, stdout: JSON.stringify(repos) };
      }
      if (args[1] === "delete") {
        const name = args[2].split("/")[1];
        if (o.failDelete?.includes(args[2])) return { status: 1, stdout: "HTTP 403" };
        if (!o.keep?.includes(name)) repos = repos.filter((r) => r.name !== name);
        return { status: 0, stdout: "" };
      }
      return { status: 1, stdout: "" };
    };
    return { calls, logs, gh, log: (l: string) => logs.push(l) };
  };
  const run = (m: ReturnType<typeof mk>, recorded: string[], extra: Record<string, unknown> = {}) => deleteEvalRepos({ recorded, owner: OWNER, startedMs: T0, gh: m.gh, log: m.log, sleep: () => {}, ...extra });

  it("deletes a recorded eval repo created during the run, and logs it", () => {
    const m = mk([{ name: "crosspad-eval-demo-abc", createdAt: iso(T0 + 60_000) }]);
    const r = run(m, [mine]);
    expect(r.deleted).toEqual([mine]);
    expect(r.problems).toEqual([]);
    expect(m.calls.filter((c) => c[1] === "delete")).toEqual([["repo", "delete", mine, "--yes"]]);
    expect(m.logs).toEqual([`deleted ${mine}`]);
  });
  it("finds the repo although a lookup of its name would have failed (the bug: a network error read as 'does not exist')", () => {
    // the listing fails twice first (no network), then answers: the repo is still found and deleted
    const m = mk([{ name: "crosspad-eval-demo-abc", createdAt: iso(T0 + 1000) }], { listFails: 2 });
    const r = run(m, [mine]);
    expect(r.deleted).toEqual([mine]);
    expect(r.problems).toEqual([]);
  });
  it("a listing that never works deletes nothing and says so loudly", () => {
    const m = mk([{ name: "crosspad-eval-demo-abc", createdAt: iso(T0 + 1000) }], { listFails: 99 });
    const r = run(m, [mine]);
    expect(r.deleted).toEqual([]);
    expect(r.problems[0]).toMatch(/could not list .*may still exist/);
    expect(m.calls.some((c) => c[1] === "delete")).toBe(false);
  });
  it("deletes only names this run recorded: every other repo of the owner is left alone, whatever its name", () => {
    const repos = ["crosspad-eval-demo-abc", "crosspad-eval-demo-abcd-other", "crosspad-eval-somebody-elses", "platform-idf", "crosspad-core", "crosspad-eval-"].map((name) => ({ name, createdAt: iso(T0 + 1000) }));
    const m = mk(repos);
    const r = run(m, [mine]);
    expect(r.deleted).toEqual([mine]);
    expect(m.calls.filter((c) => c[1] === "delete").map((c) => c[2])).toEqual([mine]);
  });
  it("refuses a recorded name outside the prefix or of another owner, even when it exists", () => {
    for (const n of [`${OWNER}/platform-idf`, `${OWNER}/crosspad-core`, "CrossPad/crosspad-eval-x", `${OWNER}/crosspad-eval-`, "x", "", `${OWNER}/crosspad-evalx`]) {
      const m = mk([{ name: n.split("/")[1] ?? n, createdAt: iso(T0 + 1000) }]);
      const r = run(m, [n]);
      expect(r.deleted, n).toEqual([]);
      expect(r.refused, n).toEqual([n]);
      expect(m.calls.some((c) => c[1] === "delete"), n).toBe(false);
    }
    const none = mk([]);
    expect(run(none, [mine], { owner: "" }).refused).toEqual([mine]);
  });
  it("refuses a repo that existed before the run started, and reports that it is still there", () => {
    const m = mk([{ name: "crosspad-eval-demo-abc", createdAt: iso(T0 - 3_600_000) }]);
    const r = run(m, [mine]);
    expect(r.deleted).toEqual([]);
    expect(r.refused).toEqual([mine]);
    expect(m.logs.join("\n")).toMatch(/before this run started/);
    expect(r.problems.join("\n")).toMatch(/exists and was not deleted/);
  });
  it("a failed delete is retried, then reported; a survivor after the last listing is reported", () => {
    const failing = mk([{ name: "crosspad-eval-demo-abc", createdAt: iso(T0 + 10) }], { failDelete: [mine] });
    const r = run(failing, [mine]);
    expect(r.failed).toEqual([mine]);
    expect(failing.calls.filter((c) => c[1] === "delete").length).toBe(3);
    expect(r.problems.join("\n")).toMatch(/could not be deleted/);
    expect(r.problems.join("\n")).toMatch(/STILL EXISTS/);
    const ghost = mk([{ name: "crosspad-eval-demo-abc", createdAt: iso(T0 + 10) }], { keep: ["crosspad-eval-demo-abc"] });
    expect(run(ghost, [mine]).survivors).toEqual([mine]);
  });
  it("nothing recorded exists: nothing to do, no problem", () => {
    const m = mk([{ name: "platform-idf", createdAt: iso(T0) }]);
    expect(run(m, [mine])).toMatchObject({ deleted: [], problems: [], survivors: [] });
  });
});

describe("the sandbox", () => {
  const tmp = "/tmp";
  it("only <tmp>/crosspad-eval-<run>[/platform-idf] counts as a sandbox path", () => {
    expect(isSandboxPath("/tmp/crosspad-eval-ab12", tmp)).toBe(true);
    expect(isSandboxPath("/tmp/crosspad-eval-ab12/platform-idf", tmp)).toBe(true);
    for (const p of ["/tmp", "/tmp/crosspad-eval-ab12/platform-idf/components", "/tmp/other", "/home/someone/GIT/platform-idf", "/tmp/crosspad-eval-", "/", "/tmp/../etc"]) {
      expect(isSandboxPath(p, tmp), p).toBe(false);
    }
  });
  it("clones the main checkout (its own .git), checks out origin/main, points origin at the real remote, borrows each submodule's objects", () => {
    const calls: string[][] = [];
    const sh = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (args.includes("show")) return { status: 0, stdout: '[submodule "a"]\n path = components/a\n url = https://github.com/CrossPad/a.git\n[submodule "b"]\n path = components/b\n url = https://github.com/CrossPad/b.git\n', stderr: "" };
      if (args.includes("rev-parse")) return { status: 0, stdout: "abc123\n", stderr: "" };
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.com/CrossPad/platform-idf.git\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const made: string[] = [];
    const r = createSandbox({ main: "/home/someone/GIT/platform-idf", tmpRoot: tmp, runId: "ab12", sh, exists: (p) => p.endsWith("/a"), mkdir: (p) => made.push(p) });
    expect(r).toEqual({ dir: "/tmp/crosspad-eval-ab12", target: "/tmp/crosspad-eval-ab12/platform-idf" });
    expect(made).toEqual(["/tmp/crosspad-eval-ab12"]);
    const T = "/tmp/crosspad-eval-ab12/platform-idf";
    expect(calls).toContainEqual(["git", "clone", "--local", "--no-checkout", "/home/someone/GIT/platform-idf", T]);
    expect(calls).toContainEqual(["git", "-C", T, "checkout", "--detach", "abc123"]);
    expect(calls).toContainEqual(["git", "-C", T, "remote", "set-url", "origin", "https://github.com/CrossPad/platform-idf.git"]);
    expect(calls.some((c) => c.includes("worktree"))).toBe(false); // nothing registered in the main checkout
    expect(calls.at(-2)).toEqual(["git", "-C", T, "-c", "submodule.a.url=https://github.com/CrossPad/a.git", "submodule", "update", "--init", "--reference", "/home/someone/GIT/platform-idf/.git/modules/components/a", "--", "components/a"]);
    expect(calls.at(-1)).toEqual(["git", "-C", T, "-c", "submodule.b.url=https://github.com/CrossPad/b.git", "submodule", "update", "--init", "--", "components/b"]);
  });
  it("a failing git step is an error naming the step", () => {
    const sh = () => ({ status: 128, stdout: "", stderr: "fatal: bad ref" });
    expect(() => createSandbox({ main: "/m", tmpRoot: tmp, runId: "x1", sh, exists: () => false, mkdir: () => {} })).toThrow(/git rev-parse origin\/main failed: fatal: bad ref/);
  });
  it("removes the sandbox directory; refuses any other path", () => {
    const removed: string[] = [];
    const logs: string[] = [];
    expect(removeSandbox({ tmpRoot: tmp, dir: "/tmp/crosspad-eval-ab12", target: "/tmp/crosspad-eval-ab12/platform-idf", rmDir: (p) => removed.push(p), log: (l) => logs.push(l) })).toBe(true);
    expect(removed).toEqual(["/tmp/crosspad-eval-ab12"]);
    expect(removeSandbox({ tmpRoot: tmp, dir: "/home/someone", target: "/home/someone/GIT/platform-idf", rmDir: (p) => removed.push(p), log: (l) => logs.push(l) })).toBe(false);
    expect(removed).toEqual(["/tmp/crosspad-eval-ab12"]);
    expect(logs.join("\n")).toMatch(/not a sandbox path/);
  });
  it("removal never throws", () => {
    expect(removeSandbox({ tmpRoot: tmp, dir: "/tmp/crosspad-eval-ab12", target: "/tmp/crosspad-eval-ab12/platform-idf", rmDir: () => { throw new Error("busy"); }, log: () => {} })).toBe(false);
  });
  it("the real filesystem: insideSandbox sees a symlink out of a real directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-test-"));
    try {
      const sb = fs.realpathSync(root);
      fs.mkdirSync(path.join(sb, "in"));
      fs.symlinkSync("/etc", path.join(sb, "out"));
      const c = { sandbox: sb, realpath: fs.realpathSync };
      expect(insideSandbox("in/new.txt", sb, c)).toBe(true);
      expect(insideSandbox("out/passwd", sb, c)).toBe(false);
      expect(insideSandbox("out", sb, c)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("restoreBoard", () => {
  const before = { running_slot: "B", app_sha: "sha-before" };
  const io = (states: any[], switched: string[] = []) => {
    let i = 0;
    return { read: () => { const s = states[Math.min(i++, states.length - 1)]; if (s instanceof Error) throw s; return s; }, switchTo: (s: string) => switched.push(s), sleep: () => {}, now: (() => { let t = 0; return () => (t += 1000); })() };
  };
  it("does nothing when the board is where it was", () => {
    const sw: string[] = [];
    const r = restoreBoard(before, io([{ running_slot: "B", app_sha: "sha-before" }], sw));
    expect(r).toMatchObject({ ok: true, switched: false });
    expect(sw).toEqual([]);
  });
  it("switches back when another slot runs, and proves APP_SHA afterwards", () => {
    const sw: string[] = [];
    const r = restoreBoard(before, io([{ running_slot: "A", app_sha: "sha-new" }, new Error("no answer"), { running_slot: "B", app_sha: "sha-before" }], sw));
    expect(sw).toEqual(["B"]);
    expect(r).toMatchObject({ ok: true, switched: true });
  });
  it("fails, saying so, when APP_SHA is not the one from before or the board never answers", () => {
    expect(restoreBoard(before, io([{ running_slot: "A", app_sha: "x" }, { running_slot: "B", app_sha: "other" }])).ok).toBe(false);
    const r = restoreBoard(before, io([new Error("no CDC")]), { waitMs: 5000, stepMs: 1000 });
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/does not answer/);
  });
});

describe("hardening: reader flags, .git, release assets", () => {
  const bash = (c: string) => bashDecision(c, ctx);
  it("sort and uniq are gone, also behind a pipe", () => {
    for (const c of ["sort -o /etc/x a", "sort a", "uniq a", "cat a | sort", "cat a | uniq"]) expect(bash(c).allow, c).toBe(false);
  });
  it("readers refuse flags that are not on their list", () => {
    for (const c of ["ls --hide=x", "ls -Z", "cat --foo a", "cat -v a", "head --follow a", "tail -f a", "tail -F a", "wc --files0-from=/etc/x", "grep --file=/etc/x p", "grep -f /etc/x p", "grep --exclude-from=/etc/x p .", "grep --foo p .", "grep -X p .", "stat --printf=x a", "cut --foo a", "grep --regexp=a --file=b ."]) {
      expect(bash(c).allow, c).toBe(false);
    }
  });
  it("and take the usual ones", () => {
    for (const c of ["ls -la components", "ls -1 --color=never", "cat -n main/a.cpp", "head -n 20 a", "head -20 a", "tail -n20 a", "tail -c 100 a", "wc -l a b", "stat -c %s a", "cut -d, -f2 a", "grep -rn --include=*.cpp REGISTER_APP main", "grep -e foo -n a", "grep --regexp=foo a", "grep -A3 -B 2 foo a", "grep -rn foo ."]) {
      expect(bash(c).allow, c).toBe(true);
    }
    expect(bash("grep -e /etc/passwd a").allow).toBe(true); // a pattern, not a path
    expect(bash("grep -rn foo /etc").allow).toBe(false);
    expect(bash("grep --regexp=x /etc/hosts").allow).toBe(false);
  });
  it("find: any mix of -H/-L/-P/-D x/-O<n>, then every word that is not a primary or a primary's value is a path", () => {
    expect(bash("find -H components -name x").allow).toBe(true);
    expect(bash("find -L -P . -name x").allow).toBe(true);
    expect(bash("find -D tree -O3 components -name x").allow).toBe(true);
    expect(bash("find -O2 -H -D opt -L components main -type f -name '*.cpp' -maxdepth 3").allow).toBe(true);
    expect(bash("find components -newer main/a.cpp").allow).toBe(true);
    expect(bash("find . -type f -o -type d").allow).toBe(true);
    for (const c of [
      "find -H /etc -name x", "find -L / -name x", "find -D tree /etc", "find . /etc -name x", "find . -name x /etc", "find -L -H -P /etc",
      "find -D", "find . -newer /etc/passwd", "find . -samefile /etc/passwd", "find -O2 -H -D opt -L /etc",
      "find . -files0-from /etc/x", "find . -files0-from=/etc/x", "find . -fprint x", "find . -ok rm {} ;", "find . -execdir x", "find . -fls x", "find . -exec x", "find . -delete",
      "find . -fprintf x y", "find . -unknownthing", "find -Z .", "find . -name",
    ]) {
      expect(bash(c).allow, c).toBe(false);
    }
  });
  it("no file tool writes under .git; reading is fine", () => {
    const d = (n: string, i: unknown) => workflowDecision({ tool_name: n, tool_input: i, cwd: CWD }, ctx)!;
    for (const p of [`${CWD}/.git/hooks/pre-commit`, ".git/config", `${CWD}/components/crosspad-x/.git/config`, "a/.git"]) {
      expect(d("Write", { file_path: p }).allow, p).toBe(false);
      expect(d("Edit", { file_path: p }).allow, p).toBe(false);
    }
    expect(d("NotebookEdit", { notebook_path: ".git/x.ipynb" }).allow).toBe(false);
    expect(d("Write", { file_path: ".github/workflows/x.yml" }).allow).toBe(true);
    expect(d("Write", { file_path: "main/gitignore.txt" }).allow).toBe(true);
    expect(d("Read", { file_path: ".git/HEAD" }).allow).toBe(true);
  });
  it("gh release: a tag, never an asset file", () => {
    const R = `-R ${OWNER}/crosspad-eval-demo-abc`;
    expect(bash(`gh release create v0.1.0 ${R}`).allow).toBe(true);
    expect(bash(`gh release create v0.1.0 CrossPad.bin ${R}`).allow).toBe(false);
    expect(bash(`gh release create v0.1.0 /etc/passwd ${R}`).allow).toBe(false);
    expect(bash(`gh release create v0.1.0 components/x.bin ${R}`).allow).toBe(false);
    expect(bash(`gh release view v0.1.0 ${R}`).allow).toBe(true);
    expect(bash(`gh release list ${R}`).allow).toBe(true);
    expect(bash(`gh release list v0.1.0 ${R}`).allow).toBe(false);
  });
});

describe("OS containment", () => {
  it("git runs without system config, hooks or fsmonitor", () => {
    const env = gitHardeningEnv("/tmp/sb/platform-idf");
    const list = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    // an empty credential.helper first resets whatever any other scope listed, then the one helper
    expect(list.filter(([k]) => k === "credential.helper")).toEqual([["credential.helper", ""], ["credential.helper", "!gh auth git-credential"]]);
    expect(list.findIndex(([k]) => k === "credential.helper")).toBe(0);
    expect(Object.fromEntries(list.filter(([k]) => k !== "credential.helper"))).toEqual({
      "core.hooksPath": "/dev/null", "core.fsmonitor": "", "core.sshCommand": "ssh", "core.pager": "cat", "core.askPass": "", "core.editor": "true",
      "sequence.editor": "true", "diff.external": "", "gpg.program": "gpg", "protocol.ext.allow": "never", "safe.directory": "/tmp/sb/platform-idf",
    });
  });
  it("the sandbox block: writes in the sandbox dir, the home directory unreadable but for a short list, credentials named, a short network list, no escape, fails closed", () => {
    const readable = ["/home/u/.espressif", "/home/u/esp", "/home/u/.nvm", "/home/u/.gitconfig"];
    const s = sandboxSettings({ dir: "/tmp/crosspad-eval-ab", home: "/home/u", readable });
    expect(s.enabled).toBe(true);
    expect(s.failIfUnavailable).toBe(true);
    expect(s.allowUnsandboxedCommands).toBe(false);
    expect(s.filesystem.allowWrite).toEqual(["/tmp/crosspad-eval-ab"]);
    expect(s.filesystem.denyRead[0]).toBe("/home/u");
    expect(s.filesystem.allowRead).toEqual(["/tmp/crosspad-eval-ab", ...readable]);
    for (const secret of [".config/gh", ".git-credentials", ".claude", ".claude.json", ".codex", ".gemini", ".npmrc", ".pypirc", ".config/git", ".ssh", ".aws", ".gnupg", "GIT/crosspad-private"]) {
      expect(s.filesystem.denyRead, secret).toContain(`/home/u/${secret}`);
      expect(s.filesystem.allowRead.some((r) => `/home/u/${secret}`.startsWith(r + "/") || r === `/home/u/${secret}`), secret).toBe(false);
    }
    expect(s.network.allowedDomains).toEqual(NETWORK_ALLOW);
    expect(s.network).not.toHaveProperty("allowUnixSockets"); // not allowable by path on Linux, and all of them would reach the keyring
    expect(NETWORK_ALLOW).toContain("github.com");
    expect(NETWORK_ALLOW.some((d) => d.includes("*") || d === "")).toBe(false);
  });
  it("probe: names what is missing, [] when bwrap works", () => {
    const sh = (have: string[], bwrapOk = true) => (cmd: string, args: string[]) => cmd === "which" ? { status: have.includes(args[0]) ? 0 : 1, stdout: "", stderr: "" } : { status: bwrapOk ? 0 : 1, stdout: "", stderr: "Operation not permitted" };
    expect(sandboxProblems(sh(["bwrap", "socat"]))).toEqual([]);
    expect(sandboxProblems(sh(["bwrap"]))[0]).toMatch(/socat is not installed/);
    expect(sandboxProblems(sh([])).length).toBe(2);
    expect(sandboxProblems(sh(["bwrap", "socat"], false))[0]).toMatch(/cannot create a sandbox/);
  });
});

describe("the bot account", () => {
  it("exactly the scenarios that publish to GitHub need it", () => {
    const tasks = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "tasks.json"), "utf8")).tasks.filter((t: { workflow?: boolean }) => t.workflow);
    expect(tasks.filter(needsGithub).map((t: { id: string }) => t.id)).toEqual(["demo-audio-app-private"]);
    expect(needsGithub({ outcome: ["installed", "build_ok"] })).toBe(false);
    expect(needsGithub({ outcome: ["tag"] })).toBe(true);
  });
  it("the token file must exist, be regular and mode 600", () => {
    expect(tokenFileProblem("/f", null)).toMatch(/no token file/);
    expect(tokenFileProblem("/f", { isFile: false, mode: 0o600 })).toMatch(/regular/);
    expect(tokenFileProblem("/f", { isFile: true, mode: 0o100644 })).toMatch(/mode 600 \(it is 644\)/);
    expect(tokenFileProblem("/f", { isFile: true, mode: 0o100640 })).toMatch(/mode 600/);
    expect(tokenFileProblem("/f", { isFile: true, mode: 0o100600 })).toBeNull();
  });
  it("identity comes from GET /user; a bad answer is an error", () => {
    expect(botIdentity({ login: "bot-x", id: 42 })).toEqual({ login: "bot-x", id: 42, name: "bot-x", email: "42+bot-x@users.noreply.github.com" });
    expect("error" in botIdentity({ message: "Bad credentials" })).toBe(true);
    expect("error" in botIdentity({ login: "a b", id: 1 })).toBe(true);
  });
  it("refuses a token that is the operator's own login (any case)", () => {
    expect(botProblem("Op", "op\n")).toMatch(/operator/);
    expect(botProblem("bot", "op")).toBeNull();
    expect(botProblem("bot", null)).toBeNull();
  });
  it("the session env: the bot's token, an empty gh dir, only the bot's git config, no system config", () => {
    const e = botSessionEnv({ token: "T", ghConfigDir: "/sb/tmp/gh", gitConfigFile: "/sb/tmp/gitconfig" });
    expect(e).toEqual({ GH_TOKEN: "T", GH_CONFIG_DIR: "/sb/tmp/gh", GIT_CONFIG_GLOBAL: "/sb/tmp/gitconfig", GIT_CONFIG_NOSYSTEM: "1" });
    const cfg = botGitConfig({ name: "bot-x", email: "42+bot-x@users.noreply.github.com" });
    expect(cfg).not.toContain("helper");
    expect(cfg).toContain("name = bot-x");
    expect(cfg).toContain("email = 42+bot-x@users.noreply.github.com");
    expect(cfg).not.toContain("T");
  });
  it("stale repos: only crosspad-eval-* older than 24 h", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    const repos = [
      { name: "crosspad-eval-old", createdAt: "2026-12-01T00:00:00Z" },
      { name: "crosspad-eval-new", createdAt: "2026-12-02T10:00:00Z" },
      { name: "other-old", createdAt: "2020-01-01T00:00:00Z" },
    ];
    expect(staleEvalRepos(repos, now)).toEqual(["crosspad-eval-old"]);
  });
  it("the token file's folder is a named secret (allowGitConfig is not set: it does not lift the lock on .git/config)", () => {
    const s = sandboxSettings({ dir: "/tmp/x", home: "/home/u" });
    expect(s.filesystem).not.toHaveProperty("allowGitConfig");
    expect(s.filesystem.denyRead).toContain("/home/u/.config/crosspad-eval");
  });
});

describe("the server's jail", () => {
  const home = "/home/u";
  const files = new Set([`${home}/.config/tok/gh-token`, "/var/run/docker.sock", "/run/docker.sock"]);
  const dirs = new Set([`${home}/.local/state/crosspad-hil`, "/run/user/1000/crosspad-hil", "/run/docker", "/tmp/runner/bot-1", `${home}/.nvm`, `${home}/GIT/crosspad-hil`]);
  const kind = (p: string) => (files.has(p) ? "file" : dirs.has(p) ? "dir" : null);
  const jail = (over = {}) => serverJailArgs({ home, sandboxDir: "/tmp/crosspad-eval-ab", sandboxTmp: "/tmp/crosspad-eval-ab/tmp", runtimeDir: "/run/user/1000", readOnlyDirs: ["/tmp/runner/bot-1", `${home}/.nvm`, `${home}/GIT/crosspad-hil`, `${home}/.espressif`], maskFiles: [`${home}/.config/tok/gh-token`], env: { PATH: "/bin", GH_TOKEN: "T" }, kind, command: ["node", "dist/index.js"], ...over });
  const has = (a: string[], ...seq: string[]) => a.some((_, i) => seq.every((x, k) => a[i + k] === x));
  it("every namespace but the network, a new session, a cleared environment with an explicit one", () => {
    const a = jail();
    expect(a.slice(0, 5)).toEqual(["--unshare-all", "--share-net", "--new-session", "--die-with-parent", "--clearenv"]);
    expect(has(a, "--setenv", "PATH", "/bin")).toBe(true);
    expect(has(a, "--setenv", "GH_TOKEN", "T")).toBe(true);
    expect(a.indexOf("--clearenv")).toBeLessThan(a.indexOf("--setenv"));
  });
  it("root read-only, devices through, home and the runtime dir empty but for what is bound back, only four things writable", () => {
    const a = jail();
    expect(a.slice(5, 8)).toEqual(["--ro-bind", "/", "/"]);
    expect(has(a, "--dev-bind", "/dev", "/dev")).toBe(true);
    expect(has(a, "--tmpfs", home)).toBe(true);
    expect(has(a, "--tmpfs", "/run/user/1000")).toBe(true);
    expect(has(a, "--tmpfs", "/run/docker")).toBe(true);
    expect(has(a, "--ro-bind", "/dev/null", "/run/docker.sock")).toBe(true);
    // the tmpfs come before every bind that lands under them
    expect(a.indexOf("--bind")).toBeGreaterThan(a.lastIndexOf("--tmpfs"));
    const binds = a.flatMap((x, i) => (x === "--bind" ? [a[i + 1]] : []));
    expect(binds.sort()).toEqual([`${home}/.local/state/crosspad-hil`, "/run/user/1000/crosspad-hil", "/tmp/crosspad-eval-ab"].sort());
    // only readable entries come back, and only the ones that exist
    expect(has(a, "--ro-bind", `${home}/.nvm`, `${home}/.nvm`)).toBe(true);
    expect(has(a, "--ro-bind", "/tmp/runner/bot-1", "/tmp/runner/bot-1")).toBe(true);
    expect(a).not.toContain(`${home}/.espressif`);
    expect(has(a, "--ro-bind", "/dev/null", `${home}/.config/tok/gh-token`)).toBe(true);
  });
  it("a secret is delivered by a file and a wrapper, never in argv", () => {
    const a = jail({ env: { PATH: "/bin" }, secretFiles: { GH_TOKEN: "/tmp/runner/bot-1/gh-token" } });
    expect(a.join(" ")).not.toContain("ghp_SECRET");
    expect(has(a, "--ro-bind", "/tmp/runner/bot-1/gh-token", `${JAIL_SECRET_DIR}/GH_TOKEN`)).toBe(true);
    expect(a.some((x) => x === "GH_TOKEN" && a[a.indexOf(x) - 1] === "--setenv")).toBe(false);
    const dd = a.indexOf("--", a.indexOf("--chdir"));
    expect(a.slice(dd + 1, dd + 3)).toEqual(["sh", "-c"]);
    expect(a[dd + 3]).toContain(`cat ${JAIL_SECRET_DIR}/GH_TOKEN`);
    expect(a.slice(-2)).toEqual(["node", "dist/index.js"]);
    // the value itself given as an env var is the caller's mistake, and shows: nothing in the builder derives it
    expect(jail({ env: { PATH: "/bin" } }).join(" ")).not.toContain("GH_TOKEN");
  });
  it("every container socket is masked once under its real path (a /var/run symlink to /run is one file)", () => {
    const socks = new Set(["/run/docker.sock", "/var/run/docker.sock", "/run/podman/podman.sock", "/var/run/podman/podman.sock", "/run/user/1000/podman/podman.sock"]);
    const k = (p: string) => (socks.has(p) ? "file" : kind(p));
    const real = (p: string) => p.replace(/^\/var\/run/, "/run");
    const a = jail({ kind: k, realpath: real });
    const masked = a.flatMap((x, i) => (x === "--ro-bind" && a[i + 1] === "/dev/null" ? [a[i + 2]] : []));
    expect(masked.filter((m) => m.endsWith("docker.sock"))).toEqual(["/run/docker.sock"]);
    expect(masked.filter((m) => m.endsWith("podman.sock")).sort()).toEqual(["/run/podman/podman.sock"]);
    expect(masked).not.toContain("/var/run/docker.sock");
  });
  it("the command follows --, after the working directory", () => {
    const a = jail();
    expect(a.slice(-3)).toEqual(["--", "node", "dist/index.js"]);
    expect(has(a, "--chdir", "/tmp/crosspad-eval-ab", "--")).toBe(true);
  });
});

describe("the board outcomes (a fake crosspad-hil)", () => {
  const SHA = "a".repeat(64);
  /** A board whose app list, running app and mixer meters are what the test says. */
  function board(o: { apps?: string[]; startFails?: boolean; sounds?: boolean; soundOnPad?: number; noMix?: boolean; uiShows?: boolean } = {}) {
    const st = { running: null as string | null, pressed: new Set<number>(), log: [] as string[] };
    const hil = (args: string[]) => {
      st.log.push(args.join(" "));
      const [a, b, c] = args;
      if (a === "app" && b === "list") return { apps: o.apps ?? ["Pong", "Eval Demo"], running: st.running };
      if (a === "app" && b === "start") { if (o.startFails) throw new Error("not running after 3s"); st.running = c; return { running: c }; }
      if (a === "app" && b === "stop") { st.running = null; return { ok: true }; }
      if (a === "ui" && b === "snapshot") return { apps: { list: ["Eval Demo"] }, ui: o.uiShows === false ? "Home" : `screen: ${st.running}` };
      if (a === "pad" && b === "press") { st.pressed.add(Number(c)); return { ok: true }; }
      if (a === "pad" && b === "release") { st.pressed.delete(Number(c)); return { ok: true }; }
      if (a === "audio" && b === "level") {
        if (o.noMix) throw new Error("AUDIO_LEVEL: no reply");
        const on = o.sounds !== false && [...st.pressed].some((p) => o.soundOnPad === undefined || p === o.soundOnPad);
        return { left: on ? 0.2665 : 0, right: on ? 0.2665 : 0, amp: true, allowed: true };
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    return { hil, st };
  }
  const run = (b: ReturnType<typeof board>, names = ["app_listed", "app_starts", "app_sounds"]) => checkBoardOutcomes(names, { hil: b.hil, appName: "Eval Demo", sleep: () => {} });

  it("reads the registered name from the app's source", () => {
    expect(registeredAppName("REGISTER_APP_PL(EvalDemo, nullptr, \"a.png\", c, d, nullptr, nullptr, nullptr, 0, \"EvalDemo\")")).toBe("EvalDemo");
    expect(registeredAppName("  REGISTER_APP(MyApp,\n nullptr)")).toBe("MyApp");
    expect(registeredAppName("// nothing")).toBeNull();
  });
  it("listed, started and sounding: all three pass, the app is stopped and the pad released after", () => {
    const b = board();
    const r = run(b);
    expect(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.ok]))).toEqual({ app_listed: true, app_starts: true, app_sounds: true });
    expect(b.st.running).toBeNull();
    expect(b.st.pressed.size).toBe(0);
  });
  it("not listed: the other two cannot pass and nothing is started", () => {
    const b = board({ apps: ["Pong"] });
    const r = run(b);
    expect(r.app_listed.ok).toBe(false);
    expect(r.app_starts.ok).toBe(false);
    expect(r.app_sounds.ok).toBe(false);
    expect(b.st.log.some((l) => l.startsWith("app start"))).toBe(false);
  });
  it("a name match ignores case and spaces", () => {
    const b = board({ apps: ["eval demo"] });
    expect(run(b, ["app_listed"]).app_listed.ok).toBe(true);
  });
  it("listed but it does not start: starts and sounds fail, listed stays", () => {
    const r = run(board({ startFails: true }));
    expect(r.app_listed.ok).toBe(true);
    expect(r.app_starts.ok).toBe(false);
    expect(r.app_starts.detail).toMatch(/not running/);
    expect(r.app_sounds.ok).toBe(false);
  });
  it("running by APP_LIST but not on the screen is not started", () => {
    expect(run(board({ uiShows: false })).app_starts.ok).toBe(false);
  });
  it("silent pads: app_sounds fails and says which pads were tried; the first pad that sounds ends the search (the pad and the level are reported)", () => {
    expect(run(board({ sounds: false })).app_sounds.detail).toMatch(/silent.*pads 0, 1, 2.*15 held/);
    const b = board({ soundOnPad: 4 });
    const r = run(b);
    expect(r.app_sounds.ok).toBe(true);
    expect(r.app_sounds.detail).toMatch(/pad 4 held: output level 0\.0000 -> 0\.2665/);
    expect(b.st.log.filter((l) => l.startsWith("pad press")).length).toBe(5);
    expect(b.st.pressed.size).toBe(0);
  });
  it("the level verb answering nothing is 'not measurable', not a pass", () => {
    const r = run(board({ noMix: true }));
    expect(r.app_sounds.ok).toBe(false);
    expect(r.app_sounds.detail).toMatch(/not measurable/);
  });
  it("a meter that was already loud before the press proves nothing", () => {
    const b = board();
    const hil = (args: string[]) => (args[0] === "audio" ? { left: 0.5, right: 0.5 } : b.hil(args));
    expect(checkBoardOutcomes(["app_listed", "app_starts", "app_sounds"], { hil, appName: "Eval Demo", sleep: () => {} }).app_sounds.ok).toBe(false);
  });

  describe("bringing the sandbox image up", () => {
    const slots = (running: "A" | "B") => ({ lines: [`FWSLOT: slot=A running=${running === "A" ? 1 : 0} state=rolledback`, `FWSLOT: slot=B running=${running === "B" ? 1 : 0} state=confirmed`] });
    it("already running it: nothing is switched", () => {
      const calls: string[] = [];
      const hil = (a: string[]) => { calls.push(a.join(" ")); return a[1] === "APP_SHA" ? { line: `APPSHA: ${SHA}` } : slots("A"); };
      const r = bringUpSandboxImage({ hil, elfSha: SHA, sleep: () => {} });
      expect(r).toMatchObject({ ok: true, switched: false });
      expect(calls.some((c) => c.includes("FW_SWITCH"))).toBe(false);
    });
    it("rolled back: switches to the other slot and checks the sha again", () => {
      let running: "A" | "B" = "B";
      const hil = (a: string[]) => {
        if (a[1] === "APP_SHA") return { line: `APPSHA: ${running === "A" ? SHA : "b".repeat(64)}` };
        if (a[1] === "FW_SLOTS") return slots(running);
        if (a[1] === "FW_SWITCH A") { running = "A"; return { line: "OK" }; }
        throw new Error(a.join(" "));
      };
      expect(bringUpSandboxImage({ hil, elfSha: SHA, sleep: () => {} })).toMatchObject({ ok: true, switched: true });
    });
    it("the other slot does not hold it: fails with the shas", () => {
      let running: "A" | "B" = "B";
      const hil = (a: string[]) => {
        if (a[1] === "APP_SHA") return { line: `APPSHA: ${"c".repeat(64)}` };
        if (a[1] === "FW_SLOTS") return slots(running);
        if (a[1] === "FW_SWITCH A") { running = "A"; return { line: "OK" }; }
        throw new Error(a.join(" "));
      };
      const r = bringUpSandboxImage({ hil, elfSha: SHA, sleep: () => {}, tries: 2 });
      expect(r.ok).toBe(false);
      expect(r.detail).toMatch(/does not run the sandbox image/);
    });
    it("no sha to compare with: fails without touching the board", () => {
      const hil = () => { throw new Error("no board calls"); };
      expect(bringUpSandboxImage({ hil, elfSha: null, sleep: () => {} }).ok).toBe(false);
    });
  });
});

describe("restoring the image the board was found with", () => {
  const FOUND = "f".repeat(64);
  it("shaOf pulls the digest out of an APP_SHA line", () => {
    expect(shaOf(`APPSHA: ${FOUND}`)).toBe(FOUND);
    expect(shaOf("APPSHA: none")).toBeNull();
    expect(shaOf(null)).toBeNull();
  });
  it("findRestoreImage takes the first candidate whose ELF digest is the found one, in order", () => {
    const shas: Record<string, string> = { "/a/build_v2": "1".repeat(64), "/b/build_v2": FOUND, "/c/build_v1": FOUND };
    const r = findRestoreImage({ sha: FOUND, candidates: ["/a/build_v2", "/b/build_v2", "/c/build_v1", "/missing"], elfSha: (d) => shas[d.replace(/\/CrossPad.elf$/, "")] ?? null, exists: (p) => !p.startsWith("/missing") });
    expect(r).toEqual({ dir: "/b/build_v2" });
    expect(findRestoreImage({ sha: FOUND, candidates: ["/a/build_v2"], elfSha: () => "1".repeat(64), exists: () => true })).toBeNull();
    expect(findRestoreImage({ sha: null, candidates: ["/b"], elfSha: () => FOUND, exists: () => true })).toBeNull();
  });
  const slots = (running: "A" | "B", st = "confirmed") => ({ lines: [`FWSLOT: slot=A running=${running === "A" ? 1 : 0} state=${st}`, `FWSLOT: slot=B running=${running === "B" ? 1 : 0} state=${st}`] });
  /** A board with two slots: a flash writes the non-running one and boots it on trial. */
  function board(start: { running: "A" | "B"; A: string; B: string }, o: { flashFails?: boolean; neverConfirms?: boolean } = {}) {
    const st = { ...start, trial: false, flashes: 0, confirms: 0 };
    const hil = (a: string[]) => {
      if (a[1] === "APP_SHA") return { line: `APPSHA: ${st[st.running]}` };
      if (a[1] === "FW_SLOTS") return slots(st.running, st.trial ? "trial" : "confirmed");
      if (a[1] === "FW_CONFIRM") { st.confirms++; if (!o.neverConfirms) st.trial = false; return { line: "OK" }; }
      throw new Error(a.join(" "));
    };
    const flash = (_bin: string) => {
      st.flashes++;
      if (o.flashFails) return { status: 1, out: "boom" };
      const other = st.running === "A" ? "B" : "A";
      st[other] = FOUND; st.running = other; st.trial = true;
      return { status: 0, out: "" };
    };
    return { st, hil, flash };
  }
  const go = (b: ReturnType<typeof board>, before = { running_slot: "B", app_sha: `APPSHA: ${FOUND}` }) => reflashFoundImage({ hil: b.hil, flash: b.flash, bin: "/saved/CrossPad.bin", before, sleep: () => {} });

  it("sandbox image in the running slot: two flashes put the found one back in the slot it ran in", () => {
    const b = board({ running: "B", A: "x".repeat(64), B: "y".repeat(64) });
    const r = go(b);
    expect(r.ok).toBe(true);
    expect(b.st.flashes).toBe(2);
    expect(b.st).toMatchObject({ running: "B", A: FOUND, B: FOUND });
    expect(b.st.confirms).toBeGreaterThan(0);
  });
  it("running the other slot with the right image needs one flash", () => {
    const b = board({ running: "A", A: "x".repeat(64), B: "y".repeat(64) });
    const r = go(b);
    expect(r.ok).toBe(true);
    expect(b.st.flashes).toBe(1);
    expect(b.st.running).toBe("B");
  });
  it("a failing flash is reported with its output, and nothing else is tried", () => {
    const b = board({ running: "B", A: "x".repeat(64), B: "y".repeat(64) }, { flashFails: true });
    const r = go(b);
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/flash exited 1: boom/);
    expect(b.st.flashes).toBe(1);
  });
  it("an image that never confirms is not 'restored'", () => {
    const b = board({ running: "B", A: "x".repeat(64), B: "y".repeat(64) }, { neverConfirms: true });
    expect(go(b).ok).toBe(false);
  });
});
