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

// ---------- Agents ----------

/** The agents that work on changes. Each does one or more steps, and has its own instructions and skills. */
export const AGENT_ROLES = ["spec", "tests", "implement", "review"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const AGENT_ROLE_INFO: Record<AgentRole, { label: string; hint: string; phases: readonly AgentPhase[] }> = {
  spec: { label: "Spec writer", hint: "Explores, and writes the proposal, specs, design and tasks", phases: ["explore", "propose", "design", "tasks"] },
  tests: { label: "Tester", hint: "Writes the acceptance tests, which then get locked", phases: ["tests"] },
  implement: { label: "Implementer", hint: "Writes code until the locked tests pass", phases: ["implement"] },
  review: { label: "Reviewer", hint: "Reads the whole diff and approves it or sends it back", phases: ["review"] },
};
export const roleOf = (phase: AgentPhase): AgentRole => AGENT_ROLES.find((r) => AGENT_ROLE_INFO[r].phases.includes(phase))!;

/** Most characters of standing instructions, for all projects and again per project. They are sent on every turn. */
export const INSTRUCTIONS_MAX = 8000;

export const AgentProfileSchema = z.object({
  instructions: z.string().max(INSTRUCTIONS_MAX, `Instructions can have at most ${INSTRUCTIONS_MAX.toLocaleString("en-US")} characters`).default(""),
  /** Ids of the maintainer's own skills given to the agent. */
  skills: z.array(z.string()).default([]),
  /** Ids of the repository's skills turned off for the agent (projects only: they are on by default). */
  skillsOff: z.array(z.string()).default([]),
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;
export const AgentProfilesSchema = z.object({ spec: AgentProfileSchema, tests: AgentProfileSchema, implement: AgentProfileSchema, review: AgentProfileSchema });
export type AgentProfiles = z.infer<typeof AgentProfilesSchema>;
export const EMPTY_PROFILE: AgentProfile = { instructions: "", skills: [], skillsOff: [] };

export interface SkillInfo {
  /** `repo:<name>` or `user:<name>`. */
  id: string;
  name: string;
  description: string;
  source: "repo" | "user";
  /** Its SKILL.md: relative to the repository, or absolute for the maintainer's own. */
  path: string;
  /** Given to an agent, but not found any more. */
  missing?: boolean;
}

/** What the Agents page shows. `project` is null for "All projects". */
export interface AgentProfilesView {
  global: AgentProfiles;
  project: AgentProfiles | null;
  skills: SkillInfo[];
}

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
  /**
   * Times the reviewer may send the change back on its own. Past that the change finishes with the reviewer's open
   * issues left on the diff as comments, for the maintainer to send as a review round or let go.
   */
  maxReviewRounds: z.number().int().min(0).max(10).default(2),
  /** Stop after the task list when it has more tasks than this, so a change too big for one run can be split. */
  maxTasks: z.number().int().min(1).nullable().default(null),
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
  return p && { ...p, phases: withExplore(p.phases) as PipelineConfig["phases"], loop: { ...p.loop, proposalGate: p.loop.proposalGate ?? true, maxCostUsd: p.loop.maxCostUsd ?? null, maxReviewRounds: p.loop.maxReviewRounds ?? 2, maxTasks: p.loop.maxTasks ?? null } };
}

// ---------- Change types ----------

export const CHANGE_TYPES = ["feature", "bugfix", "refactor", "upgrade", "spike"] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/** What a change type does to the fixed pipeline, its acceptance tests and its delivery. */
export interface ChangeTypePreset {
  label: string;
  /** One line for the new-change form. */
  hint: string;
  /** Steps this type never runs. */
  skip: Phase[];
  /** Whether it explores: a choice in the form, always, or never. */
  explore: "option" | "always" | "never";
  /** The step that writes the delta specs; "none" = the change declares `skip_specs`. */
  deltaSpecs: "design" | "tasks" | "none";
  /** "all-keeps": every acceptance test must pass before implementation, whatever its label. */
  testExpectation: "label" | "all-keeps";
  /** At least one acceptance test must be labelled `new`. */
  requireNewTest: boolean;
  /** Has a branch to push, apply or ship. */
  delivers: boolean;
  /** Phases that get library docs (Context7) on top of design, tests and implement. */
  docsPhases: AgentPhase[];
}

export const CHANGE_TYPE_PRESETS: Record<ChangeType, ChangeTypePreset> = {
  feature: {
    label: "Feature",
    hint: "New behaviour: proposal, specs & design, tasks, tests, code",
    skip: [],
    explore: "option",
    deltaSpecs: "design",
    testExpectation: "label",
    requireNewTest: false,
    delivers: true,
    docsPhases: [],
  },
  bugfix: {
    label: "Bugfix",
    hint: "Starts from a test that reproduces the bug; no design step",
    skip: ["explore", "design"],
    explore: "never",
    deltaSpecs: "tasks",
    testExpectation: "label",
    requireNewTest: true,
    delivers: true,
    docsPhases: [],
  },
  refactor: {
    label: "Refactor",
    hint: "Restructures code without changing behaviour; tests pin today's behaviour",
    skip: ["explore"],
    explore: "never",
    deltaSpecs: "none",
    testExpectation: "all-keeps",
    requireNewTest: false,
    delivers: true,
    docsPhases: [],
  },
  upgrade: {
    label: "Dependency upgrade",
    hint: "Bumps a dependency and fixes what breaks; reads its changelog",
    skip: ["explore", "design"],
    explore: "never",
    deltaSpecs: "none",
    testExpectation: "all-keeps",
    requireNewTest: false,
    delivers: true,
    docsPhases: ["propose"],
  },
  spike: {
    label: "Spike",
    hint: "Explores only and ends with the exploration; nothing to deliver",
    skip: PIPELINE.filter((p) => p !== "explore"),
    explore: "always",
    deltaSpecs: "none",
    testExpectation: "label",
    requireNewTest: false,
    delivers: false,
    docsPhases: [],
  },
};

/** The type's preset; an unknown stored value reads as a Feature. */
export const presetOf = (type: ChangeType | undefined): ChangeTypePreset => CHANGE_TYPE_PRESETS[type ?? "feature"] ?? CHANGE_TYPE_PRESETS.feature;

// ---------- Depth: Quick and Full ----------

/** How much process a change gets. Quick writes the whole spec in one run and caps effort; Full is the whole pipeline. */
export const DEPTHS = ["quick", "full"] as const;
export type Depth = (typeof DEPTHS)[number];

export const DEPTH_PRESETS: Record<Depth, { label: string; hint: string }> = {
  quick: { label: "Quick", hint: "The whole spec in one go, one stop for you, lighter settings. Tests are still locked and verified" },
  full: { label: "Full", hint: "Proposal, specs, design and tasks as separate steps. For big or risky changes" },
};

/** The depth a change gets: a spike only explores, so it is always Full. */
export const depthFor = (type: ChangeType, asked: Depth): Depth => (type === "spike" ? "full" : asked);

/** What step listing needs to know about a change; one without a depth is Full. */
export type StepsOf = Pick<Change, "type" | "explore"> & { depth?: Depth };

/** Steps a Quick change's spec run does in one go, or that it leaves out. */
const QUICK_SKIPS: Phase[] = ["explore", "design", "tasks"];

/** Lower of two efforts. */
const capEffort = (e: Effort, cap: Effort): Effort => (EFFORTS.indexOf(e) > EFFORTS.indexOf(cap) ? cap : e);

/** The settings a Quick change runs with: effort capped (Review at low, the rest at medium) and at most 2 passing runs. */
export function quickPipeline(p: PipelineConfig): PipelineConfig {
  const phases = Object.fromEntries(
    Object.entries(p.phases).map(([k, v]) => [k, { ...v, effort: capEffort(v.effort, k === "review" ? "low" : "medium") }]),
  ) as PipelineConfig["phases"];
  return { ...p, phases, loop: { ...p.loop, consistencyRuns: Math.min(p.loop.consistencyRuns, 2) } };
}

/** A step's name on a change: a Quick change's proposal step writes the whole spec. */
export const phaseLabel = (c: { depth?: Depth }, phase: Phase): string => (c.depth === "quick" && phase === "propose" ? "Spec" : PHASE_LABEL[phase]);

/** Whether the change stops after its proposal step. Quick writes the whole spec there, so either checkpoint asks for it. */
export const stopsAtProposal = (c: Pick<Change, "depth" | "pipeline">) => c.pipeline.loop.proposalGate || (c.depth === "quick" && c.pipeline.loop.approvalGate);

/** How many of the change's steps are behind it. */
export function stepsDone(c: Pick<Change, "type" | "explore" | "depth" | "phase" | "status">): { done: number; total: number } {
  const phases = changePhases(c);
  return { done: c.status === "done" ? phases.length : Math.max(0, phases.indexOf(c.phase)), total: phases.length };
}

/** The change is being planned on the base branch: it has no branch of its own yet. */
export const isPlanning = (c: Pick<Change, "specsOnBase" | "branch">) => c.specsOnBase && !c.branch;

/** Whether a change explores: always or never for most types, the maintainer's choice for a Feature. */
export function exploreFor(type: ChangeType, asked: boolean, depth: Depth = "full"): boolean {
  if (depthFor(type, depth) === "quick") return false;
  const e = presetOf(type).explore;
  return e === "always" ? true : e === "never" ? false : asked;
}

/** The steps a change goes through, in pipeline order: its type's steps, with `explore` only when it explores. */
export function changePhases(c: StepsOf): Phase[] {
  const p = presetOf(c.type);
  const explores = p.explore === "always" || (p.explore === "option" && c.explore);
  const quick = depthFor(c.type, c.depth ?? "full") === "quick";
  return PIPELINE.filter((ph) => !p.skip.includes(ph) && (ph !== "explore" || explores) && !(quick && QUICK_SKIPS.includes(ph)));
}

/** The step after `phase` that this change runs, or null when `phase` is its last. */
export function nextPhase(c: StepsOf, phase: Phase): Phase | null {
  const after = PIPELINE.slice(PIPELINE.indexOf(phase) + 1);
  const runs = changePhases(c);
  return after.find((p) => runs.includes(p)) ?? null;
}

/** Steps the change's type skips (a Feature that doesn't explore lists nothing; nor does Quick, which merges steps). */
export const skippedPhases = (c: Pick<Change, "type"> & { depth?: Depth }): Phase[] => (c.depth === "quick" ? [] : [...presetOf(c.type).skip]);

/** Why the change can't be pushed, applied, shipped, archived, synced or followed up on, or "" when it can. */
export const deliveryRefusal = (c: Pick<Change, "type">): string =>
  presetOf(c.type).delivers ? "" : "A spike has nothing to deliver; continue it as a feature instead";

/** Problems with a type's acceptance test labels as a whole, reported like red-before-green mismatches. */
export function typeTestIssues(type: ChangeType, labels: Pick<TestLabel, "expectation">[]): string[] {
  if (presetOf(type).requireNewTest && !labels.some((l) => l.expectation === "new"))
    return ["a bugfix needs at least one new test that reproduces the bug"];
  return [];
}

// ---------- Human checkpoints ----------

/**
 * Where a change stops for the maintainer: the exploration is ready (before the proposal), the proposal is ready for
 * review, the spec is ready for approval, a Sync with base left conflicts, or the change stopped as *Needs you*.
 */
export const CHECKPOINT_KINDS = ["exploration", "proposal", "tasks", "sync", "needs_you"] as const;
export type CheckpointKind = (typeof CHECKPOINT_KINDS)[number];
/** What closed a checkpoint. */
export type CheckpointAnswer =
  | "approved"
  | "changes_requested"
  | "resolved"
  | "resumed"
  | "rerun"
  | "review_sent"
  | "synced"
  | "paused"
  | "cancelled"
  | "superseded";

/** One stop of a change for the maintainer, open until it is answered. */
export interface Checkpoint {
  id: string;
  changeId: string;
  kind: CheckpointKind;
  openedAt: number;
  answeredAt: number | null;
  answer: CheckpointAnswer | "";
}

export const CHECKPOINT_LABEL: Record<CheckpointKind, string> = {
  exploration: "Exploration ready",
  proposal: "Proposal ready for review",
  tasks: "Spec ready for approval",
  sync: "Sync conflicts to resolve",
  needs_you: "Needs you",
};

/**
 * Which human checkpoint a change in `awaiting_approval` is stopped at: its open checkpoint record. *Needs you* isn't
 * a gate (screens key it off `status === "needs_attention"`).
 */
export type Gate = Exclude<CheckpointKind, "needs_you">;
export function gateOf(c: Pick<Change, "status" | "checkpoint">): Gate | null {
  if (c.status !== "awaiting_approval" || !c.checkpoint || c.checkpoint.kind === "needs_you") return null;
  return c.checkpoint.kind;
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
  /**
   * Written in Specloop, or imported from the change's pull request. An import with `file` "" is a review summary
   * (an overall note); `line` 0 is a comment on a whole file or on a removed line.
   */
  source: "specloop" | "github";
  /** `comment:<id>` (review comment) or `review:<id>` (review summary) on GitHub; "" for Specloop comments. */
  githubId: string;
  /** GitHub login of an import's author; "" for Specloop comments. */
  author: string;
  /** Sent with the next review round. Specloop comments always are; imports start unselected. */
  selected: boolean;
  /** An import the maintainer dismissed: hidden, and never imported again. */
  dismissed: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Whether a pending comment goes out with the next Send review. */
export const sendable = (c: Pick<ReviewComment, "round" | "source" | "selected" | "dismissed">) =>
  c.round === null && !c.dismissed && (c.source === "specloop" || c.selected);

/** An open issue of a project's GitHub repository, as the New change form lists it. */
export interface IssueSummary {
  number: number;
  title: string;
  labels: string[];
  url: string;
  updatedAt: string;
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
    maxReviewRounds: 2,
    maxTasks: null,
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
  /** Quality gates run in Verify; empty = no such gate. */
  lintCommand: string;
  typecheckCommand: string;
  gateModes: Record<GateId, GateMode>;
  extraRepos: string[];
  notes: string;
  pipeline: PipelineConfig | null; // null = use global defaults
  setup: ProjectSetup | null;
  /** Comment on a change's linked GitHub issue when it starts and when its pull request opens. */
  issueComments: boolean;
  /**
   * New changes are planned on the base branch: their OpenSpec documents are committed there (locally, never pushed)
   * and the change's own branch starts with the implementation.
   */
  specsOnBase: boolean;
  createdAt: number;
  /** Instructions and skills of the agents in this project, on top of the global ones (Agents page). */
  agentProfiles: AgentProfiles | null;
}

/** An OpenSpec change found in a project's repository that no Specloop change owns. */
export interface RepoChange {
  projectId: string;
  slug: string;
  /** Documents it has; `specs` counts its delta specs. */
  docs: { exploration: boolean; proposal: boolean; specs: number; design: boolean; tasks: boolean };
  tasksDone: number;
  tasksTotal: number;
  /** When one of its documents last changed. */
  editedAt: number;
  /** `ignored`: the repository git-ignores openspec/. */
  committed: "yes" | "no" | "ignored";
}

export interface RepoChanges {
  changes: RepoChange[];
  /** Projects whose repository couldn't be read. */
  errors: { projectId: string; message: string }[];
}

// ---------- Project setup & tools ----------

export const TOOL_IDS = ["openspec", "codegraph", "rtk", "context7"] as const;
export type ToolId = (typeof TOOL_IDS)[number];

/** A program Specloop relies on from this computer (Settings → This computer, and the welcome guide). */
export interface MachineCheck {
  id: "git" | "npm" | "gh" | "cargo";
  label: string;
  /** What Specloop uses it for. */
  purpose: string;
  required: boolean;
  found: boolean;
  /** Where it was found, or "bundled with Specloop". */
  detail: string;
  /** How to get it, when it's missing. */
  fix: string;
}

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
  /** All input tokens: fresh, written to the cache and read from it. */
  tokensIn: number;
  /** Input tokens read from the cache; null when a run from before this was recorded is included. */
  tokensCached: number | null;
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
  /**
   * The change's documents are committed to the project's base branch, and its branch is made when Acceptance tests
   * start: until then `branch` is empty.
   */
  specsOnBase: boolean;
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
  /** GitHub issue the change was started from (its PR closes it); null when none. */
  issueNumber: number | null;
  issueUrl: string;
  /** Cost estimate when the change was created. */
  estimate: CostEstimate | null;
  /** Only in the board list, while running: the agent's latest step. */
  lastStep?: LastStep | null;
  /** Derived from the fields above (see deliveryOf). */
  delivery: Delivery;
  /** Started with an exploration (and a pause for the human) before the proposal. */
  explore: boolean;
  /** What kind of work it is; sets the steps it runs (see CHANGE_TYPE_PRESETS). */
  type: ChangeType;
  /** Quick (whole spec in one run, lighter settings) or Full. */
  depth: Depth;
  /** The open human checkpoint the change waits at, if any (see gateOf). */
  checkpoint: Checkpoint | null;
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
  /** Input tokens read from the cache; null when not recorded (older runs). */
  tokensCached: number | null;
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

// ---------- Acceptance test labels & quality gates ----------

/** `new`: new behaviour, must fail before implementation. `keeps`: existing behaviour, must pass before it. */
export const TEST_EXPECTATIONS = ["new", "keeps"] as const;
export type TestExpectation = (typeof TEST_EXPECTATIONS)[number];

export const TestLabelSchema = z.object({
  file: z.string().describe("Repo-relative path of the test file"),
  name: z.string().describe("Test name exactly as the test runner reports it"),
  capability: z.string().describe("Capability it covers, as named in the change's delta specs"),
  requirement: z.string().describe("Requirement it covers, as named in the delta spec"),
  criterion: z.string().describe("The acceptance criterion or scenario it checks"),
  expectation: z.enum(TEST_EXPECTATIONS).describe("new: new behaviour, fails before implementation; keeps: existing behaviour, passes before implementation"),
});
export type TestLabel = z.infer<typeof TestLabelSchema>;

/**
 * The expectation a test is judged by. Today the label's own; a rule for the whole change (such as its type) can
 * override it here, for the server's check and the web's view alike.
 */
export function effectiveExpectation(label: TestLabel, change: Pick<Change, "id" | "type">): TestExpectation {
  if (presetOf(change.type).testExpectation === "all-keeps") return "keeps";
  return label.expectation;
}

/**
 * Whether a report entry is the named test: the same name, or the name after a separator (`suite › name`,
 * `Ns.Class.Method`, `file::name`, `a/b`, `a > b`, `suite name`).
 */
export function matchesTestName(reportName: string, name: string): boolean {
  const r = reportName.trim();
  const n = name.trim();
  if (!n) return false;
  if (r === n) return true;
  if (!r.endsWith(n)) return false;
  const before = r.slice(0, r.length - n.length);
  return [" › ", " > ", ".", "::", "/", " "].some((sep) => before.endsWith(sep));
}

export const GATES = ["lint", "typecheck"] as const;
export type GateId = (typeof GATES)[number];
export type GateMode = "blocking" | "advisory";

export interface GateResult {
  gate: GateId;
  command: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  mode: GateMode;
  /** Why it is advisory, "" when blocking. */
  reason: string;
  outputTail: string;
}

/** One labelled test's red-before-green result. */
export interface TestCheck {
  file: string;
  name: string;
  expectation: TestExpectation;
  result: "met" | "mismatch" | "unconfirmed" | "unchecked";
  /** Judged by its own report entry, by running its file alone, or not at all. */
  by: "test" | "file" | "none";
  reason: string;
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
  /** When the maintainer reviewed it (marked it reviewed or saved an override); null until then. */
  reviewedAt: number | null;
  createdAt: number;
}

/** Below this confidence a decision is worth the maintainer's look. */
export const LOW_CONFIDENCE = 0.6;

/** A low-confidence decision nobody has overridden or reviewed yet. */
export const needsReview = (d: Pick<Decision, "confidence" | "override" | "reviewedAt">): boolean =>
  d.confidence < LOW_CONFIDENCE && !d.override.trim() && d.reviewedAt === null;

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
  /** Local base branch commits with only OpenSpec changes that its remote lacks: a pull request would carry them. */
  baseSpecCommits: number;
  /** The change this one follows up on, and the changes that follow up on this one. */
  parent: ChangeLink | null;
  followUps: ChangeLink[];
  /** Labels of the locked acceptance tests. */
  testLabels: TestLabel[];
  /** Whether each gate passed before the change (a missing key: no baseline for it). */
  gateBaseline: { lint?: boolean; typecheck?: boolean };
  /** The change's checkpoints, open and closed, oldest first. */
  checkpoints: Checkpoint[];
  /** What its agent is doing now (only while it runs). */
  lastStep: LastStep | null;
  /** Counted from its tasks document; null before it has tasks. */
  taskProgress: TaskProgress | null;
  /** Locked tests the implement agent disputed and that still failed, waiting for the maintainer's decision. */
  disputes: TestDispute[];
  /** The change stopped at its fix-round limit, short of passing review or the tests; null otherwise. */
  roundLimit: RoundLimit | null;
}

/** What a change ran out of fix rounds on: the reviewer still asked for changes, or the tests still failed. */
export type RoundLimit = "review" | "tests";

// ---------- Inbox ----------

/** `pr_comment`: new comments imported from a change's pull request, not yet selected or dismissed. */
export const INBOX_ITEM_KINDS = ["checkpoint", "decision", "pr_comment"] as const;
export type InboxItemKind = (typeof INBOX_ITEM_KINDS)[number];

export interface InboxItemBase {
  /** `<kind>:<source id>`, stable across polls. */
  id: string;
  changeId: string;
  changeTitle: string;
  projectId: string;
  projectName: string;
  title: string;
  detail: string;
  /** When it started waiting. */
  since: number;
}

/** One thing waiting on the maintainer. New kinds add a variant; clients show unknown ones with Open only. */
export type InboxItem =
  | (InboxItemBase & { kind: "checkpoint"; checkpoint: Checkpoint })
  | (InboxItemBase & { kind: "decision"; decision: Decision })
  // One item per change, the count of new unsent pull request comments.
  | (InboxItemBase & { kind: "pr_comment"; count: number });

export interface Inbox {
  items: InboxItem[];
  /** Items across every project, whatever the filter. */
  count: number;
}

// ---------- Insights ----------

/** Period filters of the Insights page: the last 7, 30 or 90 days, or all time. */
export const INSIGHT_PERIODS = ["7", "30", "90", "all"] as const;
export type InsightPeriod = (typeof INSIGHT_PERIODS)[number];

export interface InsightsFilters {
  projectId: string | "all";
  type: ChangeType | "all";
  period: InsightPeriod;
}

/** Everything the Insights page shows for one filter set, computed on the server. */
export interface Insights {
  filters: InsightsFilters;
  /** Start of the period window; null for all time. */
  from: number | null;
  now: number;
  /** No phase run in the filters started in the period. */
  empty: boolean;
  totals: {
    finished: number;
    shipped: number;
    cancelled: number;
    costUsd: number;
    tokensIn: number;
    /** Of those, read from the cache; null when a run in the period didn't record it. */
    tokensCached: number | null;
    tokensOut: number;
    medianCostUsd: number | null;
    medianDurationMs: number | null;
    /** Runs in the period that reported tokens but no cost (Codex). */
    unpricedRuns: number;
    /** Finished changes in the period with at least one unpriced run: their cost is understated. */
    partlyPricedChanges: number;
  };
  costByWeek: { weekStart: number; costUsd: number }[];
  costByStep: { phase: AgentPhase; costUsd: number; runs: number; share: number }[];
  agents: {
    phase: AgentPhase;
    agent: AgentKind;
    model: string;
    runs: number;
    successRate: number | null;
    medianCostUsd: number | null;
    medianTokens: number | null;
    escalationRate: number | null;
    changes: number;
  }[];
  roundsToGreen: { buckets: { label: "1" | "2" | "3" | "4" | "5+" | "not green"; changes: number }[] };
  checkpoints: {
    activeChanges: number;
    kinds: {
      kind: CheckpointKind | "total";
      stops: number;
      changesShare: number | null;
      perChange: number | null;
      medianWaitMs: number | null;
      open: number;
      longestOpenMs: number | null;
    }[];
  };
  estimates: {
    below: number;
    within: number;
    above: number;
    withoutEstimate: number;
    medianRatio: number | null;
    points: { changeId: string; title: string; low: number; high: number; actual: number; partlyPriced: boolean }[];
  };
  flakyTests: { projectId: string; projectName: string; name: string; flaky: number; verifications: number; changes: number; lastAt: number }[];
}

export type ChangeLink = Pick<Change, "id" | "title" | "status" | "delivery" | "branch">;

/** What a running change's agent is doing, or did last. */
export interface LastStep {
  kind: "tool" | "command" | "file";
  title: string;
  at: number;
  /** The stored event it comes from; null while only its start is known. */
  eventId: number | null;
}

/** Ticked and all tasks of a change. */
export interface TaskProgress {
  done: number;
  total: number;
}

/** One OpenSpec capability of a project: `openspec/specs/<path>/spec.md`. */
export interface Capability {
  path: string;
  purpose: string;
  requirements: string[];
}

// ---------- Spec traceability ----------

/** What a change's delta spec did to a requirement. */
export type TraceOp = "added" | "modified" | "renamed";

/** A change behind a requirement. */
export interface TraceChange extends ChangeLink {
  op: TraceOp;
  prUrl: string;
  prState: PrState;
  createdAt: number;
}

/** A labelled test's latest result in the change that labelled it. */
export type TraceResult = "passed" | "failed" | "flaky" | "skipped" | "missing" | "not_run";

/** An acceptance test labelled with one of a requirement's criteria. */
export interface TraceTest {
  changeId: string;
  changeTitle: string;
  label: TestLabel;
  result: TraceResult;
  /** No per-test report: the result is the whole suite's. */
  bySuite: boolean;
  runAt: number | null;
}

/** One requirement of a capability with the changes and tests behind it. */
export interface RequirementTrace {
  name: string;
  /** The requirement's markdown (description and scenarios), without its heading. */
  text: string;
  /** Newest first; empty when the requirement was added outside Specloop. */
  changes: TraceChange[];
  tests: TraceTest[];
}

export interface CapabilityTrace {
  path: string;
  purpose: string;
  local: boolean;
  requirements: RequirementTrace[];
}

/** A project's capabilities for the Specs page; `error` says why they couldn't be read ("" when fine). */
export interface ProjectSpecs {
  project: Pick<Project, "id" | "name" | "baseBranch">;
  local: boolean;
  capabilities: Capability[];
  error: string;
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

const HANDOFF = "Notes for the agents of the later steps, under 3000 characters: files and symbols that matter, helpers to reuse, how to build and test. Empty if there is nothing useful";
/** Longest notes one step hands to the next. */
export const HANDOFF_MAX = 3000;

/**
 * What every step that writes spec documents returns. One shape for all of them: a different schema per step would
 * change the start of the prompt and throw away the cache when a session continues.
 */
export const SpecOutput = z.object({
  summary: z.string().describe("One or two sentences on what you wrote"),
  affectedAreas: z.array(z.string()).describe("Files or modules the change touches; empty if you already reported them"),
  risks: z.array(z.string()),
  handoff: z.string().describe(HANDOFF),
  decisions: z.array(DecisionOut),
});

/** A task read from tasks.md. */
export interface SpecTask {
  id: string;
  title: string;
  acceptanceCriteria: string[];
  done: boolean;
}

/** Tasks of a tasks.md: `- [ ] 1.1 Title`, with the lines indented under it as its criteria. */
export function parseTasks(md: string): SpecTask[] {
  const out: SpecTask[] = [];
  for (const line of md.split(/\r?\n/)) {
    const m = line.match(/^[-*]\s+\[([^\]]*)\]\s+(?:(\d+(?:\.\d+)*)\.?\s+)?(.+?)\s*$/);
    if (m) out.push({ id: m[2] ?? String(out.length + 1), title: m[3], acceptanceCriteria: [], done: m[1].trim().toLowerCase() === "x" });
    else if (/^#/.test(line)) continue;
    else if (out.length && /^\s+\S/.test(line)) out[out.length - 1].acceptanceCriteria.push(line.trim().replace(/^[-*]\s+/, ""));
  }
  return out;
}

export const TestsOutput = z.object({
  testFiles: z.array(z.string()).describe("Repo-relative paths of every test file you created or changed"),
  testCommand: z.string().describe("Shell command that runs the full test suite from the repo root"),
  junitPath: z.string().describe("Repo-relative JUnit XML report path the command writes, or empty string"),
  tests: z
    .array(TestLabelSchema)
    .describe("One label per test you wrote: its file, its name exactly as the test runner reports it, what it covers and whether it is new or kept behaviour"),
  fileCommand: z
    .string()
    .describe("Shell command that runs only the given test files, with {files} standing for their space-separated repo-relative paths, writing the same report as testCommand; empty string if the stack cannot run single files"),
  handoff: z.string().describe(HANDOFF),
  decisions: z.array(DecisionOut),
});

/** A locked acceptance test the implement agent says no correct implementation can pass. */
export const TestDisputeOut = z.object({
  /** The locked test file, as listed in the prompt. */
  file: z.string(),
  /** The test's name. */
  test: z.string(),
  /** Why it can't pass, with the evidence (the failure, the line, what the spec says). */
  reason: z.string(),
});
export type TestDispute = z.infer<typeof TestDisputeOut>;
/** One key per disputed test, to remember which ones the maintainer kept. */
export const disputeKey = (d: Pick<TestDispute, "file" | "test">) => `${d.file}::${d.test}`;

export const ImplementOutput = z.object({
  summary: z.string(),
  filesChanged: z.array(z.string()),
  tasksCompleted: z.array(z.string()),
  decisions: z.array(DecisionOut),
  /** Locked tests that can't pass as written; empty almost always. */
  testDisputes: z.array(TestDisputeOut),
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
  propose: SpecOutput,
  design: SpecOutput,
  tasks: SpecOutput,
  tests: TestsOutput,
  implement: ImplementOutput,
  review: ReviewOutput,
} as const;

export type PhaseOutput<P extends AgentPhase> = z.infer<(typeof PHASE_OUTPUT)[P]>;
/** A stored spec run's output: the step that wrote tasks.md also carries the tasks read from it. */
export type SpecRunOutput = PhaseOutput<"propose"> & { tasks?: SpecTask[] };

export type StreamMessage =
  | { type: "event"; event: AgentEvent }
  | { type: "change"; change: Change }
  | { type: "step"; changeId: string; step: LastStep | null };
