#!/usr/bin/env bash
# CrossPad assisted setup: registers the crosspad-mcp server with one AI coding
# client and links the CrossPad skills where that client looks for them.
#
#   setup.sh [--client claude|codex|antigravity|t3] [--skills-only] [--yes]
#
# Idempotent and non-destructive: an existing `crosspad` server entry is never
# overwritten (the script prints what it would write and exits 1), a skill that
# is not ours is left alone, and the rest of a client's config file is kept as
# it is. Exit codes: 0 done, 1 something already there / prerequisite missing,
# 2 bad usage or a config file this script cannot edit safely (the snippet to
# paste is printed instead).
#
# Without --client the script behaves as it always did: Claude Code.
set -uo pipefail

YES=0
CLIENT=claude
SKILLS_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) YES=1 ;;
    --skills-only) SKILLS_ONLY=1 ;;
    --client) shift; CLIENT="${1:-}" ;;
    --client=*) CLIENT="${1#--client=}" ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "ERROR: unknown option $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done
case "$CLIENT" in
  claude|codex|antigravity|t3) ;;
  *) echo "ERROR: --client must be one of claude, codex, antigravity, t3 (got '$CLIENT')" >&2; exit 2 ;;
esac

ask() { # $1 = prompt, $2 = default; echoes the answer
  local ans
  if [ "$YES" = "1" ]; then echo "$2"; return; fi
  read -r -p "$1 [$2]: " ans
  echo "${ans:-$2}"
}

# -P: resolve symlinks, so running this through a linked skill folder still finds
# the real skills directory (and never links a folder to itself).
SKILL_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
SKILLS_SRC="$(cd -P "$SKILL_DIR/.." && pwd -P)"

# --- helpers ---------------------------------------------------------------

# Where each client looks for skills. Antigravity (>= 1.5.16) and Codex both read
# ~/.agents/skills; Claude Code reads ~/.claude/skills (the plugin brings its own).
skills_target_dir() {
  case "$CLIENT" in
    claude) echo "$HOME/.claude/skills" ;;
    *)      echo "$HOME/.agents/skills" ;;
  esac
}

is_windows() { case "$(uname -s 2>/dev/null)" in MINGW*|MSYS*|CYGWIN*) return 0 ;; *) return 1 ;; esac; }

# Link (copy on Windows) each skill folder into the client's skills dir.
# Never replaces anything: a link we made is "already there", anything else is
# left alone and said so.
link_skills() {
  local dest name src dst cur
  dest="$(skills_target_dir)"
  mkdir -p "$dest" || { echo "ERROR: cannot create $dest" >&2; return 1; }
  for name in crosspad swd-tracer before-after crosspad-game-port; do
    src="$SKILLS_SRC/$name"
    dst="$dest/$name"
    [ -f "$src/SKILL.md" ] || continue
    if [ -L "$dst" ]; then
      cur="$(readlink "$dst")"
      if [ "$cur" = "$src" ]; then echo "  skill $name: already linked"
      else echo "  skill $name: $dst is a link to $cur, not ours - left alone"; fi
    elif [ -e "$dst" ]; then
      if [ -e "$dst/.crosspad-mcp-copy" ]; then echo "  skill $name: already copied"
      else echo "  skill $name: $dst exists and is not ours - left alone"; fi
    elif is_windows; then
      cp -R "$src" "$dst" && : > "$dst/.crosspad-mcp-copy" && echo "  skill $name: copied to $dst"
    else
      ln -s "$src" "$dst" && echo "  skill $name: linked $dst -> $src"
    fi
  done
}

# Repo paths the server should know (only ones that exist are passed on).
ENV_KV=()
collect_env() {
  local GIT_DIR PC_ROOT IDF_ROOT ARDUINO_ROOT STM_ROOT STM_DIR
  GIT_DIR="${CROSSPAD_GIT_DIR:-$HOME/GIT}"
  PC_ROOT="$(ask 'crosspad-pc repo path'      "$GIT_DIR/crosspad-pc")"
  IDF_ROOT="$(ask 'platform-idf repo path'    "$GIT_DIR/platform-idf")"
  ARDUINO_ROOT="$(ask 'ESP32-S3 repo path'    "$GIT_DIR/ESP32-S3")"
  # STM32 repo: GitHub name (what `git clone` creates) is CrossPad_STM32_r2;
  # older clones used CrossPad_STM32_r20 - fall back to it only if it alone exists.
  STM_DIR=CrossPad_STM32_r2
  [ ! -d "$GIT_DIR/$STM_DIR" ] && [ -d "$GIT_DIR/CrossPad_STM32_r20" ] && STM_DIR=CrossPad_STM32_r20
  STM_ROOT="$(ask 'CrossPad_STM32_r2 repo path' "$GIT_DIR/$STM_DIR")"
  [ -d "$PC_ROOT" ]      && ENV_KV+=("CROSSPAD_PC_ROOT=$PC_ROOT")
  [ -d "$IDF_ROOT" ]     && ENV_KV+=("CROSSPAD_IDF_ROOT=$IDF_ROOT")
  [ -d "$ARDUINO_ROOT" ] && ENV_KV+=("CROSSPAD_ARDUINO_ROOT=$ARDUINO_ROOT")
  [ -d "$STM_ROOT" ]     && ENV_KV+=("CROSSPAD_STM_ROOT=$STM_ROOT")
  return 0
}

# A launch target that is not bare npx: npx has been observed to crash Claude
# Code's MCP client (stdio pollution) and a stdio server that needs more than
# ~3 s to start is better launched by its installed file. Prefer a local dev
# checkout if this script runs from inside one; otherwise a stable global copy.
NODE_TARGET=""
resolve_target() {
  local dev
  if [ -n "${CROSSPAD_MCP_ENTRY:-}" ]; then
    NODE_TARGET="$CROSSPAD_MCP_ENTRY"
    return 0
  fi
  dev="$(cd "$SKILLS_SRC/.." 2>/dev/null && pwd || true)"
  if [ -n "$dev" ] && [ -f "$dev/package.json" ] \
     && grep -q '"crosspad-mcp-server"' "$dev/package.json" 2>/dev/null \
     && [ -f "$dev/dist/index.js" ]; then
    NODE_TARGET="$dev/dist/index.js"
    echo "Using local dev build: $NODE_TARGET"
  else
    local stable="$HOME/.local/crosspad-mcp"
    NODE_TARGET="$stable/node_modules/crosspad-mcp-server/dist/index.js"
    if [ ! -f "$NODE_TARGET" ]; then
      echo "Installing a stable local copy to $stable ..."
      npm i --prefix "$stable" crosspad-mcp-server@latest \
        || { echo "ERROR: npm install failed" >&2; return 1; }
    fi
  fi
}

# JSON config (Antigravity, T3 Code): add mcpServers.crosspad. Parses the file
# and writes it back only when re-serialising reproduces the file byte for byte
# (so nothing else in it moves); otherwise prints the snippet and exits 2.
# Exit: 0 written, 1 a crosspad entry exists, 2 cannot edit safely.
JSON_EDIT='
const fs = require("fs"), path = require("path");
const [file, target, ...kv] = process.argv.slice(1);
const entry = { command: "node", args: [target] };
if (kv.length) entry.env = Object.fromEntries(kv.map((s) => [s.slice(0, s.indexOf("=")), s.slice(s.indexOf("=") + 1)]));
const snippet = JSON.stringify({ mcpServers: { crosspad: entry } }, null, 2);
const manual = (why) => { console.log(why + "\n  Add this by hand to " + file + " (inside \"mcpServers\"):\n" + snippet); process.exit(2); };
// Work on the real file: a symlinked config (a dotfile manager, a shared file)
// must stay a symlink and its target must be the one that changes.
let real = file;
try { real = fs.realpathSync(file); }
catch (e) {
  if (e.code !== "ENOENT") manual("cannot resolve " + file + ": " + e.message);
  let link = false; try { fs.lstatSync(file); link = true; } catch {}
  if (link) manual(file + " is a symlink to a file that does not exist, so it is not touched.");
}
let text = ""; try { text = fs.readFileSync(real, "utf8"); } catch (e) { if (e.code !== "ENOENT") manual("cannot read " + file + ": " + e.message); }
let doc;
if (text.trim() === "") doc = {};
else { try { doc = JSON.parse(text); } catch (e) { manual(file + " is not plain JSON (" + e.message + "), so it is not rewritten."); } }
if (doc === null || typeof doc !== "object" || Array.isArray(doc)) manual(file + " does not hold a JSON object.");
if (doc.mcpServers !== undefined && (doc.mcpServers === null || typeof doc.mcpServers !== "object" || Array.isArray(doc.mcpServers))) manual(file + ": mcpServers is not an object.");
if (doc.mcpServers && doc.mcpServers.crosspad !== undefined) {
  console.log("A crosspad server is already configured in " + file + ":\n" + JSON.stringify(doc.mcpServers.crosspad, null, 2) + "\nSetup would write:\n" + JSON.stringify(entry, null, 2) + "\nNot overwritten. Edit or remove the entry yourself, then re-run.");
  process.exit(1);
}
let indent = "  ";
if (text.trim() !== "") {
  const m = text.match(/^([ \t]+)"/m); if (m) indent = m[1];
  if (JSON.stringify(doc, null, indent) !== text.replace(/\r?\n$/, "")) manual(file + " has formatting that rewriting would change.");
}
doc.mcpServers = Object.assign({}, doc.mcpServers, { crosspad: entry });
const out = JSON.stringify(doc, null, indent) + (text === "" || /\n$/.test(text) ? "\n" : "");
// Temp file next to the real file, then rename onto it: a crash or a full disk
// leaves the original as it was. The mode of an existing file is kept; the temp
// name is unique per run and only a temp file this run created is removed.
const tmp = real + ".crosspad-tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
let created = false;
try {
  fs.mkdirSync(path.dirname(real), { recursive: true });
  let mode = 0o644;
  try { mode = fs.statSync(real).mode & 0o7777; } catch {}
  const fd = fs.openSync(tmp, "wx", mode);
  created = true;
  try { fs.writeSync(fd, out); fs.fchmodSync(fd, mode); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, real);
} catch (e) {
  if (created) { try { fs.unlinkSync(tmp); } catch {} }
  manual("could not write " + file + " (" + e.message + "); it is unchanged.");
}
console.log("  wrote mcpServers.crosspad to " + file);
'

# Codex: append a [mcp_servers.crosspad] table; the rest of the file is not rewritten.
TOML_BLOCK='
const [target, ...kv] = process.argv.slice(1);
let b = "[mcp_servers.crosspad]\ncommand = \"node\"\nargs = [" + JSON.stringify(target) + "]\n";
if (kv.length) b += "\n[mcp_servers.crosspad.env]\n" + kv.map((s) => s.slice(0, s.indexOf("=")) + " = " + JSON.stringify(s.slice(s.indexOf("=") + 1))).join("\n") + "\n";
process.stdout.write(b);
'

# Exit 0: no crosspad server and appending a table is valid; 1: one is there
# (any of the TOML spellings); 2: the file cannot be read or has an inline
# `mcp_servers = {...}` that an appended table would make invalid TOML, or a
# multi-line string next to mcp_servers (the reader does not track those).
TOML_CHECK='
const fs = require("fs");
let t; try { t = fs.readFileSync(process.argv[1], "utf8"); } catch (e) { process.exit(e.code === "ENOENT" ? 0 : 2); }
const SQ = String.fromCharCode(39), DQ = String.fromCharCode(34), MS = "mcp_servers";
// The reader below works line by line and does not track multi-line strings:
// a header-looking line inside one would be taken for a table. Refuse when the
// file has such a string and talks about mcp_servers at all.
if (t.includes(MS) && (t.includes(DQ + DQ + DQ) || t.includes(SQ + SQ + SQ))) process.exit(2);
// Conservative on purpose: a false "already there" only makes setup refuse, a
// false "absent" would append a table that breaks the user config.
const strip = (l) => { let q = ""; for (let i = 0; i < l.length; i++) { const c = l[i]; if (q) { if (c === q) q = ""; } else if (c === SQ || c === DQ) q = c; else if (c === "#") return l.slice(0, i); } return l; };
const keyEnd = (l) => { let q = ""; for (let i = 0; i < l.length; i++) { const c = l[i]; if (q) { if (c === q) q = ""; } else if (c === SQ || c === DQ) q = c; else if (c === "=") return i; } return -1; };
const parsePath = (s) => {
  const out = []; let i = 0; const n = s.length;
  for (;;) {
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) return null;
    let seg; const c = s[i];
    if (c === SQ || c === DQ) { const j = s.indexOf(c, i + 1); if (j < 0) return null; seg = s.slice(i + 1, j); i = j + 1; }
    else { const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i)); if (!m) return null; seg = m[0]; i += seg.length; }
    out.push(seg);
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) return out;
    if (s[i] !== ".") return null;
    i++;
  }
};
let table = "", refuse = false;
for (const raw of t.split(/\r?\n/)) {
  const l = strip(raw).trim();
  if (l === "") continue;
  if (l[0] === "[") {
    const dbl = l.startsWith("[[");
    const m = dbl ? /^\[\[(.*)\]\]$/.exec(l) : /^\[(.*)\]$/.exec(l);
    const segs = m ? parsePath(m[1]) : null;
    if (!segs) { if (l.includes(MS)) refuse = true; table = "o"; continue; }
    if (segs[0] === MS) {
      if (segs.length > 1 && segs[1] === "crosspad") process.exit(1);
      if (dbl) refuse = true;
      table = segs.length === 1 ? "ms" : "msx";
    } else table = "o";
    continue;
  }
  const eq = keyEnd(l);
  if (eq < 0) continue;
  const segs = parsePath(l.slice(0, eq));
  if (!segs) { if (l.slice(0, eq).includes(MS)) refuse = true; continue; }
  if (table === "" && segs[0] === MS) {
    if (segs[1] === "crosspad") process.exit(1);
    if (segs.length === 1 && /(^|[^\w-])crosspad($|[^\w-])/.test(l.slice(eq + 1))) process.exit(1);
    refuse = true;
  } else if (table === "ms" && segs[0] === "crosspad") process.exit(1);
}
process.exit(refuse ? 2 : 0);
'

write_toml() {
  local cfg="$1" block rc
  block="$(node -e "$TOML_BLOCK" -- "$NODE_TARGET" ${ENV_KV[@]+"${ENV_KV[@]}"})"
  node -e "$TOML_CHECK" -- "$cfg"; rc=$?
  if [ "$rc" = "1" ]; then
    echo "A crosspad server is already configured in $cfg. Setup would append:"
    echo "$block"
    echo "Not overwritten. Edit or remove the table yourself, then re-run."
    return 1
  elif [ "$rc" != "0" ]; then
    echo "Cannot tell whether $cfg can take a new table safely (unreadable, mcp_servers written inline, or a multi-line string in it)."
    echo "Not changed. Add this by hand:"
    echo "$block"
    return 2
  fi
  mkdir -p "$(dirname "$cfg")" || return 2
  if [ -s "$cfg" ]; then
    [ -n "$(tail -c1 "$cfg")" ] && printf '\n' >> "$cfg"
    printf '\n' >> "$cfg"
  fi
  printf '%s\n' "$block" >> "$cfg" || return 2
  echo "  appended [mcp_servers.crosspad] to $cfg"
}

# --- run -------------------------------------------------------------------

echo "== CrossPad setup ($CLIENT) =="

# 1. Node check (hard requirement)
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node is required (>= 20). Install it (e.g. via nvm) and re-run." >&2
  exit 1
fi

# 2. Skills only: link and stop.
if [ "$SKILLS_ONLY" = "1" ]; then
  link_skills || exit 1
  echo "== done =="
  exit 0
fi

# 3. Codex, Antigravity, T3 Code: write the server entry, then link the skills.
if [ "$CLIENT" != "claude" ]; then
  collect_env
  resolve_target || exit 1
  case "$CLIENT" in
    codex)       CFG="${CODEX_HOME:-$HOME/.codex}/config.toml" ;;
    antigravity) CFG="$HOME/.gemini/config/mcp_config.json" ;;
    t3)          CFG="${T3CODE_HOME:-$HOME/.t3}/userdata/settings.json" ;;
  esac
  echo "Server entry: node $NODE_TARGET"
  if [ "$CLIENT" = "codex" ]; then write_toml "$CFG"; RC=$?
  else node -e "$JSON_EDIT" -- "$CFG" "$NODE_TARGET" ${ENV_KV[@]+"${ENV_KV[@]}"}; RC=$?
  fi
  [ "$RC" -ne 0 ] && exit "$RC"
  echo "Skills:"
  link_skills || exit 1
  echo "== done =="
  case "$CLIENT" in
    codex)       echo "Start a new Codex session, then ask it to run crosspad_doctor." ;;
    antigravity) echo "Restart agy (or the Antigravity app), then ask it to run crosspad_doctor." ;;
    t3)          echo "T3 Code hands its own servers to the agent it runs only per its documentation; if crosspad_doctor is missing there, configure the agent itself (setup.sh --client claude|codex|antigravity). See reference/install.md." ;;
  esac
  exit 0
fi

# 4. Claude Code: the registration the script has always done.
if ! command -v claude >/dev/null 2>&1; then
  echo "claude CLI not found. Install Claude Code, then re-run — or add the server"
  echo "manually via a .mcp.json (see reference/install.md)."
  exit 1
fi

# Already registered?
if claude mcp list 2>/dev/null | grep -qi crosspad; then
  echo "A crosspad MCP server is already registered with Claude Code:"
  claude mcp get crosspad 2>/dev/null || claude mcp list 2>/dev/null | grep -i crosspad
  echo "Not changed. (Re-add with different env? Remove first: claude mcp remove crosspad)"
  exit 1
fi

collect_env
ENV_ARGS=()
for kv in ${ENV_KV[@]+"${ENV_KV[@]}"}; do ENV_ARGS+=(--env "$kv"); done
resolve_target || exit 1

echo "Registering crosspad MCP server (via node, not npx)..."
claude mcp add crosspad "${ENV_ARGS[@]+"${ENV_ARGS[@]}"}" -- node "$NODE_TARGET"

# Offer to fix other repos' .mcp.json if any use the crash-prone npx pattern
echo
echo "Checking other CrossPad repos' .mcp.json for the same npx issue..."
bash "$SKILL_DIR/scripts/fix-mcp-json.sh" || true
FIX_ANS="$(ask 'Rewrite any repos found above to the safe pattern now?' 'y')"
if [ "$FIX_ANS" = "y" ] || [ "$FIX_ANS" = "Y" ]; then
  bash "$SKILL_DIR/scripts/fix-mcp-json.sh" --fix
fi

echo "== done =="
echo "Restart Claude Code, then run scripts/doctor.sh to verify."
