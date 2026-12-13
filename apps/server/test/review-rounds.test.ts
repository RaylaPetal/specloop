import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-review-rounds-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow, countTasks } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { adapters } = await import("../src/agents/index.js");
type Loop = typeof DEMO_GATED.loop;

// A reviewer that finds a new blocking issue every time, like one that re-reviews everything each round.
const reviewPrompts: string[] = [];
let picky = false;
const run = adapters.fake.run.bind(adapters.fake);
adapters.fake.run = async (req) => {
  if (req.phase !== "review" || !picky) return run(req);
  reviewPrompts.push(req.prompt);
  const n = reviewPrompts.length;
  return {
    output: { verdict: "request_changes", specCompliance: "Gaps.", issues: [{ severity: "blocking", file: "src/slugify.js", description: `Edge case #${n}` }], decisions: [] },
    sessionId: `picky-${n}`,
    costUsd: 0.01,
    tokensIn: 100,
    tokensCached: 0,
    tokensOut: 10,
  };
};

async function runChange(name: string, loop: Partial<Loop>, statuses = ["done", "failed", "needs_attention"]) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, name));
  const pipeline = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false, maxIterations: 10, ...loop } };
  const row = newChangeRow(project, "Add slugify utility", "Add slugify", pipeline);
  store.insertChange(row);
  engine.enqueue(row.id);
  const start = Date.now();
  while (!statuses.includes(store.getChange(row.id)!.status)) {
    if (Date.now() - start > 60_000) throw new Error(`timeout; at ${store.getChange(row.id)!.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return { store, engine, id: row.id };
}

describe("review rounds", () => {
  it("stops a reviewer that never settles after maxReviewRounds, leaving its open issues as diff comments", async () => {
    picky = true;
    reviewPrompts.length = 0;
    const { store, id } = await runChange("cap", { maxReviewRounds: 2 });
    picky = false;
    const change = store.getChange(id)!;
    expect(change.status).toBe("done");
    expect(store.listEvents(id).map((e) => e.title)).toContain("Review still asks for 1 change(s) after 2 fix round(s)");
    // One full review, then two follow-ups.
    expect(reviewPrompts).toHaveLength(3);
    expect(reviewPrompts[0]).toContain("This is the only full review the change gets");
    expect(reviewPrompts[0]).toContain("## The change's documents");
    // A follow-up checks the earlier issues on the code changed since, without the documents.
    expect(reviewPrompts[1]).toContain("follow-up review, round 2");
    expect(reviewPrompts[1]).toContain("- [src/slugify.js] Edge case #1");
    expect(reviewPrompts[1]).toContain("## What changed since your last review");
    expect(reviewPrompts[1]).not.toContain("## The change's documents");
    expect(reviewPrompts[2]).toContain("- [src/slugify.js] Edge case #2");
    const comments = store.listComments(id);
    expect(comments.map((c) => [c.file, c.line, c.body, c.round])).toEqual([["src/slugify.js", 0, "Reviewer: Edge case #3", null]]);
    const state = store.getChangeRow(id)!.state;
    expect(state.reviewIssues).toEqual([]);
    expect(state.autoReviewRounds).toBe(0);
  }, 90_000);

  it("with no review rounds, finishes after the first review", async () => {
    picky = true;
    reviewPrompts.length = 0;
    const { store, id } = await runChange("zero", { maxReviewRounds: 0 });
    picky = false;
    expect(store.getChange(id)!.status).toBe("done");
    expect(reviewPrompts).toHaveLength(1);
    expect(store.listComments(id)).toHaveLength(1);
  }, 90_000);

  it("an approving reviewer finishes as before, with no comments", async () => {
    const { store, id } = await runChange("approve", {});
    expect(store.getChange(id)!.status).toBe("done");
    expect(store.listComments(id)).toHaveLength(0);
  }, 90_000);
});

describe("task limit", () => {
  it("stops after planning when the task list is longer than maxTasks; resuming builds it", async () => {
    const { store, engine, id } = await runChange("big", { maxTasks: 1 });
    const change = store.getChange(id)!;
    expect(change.status).toBe("needs_attention");
    expect(change.error).toMatch(/more than the 1 set for one change/);
    expect(change.phase).toBe("tests");
    engine.resume(id);
    const start = Date.now();
    while (store.getChange(id)!.status !== "done") {
      if (Date.now() - start > 60_000) throw new Error(`timeout; at ${store.getChange(id)!.status}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }, 90_000);

  it("counts checkbox tasks", () => {
    expect(countTasks("## 1. A\n- [ ] 1.1 x\n  - criterion\n- [x] 1.2 y\n## 2. B\n* [ ] 2.1 z\n- not a task")).toBe(3);
  });
});

describe("normalized pipelines", () => {
  it("pipelines saved before review rounds existed get the defaults", async () => {
    const { normalizePipeline } = await import("@specloop/shared");
    const old = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop } } as any;
    delete old.loop.maxReviewRounds;
    delete old.loop.maxTasks;
    const p = normalizePipeline(old)!;
    expect(p.loop.maxReviewRounds).toBe(2);
    expect(p.loop.maxTasks).toBeNull();
  });
});

describe("fix-round limit", () => {
  const wait = async (store: InstanceType<typeof Store>, id: string, status: string) => {
    const start = Date.now();
    while (store.getChange(id)!.status !== status) {
      if (Date.now() - start > 60_000) throw new Error(`timeout; at ${store.getChange(id)!.status}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  // The fake implement passes on iteration 3, so with 4 rounds a reviewer that never settles stops it at iteration 4.
  const stuck = async (name: string) => {
    picky = true;
    reviewPrompts.length = 0;
    const r = await runChange(name, { maxIterations: 4, maxReviewRounds: 10 });
    expect(r.store.getChange(r.id)!.status).toBe("needs_attention");
    expect(r.engine.roundLimit(r.id)).toBe("review");
    expect(r.store.getChange(r.id)!.error).toMatch(/Used all 4 fix rounds: the acceptance tests pass, but the reviewer still asks for changes/);
    return r;
  };

  it("finish as is: done without another review, the last review's issues on the diff", async () => {
    const { store, engine, id } = await stuck("finish");
    const reviews = reviewPrompts.length;
    engine.finishAsIs(id);
    await wait(store, id, "done");
    picky = false;
    expect(reviewPrompts).toHaveLength(reviews);
    expect(store.listComments(id).map((c) => c.body)).toEqual([`Reviewer: Edge case #${reviews}`]);
    expect(engine.roundLimit(id)).toBeNull();
    expect(() => engine.finishAsIs(id)).toThrow(/Only a change/);
  }, 90_000);

  it("one more round: implements once more with the instruction, then stops at the limit again", async () => {
    const { store, engine, id } = await stuck("more");
    const reviews = reviewPrompts.length;
    const iteration = store.getChange(id)!.iteration;
    await engine.oneMoreRound(id, "Only fix the edge case");
    await new Promise((r) => setTimeout(r, 200));
    await wait(store, id, "needs_attention");
    picky = false;
    expect(store.getChange(id)!.iteration).toBe(iteration + 1);
    expect(reviewPrompts).toHaveLength(reviews + 1);
    // The extra review is a follow-up of the last one.
    expect(reviewPrompts.at(-1)).toContain(`Edge case #${reviews}`);
    expect(reviewPrompts.at(-1)).toContain("follow-up review");
    expect(engine.roundLimit(id)).toBe("review");
  }, 90_000);

  it("recognizes a change stopped at the limit by an older version", async () => {
    const { store, engine, id } = await stuck("legacy");
    picky = false;
    store.updateState(id, { limitHit: "" });
    store.updateChange(id, { error: "Reached 5 iterations without passing review" });
    expect(engine.roundLimit(id)).toBe("review");
    store.updateChange(id, { error: "Reached 5 iterations without passing tests" });
    expect(engine.roundLimit(id)).toBe("tests");
    expect(() => engine.finishAsIs(id)).toThrow();
  }, 90_000);
});
