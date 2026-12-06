import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text, integer, real } from "drizzle-orm/sqlite-core";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CostEstimate, PipelineConfig, PrState, ProjectSetup, TestCaseResult } from "@specloop/shared";
import { DATA_DIR } from "./paths.js";

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  repoPath: text("repo_path").notNull(),
  baseBranch: text("base_branch").notNull(),
  setupCommand: text("setup_command").notNull().default(""),
  testCommand: text("test_command").notNull().default(""),
  junitPath: text("junit_path").notNull().default(""),
  extraRepos: text("extra_repos", { mode: "json" }).$type<string[]>().notNull(),
  notes: text("notes").notNull().default(""),
  pipeline: text("pipeline", { mode: "json" }).$type<PipelineConfig | null>(),
  setup: text("setup", { mode: "json" }).$type<ProjectSetup | null>(),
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
  tokensOut: integer("tokens_out").notNull().default(0),
  error: text("error").notNull().default(""),
  prUrl: text("pr_url").notNull().default(""),
  explore: integer("explore", { mode: "boolean" }).notNull().default(false),
  appliedCommit: text("applied_commit").notNull().default(""),
  specsLocal: integer("specs_local", { mode: "boolean" }).notNull().default(false),
  specArchive: text("spec_archive").notNull().default(""),
  prState: text("pr_state").$type<PrState>().notNull().default(""),
  appliedBase: text("applied_base").notNull().default(""),
  shippedAt: integer("shipped_at"),
  shipNote: text("ship_note").notNull().default(""),
  syncConflicts: text("sync_conflicts", { mode: "json" }).$type<string[]>().notNull().default([]),
  parentId: text("parent_id").notNull().default(""),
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
  /** Review round being worked on (the maintainer's diff comments are the feedback); 0 when none. */
  reviewRound: number;
  /** The base branch commit last merged in by a sync; the change's own diff starts there. "" when never synced. */
  syncBase: string;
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
  reviewRound: 0,
  syncBase: "",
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
  createdAt: integer("created_at").notNull(),
});

export const reviewComments = sqliteTable("review_comments", {
  id: text("id").primaryKey(),
  changeId: text("change_id").notNull(),
  file: text("file").notNull(),
  line: integer("line").notNull(),
  lineText: text("line_text").notNull().default(""),
  body: text("body").notNull(),
  round: integer("round"),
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
  extra_repos TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '', pipeline TEXT, setup TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS changes (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL,
  status TEXT NOT NULL, phase TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, branch TEXT NOT NULL DEFAULT '',
  worktree_path TEXT NOT NULL DEFAULT '', base_commit TEXT NOT NULL DEFAULT '', lock_commit TEXT NOT NULL DEFAULT '',
  cost_usd REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '', pr_url TEXT NOT NULL DEFAULT '', explore INTEGER NOT NULL DEFAULT 0, applied_commit TEXT NOT NULL DEFAULT '', specs_local INTEGER NOT NULL DEFAULT 0, spec_archive TEXT NOT NULL DEFAULT '', pr_state TEXT NOT NULL DEFAULT '', applied_base TEXT NOT NULL DEFAULT '', shipped_at INTEGER, ship_note TEXT NOT NULL DEFAULT '', sync_conflicts TEXT NOT NULL DEFAULT '[]', parent_id TEXT NOT NULL DEFAULT '', estimate TEXT, pipeline TEXT NOT NULL, state TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS phase_runs (
  id TEXT PRIMARY KEY, change_id TEXT NOT NULL, phase TEXT NOT NULL, iteration INTEGER NOT NULL, agent TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '', effort TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '', cost_usd REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0,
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
  rationale TEXT NOT NULL, confidence REAL NOT NULL, override TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS decisions_change ON decisions(change_id);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS review_comments (
  id TEXT PRIMARY KEY, change_id TEXT NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, line_text TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL, round INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS review_comments_change ON review_comments(change_id);
`;

/** Additive column migrations for databases created by older versions. */
function migrate(sqlite: Database.Database) {
  const has = (table: string, col: string) =>
    (sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
  if (!has("projects", "setup")) sqlite.exec("ALTER TABLE projects ADD COLUMN setup TEXT");
  if (!has("changes", "pr_url")) sqlite.exec("ALTER TABLE changes ADD COLUMN pr_url TEXT NOT NULL DEFAULT ''");
  if (!has("changes", "applied_commit")) sqlite.exec("ALTER TABLE changes ADD COLUMN applied_commit TEXT NOT NULL DEFAULT ''");
  if (!has("changes", "specs_local")) sqlite.exec("ALTER TABLE changes ADD COLUMN specs_local INTEGER NOT NULL DEFAULT 0");
  if (!has("changes", "spec_archive")) sqlite.exec("ALTER TABLE changes ADD COLUMN spec_archive TEXT NOT NULL DEFAULT ''");
  const add = (col: string, def: string) => !has("changes", col) && sqlite.exec(`ALTER TABLE changes ADD COLUMN ${col} ${def}`);
  add("pr_state", "TEXT NOT NULL DEFAULT ''");
  add("applied_base", "TEXT NOT NULL DEFAULT ''");
  add("shipped_at", "INTEGER");
  add("ship_note", "TEXT NOT NULL DEFAULT ''");
  add("sync_conflicts", "TEXT NOT NULL DEFAULT '[]'");
  add("parent_id", "TEXT NOT NULL DEFAULT ''");
  add("estimate", "TEXT");
  if (!has("changes", "explore")) sqlite.exec("ALTER TABLE changes ADD COLUMN explore INTEGER NOT NULL DEFAULT 0");
}

export function openDb(file = join(DATA_DIR, "specloop.db")) {
  if (file !== ":memory:") mkdirSync(DATA_DIR, { recursive: true });
  const sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.exec(DDL);
  migrate(sqlite);
  return drizzle(sqlite, { schema: { projects, changes, phaseRuns, events, testRuns, decisions, settings, reviewComments } });
}

export type Db = ReturnType<typeof openDb>;
