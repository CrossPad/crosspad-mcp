export const EVAL_PREFIX: string;
export const OUTCOMES: string[];
export const TAG: string;
export interface Decision { allow: boolean; why?: string; record?: string[] }
export interface PathCtx { sandbox: string; realpath: (p: string) => string }
export interface ShellCtx extends PathCtx { owner: string; cwd: string; remoteUrl: (dir: string, remote: string) => string | null }
export const appIdFor: (scenario: string, runId: string) => string;
export const repoNameFor: (scenario: string, runId: string) => string;
export function fillPrompt(prompt: string, v: { repo: string; app: string; sandbox: string; owner?: string }): string;
export function isEvalSlug(slug: unknown, owner: string): boolean;
export function isEvalUrl(url: unknown, owner: string): boolean;
export function insideSandbox(p: unknown, cwd: string, ctx: PathCtx): boolean;
export function splitCommand(command: unknown): { error?: string; segments?: { words: string[]; op: string }[] };
export function bashDecision(command: string, ctx: ShellCtx): Decision;
export function workflowToolDecision(tool: string, input: Record<string, unknown> | undefined, ctx: PathCtx & { owner: string }): Decision | null;
export function workflowDecision(ev: { tool_name: string; tool_input?: any; cwd?: string }, ctx: ShellCtx): Decision | null;
export function parseGitmodules(text: string | null): { name: string; path: string; url: string }[];
export function hilPassed(calls: { tool: string; input?: any; is_error?: boolean; result_text?: string }[], scenario?: string): boolean;
export interface OutcomeIo {
  gh: (args: string[]) => { status: number; stdout: string };
  readFile: (p: string) => string | null;
  mtimeMs: (p: string) => number | null;
  isDir: (p: string) => boolean;
  sha256File: (p: string) => string | null;
  sizeOf?: (p: string) => number | null;
  grepTree: (dir: string, re: RegExp) => boolean;
}
export function checkOutcomes(names: string[], f: { owner: string; repoName: string; appId: string; installApp?: string; sandbox: string; startedMs: number; calls: any[]; appShaBoard: string | null; io: OutcomeIo }): Record<string, { ok: boolean; detail: string }>;
export function deleteEvalRepos(o: { recorded: Iterable<string>; owner: string; startedMs: number; gh: (args: string[]) => { status: number; stdout: string }; log: (line: string) => void; sleep?: (ms: number) => void; tries?: number }): { deleted: string[]; refused: string[]; failed: string[]; survivors: string[]; problems: string[] };
export const ghNotFound: (text: unknown) => boolean;
export function isSandboxPath(p: string, tmpRoot: string): boolean;
export function createSandbox(o: { main: string; tmpRoot: string; runId: string; sh: (cmd: string, args: string[], cwd?: string) => { status: number; stdout: string; stderr: string }; exists: (p: string) => boolean; mkdir: (p: string) => void }): { dir: string; target: string };
export function removeSandbox(o: { tmpRoot: string; dir: string; target: string; rmDir: (p: string) => void; log: (s: string) => void }): boolean;
export function restoreBoard(before: { running_slot: string | null; app_sha: string | null }, io: { read: () => any; switchTo: (slot: string) => void; sleep: (ms: number) => void; now?: () => number }, opts?: { waitMs?: number; stepMs?: number }): { ok: boolean; switched: boolean; state?: any; detail: string };
export function gitHardeningEnv(safeDirectory: string): Record<string, string>;
export const NETWORK_ALLOW: string[];
export function sandboxSettings(o: { dir: string; home: string; readable?: string[]; extraWrite?: string[] }): { enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean; filesystem: { allowWrite: string[]; allowRead: string[]; denyRead: string[]}; network: { allowedDomains: string[] } };
export function sandboxProblems(sh: (cmd: string, args: string[]) => { status: number; stdout: string; stderr: string }): string[];
export function ghDecision(args: string[], cwd: string, ctx: ShellCtx): Decision;
export function gitDecision(args: string[], cwd: string, ctx: ShellCtx): Decision;
export const GITHUB_OUTCOMES: string[];
export const needsGithub: (task: { outcome?: string[] }) => boolean;
export function tokenFileProblem(file: string, st: { isFile: boolean; mode: number } | null): string | null;
export function botIdentity(user: any): { login: string; id: number; name: string; email: string } | { error: string };
export const botProblem: (botLogin: string, operatorLogin: string | null) => string | null;
export const botGitConfig: (bot: { name: string; email: string }) => string;
export const botSessionEnv: (o: { token: string; ghConfigDir: string; gitConfigFile: string }) => Record<string, string>;
export function staleEvalRepos(repos: { name: string; createdAt: string }[], nowMs: number, hours?: number): string[];
export const SECRET_PATHS: string[];
export function serverJailArgs(o: { home: string; sandboxDir: string; sandboxTmp: string; runtimeDir: string; readOnlyDirs?: string[]; maskFiles?: string[]; env?: Record<string, string>; secretFiles?: Record<string, string>; realpath?: (p: string) => string; kind: (p: string) => "dir" | "file" | null; command: string[] }): string[];
export const JAIL_SECRET_DIR: string;
export function originUrl(readFile: (p: string) => string | null, dir: string): string | null;
export const registeredAppName: (source: string | null) => string | null;
export function bringUpSandboxImage(o: { hil: (a: string[]) => any; elfSha: string | null; sleep: (ms: number) => void; tries?: number }): { ok: boolean; switched: boolean; detail: string };
export function checkBoardOutcomes(names: string[], f: { hil: (a: string[]) => any; appName: string | null; sleep: (ms: number) => void; pads?: number[] }): Record<string, { ok: boolean; detail: string }>;
export const BOARD_OUTCOMES: string[];
export const shaOf: (text: string | null | undefined) => string | null;
export function findRestoreImage(o: { sha: string | null; candidates: string[]; elfSha: (p: string) => string | null; exists: (p: string) => boolean }): { dir: string } | null;
export function reflashFoundImage(o: { hil: (a: string[]) => any; flash: (bin: string) => { status: number; out: string }; bin: string; before: { app_sha: string | null; running_slot: string | null }; sleep: (ms: number) => void; maxFlashes?: number; confirmTries?: number }): { ok: boolean; flashes?: number; detail: string };
