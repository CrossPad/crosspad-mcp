#!/usr/bin/env bash
# CrossPad environment doctor — read-only. Reports which repos/env/server/registry
# are present and what to do about gaps. Writes nothing.
set -uo pipefail

GIT_DIR="${CROSSPAD_GIT_DIR:-$HOME/GIT}"

ok()   { printf '  \033[32mOK\033[0m   %s\n' "$1"; }
miss() { printf '  \033[31mMISS\033[0m %s\n' "$1"; }
info() { printf '  \033[33m..\033[0m   %s\n' "$1"; }

echo "== CrossPad environment =="

# 1. Node
if command -v node >/dev/null 2>&1; then
  NODE_V="$(node --version)"
  NODE_MAJ="${NODE_V#v}"; NODE_MAJ="${NODE_MAJ%%.*}"
  if [ "${NODE_MAJ:-0}" -ge 20 ]; then ok "Node $NODE_V (>= 20)"
  else miss "Node $NODE_V is < 20 — use Node 20+ (e.g. nvm use 22)"; fi
else
  miss "node not found — install Node >= 20"
fi

# 2. Repos (only those present matter)
repo_check() { # $1 = env var name, $2 = default subdir, $3 = label
  local val="${!1:-$GIT_DIR/$2}"
  if { [ -d "$val/.git" ] || [ -d "$val" ]; } && [ -n "$(ls -A "$val" 2>/dev/null)" ]; then
    ok "$3: $val"
  else
    info "$3 not at $val — set \$$1 if it lives elsewhere"
  fi
}
repo_check CROSSPAD_PC_ROOT      crosspad-pc         "crosspad-pc (PC sim)"
repo_check CROSSPAD_IDF_ROOT     platform-idf        "platform-idf (ESP-IDF)"
repo_check CROSSPAD_ARDUINO_ROOT ESP32-S3            "ESP32-S3 (Arduino)"
repo_check CROSSPAD_CORE_ROOT    crosspad-core       "crosspad-core"
repo_check CROSSPAD_HIL_ROOT     crosspad-hil        "crosspad-hil (Python host tooling)"
repo_check CROSSPAD_GUI_ROOT     crosspad-gui        "crosspad-gui"
# STM32 repo: GitHub name (what `git clone` creates) is CrossPad_STM32_r2;
# older clones used CrossPad_STM32_r20 — fall back to it only if it alone exists.
STM_DIR=CrossPad_STM32_r2
[ ! -d "$GIT_DIR/$STM_DIR" ] && [ -d "$GIT_DIR/CrossPad_STM32_r20" ] && STM_DIR=CrossPad_STM32_r20
repo_check CROSSPAD_STM_ROOT     "$STM_DIR"          "CrossPad_STM32_r2 (STM32)"

# 3. Toolchains (best-effort, informational)
command -v cmake  >/dev/null 2>&1 && ok "cmake present" || info "cmake not found (needed for PC build)"
command -v idf.py >/dev/null 2>&1 && ok "idf.py present" || info "idf.py not on PATH (source ESP-IDF export.sh for firmware build)"
[ -n "${IDF_PATH:-}" ] && ok "IDF_PATH=$IDF_PATH" || info "IDF_PATH unset (auto-detect tries ~/esp/esp-idf)"
[ -n "${VCPKG_ROOT:-}" ] && ok "VCPKG_ROOT=$VCPKG_ROOT" || info "VCPKG_ROOT unset (PC build deps; default ~/vcpkg)"

# 4. crosspad-mcp server: is it registered with Claude?
if command -v claude >/dev/null 2>&1; then
  if claude mcp list 2>/dev/null | grep -qi crosspad; then
    ok "crosspad MCP server registered with Claude"
  else
    miss "crosspad MCP server not registered — run scripts/setup.sh (prefer this over bare 'npx -y crosspad-mcp-server', which has crashed Claude Code's MCP client on some machines — see reference/faq.md)"
  fi
else
  info "claude CLI not found — can't check MCP registration"
fi

# 5. Local server build + staleness (only relevant when run from inside the repo)
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$SKILL_DIR/../.." 2>/dev/null && pwd)"
if [ -f "$REPO_ROOT/package.json" ] && grep -q '"crosspad-mcp-server"' "$REPO_ROOT/package.json" 2>/dev/null; then
  if [ -f "$REPO_ROOT/dist/index.js" ]; then
    ok "server built: $REPO_ROOT/dist/index.js"
    # Best-effort staleness check: any src/ file newer than dist/index.js means
    # `npm run build` hasn't run since — the #1 recurring false alarm in this
    # project ("I fixed it and it's still broken") is a stale dist PLUS a
    # session that was already connected before the rebuild. This can only
    # catch the first half; a restart is still needed after building.
    NEWER_SRC="$(find "$REPO_ROOT/src" -newer "$REPO_ROOT/dist/index.js" -name '*.ts' 2>/dev/null | head -1)"
    if [ -n "$NEWER_SRC" ]; then
      miss "dist/ is STALE — $NEWER_SRC is newer than dist/index.js. Run 'npm run build', then restart any connected Claude Code session (it won't hot-reload)."
    else
      info "dist/ is up to date with src/ — if a fix still doesn't seem to apply, restart the Claude Code session (server keeps old dist in memory until then)"
    fi
  else
    miss "server not built — run 'npm run build' in $REPO_ROOT"
  fi
fi

# 6. The server configured twice for one client (read-only; a client that is not
# installed has no files here and is skipped without a word).
DUP_CHECK='
const fs = require("fs"), path = require("path"), os = require("os");
const home = process.env.HOME || os.homedir();
const tilde = (p) => (p.startsWith(home) ? "~" + p.slice(home.length) : p);
const json = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const has = (o) => !!(o && o.mcpServers && o.mcpServers.crosspad);
const codexCfg = path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "config.toml");
const t3Cfg = path.join(process.env.T3CODE_HOME || path.join(home, ".t3"), "userdata", "settings.json");
const agyCfg = path.join(home, ".gemini", "config", "mcp_config.json");
const agyWs = path.join(process.cwd(), ".agents", "mcp_config.json");
const claudeJson = path.join(home, ".claude.json");
const dup = (client, a, b, remove) => console.log("DUPLICATE: crosspad-mcp is configured twice for " + client + " (" + a + " and " + b + "); remove " + remove);

// Claude Code: the plugin and a manual entry.
let plugin = false;
const inst = json(path.join(home, ".claude", "plugins", "installed_plugins.json"));
const enabled = (json(path.join(home, ".claude", "settings.json")) || {}).enabledPlugins || {};
if (inst && inst.plugins) plugin = Object.keys(inst.plugins).some((k) => /^crosspad@/.test(k) && enabled[k] !== false);
const cj = json(claudeJson);
const manual = [];
if (has(cj)) manual.push(tilde(claudeJson) + " mcpServers");
if (cj && cj.projects) for (const [dir, p] of Object.entries(cj.projects)) if (has(p) && dir === process.cwd()) manual.push(tilde(claudeJson) + " projects mcpServers");
const proj = json(path.join(process.cwd(), ".mcp.json"));
if (has(proj) && !/launch\.mjs/.test(JSON.stringify(proj.mcpServers.crosspad))) manual.push(".mcp.json");
if (plugin) for (const m of manual) dup("Claude Code", "the plugin", m, "the manual entry (claude mcp remove crosspad) or the plugin");
const claudeHas = plugin || manual.length > 0;

// Codex.
let codexHas = false;
try { codexHas = /^[ \t]*(\[mcp_servers\.("?)crosspad\2([\].]|$)|mcp_servers\.crosspad[. =])/m.test(fs.readFileSync(codexCfg, "utf8")); } catch {}

// Antigravity: the global file and the workspace one.
const agyGlobal = has(json(agyCfg)), agyWork = has(json(agyWs));
if (agyGlobal && agyWork) dup("Antigravity", tilde(agyCfg), ".agents/mcp_config.json", "one of them");

// T3 Code and the agent under it: per T3 Code'"'"'s documentation its servers come on top of the agent'"'"'s own (not measured).
if (has(json(t3Cfg))) {
  const under = [];
  if (codexHas) under.push(["Codex", tilde(codexCfg)]);
  if (claudeHas) under.push(["Claude Code", plugin ? "the Claude Code plugin" : manual[0]]);
  if (agyGlobal) under.push(["Antigravity", tilde(agyCfg)]);
  for (const [, where] of under) dup("T3 Code", tilde(t3Cfg), where, "the T3 Code entry");
}
'
node -e "$DUP_CHECK" 2>/dev/null || true

# 7. .mcp.json scan across known repos — flags the npx crash pattern (read-only)
echo
bash "$SKILL_DIR/scripts/fix-mcp-json.sh" || true

echo "== done =="
echo "Next: read reference/install.md (setup) or reference/role-*.md (your role). For trace: swd-tracer skill."
