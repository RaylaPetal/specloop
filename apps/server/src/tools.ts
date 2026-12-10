import { presetOf, TOOL_IDS, type AgentPhase, type ChangeType, type MachineCheck, type ToolId, type ToolStatus } from "@specloop/shared";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { TOOLS_BIN, TOOLS_DIR } from "./paths.js";
import { exec } from "./shell.js";

/**
 * Puts the folder Specloop installs its tools into on PATH, after the user's own entries so a tool they installed
 * themselves wins. Done once when this module loads, so setup, agent sessions and `openspec` calls all see it.
 */
function useToolsBin() {
  const parts = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  if (!parts.includes(TOOLS_BIN)) process.env.PATH = [...parts, TOOLS_BIN].join(delimiter);
}
useToolsBin();

/** The full path of an executable on PATH, or null. Looks at files only, so it never starts the program. */
export function findOnPath(cmd: string): string | null {
  const win = process.platform === "win32";
  const exts = win ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, cmd + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

const NO_NPM = "npm was not found. Install Node.js (it includes npm) from https://nodejs.org, then run setup again";

/**
 * Installs an npm package into Specloop's own tools folder (`npm install --prefix`): no global install, so no sudo
 * and the user's global packages are left alone. The desktop app supplies a bundled npm when the machine has none.
 */
const npmInstall = (pkg: string) => async (): Promise<[string, string[]] | null> => {
  if (!findOnPath("npm")) return null;
  return ["npm", ["install", "--prefix", TOOLS_DIR, "--no-audit", "--no-fund", "--loglevel=error", `${pkg}@latest`]];
};

/**
 * AI tooling Specloop installs on this machine and wires into its own agent sessions only:
 * the user's global Claude Code / Codex configuration is never modified.
 */
interface ToolDef {
  label: string;
  purpose: string;
  required: boolean;
  /** argv that prints a version (exit 0) when the tool is installed. */
  probe?: [string, string[]];
  /** For a tool that can't be asked for its version without starting it: installed when this command is on PATH. */
  locate?: { cmd: string; pkg: string };
  /** Validates the probe output, to catch a different program with the same name. */
  looksRight?: (out: string) => boolean;
  install: () => Promise<[string, string[]] | null>;
  installHint: string;
}

const has = (cmd: string) => exec(cmd, ["--version"], { cwd: homedir(), timeoutMs: 15_000 }).then(() => true, () => false);

const TOOLS: Record<ToolId, ToolDef> = {
  openspec: {
    label: "OpenSpec",
    purpose: "Spec format and CLI for proposal, specs, design and tasks; validates and archives changes",
    required: true,
    probe: ["openspec", ["--version"]],
    install: npmInstall("@fission-ai/openspec"),
    installHint: `${NO_NPM}, or install it yourself: npm install -g @fission-ai/openspec@latest`,
  },
  codegraph: {
    label: "CodeGraph",
    purpose: "Pre-indexed code graph over MCP: symbols, callers, impact, so agents explore with fewer tool calls",
    required: false,
    probe: ["codegraph", ["--version"]],
    install: npmInstall("@colbymchenry/codegraph"),
    installHint: `${NO_NPM}, or install it yourself: npm install -g @colbymchenry/codegraph@latest`,
  },
  rtk: {
    label: "RTK",
    purpose: "Compacts command output (git, tests, builds) before it reaches the model, saving tokens",
    required: false,
    probe: ["rtk", ["--version"]],
    // A different crate is also called rtk; the right one has `rtk gain`.
    looksRight: (out) => /^rtk\s/i.test(out.trim()),
    install: async () => ((await has("cargo")) ? ["cargo", ["install", "--locked", "--git", "https://github.com/rtk-ai/rtk"]] : null),
    installHint: "cargo install --locked --git https://github.com/rtk-ai/rtk (needs Rust), or see https://github.com/rtk-ai/rtk",
  },
  context7: {
    label: "Context7",
    purpose: "Up-to-date library and framework docs over MCP",
    required: false,
    // Run without arguments it starts serving, so it's found by its command instead (no npm needed).
    locate: { cmd: "context7-mcp", pkg: "@upstash/context7-mcp" },
    install: npmInstall("@upstash/context7-mcp"),
    installHint: `${NO_NPM}, or install it yourself: npm install -g @upstash/context7-mcp@latest`,
  },
};

async function probe(id: ToolId): Promise<{ installed: boolean; version: string }> {
  const t = TOOLS[id];
  if (t.locate) {
    if (!findOnPath(t.locate.cmd)) return { installed: false, version: "" };
    return { installed: true, version: packageVersion(t.locate.pkg) };
  }
  if (!t.probe) return { installed: false, version: "" };
  try {
    const out = await exec(t.probe[0], t.probe[1], { cwd: homedir(), timeoutMs: 20_000 });
    if (t.looksRight && !t.looksRight(out)) return { installed: false, version: "" };
    const version = out.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] ?? out.split("\n")[0].trim();
    return { installed: true, version };
  } catch {
    return { installed: false, version: "" };
  }
}

/** The version of a package in Specloop's tools folder, or "" when it was installed elsewhere. */
function packageVersion(pkg: string): string {
  try {
    return (JSON.parse(readFileSync(join(TOOLS_DIR, "node_modules", pkg, "package.json"), "utf8")) as { version?: string }).version ?? "";
  } catch {
    return "";
  }
}

/** The programs Specloop needs from this computer. Looks at PATH only, so it is instant and starts nothing. */
/**
 * Windows: the Git Bash that belongs to the git on PATH (`<git root>\bin\bash.exe`), wherever Git was installed
 * (Program Files, Scoop, winget, a portable copy). Not just any bash.exe: System32's is WSL's.
 */
export function gitBash(): string | null {
  const roots: string[] = [];
  const g = findOnPath("git");
  if (g) for (let d = dirname(g), i = 0; i < 3; i++, d = dirname(d)) roots.push(d);
  roots.push(join(homedir(), "scoop", "apps", "git", "current"));
  for (const env of ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA"]) {
    const base = process.env[env];
    if (base) roots.push(join(base, "Git"), join(base, "Programs", "Git"));
  }
  for (const r of roots) for (const b of [join(r, "bin", "bash.exe"), join(r, "usr", "bin", "bash.exe")]) if (existsSync(b)) return b;
  return null;
}

/** Oldest git Specloop works with: conflict checks use `git merge-tree --write-tree` (git 2.38). */
export const MIN_GIT: [number, number] = [2, 38];

/** "git version 2.43.0.windows.1" → [2, 43]. */
export function parseGitVersion(out: string): [number, number] | null {
  const m = out.match(/(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export async function machineStatus(): Promise<MachineCheck[]> {
  const check = (id: MachineCheck["id"], label: string, purpose: string, required: boolean, fix: string): MachineCheck => {
    const path = findOnPath(id);
    const bundled = id === "npm" && !!path && process.env.SPECLOOP_BUNDLED_NPM === "1";
    return { id, label, purpose, required, found: !!path, detail: bundled ? "bundled with Specloop" : (path ?? ""), fix };
  };
  const gitCheck = check("git", "Git", "Branches and worktrees for every change", true, "Install Git from https://git-scm.com/downloads, then restart Specloop");
  if (gitCheck.found) {
    const v = parseGitVersion(await exec("git", ["--version"], { cwd: homedir(), timeoutMs: 10_000 }).catch(() => ""));
    if (v && (v[0] < MIN_GIT[0] || (v[0] === MIN_GIT[0] && v[1] < MIN_GIT[1]))) {
      gitCheck.found = false;
      gitCheck.detail = `git ${v.join(".")} at ${gitCheck.detail} is too old`;
      gitCheck.fix = `Update Git to ${MIN_GIT.join(".")} or newer (https://git-scm.com/downloads), then restart Specloop`;
    }
    if (process.platform === "win32" && !process.env.CLAUDE_CODE_GIT_BASH_PATH && !gitBash()) {
      gitCheck.found = false;
      gitCheck.detail = `${gitCheck.detail}: no Git Bash next to it, which Claude needs to run commands`;
      gitCheck.fix = "Install Git for Windows (it includes Git Bash) from https://git-scm.com/downloads, then restart Specloop";
    }
  }
  return [
    gitCheck,
    check("npm", "npm", "Installs OpenSpec, CodeGraph and Context7 during project setup", true, "Install Node.js (it includes npm) from https://nodejs.org, then restart Specloop"),
    check("gh", "GitHub CLI", "Pull requests and GitHub issues (optional)", false, "Install it from https://cli.github.com, then run gh auth login"),
    check("cargo", "Rust (cargo)", "Installs RTK (optional)", false, "Install Rust from https://rustup.rs"),
  ];
}

let cache: { at: number; list: ToolStatus[] } | null = null;

export async function toolStatus(fresh = false): Promise<ToolStatus[]> {
  if (!fresh && cache && Date.now() - cache.at < 30_000) return cache.list;
  const list = await Promise.all(
    TOOL_IDS.map(async (id): Promise<ToolStatus> => {
      const t = TOOLS[id];
      const [p, cmd] = await Promise.all([probe(id), t.install()]);
      return {
        id,
        label: t.label,
        purpose: t.purpose,
        required: t.required,
        ...p,
        canInstall: !!cmd,
        install: cmd ? [cmd[0], ...cmd[1]].join(" ") : t.installHint,
      };
    }),
  );
  cache = { at: Date.now(), list };
  return list;
}

const installing = new Map<ToolId, Promise<ToolStatus>>();

/** Installs one tool if missing. Throws with the installer's error output on failure. */
export function installTool(id: ToolId): Promise<ToolStatus> {
  const running = installing.get(id);
  if (running) return running;
  const job = (async () => {
    const current = (await toolStatus(true)).find((t) => t.id === id)!;
    if (current.installed) return current;
    if (process.env.SPECLOOP_SKIP_TOOL_INSTALL) throw new Error(`Not installing ${TOOLS[id].label} (SPECLOOP_SKIP_TOOL_INSTALL is set)`);
    const cmd = await TOOLS[id].install();
    if (!cmd) throw new Error(`Can't install ${TOOLS[id].label} automatically. ${TOOLS[id].installHint}`);
    mkdirSync(TOOLS_DIR, { recursive: true });
    await exec(cmd[0], cmd[1], { cwd: homedir(), timeoutMs: 15 * 60_000 });
    const after = (await toolStatus(true)).find((t) => t.id === id)!;
    if (!after.installed) throw new Error(`${TOOLS[id].label} installed but still not found on PATH`);
    return after;
  })().finally(() => installing.delete(id));
  installing.set(id, job);
  return job;
}

/** An MCP server a repository defines in its `.mcp.json`. */
export type McpServer = { type?: "stdio"; command: string; args?: string[]; env?: Record<string, string> } | { type: "http" | "sse"; url: string; headers?: Record<string, string> };

/** Expands `${VAR}` and `${VAR:-default}`, as Claude Code does in `.mcp.json`. A variable that isn't set stays as written. */
export function expandVars(s: string, env: NodeJS.ProcessEnv, missing: Set<string>): string {
  return s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (all, name: string, fallback?: string) => {
    if (env[name] !== undefined && (env[name] !== "" || fallback === undefined)) return env[name]!;
    if (fallback !== undefined) return fallback;
    missing.add(name);
    return all;
  });
}

/** MCP servers from the worktree's `.mcp.json`. Problems are warnings, never a reason not to start the session. */
export function repoMcpServers(cwd: string, env: NodeJS.ProcessEnv = process.env): { servers: Record<string, McpServer>; warnings: string[] } {
  const file = join(cwd, ".mcp.json");
  const servers: Record<string, McpServer> = {};
  const warnings: string[] = [];
  if (!existsSync(file)) return { servers, warnings };
  let defs: unknown;
  try {
    defs = (JSON.parse(readFileSync(file, "utf8")) as { mcpServers?: unknown } | null)?.mcpServers ?? {};
  } catch (e) {
    return { servers, warnings: [`Couldn't read it, so its MCP servers are left out: ${(e as Error).message}`] };
  }
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (!isObject(defs)) return { servers, warnings: ["`mcpServers` isn't an object, so its MCP servers are left out"] };
  for (const [name, def] of Object.entries(defs)) {
    const missing = new Set<string>();
    const text = (v: unknown) => expandVars(String(v), env, missing);
    const record = (v: unknown) => (isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, text(x)])) : undefined);
    if (isObject(def) && typeof def.command === "string" && (def.type === undefined || def.type === "stdio"))
      servers[name] = { type: "stdio", command: text(def.command), args: Array.isArray(def.args) ? def.args.map(text) : [], env: record(def.env) };
    else if (isObject(def) && typeof def.url === "string" && (def.type === "http" || def.type === "sse"))
      servers[name] = { type: def.type, url: text(def.url), headers: record(def.headers) };
    else warnings.push(`The MCP server "${name}" is left out: it needs a command, or a url with type http or sse`);
    if (missing.size) warnings.push(`The MCP server "${name}" uses variables that aren't set: ${[...missing].join(", ")}`);
  }
  return { servers, warnings };
}

export interface SessionTools {
  /** MCP servers the repository defines, except those Specloop also wires in. */
  repoServers: Record<string, McpServer>;
  /** Problems found in the repository's `.mcp.json`. */
  warnings: string[];
  /** stdio MCP servers Specloop wires in for this session. */
  mcpServers: Record<string, { command: string; args: string[] }>;
  /** Route Bash through `rtk hook claude` (Claude only; Codex gets instructions instead). */
  rtk: boolean;
  /** Short guidance appended to the system prompt. */
  instructions: string;
}

/**
 * Phases that may need library docs; the others skip Context7 so its tool schemas aren't resent every turn. The spec
 * steps all have it: they continue one session, and a different tool list would throw away its cache.
 */
export const DOCS_PHASES = new Set<string>(["propose", "design", "tasks", "tests", "implement"]);

/** Whether a step of this change type gets library docs: the docs phases, plus the ones its type adds. */
export const wantsDocs = (type: ChangeType, phase: AgentPhase) => DOCS_PHASES.has(phase) || presetOf(type).docsPhases.includes(phase);

/**
 * An MCP server started by the agent. npm installs these tools as `.cmd` launchers on Windows, which the agents
 * can't start directly, so they go through `cmd /c` there.
 */
function mcpCommand(command: string, args: string[]): { command: string; args: string[] } {
  return process.platform === "win32" ? { command: "cmd", args: ["/c", command, ...args] } : { command, args };
}

/** Tools for one agent session working in `cwd`. Only installed tools are wired in. `docs` overrides the phase rule. */
export async function sessionTools(cwd: string, phase?: string, docs?: boolean): Promise<SessionTools> {
  const installed = new Set((await toolStatus()).filter((t) => t.installed).map((t) => t.id));
  const mcpServers: SessionTools["mcpServers"] = {};
  const notes: string[] = [];
  if (installed.has("codegraph")) {
    mcpServers.codegraph = mcpCommand("codegraph", ["serve", "--mcp", "--path", cwd, "--no-telemetry"]);
    notes.push(
      "- `codegraph` MCP server: this repo is pre-indexed. Prefer its tools (explore, node, callers, impact) over repeated grep/read to find code and understand call paths.",
    );
  }
  if (installed.has("context7") && (docs ?? (!phase || DOCS_PHASES.has(phase)))) {
    mcpServers.context7 = mcpCommand("context7-mcp", []);
    notes.push("- `context7` MCP server: fetch current docs for any library or framework API you are not certain about, instead of guessing.");
  }
  if (installed.has("rtk")) {
    notes.push(
      "- `rtk` is installed: prefix noisy shell commands with it for compact output (e.g. `rtk git diff`, `rtk test <cmd>`, `rtk dotnet build`, `rtk pnpm test`). Use `rtk bypass <cmd>` only if the compact output is unusable.",
    );
  }
  if (installed.has("openspec")) {
    notes.push("- `openspec` CLI: specs live under `openspec/`. `openspec list --specs`, `openspec show <id> --type spec`, `openspec validate <change> --strict`.");
  }
  const repo = repoMcpServers(cwd);
  return {
    repoServers: Object.fromEntries(Object.entries(repo.servers).filter(([name]) => !(name in mcpServers))),
    warnings: repo.warnings,
    mcpServers,
    rtk: installed.has("rtk"),
    instructions: notes.length ? `\n\n## Tools available in this session\n${notes.join("\n")}` : "",
  };
}

export function invalidateToolCache() {
  cache = null;
}
