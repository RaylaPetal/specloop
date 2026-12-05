import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE } = await import("../src/demo.js");
const { git } = await import("../src/shell.js");

async function waitFor(store: InstanceType<typeof Store>, id: string, statuses: string[], ms = 60_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const c = store.getChange(id)!;
    if (statuses.includes(c.status)) return c;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout; status=${store.getChange(id)!.status}`);
}

describe("engine with scripted agent", () => {
  it("runs spec → locked tests → fix loop with lock enforcement + escalation → review", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "demo-repo"));
    const row = newChangeRow(project, "Add slugify utility", "Add a slugify(text) helper", DEMO_PIPELINE);
    store.insertChange(row);
    engine.enqueue(row.id);

    const done = await waitFor(store, row.id, ["done", "failed", "needs_attention"]);
    const events = store.listEvents(row.id);
    expect(done.error).toBe("");
    expect(done.status).toBe("done");
    expect(done.iteration).toBe(3);

    // iteration 2 tampered with a locked test → reverted
    expect(events.some((e) => e.title.startsWith("Locked tests were modified"))).toBe(true);
    // same failure twice → escalation
    expect(events.some((e) => e.title.startsWith("Stalled"))).toBe(true);

    const runs = store.listTestRuns(row.id);
    const byIter = (i: number) => runs.filter((r) => r.iteration === i);
    expect(byIter(1).every((r) => !r.passed)).toBe(true);
    expect(byIter(2).every((r) => !r.passed)).toBe(true);
    expect(byIter(3)).toHaveLength(3);
    expect(byIter(3).every((r) => r.passed)).toBe(true);
    expect(byIter(3)[0].results.length).toBe(5); // parsed from JUnit

    // locked test file in the branch is identical to the lock commit
    const diff = await git(done.worktreePath, ["diff", done.lockCommit, "HEAD", "--", "test/"]);
    expect(diff).toBe("");
    expect(store.listDecisions(row.id).length).toBeGreaterThan(0);
  }, 90_000);

  it("pauses at the approval gate and resumes on approve", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "demo-repo"));
    const pipeline = { ...DEMO_PIPELINE, loop: { ...DEMO_PIPELINE.loop, approvalGate: true } };
    const row = newChangeRow(project, "Gate test", "Add slugify", pipeline);
    store.insertChange(row);
    engine.enqueue(row.id);
    const gated = await waitFor(store, row.id, ["awaiting_approval", "failed"]);
    expect(gated.status).toBe("awaiting_approval");
    expect(gated.phase).toBe("tests");
    engine.approve(row.id);
    const done = await waitFor(store, row.id, ["done", "failed", "needs_attention"]);
    expect(done.status).toBe("done");
  }, 90_000);
});
