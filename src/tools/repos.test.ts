// The workspace overview of crosspad_repo_status: which repos exist, which are cloned, how a cloned one is set up.
import { vi } from "vitest";

const ws = vi.hoisted(() => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crosspad-mcp-repos-"));
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, stdio: "ignore" });
  const idf = path.join(root, "platform-idf");
  fs.mkdirSync(path.join(idf, "build_v2"), { recursive: true });
  fs.mkdirSync(path.join(idf, "build_v1"), { recursive: true });
  fs.mkdirSync(path.join(idf, "build_tmp"), { recursive: true });
  fs.writeFileSync(path.join(idf, "crosspad.local.json"), JSON.stringify({ board: "v2" }));
  fs.writeFileSync(
    path.join(idf, ".gitmodules"),
    ["components/crosspad-core", "components/crosspad-gui", "components/crosspad-sampler", "components/crosspad-arrange", "main/app/pong", "third_party/other"]
      .map((p) => `[submodule "${p}"]\n\tpath = ${p}\n\turl = ../x\n`).join(""),
  );
  fs.mkdirSync(path.join(idf, "components", "crosspad-core"), { recursive: true });
  fs.writeFileSync(path.join(idf, "components", "crosspad-core", ".git"), "gitdir: ../../.git/modules/crosspad-core\n");
  git(idf, "init", "-q"); git(idf, "add", ".gitmodules", "crosspad.local.json"); git(idf, "commit", "-q", "-m", "idf");
  const stm = path.join(root, "stm");
  fs.mkdirSync(path.join(stm, "build", "Debug"), { recursive: true });
  git(stm, "init", "-q");
  const hil = path.join(root, "crosspad-hil"); // exists, but is no git checkout
  fs.mkdirSync(hil);
  const known = [
    { name: "platform-idf", role: "ESP-IDF firmware", path: idf, path_source: "env" as const },
    { name: "stm32-r20", role: "STM32 co-processor", path: stm, path_source: "default" as const },
    { name: "crosspad-hil", role: "HIL suite", path: hil, path_source: "default" as const },
    { name: "ESP32-S3", role: "Arduino firmware", path: path.join(root, "ESP32-S3"), path_source: "default" as const },
    { name: "crosspad-core", role: "portable core", path: path.join(root, "crosspad-core"), path_source: "default" as const },
  ];
  return { root, idf, stm, hil, known };
});

vi.mock("../config.js", async (orig) => ({
  ...(await orig<typeof import("../config.js")>()),
  CROSSPAD_PC_ROOT: ws.root + "/absent-pc",
  CROSSPAD_IDF_ROOT: ws.idf,
  getRepos: () => ({ "platform-idf": ws.idf, "stm32-r20": ws.stm }),
  getKnownRepos: () => ws.known,
}));

import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import { crosspadReposStatus } from "./repos.js";

afterAll(() => fs.rmSync(ws.root, { recursive: true, force: true }));

describe("crosspad_repo_status workspace overview", () => {
  it("lists every known repo, cloned or not, with role, path and where the path came from", async () => {
    const r = await crosspadReposStatus();
    expect(r.known_repos.map((k) => [k.name, k.cloned, k.path_source])).toEqual([
      ["platform-idf", true, "env"],
      ["stm32-r20", true, "default"],
      ["crosspad-hil", false, "default"], // a folder without .git is not a checkout
      ["ESP32-S3", false, "default"],
      ["crosspad-core", false, "default"],
    ]);
    expect(r.known_repos[0].role).toBe("ESP-IDF firmware");
    expect(r.known_repos[3].path).toBe(ws.root + "/ESP32-S3");
  });

  it("platform-idf config: build dirs, the remembered board, the app count (framework submodules excluded)", async () => {
    const idf = (await crosspadReposStatus()).known_repos.find((k) => k.name === "platform-idf")!;
    expect(idf.config).toEqual({ build_dirs: ["build_v1", "build_v2"], board: "v2", apps: 3 });
  });

  it("stm32-r20 config: the presets that have a build dir; a missing repo has no config", async () => {
    const r = await crosspadReposStatus();
    expect(r.known_repos.find((k) => k.name === "stm32-r20")!.config).toEqual({ build_presets: ["Debug"] });
    expect(r.known_repos.find((k) => k.name === "ESP32-S3")!.config).toBeUndefined();
  });

  it("the summary counts the cloned repos and names the missing ones", async () => {
    expect((await crosspadReposStatus()).summary).toBe(
      "2 of 5 CrossPad repos cloned (missing: crosspad-hil, ESP32-S3; as submodules only: crosspad-core (in platform-idf))",
    );
  });

  it("a repo checked out only as a submodule names the repos that carry it", async () => {
    const r = await crosspadReposStatus();
    expect(r.known_repos.find((k) => k.name === "crosspad-core")!.submodule_in).toEqual(["platform-idf"]);
    expect(r.known_repos.find((k) => k.name === "ESP32-S3")!.submodule_in).toBeUndefined();
  });

  it("keeps the existing fields", async () => {
    const r = await crosspadReposStatus();
    expect(r.repos.map((x) => x.name).sort()).toEqual(["platform-idf", "stm32-r20"]);
    expect(r.crosspad_pc_mode).toBe("unknown");
    expect(r.submodule_sync).toEqual({});
  });
});
