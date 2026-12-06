import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-inbox-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
import type { Inbox } from "@specloop/shared";

type S = InstanceType<typeof Store>;

async function until(store: S, id: string, statuses: string[]) {
  const start = Date.now();
  while (!statuses.includes(store.getChange(id)!.status)) {
    if (Date.now() - start > 60_000) throw new Error(`timeout waiting for ${statuses}; at ${store.getChange(id)!.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return store.getChange(id)!;
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("the inbox", () => {
  it("lists open checkpoints and unreviewed low-confidence decisions across projects, oldest first", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const inbox = async (projectId?: string) =>
      (await (await app.request(`/api/inbox${projectId ? `?projectId=${projectId}` : ""}`)).json()) as Inbox;
    const post = (path: string) => app.request(`/api/${path}`, { method: "POST" });

    const p1 = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "one"));
    const p2 = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "two"));
    // A change of the second project that never runs: its decisions are added by hand.
    const other = newChangeRow(p2, "Other change", "Something else", DEMO_GATED);
    store.insertChange(other);
    const decide = (question: string, confidence: number) =>
      store.addDecision({ changeId: other.id, phase: "design", question, decision: "Went with A", rationale: "r", confidence });
    decide("Older question?", 0.4);
    await tick();
    expect(await inbox()).toMatchObject({ count: 1 });

    // A gated demo change stops at its proposal: one checkpoint item.
    const row = newChangeRow(p1, "Add slugify utility", "Add slugify\nmore detail", DEMO_GATED);
    store.insertChange(row);
    engine.enqueue(row.id);
    const gated = await until(store, row.id, ["awaiting_approval", "failed", "needs_attention"]);
    expect(gated.checkpoint?.kind).toBe("proposal");
    await tick();
    decide("Newer question?", 0.5);
    decide("Confident?", 0.8);

    let box = await inbox();
    expect(box.count).toBe(3);
    expect(box.items.map((i) => i.kind)).toEqual(["decision", "checkpoint", "decision"]);
    const [older, checkpoint, newer] = box.items;
    expect(checkpoint).toMatchObject({
      id: `checkpoint:${gated.checkpoint!.id}`,
      changeId: row.id,
      changeTitle: "Add slugify utility",
      projectId: p1.id,
      projectName: p1.name,
      title: "Proposal ready for review",
      detail: "Add slugify",
      since: gated.checkpoint!.openedAt,
    });
    expect(older).toMatchObject({ kind: "decision", title: "Older question?", projectId: p2.id, detail: "Went with A (confidence 40%)" });
    expect(newer).toMatchObject({ kind: "decision", title: "Newer question?" });
    expect(older.id).toBe(`decision:${(older as { decision: { id: string } }).decision.id}`);

    // The project filter narrows the items, not the count.
    box = await inbox(p2.id);
    expect(box.items.map((i) => i.title)).toEqual(["Older question?", "Newer question?"]);
    expect(box.count).toBe(3);

    // Reviewing and overriding take decisions out; an unknown decision is not found.
    const reviewed = await post(`decisions/${(older as { decision: { id: string } }).decision.id}/reviewed`);
    expect(reviewed.status).toBe(200);
    expect(((await reviewed.json()) as { reviewedAt: number }).reviewedAt).toBeTypeOf("number");
    expect((await post("decisions/nope/reviewed")).status).toBe(404);
    const overridden = await app.request(`/api/decisions/${(newer as { decision: { id: string } }).decision.id}/override`, {
      method: "POST",
      body: JSON.stringify({ text: "Use B" }),
      headers: { "content-type": "application/json" },
    });
    expect(overridden.status).toBe(200);
    expect((await inbox()).items.map((i) => i.kind)).toEqual(["checkpoint"]);

    // Accepting the proposal closes the checkpoint; the change runs on and records a low-confidence decision.
    expect((await post(`changes/${row.id}/approve`)).status).toBe(200);
    expect((await inbox()).items.filter((i) => i.kind === "checkpoint")).toEqual([]);
    const done = await until(store, row.id, ["done", "failed", "needs_attention"]);
    expect(done.status).toBe("done");
    box = await inbox();
    expect(box.items.map((i) => [i.kind, i.changeId, i.title])).toEqual([["decision", row.id, "Default max length?"]]);

    // A cancelled change's items disappear.
    decide("Another question?", 0.3);
    expect((await inbox(p2.id)).items).toHaveLength(1);
    expect((await post(`changes/${other.id}/cancel`)).status).toBe(200);
    expect((await inbox(p2.id)).items).toEqual([]);
    expect((await inbox()).count).toBe(1);
  }, 90_000);

  it("lists one item per change with new PR comments until they are selected or dismissed", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const inbox = async () => (await (await app.request("/api/inbox")).json()) as Inbox;
    const patch = (changeId: string, id: string, body: unknown) =>
      app.request(`/api/changes/${changeId}/comments/${id}`, { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

    const p = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "pr-comments"));
    const row = { ...newChangeRow(p, "Add slugify utility", "Add slugify", DEMO_GATED), status: "done" as const, prUrl: "https://github.com/o/r/pull/1", prState: "open" as const };
    store.insertChange(row);
    const mk = (n: number) => ({ githubId: `comment:${n}`, file: "src/slugify.js", line: n, lineText: "x", body: `c${n}`, author: "ana", createdAt: 1000 + n });
    store.syncGithubComments(row.id, [mk(1), mk(2), mk(3)]);

    let box = await inbox();
    expect(box.count).toBe(1);
    expect(box.items).toEqual([
      expect.objectContaining({ kind: "pr_comment", id: `pr_comment:${row.id}`, changeId: row.id, title: "3 new PR comments", count: 3, since: 1001, projectId: p.id }),
    ]);

    const [a, b, c] = store.listComments(row.id);
    expect((await patch(row.id, a.id, { selected: true })).status).toBe(200);
    box = await inbox();
    expect(box.items[0]).toMatchObject({ title: "2 new PR comments", count: 2 });
    expect((await patch(row.id, b.id, { dismissed: true })).status).toBe(200);
    expect((await inbox()).items[0]).toMatchObject({ title: "1 new PR comment", count: 1 });
    expect((await patch(row.id, c.id, { dismissed: true })).status).toBe(200);
    box = await inbox();
    expect(box).toEqual({ items: [], count: 0 });
  });
});
