import { Codex } from "@openai/codex-sdk";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sessionTools } from "../tools.js";
import { AgentError, clip, extractJson, tail, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "./types.js";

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
    // MCP servers go in as per-session --config overrides; ~/.codex/config.toml is left untouched.
    const codex = new Codex({
      ...(apiKey ? { apiKey } : {}),
      config: Object.keys(tools.mcpServers).length ? { mcp_servers: tools.mcpServers } : undefined,
    });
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
    let tokensIn = 0;
    let tokensOut = 0;

    for await (const ev of events) {
      switch (ev.type) {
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
          tokensIn += ev.usage.input_tokens + ev.usage.cached_input_tokens;
          tokensOut += ev.usage.output_tokens + ev.usage.reasoning_output_tokens;
          break;
        case "turn.failed":
          throw new AgentError(`Codex turn failed: ${ev.error.message}`);
        case "error":
          throw new AgentError(`Codex error: ${ev.message}`);
      }
    }

    // Codex reports tokens, not dollars.
    return { output: extractJson(finalText), sessionId: thread.id ?? "", costUsd: 0, tokensIn, tokensOut };
  },
};
