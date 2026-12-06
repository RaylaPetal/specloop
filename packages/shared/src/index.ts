import { z } from "zod";

// ---------- Phases ----------

export const AGENT_PHASES = ["explore", "propose", "design", "tasks", "tests", "implement", "review"] as const;
export type AgentPhase = (typeof AGENT_PHASES)[number];

/** Full pipeline, including the non-agent `verify` step. `explore` only runs for changes created with it. */
export const PIPELINE = ["explore", "propose", "design", "tasks", "tests", "implement", "verify", "review"] as const;
export type Phase = (typeof PIPELINE)[number];

export const PHASE_LABEL: Record<Phase, string> = {
  explore: "Explore",
  propose: "Proposal",
  design: "Specs & design",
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
  /** Stop for a human once a change has spent this much (USD, Claude only: Codex reports no cost). */
  maxCostUsd: z.number().positive().nullable().default(null),
  /** Pause after the proposal until a human accepts it (or asks for changes). */
  proposalGate: z.boolean().default(true),
  /** Pause for human approval after the tasks phase. */
  approvalGate: z.boolean().default(false),
});
export type LoopConfig = z.infer<typeof LoopConfigSchema>;

/** Pipelines saved before `explore` existed get the proposal agent's config for it. */
function withExplore(phases: unknown) {
  if (!phases || typeof phases !== "object" || "explore" in phases || !("propose" in phases)) return phases;
  return { explore: (phases as { propose: unknown }).propose, ...phases };
}

export const PipelineConfigSchema = z.object({
  phases: z.preprocess(withExplore, z.record(z.enum(AGENT_PHASES), AgentConfigSchema)),
  loop: LoopConfigSchema,
});
export type PipelineConfig = z.infer<typeof PipelineConfigSchema>;

export function normalizePipeline<T extends PipelineConfig | null>(p: T): T {
  return p && { ...p, phases: withExplore(p.phases) as PipelineConfig["phases"], loop: { ...p.loop, proposalGate: p.loop.proposalGate ?? true, maxCostUsd: p.loop.maxCostUsd ?? null } };
}

/**
 * Which human checkpoint a change in `awaiting_approval` is stopped at, from where the engine left it:
 * the exploration is done (proposal next), the proposal is done (design next) or the tasks are done (tests next).
 */
export type Gate = "exploration" | "proposal" | "tasks" | "sync";
export function gateOf(c: Pick<Change, "status" | "phase"> & { syncConflicts?: string[] }): Gate | null {
  if (c.status !== "awaiting_approval") return null;
  if (c.syncConflicts?.length) return "sync";
  return c.phase === "propose" ? "exploration" : c.phase === "design" ? "proposal" : "tasks";
}

/**
 * What became of a finished change: nothing yet, a pull request is open, its edits were applied to the base checkout,
 * or its work is in the base branch (shipped).
 */
export type Delivery = "none" | "pr" | "applied" | "shipped";
export type PrState = "" | "open" | "closed" | "merged";

export function deliveryOf(c: Pick<Change, "shippedAt" | "appliedCommit" | "prUrl" | "prState">): Delivery {
  if (c.shippedAt) return "shipped";
  if (c.appliedCommit) return "applied";
  if (c.prUrl && c.prState !== "closed") return "pr";
  return "none";
}

/** Cost range for a change before it runs, from past runs of the same phases, agents and models. */
export interface CostEstimate {
  low: number;
  high: number;
  /** Phases with no history at all; the range leaves them out. */
  unknownPhases: Phase[];
  /** Where the history came from: this project only, all projects, or some phases each. */
  scope: "project" | "all" | "mixed";
}

/** A maintainer's comment on one line of a change's diff, sent to the implement agent with a review round. */
export interface ReviewComment {
  id: string;
  changeId: string;
  file: string;
  /** Line number on the new side of the diff. */
  line: number;
  /** That line's text when the comment was written, to spot outdated comments. */
  lineText: string;
  body: string;
  /** Review round it was sent with; null while pending. */
  round: number | null;
  createdAt: number;
  updatedAt: number;
}

export const DEFAULT_PIPELINE: PipelineConfig = {
  phases: {
    explore: { agent: "claude", model: "", effort: "high", maxTurns: null, budgetUsd: null },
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
    maxCostUsd: null,
    proposalGate: true,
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
  setup: ProjectSetup | null;
  createdAt: number;
}

// ---------- Project setup & tools ----------

export const TOOL_IDS = ["openspec", "codegraph", "rtk", "context7"] as const;
export type ToolId = (typeof TOOL_IDS)[number];

export interface ToolStatus {
  id: ToolId;
  label: string;
  /** What the agents get from it. */
  purpose: string;
  installed: boolean;
  version: string;
  /** Install command Specloop runs, or a manual hint when it can't install it itself. */
  install: string;
  canInstall: boolean;
  required: boolean;
}

export type SetupStepStatus = "pending" | "running" | "done" | "skipped" | "failed";

export interface SetupStep {
  id: "detect" | "tools" | "openspec" | "pr";
  label: string;
  status: SetupStepStatus;
  detail: string;
}

export interface ProjectSetup {
  status: "running" | "ready" | "failed";
  steps: SetupStep[];
  /** Detected stack, e.g. [".NET (Oathbound.slnx)"]. */
  stack: string[];
  branch: string;
  prUrl: string;
  updatedAt: number;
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
  /** URL of the pull request opened for this change's branch, if any. */
  prUrl: string;
  /** Branch commit last applied to the base branch's checkout as uncommitted edits ("Apply to <base>"), if any. */
  appliedCommit: string;
  /**
   * The repository git-ignores openspec/: the change's documents are kept in sync with openspec/changes/<slug> in
   * the maintainer's checkout instead of being committed, and archiving happens there.
   */
  specsLocal: boolean;
  /** Archived OpenSpec folder (`<date>-<slug>` under openspec/changes/archive), once the change's spec is archived. */
  specArchive: string;
  /** State of the change's pull request, as last seen on GitHub. */
  prState: PrState;
  /** Base branch commit when the change was applied to the base checkout. */
  appliedBase: string;
  /** When the change's work reached the base branch (PR merged, applied edits committed, or marked by hand). */
  shippedAt: number | null;
  /** What shipping couldn't clean up (a worktree with uncommitted edits kept, its files listed). */
  shipNote: string;
  /** Files left in conflict by a Sync with base the maintainer resolves. */
  syncConflicts: string[];
  /** The change this one follows up on. */
  parentId: string;
  /** Cost estimate when the change was created. */
  estimate: CostEstimate | null;
  /** Only in the board list, while running: the agent's latest step. */
  lastStep?: LastStep | null;
  /** Derived from the fields above (see deliveryOf). */
  delivery: Delivery;
  /** Started with an exploration (and a pause for the human) before the proposal. */
  explore: boolean;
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

export interface ChangedFile {
  path: string;
  added: number;
  removed: number;
  /** One of the locked acceptance test files. */
  test: boolean;
}

export interface ChangeDetail {
  change: Change;
  project: Project;
  runs: PhaseRun[];
  testRuns: TestRun[];
  decisions: Decision[];
  /** Acceptance test files locked after the tests phase. */
  lockedFiles: string[];
  /** Commits the base branch has that the change's branch lacks, and the files merging them would conflict in. */
  behind: { count: number; conflicts: string[] } | null;
  /** The branch has commits its pull request doesn't (after a rerun or a sync): Push updates sends them. */
  unpushed: boolean;
  /** The change this one follows up on, and the changes that follow up on this one. */
  parent: ChangeLink | null;
  followUps: ChangeLink[];
}

export type ChangeLink = Pick<Change, "id" | "title" | "status" | "delivery" | "branch">;

/** The latest thing a running change's agent did, for the board. */
export interface LastStep {
  kind: "tool" | "command" | "file";
  title: string;
  at: number;
}

/** One OpenSpec capability of a project: `openspec/specs/<path>/spec.md`. */
export interface Capability {
  path: string;
  purpose: string;
  requirements: string[];
}

/** A non-blocking issue from a change's last review, offered to its follow-ups. */
export interface LeftoverIssue {
  file: string;
  description: string;
}

/** A model an agent can run, as reported by that agent's own CLI/SDK for this account. */
export interface ModelOption {
  value: string;
  label: string;
  description: string;
  /** Effort levels the model accepts, when known. */
  efforts: Effort[];
}

export interface AgentModels {
  /** What "Default" resolves to for this agent right now, e.g. "Opus 5.5". Empty if unknown. */
  defaultLabel: string;
  models: ModelOption[];
}

export type ModelCatalog = Record<AgentKind, AgentModels>;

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

export const ExploreOutput = z.object({
  summary: z.string(),
  findings: z.array(z.string()).describe("What exists today that matters for this request, with file references"),
  approaches: z.array(z.object({ name: z.string(), summary: z.string(), tradeoffs: z.string() })),
  recommendation: z.string(),
  openQuestions: z.array(z.string()).describe("Questions for the maintainer, each with the answer you would assume"),
  decisions: z.array(DecisionOut),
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
  explore: ExploreOutput,
  propose: ProposeOutput,
  design: DesignOutput,
  tasks: TasksOutput,
  tests: TestsOutput,
  implement: ImplementOutput,
  review: ReviewOutput,
} as const;

/** The phases a change goes through: `explore` only when it was created with it. */
export const changePhases = (c: Pick<Change, "explore">): Phase[] => (c.explore ? [...PIPELINE] : PIPELINE.filter((p) => p !== "explore"));

export type PhaseOutput<P extends AgentPhase> = z.infer<(typeof PHASE_OUTPUT)[P]>;

export type StreamMessage =
  | { type: "event"; event: AgentEvent }
  | { type: "change"; change: Change };
