import { presetOf, TOOL_IDS, type AgentPhase, type ChangeType, type ToolId, type ToolStatus } from "@specloop/shared";
import { homedir } from "node:os";
import { exec } from "./shell.js";

/**
 * AI tooling Specloop installs on this machine and wires into its own agent sessions only:
 * the user's global Claude Code / Codex configuration is never modified.
 */
interface ToolDef {
  label: string;
  purpose: string;
  required: boolean;
  /** argv that prints a version (exit 0) when the tool is installed. */
  probe: [string, string[]];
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
    install: async () => ["npm", ["install", "-g", "@fission-ai/openspec@latest"]],
    installHint: "npm install -g @fission-ai/openspec@latest",
  },
  codegraph: {
    label: "CodeGraph",
    purpose: "Pre-indexed code graph over MCP: symbols, callers, impact, so agents explore with fewer tool calls",
    required: false,
    probe: ["codegraph", ["--version"]],
    install: async () => ["npm", ["install", "-g", "@colbymchenry/codegraph@latest"]],
    installHint: "npm install -g @colbymchenry/codegraph@latest",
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
    probe: ["npm", ["ls", "-g", "--depth=0", "@upstash/context7-mcp"]],
    looksRight: (out) => out.includes("@upstash/context7-mcp@"),
    install: async () => ["npm", ["install", "-g", "@upstash/context7-mcp@latest"]],
    installHint: "npm install -g @upstash/context7-mcp@latest",
  },
};

async function probe(id: ToolId): Promise<{ installed: boolean; version: string }> {
  const t = TOOLS[id];
  try {
    const out = await exec(t.probe[0], t.probe[1], { cwd: homedir(), timeoutMs: 20_000 });
    if (t.looksRight && !t.looksRight(out)) return { installed: false, version: "" };
    const version = out.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] ?? out.split("\n")[0].trim();
    return { installed: true, version };
  } catch {
    return { installed: false, version: "" };
  }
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
    await exec(cmd[0], cmd[1], { cwd: homedir(), timeoutMs: 15 * 60_000 });
    const after = (await toolStatus(true)).find((t) => t.id === id)!;
    if (!after.installed) throw new Error(`${TOOLS[id].label} installed but still not found on PATH`);
    return after;
  })().finally(() => installing.delete(id));
  installing.set(id, job);
  return job;
}

export interface SessionTools {
  /** stdio MCP servers for this session. */
  mcpServers: Record<string, { command: string; args: string[] }>;
  /** Route Bash through `rtk hook claude` (Claude only; Codex gets instructions instead). */
  rtk: boolean;
  /** Short guidance appended to the system prompt. */
  instructions: string;
}

/** Phases that may need library docs; the others skip Context7 so its tool schemas aren't resent every turn. */
export const DOCS_PHASES = new Set<string>(["design", "tests", "implement"]);

/** Whether a step of this change type gets library docs: the docs phases, plus the ones its type adds. */
export const wantsDocs = (type: ChangeType, phase: AgentPhase) => DOCS_PHASES.has(phase) || presetOf(type).docsPhases.includes(phase);

/** Tools for one agent session working in `cwd`. Only installed tools are wired in. `docs` overrides the phase rule. */
export async function sessionTools(cwd: string, phase?: string, docs?: boolean): Promise<SessionTools> {
  const installed = new Set((await toolStatus()).filter((t) => t.installed).map((t) => t.id));
  const mcpServers: SessionTools["mcpServers"] = {};
  const notes: string[] = [];
  if (installed.has("codegraph")) {
    mcpServers.codegraph = { command: "codegraph", args: ["serve", "--mcp", "--path", cwd, "--no-telemetry"] };
    notes.push(
      "- `codegraph` MCP server: this repo is pre-indexed. Prefer its tools (explore, node, callers, impact) over repeated grep/read to find code and understand call paths.",
    );
  }
  if (installed.has("context7") && (docs ?? (!phase || DOCS_PHASES.has(phase)))) {
    mcpServers.context7 = { command: "context7-mcp", args: [] };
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
  return {
    mcpServers,
    rtk: installed.has("rtk"),
    instructions: notes.length ? `\n\n## Tools available in this session\n${notes.join("\n")}` : "",
  };
}

export function invalidateToolCache() {
  cache = null;
}
