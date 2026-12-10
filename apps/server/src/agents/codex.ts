import { Codex, type CodexOptions } from "@openai/codex-sdk";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sessionTools, type McpServer, type SessionTools } from "../tools.js";
import { AgentError, clip, extractJson, ownShare, tail, type Usage, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "./types.js";

const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
/** Keys that can go into a dotted `--config` path as they are. */
const BARE = /^[A-Za-z0-9_-]+$/;

const codexServer = (s: McpServer) =>
  "command" in s
    ? { command: s.command, args: s.args ?? [], ...(s.env && Object.keys(s.env).length ? { env: s.env } : {}) }
    : { url: s.url, ...(s.headers && Object.keys(s.headers).length ? { http_headers: s.headers } : {}) };

/** Skill files (`<dir>/<name>/SKILL.md`) in a folder. */
function skillFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => !n.startsWith("."))
    .map((n) => join(dir, n, "SKILL.md"))
    .filter((f) => existsSync(f));
}

/**
 * Per-session `--config` overrides (~/.codex/config.toml is left untouched): Specloop's and the repository's MCP
 * servers, and the user's own connectors, plugins and MCP servers turned off. Skills are in the prompt (see skills.ts), so
 * the ones Codex would find by itself, the user's and the repository's, are off too.
 */
export function codexConfig(cwd: string, tools: SessionTools, home = codexHome()): { config: NonNullable<CodexOptions["config"]>; warnings: string[] } {
  const warnings: string[] = [];
  const servers: Record<string, ReturnType<typeof codexServer> | { enabled: false }> = {};
  let toml = "";
  try {
    toml = readFileSync(join(home, "config.toml"), "utf8");
  } catch {
    // No personal configuration.
  }
  // `enabled = false` only for servers that exist: Codex rejects an entry without a transport.
  for (const m of toml.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]/gm)) {
    const name = m[1] ?? m[2];
    if (BARE.test(name)) servers[name] = { enabled: false };
  }
  for (const [name, s] of Object.entries(tools.repoServers)) {
    if (!BARE.test(name)) warnings.push(`Codex can't use the MCP server "${name}": its name has characters other than letters, digits, - and _.`);
    else if ("type" in s && s.type === "sse") warnings.push(`Codex can't use the MCP server "${name}": it doesn't support the SSE transport.`);
    else servers[name] = codexServer(s);
  }
  for (const [name, s] of Object.entries(tools.mcpServers)) servers[name] = codexServer(s);
  const off = [
    ...skillFiles(join(home, "skills")),
    ...skillFiles(join(homedir(), ".agents", "skills")),
    ...[".agents", ".codex"].flatMap((d) => skillFiles(join(cwd, d, "skills"))),
  ];
  return {
    config: {
      features: { apps: false, plugins: false },
      skills: { bundled: { enabled: false }, ...(off.length ? { config: off.map((path) => ({ path, enabled: false })) } : {}) },
      ...(Object.keys(servers).length ? { mcp_servers: servers } : {}),
    },
    warnings,
  };
}

/** What Codex started doing, for the current action: its event only comes once it has finished. */
export function codexStep(item: { type: string; command?: string; server?: string; tool?: string }): { kind: "command" | "tool"; title: string } | null {
  if (item.type === "command_execution") return { kind: "command", title: clip((item.command ?? "").trim().split("\n")[0], 200) || "Command" };
  if (item.type === "mcp_tool_call") return { kind: "tool", title: `${item.server}.${item.tool}` };
  if (item.type === "web_search") return { kind: "tool", title: "Web search" };
  return null;
}

interface CodexTurnUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
}

/**
 * A run's own usage. Codex reports the thread's running totals, also after a resume; `input_tokens` already contains
 * the cached ones and `output_tokens` the reasoning. It reports tokens, not dollars.
 */
export function codexUsage(u: CodexTurnUsage | null, before?: Usage): Usage {
  if (!u) return { costUsd: 0, tokensIn: 0, tokensCached: 0, tokensOut: 0 };
  // A total below what was already charged means the thread started counting again.
  const b = before && u.input_tokens >= before.tokensIn ? before : undefined;
  return {
    costUsd: 0,
    tokensIn: ownShare(u.input_tokens, b?.tokensIn ?? 0),
    tokensCached: ownShare(u.cached_input_tokens, b?.tokensCached ?? 0),
    tokensOut: ownShare(u.output_tokens, b?.tokensOut ?? 0),
  };
}

export const codexAdapter: AgentAdapter = {
  kind: "codex",

  async availability() {
    if (process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) return { available: true, detail: "API key set" };
    if (existsSync(join(homedir(), ".codex", "auth.json"))) return { available: true, detail: "Codex login found (~/.codex)" };
    return { available: false, detail: "Set OPENAI_API_KEY or run `codex login`" };
  },

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const tools = await sessionTools(req.cwd, req.phase, req.docs);
    const apiKey = process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY;
    const { config, warnings } = codexConfig(req.cwd, tools);
    for (const w of [...tools.warnings, ...warnings]) req.onEvent({ kind: "warning", title: "The repository's .mcp.json", body: w });
    const codex = new Codex({ ...(apiKey ? { apiKey } : {}), config });
    const options = {
      workingDirectory: req.cwd,
      additionalDirectories: req.additionalDirectories,
      model: req.config.model || undefined,
      modelReasoningEffort: req.config.effort,
      sandboxMode: req.readOnly ? "read-only" : "workspace-write",
      approvalPolicy: "never",
      networkAccessEnabled: !req.readOnly, // installs / test deps
      skipGitRepoCheck: true,
    } as const;
    const thread = req.resumeSessionId ? codex.resumeThread(req.resumeSessionId, options) : codex.startThread(options);

    // Codex has no separate system prompt channel; prepend it.
    const prompt = `${req.systemPrompt}${tools.instructions}\n\n---\n\n${req.prompt}`;
    const { events } = await thread.runStreamed(prompt, { outputSchema: req.outputSchema, signal: req.signal });

    let finalText = "";
    let usage: CodexTurnUsage | null = null;
    const failed = (msg: string) =>
      Object.assign(new AgentError(msg), { partial: { sessionId: thread.id ?? "", ...codexUsage(usage, req.sessionUsage) } });

    for await (const ev of events) {
      switch (ev.type) {
        case "item.started": {
          const step = codexStep(ev.item);
          if (step) req.onStep?.(step);
          break;
        }
        case "item.completed": {
          const item = ev.item;
          if (item.type === "agent_message") {
            finalText = item.text;
            req.onEvent({ kind: "text", title: "Codex", body: clip(item.text, 6000) });
          } else if (item.type === "reasoning") {
            req.onEvent({ kind: "thinking", title: "Reasoning", body: clip(item.text, 2000) });
          } else if (item.type === "command_execution") {
            req.onEvent({
              kind: "command",
              title: `$ ${clip(item.command, 200)}  → exit ${item.exit_code ?? "?"}`,
              body: tail(item.aggregated_output ?? "", 1500),
            });
          } else if (item.type === "file_change") {
            req.onEvent({ kind: "file", title: `Patch ${item.status}`, body: item.changes.map((c) => `${c.kind} ${c.path}`).join("\n") });
          } else if (item.type === "mcp_tool_call") {
            req.onEvent({ kind: "tool", title: `${item.server}.${item.tool}`, body: item.error?.message ?? "" });
          } else if (item.type === "web_search") {
            req.onEvent({ kind: "tool", title: "Web search", body: (item as { query?: string }).query ?? "" });
          } else if (item.type === "todo_list") {
            req.onEvent({ kind: "tool", title: "Plan", body: item.items.map((t) => `${t.completed ? "☑" : "☐"} ${t.text}`).join("\n") });
          } else if (item.type === "error") {
            req.onEvent({ kind: "warning", title: "Codex error", body: item.message });
          }
          break;
        }
        case "turn.completed":
          usage = ev.usage;
          break;
        case "turn.failed":
          throw failed(`Codex turn failed: ${ev.error.message}`);
        case "error":
          throw failed(`Codex error: ${ev.message}`);
      }
    }

    return { output: extractJson(finalText), sessionId: thread.id ?? "", ...codexUsage(usage, req.sessionUsage) };
  },
};
