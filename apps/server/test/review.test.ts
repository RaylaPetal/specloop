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
    expect(r.json.error).toMatch(/Add a comment to the diff or select a GitHub comment first/);
    await call("POST", "/comments", { file: "src/slugify.js", line: 1, lineText: "x", body: "y" });
    store.updateChange(change.id, { shippedAt: Date.now() });
    expect((await call("POST", "/review", {})).json.error).toMatch(/shipped/);
  }, 90_000);

  it("runs a round even when the change already used all its automatic fix rounds", async () => {
    const { store, call, change } = await finished("limit", 2, "needs_attention");
    expect(change.error).toMatch(/Used all 2 fix rounds and the acceptance tests still fail/);
    await call("POST", "/comments", { file: "src/slugify.js", line: 1, lineText: "x", body: "Rename it" });
    expect((await call("POST", "/review", {})).status).toBe(200);
    const done = await until(store, change.id, ["done", "failed", "needs_attention"]);
    expect(done.status).toBe("done");
    expect(done.iteration).toBe(change.iteration + 1);
  }, 120_000);
});

describe("GitHub comments in a review round", () => {
  const imported = [
    { githubId: "comment:1", file: "src/slugify.js", line: 2, lineText: "  return s;", body: "Lowercase it", author: "ana", createdAt: 1 },
    { githubId: "comment:2", file: "src/old.js", line: 0, lineText: "", body: "Why was this removed?", author: "bo", createdAt: 2 },
    { githubId: "review:R1", file: "", line: 0, lineText: "", body: "Please add tests for empty input", author: "cy", createdAt: 3 },
  ];

  it("sends Specloop comments with the selected GitHub ones; the unselected one stays pending", async () => {
    const { store, call, change } = await finished("github-round");
    await call("POST", "/comments", { file: "src/slugify.js", line: 1, lineText: "export function slugify(s) {", body: "Trim the input first" });
    expect(store.syncGithubComments(change.id, imported)).toBe(3);
    const id = (g: string) => store.listComments(change.id).find((c) => c.githubId === g)!.id;
    expect((await call("PATCH", `/comments/${id("comment:1")}`, { selected: true })).json.selected).toBe(true);
    expect((await call("PATCH", `/comments/${id("review:R1")}`, { selected: true })).status).toBe(200);

    const before = implementPrompts.length;
    expect((await call("POST", "/review", { note: "Nearly there." })).status).toBe(200);
    expect((await until(store, change.id, ["done", "failed", "needs_attention"])).status).toBe("done");
    const prompt = implementPrompts.slice(before).find((p) => p.includes("The maintainer reviewed the code"))!;
    expect(prompt).toContain("Nearly there.\n\nFrom @cy on the pull request:\nPlease add tests for empty input");
    expect(prompt).toContain("### src/slugify.js:1\n> export function slugify(s) {\n\nTrim the input first");
    expect(prompt).toContain("### src/slugify.js:2 (from @ana on GitHub)\n> return s;\n\nLowercase it");
    expect(prompt).not.toContain("Why was this removed?");

    const rounds = Object.fromEntries(store.listComments(change.id).map((c) => [c.githubId || c.body, [c.round, c.selected]]));
    expect(rounds).toEqual({ "Trim the input first": [1, true], "comment:1": [1, true], "review:R1": [1, true], "comment:2": [null, false] });

    // The next check finds the same comments on GitHub: the sent ones aren't offered again.
    expect(store.syncGithubComments(change.id, imported.map((c) => ({ ...c, body: `${c.body} (edited)` })))).toBe(0);
    const after = store.listComments(change.id);
    expect(after).toHaveLength(4);
    expect(after.find((c) => c.githubId === "comment:1")).toMatchObject({ round: 1, body: "Lowercase it" });
    expect(after.find((c) => c.githubId === "comment:2")).toMatchObject({ round: null, body: "Why was this removed? (edited)" });
  }, 120_000);

  it("refuses to send when only unselected GitHub comments are pending", async () => {
    const { store, call, change } = await finished("github-unselected");
    store.syncGithubComments(change.id, imported);
    const r = await call("POST", "/review", { note: "x" });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe("Add a comment to the diff or select a GitHub comment first");
    expect(store.listComments(change.id).every((c) => c.round === null)).toBe(true);
  }, 90_000);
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

  it("puts GitHub summaries after the note, names GitHub authors, and gives file comments no line", () => {
    const fb = reviewFeedback("My note.", [
      { file: "a.ts", line: 4, lineText: "  const x = 1;", body: "Name this", source: "specloop", author: "" },
      { file: "b.ts", line: 0, lineText: "", body: "Split this file", source: "github", author: "ana" },
      { file: "", line: 0, lineText: "", body: "Add tests for empty input", source: "github", author: "bo" },
      { file: "c.ts", line: 7, lineText: "return 1;", body: "Why 1?", source: "github", author: "ana" },
    ]);
    expect(fb).toBe(
      "My note.\n\nFrom @bo on the pull request:\nAdd tests for empty input\n\n### a.ts:4\n> const x = 1;\n\nName this\n\n### b.ts (from @ana on GitHub)\n\nSplit this file\n\n### c.ts:7 (from @ana on GitHub)\n> return 1;\n\nWhy 1?",
    );
  });
});
