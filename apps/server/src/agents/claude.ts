import { query, type Options, type HookCallback, type HookJSONOutput, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { spawnProgram } from "../shell.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gitBash, sessionTools, type SessionTools } from "../tools.js";
import { AgentError, clip, extractJson, ownShare, type Usage, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "./types.js";

/** How a tool call reads in Activity: a command by what its agent says it does, else by the command itself. */
export function describeTool(name: string, input: Record<string, unknown>): { kind: "file" | "command" | "tool"; title: string; body: string } {
  const body = summarizeToolInput(name, input);
  if (name !== "Bash") return { kind: name === "Write" || name === "Edit" ? "file" : "tool", title: name, body };
  const title = (typeof input.description === "string" && input.description.trim()) || clip(body.trim().split("\n")[0], 200) || "Command";
  return { kind: "command", title, body: title === body.trim() ? "" : body };
}

function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  const pick = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  switch (name) {
    case "Bash":
      return pick("command");
    case "Read":
    case "Write":
    case "Edit":
    case "NotebookEdit":
      return pick("file_path");
    case "Grep":
      return `${pick("pattern")} ${pick("path")}`.trim();
    case "Glob":
      return pick("pattern");
    case "WebFetch":
      return pick("url");
    case "WebSearch":
      return pick("query");
    case "Task":
    case "Agent":
      return pick("description");
    default:
      return clip(JSON.stringify(input), 300);
  }
}

/**
 * Environment for the Claude Code process:
 * - as root (Docker, devcontainers, WSL with a root default user) Claude Code refuses to skip permission prompts
 *   unless it is told it runs in a sandbox; the worktree is the boundary here, as for any other user;
 * - on Windows Claude Code runs its Bash tool through Git Bash, which it looks for only in Git's default install
 *   folders; with Scoop's, winget's portable or MinGit it would silently run without a Bash tool. Point it at the
 *   bash that belongs to the git on PATH.
 */
function claudeEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (process.getuid?.() === 0 && !env.IS_SANDBOX) env.IS_SANDBOX = "1";
  if (process.platform === "win32" && !env.CLAUDE_CODE_GIT_BASH_PATH) {
    const bash = gitBash();
    if (bash) env.CLAUDE_CODE_GIT_BASH_PATH = bash;
  }
  return env;
}

/**
 * PreToolUse hook that asks `rtk hook claude` how to rewrite a Bash command (e.g. `git status` → `rtk git status`).
 * Equivalent to rtk's own Claude Code hook, but scoped to Specloop sessions. Any failure leaves the command as is.
 */
const rtkHook: HookCallback = (input, _id, { signal }) =>
  new Promise<HookJSONOutput>((resolve) => {
    const child = spawnProgram("rtk", ["hook", "claude"], { stdio: ["pipe", "pipe", "ignore"], signal, windowsHide: true });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => resolve({}));
    child.on("close", (code) => {
      if (code !== 0 || !out.trim()) return resolve({});
      try {
        const parsed = JSON.parse(out) as HookJSONOutput & { hookSpecificOutput?: { updatedInput?: unknown } };
        if (!parsed.hookSpecificOutput?.updatedInput) return resolve({});
        resolve({ hookSpecificOutput: { ...(parsed.hookSpecificOutput as object), hookEventName: "PreToolUse", permissionDecision: "allow" } } as HookJSONOutput);
      } catch {
        resolve({});
      }
    });
    child.stdin.end(JSON.stringify(input));
  });

/**
 * The session's options. Every tool definition is resent on every turn, so it gets only what the step uses: an
 * allowlist of built-in tools, and Specloop's and the repository's MCP servers (never the user's own connectors). Skills
 * are in the system prompt (see skills.ts), so Claude's own list is empty. Equal requests give equal options, so a continued session finds its cache.
 */
export function claudeOptions(req: AgentRunRequest, tools: SessionTools): Options {
  return {
    mcpServers: { ...tools.repoServers, ...Object.fromEntries(Object.entries(tools.mcpServers).map(([k, v]) => [k, { type: "stdio" as const, ...v }])) },
    strictMcpConfig: true,
    tools: ["Bash", "Read", "Grep", "Glob", ...(req.readOnly ? [] : ["Edit", "Write"])],
    skills: [],
    hooks: tools.rtk ? { PreToolUse: [{ matcher: "Bash", hooks: [rtkHook], timeout: 10 }] } : undefined,
    cwd: req.cwd,
    additionalDirectories: req.additionalDirectories,
    model: req.config.model || undefined,
    effort: req.config.effort,
    maxTurns: req.config.maxTurns ?? undefined,
    // Counts what this run spends, also when it continues a session.
    maxBudgetUsd: req.config.budgetUsd ?? undefined,
    systemPrompt: { type: "preset", preset: "claude_code", append: req.systemPrompt + tools.instructions },
    // Load the repo's CLAUDE.md / project settings so agents follow house rules.
    settingSources: ["project"],
    outputFormat: { type: "json_schema", schema: req.outputSchema },
    // Unattended: no human to approve tool calls. Worktree isolation is the safety boundary.
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    resume: req.resumeSessionId || undefined,
  };
}

interface ClaudeResult {
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
}

/** A run's own usage. On a continued session `total_cost_usd` is the session's running total; `usage` is the run's. */
export function claudeUsage(result: ClaudeResult, before?: Usage): Usage {
  const u = result.usage ?? {};
  const cached = u.cache_read_input_tokens ?? 0;
  return {
    costUsd: ownShare(result.total_cost_usd ?? 0, before?.costUsd ?? 0),
    tokensIn: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cached,
    tokensCached: cached,
    tokensOut: u.output_tokens ?? 0,
  };
}

export const claudeAdapter: AgentAdapter = {
  kind: "claude",

  async availability() {
    if (process.env.ANTHROPIC_API_KEY) return { available: true, detail: "ANTHROPIC_API_KEY set" };
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return { available: true, detail: "CLAUDE_CODE_OAUTH_TOKEN set" };
    if (existsSync(join(homedir(), ".claude.json")) || existsSync(join(homedir(), ".claude")))
      return { available: true, detail: "Claude Code login found (~/.claude)" };
    return { available: false, detail: "Set ANTHROPIC_API_KEY or log in with Claude Code" };
  },

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const abortController = new AbortController();
    req.signal.addEventListener("abort", () => abortController.abort(), { once: true });

    const tools = await sessionTools(req.cwd, req.phase, req.docs);
    for (const w of tools.warnings) req.onEvent({ kind: "warning", title: "The repository's .mcp.json", body: w });
    const q = query({ prompt: req.prompt, options: { ...claudeOptions(req, tools), env: claudeEnv(), abortController } });

    let sessionId = "";
    let result: Extract<SDKMessage, { type: "result" }> | null = null;

    for await (const msg of q) {
      if ("session_id" in msg && msg.session_id) sessionId = msg.session_id;
      if (msg.type === "assistant") {
        for (const block of msg.message.content) {
          if (block.type === "text" && block.text.trim()) req.onEvent({ kind: "text", title: "Claude", body: block.text });
          else if (block.type === "thinking" && block.thinking?.trim())
            req.onEvent({ kind: "thinking", title: "Thinking", body: clip(block.thinking, 2000) });
          else if (block.type === "tool_use") {
            const input = (block.input ?? {}) as Record<string, unknown>;
            req.onEvent(describeTool(block.name, input));
          }
        }
      } else if (msg.type === "result") {
        result = msg;
      }
    }

    if (!result) throw new AgentError("Claude session ended without a result");
    const base = { sessionId, ...claudeUsage(result, req.sessionUsage) };
    if (result.subtype !== "success") {
      throw Object.assign(new AgentError(`Claude run failed: ${result.subtype}`), { partial: base });
    }
    const output = result.structured_output ?? extractJson(result.result);
    return { ...base, output };
  },
};
