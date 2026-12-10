import type { AgentConfig, AgentPhase, ChangeType, Depth, EventKind } from "@specloop/shared";

export interface AgentEventIn {
  kind: EventKind;
  title: string;
  body?: string;
}

/** What an agent used: all input tokens, how many of them came from the cache, and output tokens. */
export interface Usage {
  costUsd: number;
  tokensIn: number;
  tokensCached: number;
  tokensOut: number;
}

export const NO_USAGE: Usage = { costUsd: 0, tokensIn: 0, tokensCached: 0, tokensOut: 0 };

export const addUsage = (a: Usage, b: Usage): Usage => ({
  costUsd: a.costUsd + b.costUsd,
  tokensIn: a.tokensIn + b.tokensIn,
  tokensCached: a.tokensCached + b.tokensCached,
  tokensOut: a.tokensOut + b.tokensOut,
});

/** One run's share of a session's running total. Never negative: a session that forgot its total reports only the run. */
export const ownShare = (total: number, before: number) => (total >= before ? total - before : total);

export interface AgentRunRequest {
  phase: AgentPhase;
  /** Worktree the agent works in. */
  cwd: string;
  /** Extra repos the agent may read (other projects, shared libs). */
  additionalDirectories: string[];
  systemPrompt: string;
  prompt: string;
  /** Strict JSON schema the final answer must match. */
  outputSchema: Record<string, unknown>;
  config: AgentConfig;
  /** Continue this agent session (same agent and model) instead of starting fresh. */
  resumeSessionId?: string;
  /** What earlier runs of the continued session were charged. Agents report running totals on a continued session. */
  sessionUsage?: Usage;
  /** Give the session library docs (Context7, when installed). */
  docs: boolean;
  /** Reviewer runs read-only. */
  readOnly: boolean;
  signal: AbortSignal;
  /** Context for the fake adapter / logging. */
  meta: { changeSlug: string; iteration: number; changeDir: string; changeType: ChangeType; depth: Depth };
  onEvent: (e: AgentEventIn) => void;
  /** An action started that is only recorded once it has finished (Codex commands and tool calls). */
  onStep?: (s: { kind: "command" | "tool"; title: string }) => void;
}

/** A run's answer and its own usage (never a session's running total). */
export interface AgentRunResult extends Usage {
  output: unknown;
  sessionId: string;
}

export interface AgentAdapter {
  kind: "claude" | "codex" | "fake";
  run(req: AgentRunRequest): Promise<AgentRunResult>;
  availability(): Promise<{ available: boolean; detail: string }>;
}

export class AgentError extends Error {}

/** Last-resort JSON extraction when an agent ignores structured output. */
export function extractJson(text: string): unknown {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  for (const candidate of [...fenced.reverse(), text]) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {}
    }
  }
  throw new AgentError("Agent did not return parseable JSON");
}

export const clip = (s: string, n = 4000) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more chars)` : s);
export const tail = (s: string, n = 4000) => (s.length > n ? `… (${s.length - n} earlier chars)\n` + s.slice(-n) : s);
