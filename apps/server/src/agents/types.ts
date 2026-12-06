import type { AgentConfig, AgentPhase, ChangeType, EventKind } from "@specloop/shared";

export interface AgentEventIn {
  kind: EventKind;
  title: string;
  body?: string;
}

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
  /** Give the session library docs (Context7, when installed). */
  docs: boolean;
  /** Reviewer runs read-only. */
  readOnly: boolean;
  signal: AbortSignal;
  /** Context for the fake adapter / logging. */
  meta: { changeSlug: string; iteration: number; changeDir: string; changeType: ChangeType };
  onEvent: (e: AgentEventIn) => void;
}

export interface AgentRunResult {
  output: unknown;
  sessionId: string;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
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
