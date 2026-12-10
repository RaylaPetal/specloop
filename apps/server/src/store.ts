import { and, asc, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { EventEmitter } from "node:events";
import {
  CHANGE_TYPES,
  DEPTHS,
  deliveryOf,
  DEFAULT_PIPELINE,
  PipelineConfigSchema,
  normalizePipeline,
  type AgentEvent,
  LOW_CONFIDENCE,
  type Change,
  type Checkpoint,
  type CheckpointAnswer,
  type CheckpointKind,
  type Decision,
  type Depth,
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
import { changes, checkpoints, decisions, emptyState, events, phaseRuns, projects, reviewComments, settings, testRuns, type Db, type EngineState } from "./db.js";

/** Rows saved by older versions predate some pipeline phases. */
const withPipeline = <T extends { pipeline: PipelineConfig | null }>(r: T): T => ({ ...r, pipeline: normalizePipeline(r.pipeline) });

/** A type this version doesn't know (written by a newer one) reads as a Feature. */
const withType = <T extends { type: string }>(r: T): T & { type: Change["type"] } => ({
  ...r,
  type: (CHANGE_TYPES as readonly string[]).includes(r.type) ? (r.type as Change["type"]) : "feature",
  ...("depth" in r ? { depth: (DEPTHS as readonly unknown[]).includes(r.depth) ? r.depth : "full" } : {}),
});

/** Projects saved before quality gates existed, or with a partial mode object: missing modes are blocking. */
const toProject = (r: Project): Project =>
  withPipeline({ ...r, gateModes: { lint: r.gateModes?.lint ?? "blocking", typecheck: r.gateModes?.typecheck ?? "blocking" } });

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
    return (this.db.select().from(projects).orderBy(asc(projects.name)).all() as Project[]).map(toProject);
  }
  getProject(id: string): Project | undefined {
    const p = this.db.select().from(projects).where(eq(projects.id, id)).get() as Project | undefined;
    return p && toProject(p);
  }
  createProject(
    p: Omit<Project, "id" | "createdAt" | "setup" | "lintCommand" | "typecheckCommand" | "gateModes" | "issueComments" | "specsOnBase" | "agentProfiles"> &
      Partial<Pick<Project, "setup" | "lintCommand" | "typecheckCommand" | "gateModes" | "issueComments" | "specsOnBase">>,
  ): Project {
    const row: Project = {
      ...p,
      issueComments: p.issueComments ?? false,
      specsOnBase: p.specsOnBase ?? true,
      agentProfiles: null,
      lintCommand: p.lintCommand ?? "",
      typecheckCommand: p.typecheckCommand ?? "",
      gateModes: { lint: p.gateModes?.lint ?? "blocking", typecheck: p.gateModes?.typecheck ?? "blocking" },
      setup: p.setup ?? null,
      id: nanoid(10),
      createdAt: Date.now(),
    };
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
  private toChange(row: typeof changes.$inferSelect & { delivery: Change["delivery"]; checkpoint: Checkpoint | null }): Change {
    const { state: _s, ...rest } = row;
    return rest as Change;
  }
  /** Open checkpoints by change id (one query; a change has at most one). */
  private openByChange(ids?: string[]): Map<string, Checkpoint> {
    const rows = this.db
      .select()
      .from(checkpoints)
      .where(and(isNull(checkpoints.answeredAt), ids ? inArray(checkpoints.changeId, ids) : undefined))
      .all() as Checkpoint[];
    return new Map(rows.map((r) => [r.changeId, r]));
  }
  listChanges(projectId?: string): Change[] {
    const q = this.db.select().from(changes);
    const rows = (projectId ? q.where(eq(changes.projectId, projectId)) : q).orderBy(desc(changes.updatedAt)).all();
    const open = this.openByChange();
    return rows.map((r) =>
      this.toChange(withPipeline({ ...withType(r), syncConflicts: r.syncConflicts ?? [], delivery: deliveryOf(r), checkpoint: open.get(r.id) ?? null })),
    );
  }
  getChangeRow(id: string) {
    const r = this.db.select().from(changes).where(eq(changes.id, id)).get();
    return (
      r &&
      withPipeline({
        ...withType(r),
        syncConflicts: r.syncConflicts ?? [],
        state: { ...emptyState(), ...r.state },
        delivery: deliveryOf(r),
        checkpoint: this.openByChange([id]).get(id) ?? null,
      })
    );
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
  addUsage(id: string, u: { costUsd: number; tokensIn: number; tokensCached: number; tokensOut: number }) {
    const r = this.getChangeRow(id)!;
    this.updateChange(id, {
      costUsd: r.costUsd + u.costUsd,
      tokensIn: r.tokensIn + u.tokensIn,
      // Unknown stays unknown once runs that didn't record it are in the total.
      tokensCached: r.tokensCached === null && r.tokensIn > 0 ? null : (r.tokensCached ?? 0) + u.tokensCached,
      tokensOut: r.tokensOut + u.tokensOut,
    });
  }
  deleteChange(id: string) {
    for (const t of [events, phaseRuns, testRuns, decisions, reviewComments, checkpoints] as const) this.db.delete(t).where(eq(t.changeId, id)).run();
    this.db.delete(changes).where(eq(changes.id, id)).run();
  }

  // ---- checkpoints
  /**
   * Records that the change stops at a checkpoint. Stopping again at the open one keeps it; an open one of another
   * kind is closed as superseded, so a change has at most one open checkpoint.
   */
  openCheckpoint(changeId: string, kind: CheckpointKind): Checkpoint {
    const open = this.openByChange([changeId]).get(changeId);
    if (open?.kind === kind) return open;
    if (open) this.closeCheckpoint(changeId, "superseded");
    const row: Checkpoint = { id: nanoid(10), changeId, kind, openedAt: Date.now(), answeredAt: null, answer: "" };
    this.db.insert(checkpoints).values(row).run();
    return row;
  }
  /** Closes the change's open checkpoint, if any, with what answered it. */
  closeCheckpoint(changeId: string, answer: CheckpointAnswer) {
    this.db
      .update(checkpoints)
      .set({ answeredAt: Date.now(), answer })
      .where(and(eq(checkpoints.changeId, changeId), isNull(checkpoints.answeredAt)))
      .run();
  }
  /** The change's checkpoints, open and closed, oldest first. */
  listCheckpoints(changeId: string): Checkpoint[] {
    return this.db.select().from(checkpoints).where(eq(checkpoints.changeId, changeId)).orderBy(asc(checkpoints.openedAt), sql`rowid`).all() as Checkpoint[];
  }
  /** Every open checkpoint, across all changes. */
  openCheckpoints(): Checkpoint[] {
    return [...this.openByChange().values()];
  }

  // ---- cost history
  /**
   * What one phase cost each finished change, run with this agent and model: one total per change (all its runs of
   * that phase summed). In one project, or in all of them. A Quick change's proposal step writes the whole spec, so
   * `propose` only counts changes of the same depth.
   */
  phaseTotals(phase: string, agent: string, model: string, projectId?: string, depth: Depth = "full"): number[] {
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
          phase === "propose" ? eq(changes.depth, depth) : undefined,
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
    const row: ReviewComment = {
      ...c,
      id: nanoid(10),
      round: null,
      source: "specloop",
      githubId: "",
      author: "",
      selected: true,
      dismissed: false,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(reviewComments).values(row).run();
    return row;
  }
  /**
   * Edits a pending Specloop comment; sent comments are history and stay as they were. A GitHub comment's text is
   * GitHub's: it can only be selected or dismissed (`"github"`).
   */
  updateComment(changeId: string, id: string, body: string): ReviewComment | null | "github" {
    const c = this.listComments(changeId).find((x) => x.id === id);
    if (!c || c.round !== null) return null;
    if (c.source === "github") return "github";
    this.db.update(reviewComments).set({ body, updatedAt: Date.now() }).where(eq(reviewComments.id, id)).run();
    return { ...c, body };
  }
  /** Deletes a pending Specloop comment. A GitHub comment is dismissed instead (`"github"`), so it isn't imported again. */
  deleteComment(changeId: string, id: string): boolean | "github" {
    const c = this.listComments(changeId).find((x) => x.id === id);
    if (!c || c.round !== null) return false;
    if (c.source === "github") return "github";
    this.db.delete(reviewComments).where(eq(reviewComments.id, id)).run();
    return true;
  }
  /** Selects, unselects or dismisses an unsent, undismissed GitHub comment; null when it isn't one. */
  flagGithubComment(changeId: string, id: string, flags: { selected?: boolean; dismissed?: true }): ReviewComment | null {
    const c = this.listComments(changeId).find((x) => x.id === id);
    if (!c || c.source !== "github" || c.round !== null || c.dismissed) return null;
    const patch = { ...(flags.selected !== undefined ? { selected: flags.selected } : {}), ...(flags.dismissed ? { dismissed: true, selected: false } : {}) };
    this.db.update(reviewComments).set({ ...patch, updatedAt: Date.now() }).where(eq(reviewComments.id, id)).run();
    return { ...c, ...patch };
  }
  /**
   * Merges what the pull request has now into the change's imported comments: new ones are added unselected, unsent
   * ones get GitHub's current text, sent and dismissed ones are kept as they are, and unsent ones GitHub no longer
   * returns (thread resolved, comment deleted) are removed. Returns how many were added.
   */
  syncGithubComments(
    changeId: string,
    fetched: { githubId: string; file: string; line: number; lineText: string; body: string; author: string; createdAt: number }[],
  ): number {
    const existing = new Map(
      this.listComments(changeId)
        .filter((c) => c.source === "github")
        .map((c) => [c.githubId, c]),
    );
    const seen = new Set<string>();
    let added = 0;
    const now = Date.now();
    this.db.transaction((tx) => {
      for (const f of fetched) {
        if (seen.has(f.githubId)) continue;
        seen.add(f.githubId);
        const c = existing.get(f.githubId);
        if (!c) {
          tx.insert(reviewComments)
            .values({ ...f, id: nanoid(10), changeId, round: null, source: "github", selected: false, dismissed: false, updatedAt: now })
            .run();
          added++;
        } else if (c.round === null && !c.dismissed && c.body !== f.body) {
          tx.update(reviewComments).set({ body: f.body, updatedAt: now }).where(eq(reviewComments.id, c.id)).run();
        }
      }
      for (const c of existing.values())
        if (c.round === null && !c.dismissed && !seen.has(c.githubId)) tx.delete(reviewComments).where(eq(reviewComments.id, c.id)).run();
    });
    return added;
  }
  /** Changes (not shipped) with imported comments nobody has selected, dismissed or sent yet: how many, since when. */
  newPrComments(): { changeId: string; count: number; since: number }[] {
    return this.db
      .select({ changeId: reviewComments.changeId, count: sql<number>`count(*)`, since: sql<number>`min(${reviewComments.createdAt})` })
      .from(reviewComments)
      .innerJoin(changes, eq(changes.id, reviewComments.changeId))
      .where(
        and(
          eq(reviewComments.source, "github"),
          isNull(reviewComments.round),
          eq(reviewComments.selected, false),
          eq(reviewComments.dismissed, false),
          isNull(changes.shippedAt),
        ),
      )
      .groupBy(reviewComments.changeId)
      .all()
      .map((r) => ({ changeId: r.changeId, count: Number(r.count), since: Number(r.since) }));
  }
  stampComments(ids: string[], round: number) {
    for (const id of ids) this.db.update(reviewComments).set({ round }).where(eq(reviewComments.id, id)).run();
  }

  // ---- phase runs
  startRun(r: Omit<PhaseRun, "id" | "status" | "startedAt" | "endedAt" | "costUsd" | "tokensIn" | "tokensCached" | "tokensOut" | "output" | "error" | "sessionId" | "commit">): PhaseRun {
    const row: PhaseRun = { ...r, id: nanoid(10), status: "running", startedAt: Date.now(), endedAt: null, costUsd: 0, tokensIn: 0, tokensCached: 0, tokensOut: 0, output: null, error: "", sessionId: "", commit: "" };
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
  addDecision(d: Omit<Decision, "id" | "createdAt" | "override" | "reviewedAt">) {
    this.db.insert(decisions).values({ ...d, id: nanoid(10), createdAt: Date.now(), override: "", reviewedAt: null }).run();
  }
  getDecision(id: string): Decision | undefined {
    return this.db.select().from(decisions).where(eq(decisions.id, id)).get() as Decision | undefined;
  }
  /** Marks a decision reviewed; the first time is kept. */
  markReviewed(id: string): Decision | undefined {
    this.db.update(decisions).set({ reviewedAt: Date.now() }).where(and(eq(decisions.id, id), isNull(decisions.reviewedAt))).run();
    return this.getDecision(id);
  }
  /** Low-confidence decisions nobody has overridden or reviewed, across all changes. */
  decisionsToReview(): Decision[] {
    return this.db
      .select()
      .from(decisions)
      .where(and(lt(decisions.confidence, LOW_CONFIDENCE), eq(decisions.override, ""), isNull(decisions.reviewedAt)))
      .orderBy(asc(decisions.createdAt))
      .all() as Decision[];
  }
  listDecisions(changeId: string): Decision[] {
    return this.db.select().from(decisions).where(eq(decisions.changeId, changeId)).orderBy(asc(decisions.createdAt)).all() as Decision[];
  }
  /** Saving a non-empty override also marks the decision reviewed (the first time is kept). */
  setOverride(id: string, override: string) {
    this.db.update(decisions).set({ override }).where(eq(decisions.id, id)).run();
    if (override.trim()) this.markReviewed(id);
    return this.getDecision(id);
  }
}
