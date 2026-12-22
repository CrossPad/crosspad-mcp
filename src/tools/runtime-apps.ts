// Runtime apps (crosspad-pc docs/runtime-apps.md): folders installed into a
// running or stopped CrossPad. Installing and removing go through its command
// line, never the control port, which every local user can reach.
import fs from "fs";
import path from "path";
import { CROSSPAD_PC_ROOT, resolveSimBinary, simWorkDir, instanceProfile } from "../config.js";
import { runArgvStream } from "../utils/exec.js";
import { HilError } from "../hil/daemon.js";
import { allowedRoots, realpathLoose, ALLOWED_PATHS_ENV, PATH_NOT_ALLOWED } from "../utils/paths.js";
import { isSimulatorRunning, sendRemoteCommand } from "../utils/remote-client.js";
import { binaryHasOption } from "./build.js";

export interface RuntimeAppsArgs {
  action: "list" | "install" | "remove" | "new" | "update" | "sync";
  app_name?: string;
  path?: string;
  port?: number;
  instance?: string;
  binary?: string;
}

type Payload = Record<string, unknown>;

const fail = (action: string, code: string, message: string, hint?: string): Payload =>
  ({ success: false, action, platform: "runtime", error: { code, message, ...(hint ? { hint } : {}) }, ts: Date.now() });
const done = (action: string, result: Payload, next?: string): Payload =>
  ({ success: true, action, platform: "runtime", result, ...(next ? { next: [next] } : {}), ts: Date.now() });

/**
 * An app is a program that will run with the user's rights: its folder lies in
 * the allowed roots, without the temp-dir scratch names every user can write.
 */
function appPath(given: string): string {
  const resolved = realpathLoose(given);
  if (allowedRoots().some((root) => resolved === root || resolved.startsWith(root + path.sep))) return resolved;
  throw new HilError(PATH_NOT_ALLOWED, `path="${given}" resolves to ${resolved}, which is outside every allowed root.`, `Allowed: ${allowedRoots().join(", ")}; add yours with ${ALLOWED_PATHS_ENV}.`);
}

/** `CrossPad <option> [value]`: one of the command line's app verbs, which ends at once. */
async function commandLine(a: RuntimeAppsArgs, option: string, value?: string): Promise<{ ok: boolean; lines: string[] } | Payload> {
  const exe = resolveSimBinary(a.binary);
  if (!fs.existsSync(exe)) return fail(a.action, "NO_BINARY", `no CrossPad at ${exe}`, "crosspad_build platform=pc, or install CrossPad");
  // A build without the option would start a simulator instead of answering.
  if (!binaryHasOption(exe, option)) return fail(a.action, "TOO_OLD", `${exe} has no ${option}`, "rebuild or update crosspad-pc");
  const env = {
    ...process.env,
    // These verbs need no devices: keep the start-up noise and the sound card out of it.
    CROSSPAD_NO_MIDI: "1",
    CROSSPAD_AUDIO: "off",
    ...(a.instance ? { CROSSPAD_PROFILE_DIR: instanceProfile(a.instance) } : {}),
  } as Record<string, string>;
  const lines: string[] = [];
  const r = await runArgvStream(exe, value === undefined ? [option] : [option, value], simWorkDir(), (_s, l) => { lines.push(l); }, 60_000, undefined, env);
  return { ok: r.success, lines };
}

/** The Python example of the checkout under a new id and name. */
export function newApp(a: RuntimeAppsArgs, checkout: string = CROSSPAD_PC_ROOT): Payload {
  if (!a.app_name || !a.path) return fail("new", "INVALID_ARGS", "new needs app_name (the id) and path (the folder to create)");
  if (!/^[a-z0-9_-]{1,32}$/.test(a.app_name)) return fail("new", "INVALID_ARGS", "a runtime app's id is 1-32 of a-z 0-9 - _");
  const template = path.join(checkout, "sdk", "examples", "hello");
  if (!fs.existsSync(template)) return fail("new", "NO_TEMPLATE", `no example at ${template}`, "needs a crosspad-pc checkout with runtime apps (CROSSPAD_PC_ROOT)");
  const dir = appPath(a.path);
  if (fs.existsSync(dir)) return fail("new", "EXISTS", `${dir} already exists`);
  fs.cpSync(template, dir, { recursive: true });
  const file = path.join(dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
  const name = a.app_name.replace(/(^|[-_])(\w)/g, (_m, sep, c) => (sep ? " " : "") + c.toUpperCase());
  fs.writeFileSync(file, JSON.stringify({ ...manifest, id: a.app_name, name }, null, 2) + "\n");
  return done("new", { path: dir, name, files: fs.readdirSync(dir) }, `edit ${path.join(dir, "main.py")}, then crosspad_apps platform=runtime action=install path=${dir}`);
}

export async function runRuntimeApps(a: RuntimeAppsArgs): Promise<Payload> {
  switch (a.action) {
    case "new":
      return newApp(a);
    case "list": {
      // A running CrossPad says more: each app's state and its last lines.
      if (!a.instance && !a.binary && (await isSimulatorRunning(a.port))) {
        const { ok, ...r } = await sendRemoteCommand({ cmd: "runtime_apps" }, { port: a.port });
        if (ok) return done("list", r);
      }
      const r = await commandLine(a, "--list-apps");
      if (!("lines" in r)) return r;
      // --list-apps: "<id> process|native <name> <version or why not>".
      return done("list", { installed: (r as { lines: string[] }).lines.filter((l) => /^\S+\s+(process|native)\s/.test(l)) });
    }
    case "install":
    case "remove": {
      const value = a.action === "install" ? a.path && appPath(a.path) : a.app_name;
      if (!value) return fail(a.action, "INVALID_ARGS", a.action === "install" ? "install needs path: the app's folder or a .zip of it" : "remove needs app_name");
      const r = await commandLine(a, a.action === "install" ? "--install-app" : "--remove-app", value);
      if (!("lines" in r)) return r;
      // Its answer is the last thing it says; libraries may talk before it.
      const output = (r as { lines: string[] }).lines.filter((l) => l.trim()).slice(-3).join("\n");
      return (r as { ok: boolean }).ok ? done(a.action, { output }) : fail(a.action, "REFUSED", output || "CrossPad refused");
    }
    default:
      return fail(a.action, "INVALID_ARGS", "runtime apps have list, new, install and remove");
  }
}
