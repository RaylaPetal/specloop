import { z } from "zod";

// ---------- Phases ----------

export const AGENT_PHASES = ["propose", "design", "tasks", "tests", "implement", "review"] as const;
export type AgentPhase = (typeof AGENT_PHASES)[number];

/** Full pipeline, including the non-agent `verify` step. */
export const PIPELINE = ["propose", "design", "tasks", "tests", "implement", "verify", "review"] as const;
export type Phase = (typeof PIPELINE)[number];

export const PHASE_LABEL: Record<Phase, string> = {
  propose: "Proposal",
  design: "Design",
  tasks: "Tasks",
  tests: "Acceptance tests",
  implement: "Implement",
  verify: "Verify",
  review: "Review",
};

export const AGENT_KINDS = ["claude", "codex", "fake"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const AgentConfigSchema = z.object({
  agent: z.enum(AGENT_KINDS),
  model: z.string().default(""),
  effort: z.enum(EFFORTS).default("medium"),
  maxTurns: z.number().int().positive().nullable().default(null),
  budgetUsd: z.number().positive().nullable().default(null),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export const LoopConfigSchema = z.object({
  /** Max implement→verify→review rounds before handing to a human. */
  maxIterations: z.number().int().min(1).max(20).default(5),
  /** Times the full suite is run per verification; all must pass. */
  consistencyRuns: z.number().int().min(1).max(10).default(3),
  /** Config used for `implement` once a stall (same failure twice) is detected. */
  escalation: AgentConfigSchema.nullable().default(null),
  /** Pause for human approval after the tasks phase. */
  approvalGate: z.boolean().default(false),
});
export type LoopConfig = z.infer<typeof LoopConfigSchema>;

export const PipelineConfigSchema = z.object({
  phases: z.record(z.enum(AGENT_PHASES), AgentConfigSchema),
  loop: LoopConfigSchema,
});
export type PipelineConfig = z.infer<typeof PipelineConfigSchema>;

export const DEFAULT_PIPELINE: PipelineConfig = {
  phases: {
    propose: { agent: "claude", model: "", effort: "high", maxTurns: null, budgetUsd: null },
    design: { agent: "claude", model: "", effort: "high", maxTurns: null, budgetUsd: null },
    tasks: { agent: "claude", model: "", effort: "medium", maxTurns: null, budgetUsd: null },
    tests: { agent: "codex", model: "", effort: "high", maxTurns: null, budgetUsd: null },
    implement: { agent: "claude", model: "", effort: "medium", maxTurns: null, budgetUsd: null },
    review: { agent: "codex", model: "", effort: "high", maxTurns: null, budgetUsd: null },
  },
  loop: {
    maxIterations: 5,
    consistencyRuns: 3,
    escalation: { agent: "codex", model: "", effort: "xhigh", maxTurns: null, budgetUsd: null },
    approvalGate: false,
  },
};

// ---------- Entities ----------

export const CHANGE_STATUSES = [
  "queued",
  "running",
  "awaiting_approval",
  "paused",
  "needs_attention",
  "done",
  "failed",
  "cancelled",
] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];

export interface Project {
  id: string;
  name: string;
  repoPath: string;
  baseBranch: string;
  setupCommand: string;
  testCommand: string;
  junitPath: string;
  extraRepos: string[];
  notes: string;
  pipeline: PipelineConfig | null; // null = use global defaults
  createdAt: number;
}

export interface Change {
  id: string;
  projectId: string;
  slug: string;
  title: string;
  request: string;
  status: ChangeStatus;
  phase: Phase;
  iteration: number;
  branch: string;
  worktreePath: string;
  baseCommit: string;
  lockCommit: string;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  error: string;
  pipeline: PipelineConfig;
  createdAt: number;
  updatedAt: number;
}

export interface PhaseRun {
  id: string;
  changeId: string;
  phase: Phase;
  iteration: number;
  agent: AgentKind | "system";
  model: string;
  effort: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  sessionId: string;
  commit: string;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  output: unknown;
  error: string;
  startedAt: number;
  endedAt: number | null;
}

export type EventKind = "status" | "text" | "thinking" | "tool" | "command" | "file" | "test" | "warning" | "error";

export interface AgentEvent {
  id: number;
  changeId: string;
  phaseRunId: string | null;
  ts: number;
  kind: EventKind;
  title: string;
  body: string;
}

export interface TestCaseResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  message?: string;
}

export interface TestRun {
  id: string;
  changeId: string;
  iteration: number;
  run: number;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  results: TestCaseResult[];
  outputTail: string;
  signature: string;
  createdAt: number;
}

export interface Decision {
  id: string;
  changeId: string;
  phase: Phase;
  question: string;
  decision: string;
  rationale: string;
  confidence: number;
  override: string;
  createdAt: number;
}

export interface ChangeDetail {
  change: Change;
  project: Project;
  runs: PhaseRun[];
  testRuns: TestRun[];
  decisions: Decision[];
  /** Acceptance test files locked after the tests phase. */
  lockedFiles: string[];
}

export interface AgentAvailability {
  agent: AgentKind;
  available: boolean;
  detail: string;
}

// ---------- Structured agent outputs ----------

const DecisionOut = z.object({
  question: z.string().describe("The ambiguity, conflict or inconsistency found"),
  decision: z.string().describe("What you decided"),
  rationale: z.string().describe("Evidence from the codebase that supports it"),
  confidence: z.number().describe("0 to 1"),
});

export const ProposeOutput = z.object({
  summary: z.string(),
  affectedAreas: z.array(z.string()),
  risks: z.array(z.string()),
  decisions: z.array(DecisionOut),
});

export const DesignOutput = z.object({
  summary: z.string(),
  decisions: z.array(DecisionOut),
});

export const TasksOutput = z.object({
  tasks: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      acceptanceCriteria: z.array(z.string()),
    }),
  ),
  decisions: z.array(DecisionOut),
});

export const TestsOutput = z.object({
  testFiles: z.array(z.string()).describe("Repo-relative paths of every test file you created or changed"),
  testCommand: z.string().describe("Shell command that runs the full test suite from the repo root"),
  junitPath: z.string().describe("Repo-relative JUnit XML report path the command writes, or empty string"),
  coverage: z.array(z.object({ criterion: z.string(), tests: z.array(z.string()) })),
  decisions: z.array(DecisionOut),
});

export const ImplementOutput = z.object({
  summary: z.string(),
  filesChanged: z.array(z.string()),
  tasksCompleted: z.array(z.string()),
  decisions: z.array(DecisionOut),
});

export const ReviewOutput = z.object({
  verdict: z.enum(["approve", "request_changes"]),
  specCompliance: z.string(),
  issues: z.array(
    z.object({
      severity: z.enum(["blocking", "minor"]),
      file: z.string(),
      description: z.string(),
    }),
  ),
  decisions: z.array(DecisionOut),
});

export const PHASE_OUTPUT = {
  propose: ProposeOutput,
  design: DesignOutput,
  tasks: TasksOutput,
  tests: TestsOutput,
  implement: ImplementOutput,
  review: ReviewOutput,
} as const;

export type PhaseOutput<P extends AgentPhase> = z.infer<(typeof PHASE_OUTPUT)[P]>;

export type StreamMessage =
  | { type: "event"; event: AgentEvent }
  | { type: "change"; change: Change };
