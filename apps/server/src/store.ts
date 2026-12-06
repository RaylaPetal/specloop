import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { EventEmitter } from "node:events";
import {
  deliveryOf,
  DEFAULT_PIPELINE,
  PipelineConfigSchema,
  normalizePipeline,
  type AgentEvent,
  type Change,
  type Decision,
  type EventKind,
  type PhaseRun,
  type PipelineConfig,
  type ReviewComment,
  type ChangeLink,
  type LeftoverIssue,
  type Project,
  type ProjectSetup,
  type StreamMessage,
  type TestRun,
} from "@specloop/shared";
import { changes, decisions, emptyState, events, phaseRuns, projects, reviewComments, settings, testRuns, type Db, type EngineState } from "./db.js";

/** Rows saved by older versions predate some pipeline phases. */
const withPipeline = <T extends { pipeline: PipelineConfig | null }>(r: T): T => ({ ...r, pipeline: normalizePipeline(r.pipeline) });

export class Store {
  readonly bus = new EventEmitter();
  constructor(readonly db: Db) {
    this.bus.setMaxListeners(200);
  }

  private emit(msg: StreamMessage) {
    this.bus.emit("message", msg);
  }

  // ---- settings
  getSetting<T>(key: string, fallback: T): T {
    const row = this.db.select().from(settings).where(eq(settings.key, key)).get();
    return row ? (row.value as T) : fallback;
  }
  setSetting(key: string, value: unknown) {
    this.db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } }).run();
  }
  defaultPipeline(): PipelineConfig {
    const parsed = PipelineConfigSchema.safeParse(this.getSetting("pipeline", DEFAULT_PIPELINE));
    return parsed.success ? parsed.data : DEFAULT_PIPELINE;
  }

  // ---- projects
  listProjects(): Project[] {
    return (this.db.select().from(projects).orderBy(asc(projects.name)).all() as Project[]).map(withPipeline);
  }
  getProject(id: string): Project | undefined {
    const p = this.db.select().from(projects).where(eq(projects.id, id)).get() as Project | undefined;
    return p && withPipeline(p);
  }
  createProject(p: Omit<Project, "id" | "createdAt" | "setup"> & { setup?: Project["setup"] }): Project {
    const row: Project = { ...p, setup: p.setup ?? null, id: nanoid(10), createdAt: Date.now() };
    this.db.insert(projects).values(row).run();
    return row;
  }
  updateProject(id: string, patch: Partial<Omit<Project, "id" | "createdAt">>) {
    this.db.update(projects).set(patch).where(eq(projects.id, id)).run();
    return this.getProject(id);
  }
  setProjectSetup(id: string, setup: ProjectSetup) {
    this.db.update(projects).set({ setup: { ...setup, updatedAt: Date.now() } }).where(eq(projects.id, id)).run();
    return this.getProject(id);
  }
  deleteProject(id: string) {
    this.db.delete(projects).where(eq(projects.id, id)).run();
  }

  // ---- changes
  private toChange(row: typeof changes.$inferSelect & { delivery: Change["delivery"] }): Change {
    const { state: _s, ...rest } = row;
    return rest as Change;
  }
  listChanges(projectId?: string): Change[] {
    const q = this.db.select().from(changes);
    const rows = (projectId ? q.where(eq(changes.projectId, projectId)) : q).orderBy(desc(changes.updatedAt)).all();
    return rows.map((r) => this.toChange(withPipeline({ ...r, syncConflicts: r.syncConflicts ?? [], delivery: deliveryOf(r) })));
  }
  getChangeRow(id: string) {
    const r = this.db.select().from(changes).where(eq(changes.id, id)).get();
    return r && withPipeline({ ...r, syncConflicts: r.syncConflicts ?? [], state: { ...emptyState(), ...r.state }, delivery: deliveryOf(r) });
  }
  getChange(id: string): Change | undefined {
    const r = this.getChangeRow(id);
    return r ? this.toChange(r) : undefined;
  }
  insertChange(row: typeof changes.$inferInsert) {
    this.db.insert(changes).values(row).run();
    this.emit({ type: "change", change: this.getChange(row.id)! });
  }
  updateChange(id: string, patch: Partial<Omit<typeof changes.$inferInsert, "id">>) {
    this.db.update(changes).set({ ...patch, updatedAt: Date.now() }).where(eq(changes.id, id)).run();
    const c = this.getChange(id);
    if (c) this.emit({ type: "change", change: c });
    return c;
  }
  updateState(id: string, patch: Partial<EngineState>) {
    const row = this.getChangeRow(id)!;
    this.db.update(changes).set({ state: { ...row.state, ...patch } }).where(eq(changes.id, id)).run();
  }
  addUsage(id: string, u: { costUsd: number; tokensIn: number; tokensOut: number }) {
    const r = this.getChangeRow(id)!;
    this.updateChange(id, { costUsd: r.costUsd + u.costUsd, tokensIn: r.tokensIn + u.tokensIn, tokensOut: r.tokensOut + u.tokensOut });
  }
  deleteChange(id: string) {
    for (const t of [events, phaseRuns, testRuns, decisions, reviewComments] as const) this.db.delete(t).where(eq(t.changeId, id)).run();
    this.db.delete(changes).where(eq(changes.id, id)).run();
  }

  // ---- cost history
  /**
   * What one phase cost each finished change, run with this agent and model: one total per change (all its runs of
   * that phase summed). In one project, or in all of them.
   */
  phaseTotals(phase: string, agent: string, model: string, projectId?: string): number[] {
    const rows = this.db
      .select({ total: sql<number>`sum(${phaseRuns.costUsd})` })
      .from(phaseRuns)
      .innerJoin(changes, eq(changes.id, phaseRuns.changeId))
      .where(
        and(
          eq(phaseRuns.phase, phase),
          eq(phaseRuns.agent, agent),
          eq(phaseRuns.model, model),
          eq(changes.status, "done"),
          projectId ? eq(changes.projectId, projectId) : undefined,
        ),
      )
      .groupBy(phaseRuns.changeId)
      .all();
    return rows.map((r) => Number(r.total) || 0);
  }

  // ---- follow-ups
  /** The minor issues the change's last successful review reported. */
  leftoverIssues(changeId: string): LeftoverIssue[] {
    const review = this.listRuns(changeId).filter((r) => r.phase === "review" && r.status === "succeeded").pop();
    const issues = ((review?.output as { issues?: { severity: string; file: string; description: string }[] } | null)?.issues ?? []);
    return issues.filter((i) => i.severity !== "blocking").map(({ file, description }) => ({ file, description }));
  }
  /** The change's last successful implement summary. */
  lastSummary(changeId: string): string {
    const run = this.listRuns(changeId).filter((r) => r.phase === "implement" && r.status === "succeeded").pop();
    return (run?.output as { summary?: string } | null)?.summary ?? "";
  }
  link(id: string): ChangeLink | null {
    const c = this.getChange(id);
    return c ? { id: c.id, title: c.title, status: c.status, delivery: c.delivery, branch: c.branch } : null;
  }
  followUps(id: string): ChangeLink[] {
    return this.listChanges()
      .filter((c) => c.parentId === id)
      .map((c) => ({ id: c.id, title: c.title, status: c.status, delivery: c.delivery, branch: c.branch }));
  }

  // ---- review comments
  listComments(changeId: string): ReviewComment[] {
    return this.db.select().from(reviewComments).where(eq(reviewComments.changeId, changeId)).orderBy(asc(reviewComments.createdAt)).all() as ReviewComment[];
  }
  addComment(c: Pick<ReviewComment, "changeId" | "file" | "line" | "lineText" | "body">): ReviewComment {
    const now = Date.now();
    const row: ReviewComment = { ...c, id: nanoid(10), round: null, createdAt: now, updatedAt: now };
    this.db.insert(reviewComments).values(row).run();
    return row;
  }
  /** Edits or deletes a pending comment; sent comments are history and stay as they were. */
  updateComment(changeId: string, id: string, body: string): ReviewComment | null {
    const c = this.listComments(changeId).find((x) => x.id === id);
    if (!c || c.round !== null) return null;
    this.db.update(reviewComments).set({ body, updatedAt: Date.now() }).where(eq(reviewComments.id, id)).run();
    return { ...c, body };
  }
  deleteComment(changeId: string, id: string): boolean {
    const c = this.listComments(changeId).find((x) => x.id === id);
    if (!c || c.round !== null) return false;
    this.db.delete(reviewComments).where(eq(reviewComments.id, id)).run();
    return true;
  }
  stampComments(ids: string[], round: number) {
    for (const id of ids) this.db.update(reviewComments).set({ round }).where(eq(reviewComments.id, id)).run();
  }

  // ---- phase runs
  startRun(r: Omit<PhaseRun, "id" | "status" | "startedAt" | "endedAt" | "costUsd" | "tokensIn" | "tokensOut" | "output" | "error" | "sessionId" | "commit">): PhaseRun {
    const row: PhaseRun = { ...r, id: nanoid(10), status: "running", startedAt: Date.now(), endedAt: null, costUsd: 0, tokensIn: 0, tokensOut: 0, output: null, error: "", sessionId: "", commit: "" };
    this.db.insert(phaseRuns).values(row).run();
    return row;
  }
  finishRun(id: string, patch: Partial<PhaseRun>) {
    this.db.update(phaseRuns).set({ ...patch, endedAt: Date.now() }).where(eq(phaseRuns.id, id)).run();
  }
  listRuns(changeId: string): PhaseRun[] {
    return this.db.select().from(phaseRuns).where(eq(phaseRuns.changeId, changeId)).orderBy(asc(phaseRuns.startedAt)).all() as PhaseRun[];
  }

  // ---- events
  addEvent(changeId: string, phaseRunId: string | null, kind: EventKind, title: string, body = ""): AgentEvent {
    const ts = Date.now();
    const res = this.db.insert(events).values({ changeId, phaseRunId, ts, kind, title, body }).returning({ id: events.id }).get();
    const ev: AgentEvent = { id: res.id, changeId, phaseRunId, ts, kind, title, body };
    this.emit({ type: "event", event: ev });
    return ev;
  }
  listEvents(changeId: string, after = 0, limit = 2000): AgentEvent[] {
    return this.db
      .select()
      .from(events)
      .where(and(eq(events.changeId, changeId), gt(events.id, after)))
      .orderBy(asc(events.id))
      .limit(limit)
      .all() as AgentEvent[];
  }

  // ---- tests
  addTestRun(t: Omit<TestRun, "id" | "createdAt">): TestRun {
    const row = { ...t, id: nanoid(10), createdAt: Date.now() };
    this.db.insert(testRuns).values(row).run();
    return row;
  }
  listTestRuns(changeId: string): TestRun[] {
    return this.db.select().from(testRuns).where(eq(testRuns.changeId, changeId)).orderBy(asc(testRuns.createdAt)).all() as TestRun[];
  }

  // ---- decisions
  addDecision(d: Omit<Decision, "id" | "createdAt" | "override">) {
    this.db.insert(decisions).values({ ...d, id: nanoid(10), createdAt: Date.now(), override: "" }).run();
  }
  listDecisions(changeId: string): Decision[] {
    return this.db.select().from(decisions).where(eq(decisions.changeId, changeId)).orderBy(asc(decisions.createdAt)).all() as Decision[];
  }
  setOverride(id: string, override: string) {
    this.db.update(decisions).set({ override }).where(eq(decisions.id, id)).run();
    return this.db.select().from(decisions).where(eq(decisions.id, id)).get() as Decision | undefined;
  }
}
