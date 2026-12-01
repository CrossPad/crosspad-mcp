import { describe, it, expect, afterAll } from "vitest";
import {
  readFileSync, writeFileSync, existsSync, statSync, readdirSync, mkdtempSync, mkdirSync,
  rmSync, realpathSync, chmodSync, symlinkSync, lstatSync, readlinkSync,
} from "node:fs";
import { resolve, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const root = resolve(__dirname, "..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");
const readJson = (p: string) => JSON.parse(read(p));

describe("plugin manifests", () => {
  it("plugin.json is named crosspad and mentions both skills", () => {
    const pj = readJson(".claude-plugin/plugin.json");
    expect(pj.name).toBe("crosspad");
    expect(pj.description).toMatch(/swd-tracer/);
    expect(pj.description).toMatch(/before-after/);
    expect(pj.description).toMatch(/crosspad-game-port/);
    expect(pj.description).toMatch(/onboard|help|getting started/i);
  });

  it("marketplace.json exposes one plugin named crosspad", () => {
    const mp = readJson(".claude-plugin/marketplace.json");
    expect(mp.plugins).toHaveLength(1);
    expect(mp.plugins[0].name).toBe("crosspad");
  });
});

describe("server instructions", () => {
  it("points new sessions at the crosspad skill first", () => {
    const src = read("src/index.ts");
    expect(src).toMatch(/SERVER_INSTRUCTIONS\s*=/);
    const block = src.split("SERVER_INSTRUCTIONS")[1] ?? "";
    // Backticks are escaped in the template literal (\`crosspad\`), so allow
    // backtick/backslash/space between "crosspad" and "skill".
    expect(block).toMatch(/crosspad[`\\ ]+skill first/i);
  });
});

describe("crosspad skill", () => {
  const dir = "skills/crosspad";

  it("SKILL.md has name: crosspad frontmatter and a routing table", () => {
    const md = read(`${dir}/SKILL.md`);
    expect(md).toMatch(/^---[\s\S]*?\nname:\s*crosspad\s*\n[\s\S]*?---/);
    expect(md).toMatch(/reference\/install\.md/);
    expect(md).toMatch(/reference\/faq\.md/);
    expect(md).toMatch(/swd-tracer/);
    expect(md).toMatch(/scripts\/doctor\.sh/);
  });

  it("ships all reference files", () => {
    for (const f of [
      "install.md", "repos.md", "role-user.md", "role-fw-dev.md",
      "role-contributor.md", "tools.md", "faq.md",
    ]) {
      expect(existsSync(resolve(root, dir, "reference", f))).toBe(true);
    }
  });

  it("setup.sh expands an empty array in one form everywhere (unquoted outside, as bash 3.2 wants)", () => {
    const text = readFileSync(resolve(root, dir, "scripts", "setup.sh"), "utf8");
    expect(text.match(/\$\{[A-Z_]+\[@\]\+"\$\{[A-Z_]+\[@\]\}"\}/g)).toHaveLength(4);
    expect(text).not.toMatch(/"\$\{[A-Z_]+\[@\]\+/);
  });

  // Windows has no execute bit: a script there is run as `bash <script>`
  it.skipIf(process.platform === "win32")("ships executable doctor.sh and setup.sh", () => {
    for (const f of ["doctor.sh", "setup.sh"]) {
      const p = resolve(root, dir, "scripts", f);
      expect(existsSync(p)).toBe(true);
      expect(statSync(p).mode & 0o100).toBeTruthy();
    }
  });
});

describe("before-after skill", () => {
  const dir = "skills/before-after";

  it("SKILL.md names itself and routes to both halves", () => {
    const md = read(`${dir}/SKILL.md`);
    expect(md).toMatch(/^---[\s\S]*?\nname:\s*before-after\s*\n[\s\S]*?---/);
    expect(md).toMatch(/reference\/pc-screenshots\.md/);
    expect(md).toMatch(/reference\/esp-perf\.md/);
    // The description is what makes the skill fire at all, so it has to carry
    // the words someone actually types when they want this.
    expect(md).toMatch(/description:[^\n]*regress/i);
  });

  it("ships the reference files", () => {
    for (const f of ["pc-screenshots.md", "esp-perf.md"]) {
      expect(existsSync(resolve(root, dir, "reference", f))).toBe(true);
    }
  });

  it.skipIf(process.platform === "win32")("ships executable scripts for both halves (no execute bit on Windows)", () => {
    for (const f of [
      "sim_ctl.sh", "sim_tour.py", "sim_kit_shot.py",
      "compare_shots.py", "esp_scroll_fps.py", "esp_fps_report.py",
    ]) {
      const p = resolve(root, dir, "scripts", f);
      expect(existsSync(p)).toBe(true);
      expect(statSync(p).mode & 0o100).toBeTruthy();
    }
  });
});

describe("crosspad-game-port skill", () => {
  const dir = "skills/crosspad-game-port";

  it("SKILL.md names itself and says when to fire", () => {
    const md = read(`${dir}/SKILL.md`);
    expect(md).toMatch(/^---[\s\S]*?\nname:\s*crosspad-game-port\s*\n[\s\S]*?---/);
    expect(md).toMatch(/description:[^\n]*port[^\n]*game/i);
    expect(md).toMatch(/scripts\/sim_drive\.py/);
  });

  it.skipIf(process.platform === "win32")("ships the simulator driver, executable (no execute bit on Windows)", () => {
    const p = resolve(root, dir, "scripts", "sim_drive.py");
    expect(existsSync(p)).toBe(true);
    expect(statSync(p).mode & 0o100).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Skills as documents: frontmatter, and text that must follow the server.

const walk = (rel: string): string[] =>
  readdirSync(resolve(root, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(`${rel}/${e.name}`) : [`${rel}/${e.name}`]);
const skillTextFiles = () => walk("skills").filter((f) => f.endsWith(".md"));
const skillFiles = () => walk("skills").filter((f) => f.endsWith("/SKILL.md"));

/**
 * Frontmatter as a strict YAML parser reads it: `key: value` lines, and a plain
 * (unquoted) value may not hold ": " or " #" nor start with an indicator
 * character, which older Antigravity versions refuse to load.
 */
function strictYamlFrontmatter(file: string): Record<string, string> {
  const m = read(file).match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) throw new Error(`${file}: no frontmatter`);
  const out: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([A-Za-z][\w-]*):\s+(.*)$/);
    if (!kv) throw new Error(`${file}: not a key: value line: ${line.slice(0, 60)}`);
    const [, key, raw] = kv;
    const quoted = /^"(?:[^"\\]|\\.)*"$|^'(?:[^']|'')*'$/.test(raw);
    if (!quoted) {
      if (/^[`@%&*!|>{}\[\],#?'"-]/.test(raw)) throw new Error(`${file}: ${key} starts with a YAML indicator`);
      if (/: |:$| #/.test(raw)) throw new Error(`${file}: ${key} has an unquoted ": " or " #"`);
    }
    out[key] = quoted ? raw.slice(1, -1) : raw;
  }
  return out;
}

describe("skills as documents", () => {
  it("every SKILL.md frontmatter is strict YAML with name and description", () => {
    const files = skillFiles();
    expect(files.length).toBe(4);
    for (const f of files) {
      const fm = strictYamlFrontmatter(f);
      expect(typeof fm.name, f).toBe("string");
      expect(typeof fm.description, f).toBe("string");
      expect(fm.description.length, f).toBeGreaterThan(20);
    }
  });

  it("the strict check does catch an unquoted colon", () => {
    const dir = mkdtempSync(join(tmpdir(), "fm-"));
    try {
      mkdirSync(join(dir, "skills"));
      writeFileSync(join(dir, "skills", "SKILL.md"), "---\nname: x\ndescription: Use when: it breaks\n---\nbody\n");
      expect(() => strictYamlFrontmatter(relativeToRoot(join(dir, "skills", "SKILL.md")))).toThrow(/unquoted/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("skills and docs no longer describe toolsets to enable or a resultType field", () => {
    for (const f of [...skillTextFiles(), "docs/USAGE.md", "README.md"])
      expect(read(f), f).not.toMatch(/crosspad_toolsets|action=enable toolset|resultType/);
  });

  it("skills and docs state the tool count that the server has and no stale ones", () => {
    for (const f of [...skillTextFiles(), "docs/USAGE.md", "README.md"]) {
      // Migration tables and "Net: ..." lines record what a count was in an older release.
      const t = read(f).replace(/<details>[\s\S]*?<\/details>/g, "").replace(/^Net: .*$/gm, "");
      expect(t, f).not.toMatch(/\b(28|47|51) tools\b|12 visible|visible (at|when the server) start|only the `core` toolset/);
    }
    expect(read("skills/crosspad/SKILL.md")).toMatch(/52 tools/);
    expect(read("docs/USAGE.md")).toMatch(/52 tools/);
  });

  it("names Node 20 as the floor, as package.json does", () => {
    expect(readJson("package.json").engines.node).toMatch(/20/);
    for (const f of [...skillTextFiles(), "docs/USAGE.md", "README.md", "skills/crosspad/scripts/doctor.sh", "skills/crosspad/scripts/setup.sh"])
      expect(read(f), f).not.toMatch(/Node (>=|≥) ?18|\(>= 18\)|>= 18\./);
  });

  it("install.md has a section for each supported client", () => {
    const md = read("skills/crosspad/reference/install.md");
    for (const c of ["Claude Code", "Codex", "Antigravity", "T3 Code"]) expect(md).toContain(`## ${c}`);
    expect(md).toMatch(/--client antigravity/);
    expect(md).toMatch(/crosspad_confirm/);
    expect(md).toMatch(/enabledTools/);
  });

  it("no committed skill or doc names a path of one machine", () => {
    for (const f of [...skillTextFiles(), "docs/USAGE.md", "README.md"])
      expect(read(f), f).not.toMatch(/\/home\/[a-z]|C:\\Users\\|\/Users\/[A-Za-z]/);
  });
});

// read() resolves against root, and an absolute path resolves to itself
const relativeToRoot = (abs: string) => abs;

// ---------------------------------------------------------------------------
// setup.sh / doctor.sh against a throw-away HOME. Nothing here may touch the
// real home: HOME and every tool-specific home variable point into the temp dir.

describe("setup.sh --client", () => {
  const setup = resolve(root, "skills/crosspad/scripts/setup.sh");
  const doctor = resolve(root, "skills/crosspad/scripts/doctor.sh");
  const skillNames = ["crosspad", "swd-tracer", "before-after", "crosspad-game-port"];
  const cleanup: string[] = [];
  afterAll(() => { for (const d of cleanup) rmSync(d, { recursive: true, force: true }); });

  function sandbox(withClaudeStub = false) {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "cp-setup-")));
    cleanup.push(home);
    const stubDir = join(home, "stub-bin");
    if (withClaudeStub) {
      mkdirSync(stubDir);
      writeFileSync(join(stubDir, "claude"), [
        "#!/bin/sh",
        'echo "$@" >> "$HOME/claude-calls.log"',
        'reg="$HOME/.claude-stub-registered"',
        'case "$1 $2" in',
        '  "mcp list") [ -f "$reg" ] && echo "crosspad: node x - connected"; exit 0 ;;',
        '  "mcp get") [ -f "$reg" ] && { echo "crosspad: stdio node x"; exit 0; }; exit 1 ;;',
        '  "mcp add") : > "$reg"; exit 0 ;;',
        "esac",
        "exit 0", ""].join("\n"), { mode: 0o755 });
    }
    const entry = join(home, "srv", "dist", "index.js");
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "// fake server entry\n");
    const env = {
      // on Windows bash is Git Bash, found through the runner's own PATH
      PATH: process.platform === "win32"
        ? [withClaudeStub ? stubDir : "", dirname(process.execPath), process.env.PATH ?? ""].filter(Boolean).join(";")
        : `${withClaudeStub ? stubDir + ":" : ""}${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home, CODEX_HOME: "", T3CODE_HOME: "", XDG_CONFIG_HOME: "", CROSSPAD_GIT_DIR: join(home, "GIT"),
      CROSSPAD_MCP_ENTRY: entry,
    } as Record<string, string>;
    const run = (script: string, ...args: string[]) =>
      spawnSync("bash", [script, ...args], { env, cwd: home, encoding: "utf8", timeout: 30_000 });
    return { home, entry, run };
  }

  const clients = {
    codex: { file: ".codex/config.toml" },
    antigravity: { file: ".gemini/config/mcp_config.json" },
    t3: { file: ".t3/userdata/settings.json" },
  } as const;

  for (const [client, { file }] of Object.entries(clients)) {
    describe(client, () => {
      it("writes a direct node entry, links the four skills, and refuses to overwrite", () => {
        const { home, entry, run } = sandbox();
        const first = run(setup, "--client", client, "--yes");
        expect(first.status, first.stderr + first.stdout).toBe(0);
        const cfg = join(home, file);
        const text = readFileSync(cfg, "utf8");
        if (client === "codex") {
          expect(text).toContain("[mcp_servers.crosspad]");
          expect(text).toContain('command = "node"');
          expect(text).toContain(`args = [${JSON.stringify(entry)}]`);
        } else {
          const e = JSON.parse(text).mcpServers.crosspad;
          expect(e.command).toBe("node");
          expect(e.args).toEqual([entry]);
        }
        for (const n of skillNames) {
          const md = join(home, ".agents/skills", n, "SKILL.md");
          expect(existsSync(md), md + "\n" + first.stdout + first.stderr).toBe(true);
          if (process.platform === "win32") {
            // setup.sh copies on Windows (a symlink needs Developer Mode) and marks the copy as its own
            expect(existsSync(join(home, ".agents/skills", n, ".crosspad-mcp-copy")), md).toBe(true);
          } else {
            expect(realpathSync(md).startsWith(realpathSync(resolve(root, "skills"))), md).toBe(true);
          }
        }
        const second = run(setup, "--client", client, "--yes");
        expect(second.status, second.stdout).toBe(1);
        expect(second.stdout).toMatch(/crosspad/);
        expect(readFileSync(cfg, "utf8")).toBe(text);
      });

      it("keeps an unrelated server in the file and does not touch a skill that is not ours", () => {
        const { home, run } = sandbox();
        const cfg = join(home, file);
        mkdirSync(dirname(cfg), { recursive: true });
        const other = client === "codex"
          ? 'model = "x"\n\n[mcp_servers.other]\ncommand = "other"\nargs = ["a"]\n'
          : JSON.stringify({ mcpServers: { other: { command: "other", args: ["a"] } }, keep: [1, 2] }, null, 2) + "\n";
        writeFileSync(cfg, other);
        mkdirSync(join(home, ".agents/skills/crosspad"), { recursive: true });
        writeFileSync(join(home, ".agents/skills/crosspad/SKILL.md"), "mine\n");
        const r = run(setup, "--client", client, "--yes");
        expect(r.status, r.stdout + r.stderr).toBe(0);
        const text = readFileSync(cfg, "utf8");
        if (client === "codex") {
          expect(text.startsWith(other)).toBe(true);
          expect(text).toContain("[mcp_servers.crosspad]");
        } else {
          const j = JSON.parse(text);
          expect(j.mcpServers.other).toEqual({ command: "other", args: ["a"] });
          expect(j.keep).toEqual([1, 2]);
          expect(j.mcpServers.crosspad.command).toBe("node");
        }
        expect(readFileSync(join(home, ".agents/skills/crosspad/SKILL.md"), "utf8")).toBe("mine\n");
        expect(r.stdout).toMatch(/not ours|left alone/);
        expect(existsSync(join(home, ".agents/skills/swd-tracer/SKILL.md"))).toBe(true);
      });

      it("--skills-only links the skills and writes no config", () => {
        const { home, run } = sandbox();
        const r = run(setup, "--client", client, "--skills-only", "--yes");
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(existsSync(join(home, file))).toBe(false);
        expect(existsSync(join(home, ".agents/skills/crosspad/SKILL.md"))).toBe(true);
      });
    });
  }

  it("a JSON file it cannot rewrite faithfully is left alone: snippet printed, exit 2", () => {
    const { home, run } = sandbox();
    const cfg = join(home, clients.t3.file);
    mkdirSync(dirname(cfg), { recursive: true });
    const odd = '{ // comments are not JSON\n  "a": 1 }\n';
    writeFileSync(cfg, odd);
    const r = run(setup, "--client", "t3", "--yes");
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/"crosspad"/);
    expect(readFileSync(cfg, "utf8")).toBe(odd);
  });

  it("an empty mcp_config.json (what agy leaves behind) is filled, not refused", () => {
    const { home, run } = sandbox();
    const cfg = join(home, clients.antigravity.file);
    mkdirSync(dirname(cfg), { recursive: true });
    writeFileSync(cfg, "");
    expect(run(setup, "--client", "antigravity", "--yes").status).toBe(0);
    expect(JSON.parse(readFileSync(cfg, "utf8")).mcpServers.crosspad.command).toBe("node");
  });

  it("claude: registers once with a direct node command, then exits 1 and changes nothing", () => {
    const { home, entry, run } = sandbox(true);
    const first = run(setup, "--client", "claude", "--yes");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    const log = readFileSync(join(home, "claude-calls.log"), "utf8");
    expect(log).toContain(`mcp add crosspad -- node ${entry}`);
    const before = log;
    const second = run(setup, "--client", "claude", "--yes");
    expect(second.status, second.stdout).toBe(1);
    expect(second.stdout).toMatch(/already registered/);
    expect(readFileSync(join(home, "claude-calls.log"), "utf8").includes("mcp add", before.length)).toBe(false);
  });

  it("claude --skills-only links into ~/.claude/skills and never calls claude", () => {
    const { home, run } = sandbox(true);
    const r = run(setup, "--client", "claude", "--skills-only", "--yes");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(home, ".claude/skills/crosspad/SKILL.md"))).toBe(true);
    expect(existsSync(join(home, ".agents"))).toBe(false);
    expect(existsSync(join(home, "claude-calls.log"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("a JSON config keeps its file mode (POSIX mode bits)", () => {
    const { home, run } = sandbox();
    const cfg = join(home, clients.t3.file);
    mkdirSync(dirname(cfg), { recursive: true });
    writeFileSync(cfg, "{}\n", { mode: 0o600 });
    chmodSync(cfg, 0o600);
    expect(run(setup, "--client", "t3", "--yes").status).toBe(0);
    expect(statSync(cfg).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(cfg))).toEqual(["settings.json"]);
  });

  describe("codex TOML that already names or inlines crosspad", () => {
    const cases: Record<string, [string, number]> = {
      "single-quoted header": ["[mcp_servers.'crosspad']\ncommand = \"x\"\n", 1],
      "single-quoted key under [mcp_servers]": ["[mcp_servers]\n'crosspad' = { command = \"x\" }\n", 1],
      "spaced dotted key at root": ['mcp_servers . crosspad . command = "x"\n', 1],
      "spaces inside the header": ['[ mcp_servers . crosspad ]\ncommand = "x"\n', 1],
      "dotted key of another server at root": ['mcp_servers.other.command = "x"\n', 2],
      "inline mcp_servers with crosspad single-quoted": ["mcp_servers = { 'crosspad' = { command = \"x\" } }\n", 1],
      "key under [mcp_servers]": ['[mcp_servers]\ncrosspad = { command = "x" }\n', 1],
      "inline mcp_servers with crosspad": ['mcp_servers = { crosspad = { command = "x" } }\n', 1],
      "dotted keys": ['mcp_servers.crosspad.command = "x"\n', 1],
      "quoted table": ['[mcp_servers."crosspad"]\ncommand = "x"\n', 1],
      "inline mcp_servers without it": ['mcp_servers = { other = { command = "x" } }\n', 2],
    };
    for (const [name, [toml, code]] of Object.entries(cases)) {
      it(name, () => {
        const { home, run } = sandbox();
        const cfg = join(home, clients.codex.file);
        mkdirSync(dirname(cfg), { recursive: true });
        writeFileSync(cfg, toml);
        const r = run(setup, "--client", "codex", "--yes");
        expect(r.status, r.stdout).toBe(code);
        expect(readFileSync(cfg, "utf8")).toBe(toml);
      });
    }
    for (const other of ['[mcp_servers.crosspad-other]\ncommand = "x"\n', '[mcp_servers."crosspad2"]\ncommand = "x"\n']) {
      it(`another server (${other.split("\n")[0]}) still lets the table be appended`, () => {
        const { home, run } = sandbox();
        const cfg = join(home, clients.codex.file);
        mkdirSync(dirname(cfg), { recursive: true });
        writeFileSync(cfg, other);
        const r = run(setup, "--client", "codex", "--yes");
        expect(r.status, r.stdout).toBe(0);
        const text = readFileSync(cfg, "utf8");
        expect(text.startsWith(other)).toBe(true);
        expect(text).toContain("[mcp_servers.crosspad]");
      });
    }
    it("an unreadable config.toml is never appended to (exit 2, snippet printed)", () => {
      const { home, run } = sandbox();
      mkdirSync(join(home, clients.codex.file), { recursive: true }); // a directory where the file should be
      const r = run(setup, "--client", "codex", "--yes");
      expect(r.status).toBe(2);
      expect(r.stdout).toMatch(/\[mcp_servers\.crosspad\]/);
    });
  });

  describe("a config that cannot be edited safely is refused, not guessed at", () => {
    for (const q of ['"""', "'''"]) {
      it(`codex: a ${q} string in a file that mentions mcp_servers is refused (exit 2), byte for byte untouched`, () => {
        const { home, run } = sandbox();
        const cfg = join(home, clients.codex.file);
        mkdirSync(dirname(cfg), { recursive: true });
        // the header-looking line inside the string would reset a line-based reader's table state
        const toml = `notes = ${q}\n[mcp_servers.crosspad]\n${q}\n[mcp_servers.other]\ncommand = "x"\n`;
        writeFileSync(cfg, toml);
        const r = run(setup, "--client", "codex", "--yes");
        expect(r.status, r.stdout).toBe(2);
        expect(r.stdout).toMatch(/Cannot tell whether .* can take a new table safely/);
        expect(r.stdout).toMatch(/Not changed/);
        expect(readFileSync(cfg, "utf8")).toBe(toml);
      });
    }
    it("codex: a multi-line string in a file that never mentions mcp_servers still lets the table be appended", () => {
      const { home, run } = sandbox();
      const cfg = join(home, clients.codex.file);
      mkdirSync(dirname(cfg), { recursive: true });
      const toml = 'notes = """\nhello\n"""\n';
      writeFileSync(cfg, toml);
      expect(run(setup, "--client", "codex", "--yes").status).toBe(0);
      expect(readFileSync(cfg, "utf8").startsWith(toml)).toBe(true);
    });
    it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("a JSON config whose directory cannot be created exits 2 with the script's message, not 1", () => {
      const { home, run } = sandbox();
      const parent = join(home, ".gemini");
      mkdirSync(parent);
      chmodSync(parent, 0o555); // .gemini/config cannot be created inside it
      try {
        const r = run(setup, "--client", "antigravity", "--yes");
        expect(r.status, r.stdout + r.stderr).toBe(2);
        expect(r.stdout).toMatch(/could not write .*mcp_config\.json/);
        expect(r.stdout).toContain('"crosspad"');
      } finally { chmodSync(parent, 0o755); }
    });
  });

  // creating a symlink needs Developer Mode or an elevated shell on Windows
  it.skipIf(process.platform === "win32")("a symlinked JSON config stays a symlink and its target is the file that changes", () => {
    const { home, run } = sandbox();
    const cfg = join(home, clients.antigravity.file);
    const target = join(home, "dotfiles", "mcp_config.json");
    mkdirSync(dirname(cfg), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify({ mcpServers: { other: { command: "o" } } }, null, 2) + "\n");
    symlinkSync(target, cfg);
    const r = run(setup, "--client", "antigravity", "--yes");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lstatSync(cfg).isSymbolicLink()).toBe(true);
    const j = JSON.parse(readFileSync(target, "utf8"));
    expect(j.mcpServers.other).toEqual({ command: "o" });
    expect(j.mcpServers.crosspad.command).toBe("node");
    expect(readdirSync(dirname(target))).toEqual(["mcp_config.json"]);
  });

  it.skipIf(process.platform === "win32")("a dangling symlink is not replaced: snippet printed, exit 2", () => {
    const { home, run } = sandbox();
    const cfg = join(home, clients.t3.file);
    mkdirSync(dirname(cfg), { recursive: true });
    const gone = join(home, "nowhere", "settings.json");
    symlinkSync(gone, cfg);
    const r = run(setup, "--client", "t3", "--yes");
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/"crosspad"/);
    expect(lstatSync(cfg).isSymbolicLink()).toBe(true);
    expect(readlinkSync(cfg)).toBe(gone);
    expect(existsSync(gone)).toBe(false);
  });

  it("rejects an unknown client", () => {
    const { run } = sandbox();
    expect(run(setup, "--client", "emacs", "--yes").status).toBe(2);
  });

  it("doctor.sh reports a server configured in T3 Code and in the agent under it", () => {
    const { home, run } = sandbox(true);
    expect(run(setup, "--client", "t3", "--yes").status).toBe(0);
    expect(run(setup, "--client", "codex", "--yes").status).toBe(0);
    const r = run(doctor);
    expect(r.stdout).toMatch(
      /DUPLICATE: crosspad-mcp is configured twice for T3 Code \(.*settings\.json and .*config\.toml\); remove the T3 Code entry/);
    // a clean sandbox says nothing of the kind, and skips clients that are not installed
    const clean = sandbox(true);
    expect(clean.run(doctor).stdout).not.toMatch(/DUPLICATE/);
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  it("doctor.sh reports a plugin plus a manual entry for Claude Code", () => {
    const { home, run } = sandbox(true);
    mkdirSync(join(home, ".claude/plugins"), { recursive: true });
    writeFileSync(join(home, ".claude/plugins/installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "crosspad@crosspad": [{ scope: "user" }] } }));
    writeFileSync(join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { crosspad: { command: "node", args: ["x"] } } }));
    const r = run(doctor);
    expect(r.stdout).toMatch(
      /DUPLICATE: crosspad-mcp is configured twice for Claude Code \(the plugin and .*\.claude\.json mcpServers\); remove /);
  });
});
