import Database from "better-sqlite3";
import type { Usage } from "./agents/types.js";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text, integer, real } from "drizzle-orm/sqlite-core";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import { nextPhase, type AgentProfiles, type ChangeType, type CheckpointAnswer, type CheckpointKind, type AgentPhase, type CostEstimate, type Depth, type GateId, type GateMode, type Phase, type PipelineConfig, type PrState, type ProjectSetup, type TestCaseResult, type TestDispute, type TestLabel, type RoundLimit } from "@specloop/shared";
import { DATA_DIR } from "./paths.js";

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  repoPath: text("repo_path").notNull(),
  baseBranch: text("base_branch").notNull(),
  setupCommand: text("setup_command").notNull().default(""),
  testCommand: text("test_command").notNull().default(""),
  junitPath: text("junit_path").notNull().default(""),
  lintCommand: text("lint_command").notNull().default(""),
  typecheckCommand: text("typecheck_command").notNull().default(""),
  gateModes: text("gate_modes", { mode: "json" }).$type<Record<GateId, GateMode>>().notNull().default({ lint: "blocking", typecheck: "blocking" }),
  extraRepos: text("extra_repos", { mode: "json" }).$type<string[]>().notNull(),
  notes: text("notes").notNull().default(""),
  pipeline: text("pipeline", { mode: "json" }).$type<PipelineConfig | null>(),
  setup: text("setup", { mode: "json" }).$type<ProjectSetup | null>(),
  /** Comment on a change's linked GitHub issue when it starts and when its PR opens. */
  issueComments: integer("issue_comments", { mode: "boolean" }).notNull().default(false),
  /** Commit new changes' OpenSpec documents to the local base branch, and branch only for the implementation. */
  specsOnBase: integer("specs_on_base", { mode: "boolean" }).notNull().default(true),
  agentProfiles: text("agent_profiles", { mode: "json" }).$type<AgentProfiles | null>(),
  createdAt: integer("created_at").notNull(),
});

export const changes = sqliteTable("changes", {
  id: text("id").primaryKey(),
  projectId: text("project_id").notNull(),
  slug: text("slug").notNull(),
  title: text("title").notNull(),
  request: text("request").notNull(),
  status: text("status").notNull(),
  phase: text("phase").notNull(),
  iteration: integer("iteration").notNull().default(0),
  branch: text("branch").notNull().default(""),
  worktreePath: text("worktree_path").notNull().default(""),
  baseCommit: text("base_commit").notNull().default(""),
  lockCommit: text("lock_commit").notNull().default(""),
  costUsd: real("cost_usd").notNull().default(0),
  tokensIn: integer("tokens_in").notNull().default(0),
  tokensCached: integer("tokens_cached"),
  tokensOut: integer("tokens_out").notNull().default(0),
  error: text("error").notNull().default(""),
  prUrl: text("pr_url").notNull().default(""),
  explore: integer("explore", { mode: "boolean" }).notNull().default(false),
  type: text("type").$type<ChangeType>().notNull().default("feature"),
  depth: text("depth").$type<Depth>().notNull().default("full"),
  appliedCommit: text("applied_commit").notNull().default(""),
  specsLocal: integer("specs_local", { mode: "boolean" }).notNull().default(false),
  specsOnBase: integer("specs_on_base", { mode: "boolean" }).notNull().default(false),
  specArchive: text("spec_archive").notNull().default(""),
  prState: text("pr_state").$type<PrState>().notNull().default(""),
  appliedBase: text("applied_base").notNull().default(""),
  shippedAt: integer("shipped_at"),
  shipNote: text("ship_note").notNull().default(""),
  syncConflicts: text("sync_conflicts", { mode: "json" }).$type<string[]>().notNull().default([]),
  parentId: text("parent_id").notNull().default(""),
  /** GitHub issue the change was started from; null when none. */
  issueNumber: integer("issue_number"),
  issueUrl: text("issue_url").notNull().default(""),
  estimate: text("estimate", { mode: "json" }).$type<CostEstimate | null>(),
  pipeline: text("pipeline", { mode: "json" }).$type<PipelineConfig>().notNull(),
  /** Internal engine state: locked test hashes, stall counters, review feedback… */
  state: text("state", { mode: "json" }).$type<EngineState>().notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export interface EngineState {
  testFiles: string[];
  lockedHashes: Record<string, string>;
  testCommand: string;
  junitPath: string;
  lastSignature: string;
  stallCount: number;
  escalated: boolean;
  feedback: string;
  tasksApproved: boolean;
  /** Commit that ran `openspec archive`; reverted if the change is rerun. */
  archiveCommit: string;
  /** The maintainer's answers to the exploration, given when continuing to the proposal. */
  exploreNotes: string;
  proposalApproved: boolean;
  /** The maintainer's instruction given with "Rerun from"; every phase of that rerun sees it. */
  instruction: string;
  /** Spend already allowed past the cost cap (resuming after the cap raises it by another cap). */
  costCapBase: number;
  /** After a Sync with base: a passing verify finishes the change without another review. */
  verifyOnly: boolean;
  /** Iteration a review round started at; the fix-round limit counts from here. */
  iterationBase: number;
  /** The maintainer undid shipping: the delivery watcher leaves this change alone until it's shipped again. */
  autoShipOff: boolean;
  /** Blocking issues of the reviewer's latest request for changes; the next review checks these first. */
  reviewIssues: { file: string; description: string }[];
  /** HEAD when the reviewer last asked for changes: a follow-up review reads only the diff since. "" when none. */
  reviewedCommit: string;
  /** Times the reviewer sent the change back since the last fresh review (see `maxReviewRounds`). */
  autoReviewRounds: number;
  /** The change stopped at its fix-round limit on this; "" otherwise. */
  limitHit: "" | RoundLimit;
  /** The maintainer finished the change at its review limit: the next Review step finishes without an agent. */
  finishAsIs: boolean;
  /** Review round being worked on (the maintainer's diff comments are the feedback); 0 when none. */
  reviewRound: number;
  /** The base branch commit last merged in by a sync; the change's own diff starts there. "" when never synced. */
  syncBase: string;
  /** Labels of the locked acceptance tests. */
  testLabels: TestLabel[];
  /** Whether each gate passed before the change, taken at the start of the tests phase; a missing key = no baseline. */
  gateBaseline: { lint?: boolean; typecheck?: boolean };
  /** Locked tests the implement agent disputed in its latest attempt. */
  disputes: TestDispute[];
  /** Disputed tests the maintainer kept as written (`disputeKey`): disputing them again is ignored. */
  keptTests: string[];
  /**
   * Files Specloop's own commands created in the worktree (setup, test and gate runs): restore lock files, build and
   * test outputs. Left out of the change's commits unless the base branch tracks them.
   */
  generated: string[];
  /** Who wrote `feedback` for a spec step: the maintainer, or OpenSpec's validation. */
  feedbackFrom: "maintainer" | "validation";
  /** A Quick change's settings without Quick's caps, for a rerun as Full; null when its agents were chosen by hand. */
  fullPipeline: PipelineConfig | null;
  /** Notes each step left for the later ones. */
  handoff: Partial<Record<AgentPhase, string>>;
  /** Usage charged so far to the agent session that the next spec step may continue, to subtract from its running total. */
  session: ({ id: string } & Usage) | null;
  /** Hash of the system prompt that session started with: with other instructions a new one starts. */
  sessionKey: string;
  /** The change's document folder (its git tree) as last published to the base branch; "" before that. */
  specTree: string;
  /** Commit message of documents that couldn't be published yet because the base branch was busy; "" when none wait. */
  specPending: string;
  /** Planned on the branch of the unshipped change it follows up on, not on the base branch. */
  onParent: boolean;
  /** Remove the published documents once the cancelled run has stopped. */
  removeSpec: boolean;
  /** Shipping left no active copy of the documents on the base branch. */
  baseTidied: boolean;
  /** Taken over from the repository: choose the first step from the documents it has. `seedFrom` is copied in first. */
  takeover: boolean;
  seedFrom: string;
  /** Taken over with tasks already ticked, so code for them may exist. */
  startedOutside: boolean;
}

export const emptyState = (): EngineState => ({
  testFiles: [],
  lockedHashes: {},
  testCommand: "",
  junitPath: "",
  lastSignature: "",
  stallCount: 0,
  escalated: false,
  feedback: "",
  tasksApproved: false,
  archiveCommit: "",
  exploreNotes: "",
  proposalApproved: false,
  instruction: "",
  costCapBase: 0,
  verifyOnly: false,
  iterationBase: 0,
  autoShipOff: false,
  reviewIssues: [],
  reviewedCommit: "",
  autoReviewRounds: 0,
  limitHit: "",
  finishAsIs: false,
  reviewRound: 0,
  syncBase: "",
  testLabels: [],
  gateBaseline: {},
  disputes: [],
  keptTests: [],
  generated: [],
  feedbackFrom: "maintainer",
  fullPipeline: null,
  handoff: {},
  session: null,
  sessionKey: "",
  specTree: "",
  specPending: "",
  onParent: false,
  removeSpec: false,
  baseTidied: false,
  takeover: false,
  seedFrom: "",
  startedOutside: false,
});

export const phaseRuns = sqliteTable("phase_runs", {
  id: text("id").primaryKey(),
  changeId: text("change_id").notNull(),
  phase: text("phase").notNull(),
  iteration: integer("iteration").notNull(),
  agent: text("agent").notNull(),
  model: text("model").notNull().default(""),
  effort: text("effort").notNull().default(""),
  status: text("status").notNull(),
  sessionId: text("session_id").notNull().default(""),
  commit: text("commit_sha").notNull().default(""),
  costUsd: real("cost_usd").notNull().default(0),
  tokensIn: integer("tokens_in").notNull().default(0),
  tokensCached: integer("tokens_cached"),
  tokensOut: integer("tokens_out").notNull().default(0),
  output: text("output", { mode: "json" }).$type<unknown>(),
  error: text("error").notNull().default(""),
  startedAt: integer("started_at").notNull(),
  endedAt: integer("ended_at"),
});

export const events = sqliteTable("events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  changeId: text("change_id").notNull(),
  phaseRunId: text("phase_run_id"),
  ts: integer("ts").notNull(),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
});

export const testRuns = sqliteTable("test_runs", {
  id: text("id").primaryKey(),
  changeId: text("change_id").notNull(),
  iteration: integer("iteration").notNull(),
  run: integer("run").notNull(),
  exitCode: integer("exit_code").notNull(),
  passed: integer("passed", { mode: "boolean" }).notNull(),
  durationMs: integer("duration_ms").notNull(),
  results: text("results", { mode: "json" }).$type<TestCaseResult[]>().notNull(),
  outputTail: text("output_tail").notNull(),
  signature: text("signature").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const decisions = sqliteTable("decisions", {
  id: text("id").primaryKey(),
  changeId: text("change_id").notNull(),
  phase: text("phase").notNull(),
  question: text("question").notNull(),
  decision: text("decision").notNull(),
  rationale: text("rationale").notNull(),
  confidence: real("confidence").notNull(),
  override: text("override").notNull().default(""),
  reviewedAt: integer("reviewed_at"),
  createdAt: integer("created_at").notNull(),
});

/** Human checkpoints: one row per stop for the maintainer, open while `answered_at` is null. */
export const checkpoints = sqliteTable("checkpoints", {
  id: text("id").primaryKey(),
  changeId: text("change_id").notNull(),
  kind: text("kind").$type<CheckpointKind>().notNull(),
  openedAt: integer("opened_at").notNull(),
  answeredAt: integer("answered_at"),
  answer: text("answer").$type<CheckpointAnswer | "">().notNull().default(""),
});

export const reviewComments = sqliteTable("review_comments", {
  id: text("id").primaryKey(),
  changeId: text("change_id").notNull(),
  file: text("file").notNull(),
  line: integer("line").notNull(),
  lineText: text("line_text").notNull().default(""),
  body: text("body").notNull(),
  round: integer("round"),
  /** "github" for comments imported from the change's pull request. */
  source: text("source").$type<"specloop" | "github">().notNull().default("specloop"),
  /** `comment:<id>` or `review:<id>` on GitHub; "" for Specloop's own comments. */
  githubId: text("github_id").notNull().default(""),
  author: text("author").notNull().default(""),
  /** Sent with the next review round (always for Specloop comments; imports start unselected). */
  selected: integer("selected", { mode: "boolean" }).notNull().default(true),
  /** An import the maintainer dismissed: hidden, and kept so it isn't imported again. */
  dismissed: integer("dismissed", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).$type<unknown>().notNull(),
});

const DDL = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, base_branch TEXT NOT NULL,
  setup_command TEXT NOT NULL DEFAULT '', test_command TEXT NOT NULL DEFAULT '', junit_path TEXT NOT NULL DEFAULT '',
  lint_command TEXT NOT NULL DEFAULT '', typecheck_command TEXT NOT NULL DEFAULT '',
  gate_modes TEXT NOT NULL DEFAULT '{"lint":"blocking","typecheck":"blocking"}',
  extra_repos TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '', pipeline TEXT, setup TEXT,
  issue_comments INTEGER NOT NULL DEFAULT 0, specs_on_base INTEGER NOT NULL DEFAULT 1, agent_profiles TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS changes (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL,
  status TEXT NOT NULL, phase TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, branch TEXT NOT NULL DEFAULT '',
  worktree_path TEXT NOT NULL DEFAULT '', base_commit TEXT NOT NULL DEFAULT '', lock_commit TEXT NOT NULL DEFAULT '',
  cost_usd REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '', pr_url TEXT NOT NULL DEFAULT '', explore INTEGER NOT NULL DEFAULT 0, type TEXT NOT NULL DEFAULT 'feature', depth TEXT NOT NULL DEFAULT 'full', tokens_cached INTEGER, applied_commit TEXT NOT NULL DEFAULT '', specs_local INTEGER NOT NULL DEFAULT 0, specs_on_base INTEGER NOT NULL DEFAULT 0, spec_archive TEXT NOT NULL DEFAULT '', pr_state TEXT NOT NULL DEFAULT '', applied_base TEXT NOT NULL DEFAULT '', shipped_at INTEGER, ship_note TEXT NOT NULL DEFAULT '', sync_conflicts TEXT NOT NULL DEFAULT '[]', parent_id TEXT NOT NULL DEFAULT '', issue_number INTEGER, issue_url TEXT NOT NULL DEFAULT '', estimate TEXT, pipeline TEXT NOT NULL, state TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS phase_runs (
  id TEXT PRIMARY KEY, change_id TEXT NOT NULL, phase TEXT NOT NULL, iteration INTEGER NOT NULL, agent TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '', effort TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '', cost_usd REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_cached INTEGER,
  tokens_out INTEGER NOT NULL DEFAULT 0, output TEXT, error TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, ended_at INTEGER);
CREATE INDEX IF NOT EXISTS phase_runs_change ON phase_runs(change_id);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, change_id TEXT NOT NULL, phase_run_id TEXT, ts INTEGER NOT NULL,
  kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS events_change ON events(change_id, id);
CREATE TABLE IF NOT EXISTS test_runs (
  id TEXT PRIMARY KEY, change_id TEXT NOT NULL, iteration INTEGER NOT NULL, run INTEGER NOT NULL, exit_code INTEGER NOT NULL,
  passed INTEGER NOT NULL, duration_ms INTEGER NOT NULL, results TEXT NOT NULL, output_tail TEXT NOT NULL,
  signature TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS test_runs_change ON test_runs(change_id);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY, change_id TEXT NOT NULL, phase TEXT NOT NULL, question TEXT NOT NULL, decision TEXT NOT NULL,
  rationale TEXT NOT NULL, confidence REAL NOT NULL, override TEXT NOT NULL DEFAULT '', reviewed_at INTEGER, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS decisions_change ON decisions(change_id);
CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY, change_id TEXT NOT NULL, kind TEXT NOT NULL, opened_at INTEGER NOT NULL, answered_at INTEGER,
  answer TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS checkpoints_change ON checkpoints(change_id, answered_at);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS review_comments (
  id TEXT PRIMARY KEY, change_id TEXT NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, line_text TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL, round INTEGER, source TEXT NOT NULL DEFAULT 'specloop', github_id TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '', selected INTEGER NOT NULL DEFAULT 1, dismissed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS review_comments_change ON review_comments(change_id);
`;

/** Indexes on columns older databases only get from migrate(). */
const DDL_AFTER_MIGRATE = `
CREATE UNIQUE INDEX IF NOT EXISTS review_comments_github ON review_comments(change_id, github_id) WHERE github_id != '';
`;

/** Additive column migrations for databases created by older versions. */
function migrate(sqlite: Database.Database) {
  const has = (table: string, col: string) =>
    (sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
  if (!has("projects", "setup")) sqlite.exec("ALTER TABLE projects ADD COLUMN setup TEXT");
  if (!has("projects", "lint_command")) sqlite.exec("ALTER TABLE projects ADD COLUMN lint_command TEXT NOT NULL DEFAULT ''");
  if (!has("projects", "typecheck_command")) sqlite.exec("ALTER TABLE projects ADD COLUMN typecheck_command TEXT NOT NULL DEFAULT ''");
  if (!has("projects", "gate_modes"))
    sqlite.exec(`ALTER TABLE projects ADD COLUMN gate_modes TEXT NOT NULL DEFAULT '{"lint":"blocking","typecheck":"blocking"}'`);
  if (!has("changes", "pr_url")) sqlite.exec("ALTER TABLE changes ADD COLUMN pr_url TEXT NOT NULL DEFAULT ''");
  if (!has("changes", "applied_commit")) sqlite.exec("ALTER TABLE changes ADD COLUMN applied_commit TEXT NOT NULL DEFAULT ''");
  if (!has("changes", "specs_local")) sqlite.exec("ALTER TABLE changes ADD COLUMN specs_local INTEGER NOT NULL DEFAULT 0");
  if (!has("changes", "spec_archive")) sqlite.exec("ALTER TABLE changes ADD COLUMN spec_archive TEXT NOT NULL DEFAULT ''");
  const add = (col: string, def: string) => !has("changes", col) && sqlite.exec(`ALTER TABLE changes ADD COLUMN ${col} ${def}`);
  // Changes from before specs went to the base branch keep them on their own branch; projects get the new way.
  add("specs_on_base", "INTEGER NOT NULL DEFAULT 0");
  if (!has("projects", "agent_profiles")) sqlite.exec("ALTER TABLE projects ADD COLUMN agent_profiles TEXT");
  if (!has("projects", "specs_on_base")) sqlite.exec("ALTER TABLE projects ADD COLUMN specs_on_base INTEGER NOT NULL DEFAULT 1");
  add("pr_state", "TEXT NOT NULL DEFAULT ''");
  add("applied_base", "TEXT NOT NULL DEFAULT ''");
  add("shipped_at", "INTEGER");
  add("ship_note", "TEXT NOT NULL DEFAULT ''");
  add("sync_conflicts", "TEXT NOT NULL DEFAULT '[]'");
  add("parent_id", "TEXT NOT NULL DEFAULT ''");
  add("estimate", "TEXT");
  // Changes from before change types are Features (keeping their explore choice).
  add("type", "TEXT NOT NULL DEFAULT 'feature'");
  // Changes from before depths are Full. Runs from before cached tokens were recorded keep NULL: not known.
  add("depth", "TEXT NOT NULL DEFAULT 'full'");
  add("tokens_cached", "INTEGER");
  if (!has("phase_runs", "tokens_cached")) sqlite.exec("ALTER TABLE phase_runs ADD COLUMN tokens_cached INTEGER");
  if (!has("changes", "explore")) sqlite.exec("ALTER TABLE changes ADD COLUMN explore INTEGER NOT NULL DEFAULT 0");
  if (!has("decisions", "reviewed_at")) sqlite.exec("ALTER TABLE decisions ADD COLUMN reviewed_at INTEGER");
  // GitHub: the issue a change started from, the project's issue comments setting, imported PR comments.
  add("issue_number", "INTEGER");
  add("issue_url", "TEXT NOT NULL DEFAULT ''");
  if (!has("projects", "issue_comments")) sqlite.exec("ALTER TABLE projects ADD COLUMN issue_comments INTEGER NOT NULL DEFAULT 0");
  const addComment = (col: string, def: string) => !has("review_comments", col) && sqlite.exec(`ALTER TABLE review_comments ADD COLUMN ${col} ${def}`);
  addComment("source", "TEXT NOT NULL DEFAULT 'specloop'");
  addComment("github_id", "TEXT NOT NULL DEFAULT ''");
  addComment("author", "TEXT NOT NULL DEFAULT ''");
  addComment("selected", "INTEGER NOT NULL DEFAULT 1");
  addComment("dismissed", "INTEGER NOT NULL DEFAULT 0");
  sqlite.exec(DDL_AFTER_MIGRATE);
}

/**
 * The checkpoint a change waited at before checkpoints were stored, deduced as the app did then: from its sync
 * conflicts and the step the engine left it at (the proposal checkpoint stands before the step its type runs after
 * the proposal).
 */
function legacyGate(c: { status: string; phase: string; type: string; explore: number; sync_conflicts: string }): CheckpointKind {
  if (c.status === "needs_attention") return "needs_you";
  let conflicts: unknown = [];
  try {
    conflicts = JSON.parse(c.sync_conflicts || "[]");
  } catch {}
  if (Array.isArray(conflicts) && conflicts.length) return "sync";
  if (c.phase === "propose") return "exploration";
  // nextPhase reads an unknown type as a Feature, as the app does.
  return c.phase === nextPhase({ type: c.type as ChangeType, explore: !!c.explore }, "propose") ? "proposal" : "tasks";
}

/** Once, when the checkpoints table is created: changes already waiting get an open checkpoint dated now. */
function backfillCheckpoints(sqlite: Database.Database) {
  const waiting = sqlite
    .prepare("SELECT id, status, phase, type, explore, sync_conflicts FROM changes WHERE status IN ('awaiting_approval', 'needs_attention')")
    .all() as { id: string; status: string; phase: Phase; type: string; explore: number; sync_conflicts: string }[];
  const insert = sqlite.prepare("INSERT INTO checkpoints (id, change_id, kind, opened_at, answered_at, answer) VALUES (?, ?, ?, ?, NULL, '')");
  const now = Date.now();
  for (const c of waiting) insert.run(nanoid(10), c.id, legacyGate(c), now);
}

export function openDb(file = join(DATA_DIR, "specloop.db")) {
  if (file !== ":memory:") mkdirSync(DATA_DIR, { recursive: true });
  const sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("busy_timeout = 5000");
  const hadCheckpoints = !!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'checkpoints'").get();
  sqlite.exec(DDL);
  migrate(sqlite);
  if (!hadCheckpoints) backfillCheckpoints(sqlite);
  return drizzle(sqlite, { schema: { projects, changes, phaseRuns, events, testRuns, decisions, settings, reviewComments, checkpoints } });
}

export type Db = ReturnType<typeof openDb>;
