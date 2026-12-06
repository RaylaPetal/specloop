import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-review-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const { adapters } = await import("../src/agents/index.js");
const { reviewFeedback } = await import("../src/prompts.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };

type S = InstanceType<typeof Store>;

// Every prompt the implement agent gets, in order.
const implementPrompts: string[] = [];
const run = adapters.fake.run.bind(adapters.fake);
adapters.fake.run = (req) => {
  if (req.phase === "implement") implementPrompts.push(req.prompt);
  return run(req);
};

async function until(store: S, id: string, statuses: string[]) {
  const start = Date.now();
  while (!statuses.includes(store.getChange(id)!.status)) {
    if (Date.now() - start > 60_000) throw new Error(`timeout waiting for ${statuses}; at ${store.getChange(id)!.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return store.getChange(id)!;
}

async function finished(name: string, maxIterations?: number, expected = "done") {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const app = api(store, engine);
  const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, name));
  const pipeline = maxIterations ? { ...DEMO_PIPELINE, loop: { ...DEMO_PIPELINE.loop, maxIterations } } : DEMO_PIPELINE;
  const row = newChangeRow(project, "Add slugify utility", "Add slugify", pipeline);
  store.insertChange(row);
  engine.enqueue(row.id);
  const change = await until(store, row.id, ["done", "failed", "needs_attention"]);
  expect(change.status).toBe(expected);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api/changes/${row.id}${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  return { store, engine, app, project, change, call };
}

describe("diff review comments", () => {
  it("adds, edits and deletes pending comments; sent ones are read-only", async () => {
    const { call, change } = await finished("crud");
    const a = await call("POST", "/comments", { file: "src/slugify.js", line: 1, lineText: "export function slugify", body: "Handle accents" });
    expect(a.status).toBe(200);
    expect(a.json.round).toBeNull();
    const b = await call("POST", "/comments", { file: "src/slugify.js", line: 2, body: "  " });
    expect(b.status).toBe(400);
    expect((await call("PATCH", `/comments/${a.json.id}`, { body: "Handle accents (é → e)" })).json.body).toBe("Handle accents (é → e)");
    const c = await call("POST", "/comments", { file: "README.md", line: 3, lineText: "x", body: "drop this" });
    expect((await call("DELETE", `/comments/${c.json.id}`)).status).toBe(200);
    const list = (await call("GET", "/comments")).json;
    expect(list.map((x: any) => x.body)).toEqual(["Handle accents (é → e)"]);
    expect(change.status).toBe("done");
  }, 90_000);

  it("sends a review round: implement gets every comment, comments are stamped, then verify and review run", async () => {
    const { store, call, change } = await finished("round");
    await call("POST", "/comments", { file: "src/slugify.js", line: 1, lineText: "export function slugify(s) {", body: "Trim the input first" });
    await call("POST", "/comments", { file: "src/slugify.js", line: 3, lineText: "  return s;", body: "Collapse repeated dashes" });
    const before = implementPrompts.length;
    expect((await call("POST", "/review", { note: "Close, two things." })).status).toBe(200);
    const done = await until(store, change.id, ["done", "failed", "needs_attention"]);
    expect(done.status).toBe("done");
    expect(done.iteration).toBe(change.iteration + 1);
    const prompt = implementPrompts.slice(before).find((p) => p.includes("The maintainer reviewed the code"))!;
    expect(prompt).toContain("round 1");
    expect(prompt).toContain("Close, two things.");
    expect(prompt).toContain("### src/slugify.js:1\n> export function slugify(s) {\n\nTrim the input first");
    expect(prompt).toContain("### src/slugify.js:3\n> return s;\n\nCollapse repeated dashes");
    const comments = (await call("GET", "/comments")).json;
    expect(comments.every((c: any) => c.round === 1)).toBe(true);
    // Sent comments are history now.
    expect((await call("PATCH", `/comments/${comments[0].id}`, { body: "x" })).status).toBe(409);
    expect((await call("DELETE", `/comments/${comments[0].id}`)).status).toBe(409);
    const row = store.getChangeRow(change.id)!;
    expect(row.state.reviewRound).toBe(0);
    expect(row.state.iterationBase).toBe(change.iteration);
    // The review phase ran again for this round.
    expect(store.listRuns(change.id).filter((r) => r.phase === "review" && r.iteration === done.iteration).length).toBeGreaterThan(0);
    // A second round is numbered 2.
    await call("POST", "/comments", { file: "src/slugify.js", line: 1, lineText: "x", body: "One more" });
    expect((await call("POST", "/review", {})).status).toBe(200);
    await until(store, change.id, ["done", "failed", "needs_attention"]);
    expect((await call("GET", "/comments")).json.map((c: any) => c.round)).toEqual([1, 1, 2]);
  }, 120_000);

  it("refuses a review with no pending comments, or while the change runs", async () => {
    const { call, store, change } = await finished("refuse");
    const r = await call("POST", "/review", { note: "just a note" });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/at least one comment/);
    await call("POST", "/comments", { file: "src/slugify.js", line: 1, lineText: "x", body: "y" });
    store.updateChange(change.id, { shippedAt: Date.now() });
    expect((await call("POST", "/review", {})).json.error).toMatch(/shipped/);
  }, 90_000);

  it("runs a round even when the change already used all its automatic fix rounds", async () => {
    const { store, call, change } = await finished("limit", 2, "needs_attention");
    expect(change.error).toMatch(/Reached 2 iterations/);
    await call("POST", "/comments", { file: "src/slugify.js", line: 1, lineText: "x", body: "Rename it" });
    expect((await call("POST", "/review", {})).status).toBe(200);
    const done = await until(store, change.id, ["done", "failed", "needs_attention"]);
    expect(done.status).toBe("done");
    expect(done.iteration).toBe(change.iteration + 1);
  }, 120_000);
});

describe("locked tests in a review round", () => {
  it("restores a locked test the round's implement edited, even when a comment asked for it", async () => {
    // With one automatic round the demo stops after implement #1; the review round is #2, where the fake agent
    // loosens the locked test.
    const { store, call, change } = await finished("locked", 1, "needs_attention");
    const test = "test/slugify.test.js";
    const locked = readFileSync(join(change.worktreePath, test), "utf8");
    await call("POST", "/comments", { file: test, line: 1, lineText: "x", body: "This assertion is too strict, loosen it" });
    expect((await call("POST", "/review", {})).status).toBe(200);
    await until(store, change.id, ["done", "failed", "needs_attention"]);
    expect(store.listEvents(change.id).some((e) => e.title === "Locked tests were modified and have been reverted")).toBe(true);
    expect(readFileSync(join(change.worktreePath, test), "utf8")).toBe(locked);
    expect(implementPrompts.at(-1)).toContain("The maintainer reviewed the code (round 1)");
  }, 120_000);
});

describe("review feedback in the implement prompt", () => {
  it("puts the note first, then each comment with its place and line", () => {
    const fb = reviewFeedback("Overall fine.", [
      { file: "a.ts", line: 4, lineText: "  const x = 1;", body: "Name this" },
      { file: "b.ts", line: 9, lineText: "", body: "Why?" },
    ]);
    expect(fb).toBe("Overall fine.\n\n### a.ts:4\n> const x = 1;\n\nName this\n\n### b.ts:9\n> (empty line)\n\nWhy?");
    expect(reviewFeedback("  ", [{ file: "a.ts", line: 1, lineText: "x", body: "y" }])).toBe("### a.ts:1\n> x\n\ny");
  });
});
