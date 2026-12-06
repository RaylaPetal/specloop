import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-checkpoints-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { DEMO_PIPELINE } = await import("../src/demo.js");
const { gateOf } = await import("@specloop/shared");

const root = process.env.SPECLOOP_DATA!;

/** A store with one bare change (no repository: only the rows matter here). */
function bare(status = "awaiting_approval") {
  const store = new Store(openDb(":memory:"));
  const now = Date.now();
  store.db.$client
    .prepare("INSERT INTO changes (id, project_id, slug, title, request, status, phase, pipeline, state, created_at, updated_at) VALUES ('c1', 'p1', 's', 't', 'r', ?, 'design', ?, '{}', ?, ?)")
    .run(status, JSON.stringify(DEMO_PIPELINE), now, now);
  return store;
}
const openRows = (store: InstanceType<typeof Store>) => store.listCheckpoints("c1").filter((c) => c.answeredAt === null);

describe("checkpoint records", () => {
  it("creates the checkpoints table and the decisions' reviewed time on a fresh database", () => {
    const db = openDb(":memory:");
    const cols = (t: string) => (db.$client.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    expect(cols("checkpoints")).toEqual(["id", "change_id", "kind", "opened_at", "answered_at", "answer"]);
    expect(cols("decisions")).toContain("reviewed_at");
    expect(db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'checkpoints_change'").get()).toBeTruthy();
  });

  it("keeps at most one open checkpoint: the same kind is kept, another kind supersedes it", () => {
    const store = bare();
    expect(store.getChange("c1")!.checkpoint).toBeNull();
    expect(gateOf(store.getChange("c1")!)).toBeNull();

    const first = store.openCheckpoint("c1", "proposal");
    expect(first).toMatchObject({ kind: "proposal", answeredAt: null, answer: "" });
    expect(store.openCheckpoint("c1", "proposal").id).toBe(first.id);
    expect(store.listCheckpoints("c1")).toHaveLength(1);
    expect(store.getChange("c1")!.checkpoint?.id).toBe(first.id);
    expect(store.listChanges()[0].checkpoint?.id).toBe(first.id);
    expect(gateOf(store.getChange("c1")!)).toBe("proposal");

    store.openCheckpoint("c1", "needs_you");
    const [old, now] = store.listCheckpoints("c1");
    expect(old).toMatchObject({ id: first.id, answer: "superseded" });
    expect(old.answeredAt).not.toBeNull();
    expect(now).toMatchObject({ kind: "needs_you", answeredAt: null });
    expect(openRows(store)).toHaveLength(1);
    // Needs you isn't a gate.
    expect(gateOf(store.getChange("c1")!)).toBeNull();

    store.closeCheckpoint("c1", "resumed");
    expect(openRows(store)).toHaveLength(0);
    expect(store.listCheckpoints("c1")[1].answer).toBe("resumed");
    expect(store.getChange("c1")!.checkpoint).toBeNull();
    // Nothing open: closing again changes nothing.
    store.closeCheckpoint("c1", "cancelled");
    expect(store.listCheckpoints("c1").map((c) => c.answer)).toEqual(["superseded", "resumed"]);
    expect(store.openCheckpoints()).toEqual([]);
  });

  it("deletes a change's checkpoints with it", () => {
    const store = bare();
    store.openCheckpoint("c1", "tasks");
    store.deleteChange("c1");
    expect(store.listCheckpoints("c1")).toEqual([]);
    expect(store.openCheckpoints()).toEqual([]);
  });

  it("marks decisions reviewed once, by hand or by saving an override", () => {
    const store = bare("running");
    store.addDecision({ changeId: "c1", phase: "design", question: "q1", decision: "d", rationale: "r", confidence: 0.4 });
    store.addDecision({ changeId: "c1", phase: "design", question: "q2", decision: "d", rationale: "r", confidence: 0.3 });
    store.addDecision({ changeId: "c1", phase: "design", question: "q3", decision: "d", rationale: "r", confidence: 0.9 });
    const [a, b, c] = store.listDecisions("c1");
    expect(a.reviewedAt).toBeNull();
    expect(store.decisionsToReview().map((d) => d.question)).toEqual(["q1", "q2"]);

    const marked = store.markReviewed(a.id)!;
    expect(marked.reviewedAt).toBeTypeOf("number");
    store.db.$client.prepare("UPDATE decisions SET reviewed_at = 1 WHERE id = ?").run(a.id);
    expect(store.markReviewed(a.id)!.reviewedAt).toBe(1);

    expect(store.setOverride(b.id, "  ")!.reviewedAt).toBeNull();
    const over = store.setOverride(b.id, "Use the other one")!;
    expect(over.reviewedAt).toBeTypeOf("number");
    store.db.$client.prepare("UPDATE decisions SET reviewed_at = 2 WHERE id = ?").run(b.id);
    expect(store.setOverride(b.id, "Changed my mind")!.reviewedAt).toBe(2);

    expect(store.decisionsToReview()).toEqual([]);
    expect(store.markReviewed("nope")).toBeUndefined();
    expect(c.reviewedAt).toBeNull();
  });
});

describe("the checkpoints migration", () => {
  it("opens a checkpoint for each change already waiting, once", () => {
    const file = join(root, "old.db");
    const old = new Database(file);
    // The changes and decisions tables as the previous version created them.
    old.exec(`CREATE TABLE changes (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL,
      status TEXT NOT NULL, phase TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, branch TEXT NOT NULL DEFAULT '',
      worktree_path TEXT NOT NULL DEFAULT '', base_commit TEXT NOT NULL DEFAULT '', lock_commit TEXT NOT NULL DEFAULT '',
      cost_usd REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '', pr_url TEXT NOT NULL DEFAULT '', explore INTEGER NOT NULL DEFAULT 0, type TEXT NOT NULL DEFAULT 'feature', applied_commit TEXT NOT NULL DEFAULT '', specs_local INTEGER NOT NULL DEFAULT 0, spec_archive TEXT NOT NULL DEFAULT '', pr_state TEXT NOT NULL DEFAULT '', applied_base TEXT NOT NULL DEFAULT '', shipped_at INTEGER, ship_note TEXT NOT NULL DEFAULT '', sync_conflicts TEXT NOT NULL DEFAULT '[]', parent_id TEXT NOT NULL DEFAULT '', estimate TEXT, pipeline TEXT NOT NULL, state TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE decisions (
      id TEXT PRIMARY KEY, change_id TEXT NOT NULL, phase TEXT NOT NULL, question TEXT NOT NULL, decision TEXT NOT NULL,
      rationale TEXT NOT NULL, confidence REAL NOT NULL, override TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
      INSERT INTO changes (id, project_id, slug, title, request, status, phase, pipeline, state, created_at, updated_at) VALUES
        ('waiting', 'p1', 'a', 'A', 'x', 'awaiting_approval', 'design', '${JSON.stringify(DEMO_PIPELINE)}', '{}', 1, 1),
        ('stuck', 'p1', 'b', 'B', 'x', 'needs_attention', 'implement', '${JSON.stringify(DEMO_PIPELINE)}', '{}', 1, 1),
        ('busy', 'p1', 'c', 'C', 'x', 'running', 'implement', '${JSON.stringify(DEMO_PIPELINE)}', '{}', 1, 1);
      INSERT INTO decisions (id, change_id, phase, question, decision, rationale, confidence, created_at) VALUES
        ('d1', 'busy', 'design', 'q', 'd', 'r', 0.4, 1);`);
    old.close();

    const before = Date.now();
    const store = new Store(openDb(file));
    const waiting = store.getChange("waiting")!;
    expect(waiting.checkpoint).toMatchObject({ kind: "proposal", answeredAt: null, answer: "" });
    expect(waiting.checkpoint!.openedAt).toBeGreaterThanOrEqual(before);
    expect(gateOf(waiting)).toBe("proposal");
    expect(store.getChange("stuck")!.checkpoint?.kind).toBe("needs_you");
    expect(store.getChange("busy")!.checkpoint).toBeNull();
    expect(store.listDecisions("busy")[0].reviewedAt).toBeNull();
    expect(store.openCheckpoints()).toHaveLength(2);
    store.db.$client.close();

    // Starting again adds nothing, even for a change that waits now without a checkpoint.
    const again = new Store(openDb(file));
    again.closeCheckpoint("waiting", "approved");
    again.db.$client.close();
    const third = new Store(openDb(file));
    expect(third.openCheckpoints().map((c) => c.changeId)).toEqual(["stuck"]);
    expect(third.listCheckpoints("waiting")).toHaveLength(1);
  });
});
