import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-disputes-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const { adapters } = await import("../src/agents/index.js");
const { platformBlock } = await import("../src/prompts.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };

type S = InstanceType<typeof Store>;

const DISPUTE = { file: "test/slugify.test.js", test: "keeps the file readable", reason: "It holds an exclusive lock while reading the file back." };

// Per change slug: the implement iterations whose output disputes DISPUTE, and every prompt seen.
const disputeOn = new Map<string, Set<number>>();
const prompts = new Map<string, { phase: string; prompt: string }[]>();
const run = adapters.fake.run.bind(adapters.fake);
adapters.fake.run = async (req) => {
  const seen = prompts.get(req.meta.changeSlug) ?? [];
  seen.push({ phase: req.phase, prompt: req.prompt });
  prompts.set(req.meta.changeSlug, seen);
  const res = await run(req);
  // Each listed iteration disputes once (a rerun starts again at iteration 1).
  if (req.phase === "implement" && disputeOn.get(req.meta.changeSlug)?.delete(req.meta.iteration)) {
    res.output = { ...(res.output as object), testDisputes: [DISPUTE, { file: "src/not-a-test.js", test: "x", reason: "not locked" }] };
  }
  return res;
};

async function until(store: S, id: string, statuses: string[]) {
  const start = Date.now();
  while (!statuses.includes(store.getChange(id)!.status)) {
    if (Date.now() - start > 60_000) throw new Error(`timeout waiting for ${statuses}; at ${store.getChange(id)!.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return store.getChange(id)!;
}

/** A demo change whose implement step disputes a locked test on the given iterations. */
async function world(name: string, iterations: number[]) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const app = api(store, engine);
  const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, name));
  // Its own title, so its own slug: the agent wrapper above tells changes apart by slug.
  const row = newChangeRow(project, `Add slugify utility ${name}`, "Add slugify", DEMO_PIPELINE);
  store.insertChange(row);
  disputeOn.set(row.slug, new Set(iterations));
  const post = async (path: string, body: unknown) => {
    const res = await app.request(`/api${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    return { status: res.status, json: (await res.json()) as any };
  };
  const get = async (path: string) => (await (await app.request(`/api${path}`)).json()) as any;
  engine.enqueue(row.id);
  return { store, engine, row, post, get, prompts: () => prompts.get(row.slug) ?? [] };
}

describe("disputed locked tests", () => {
  it("stops for the maintainer instead of another round when a disputed test still fails, ignoring disputes of unlocked files", async () => {
    // The demo's first implementation ships a bug, so the locked tests fail in round 1.
    const w = await world("stop", [1]);
    const change = await until(w.store, w.row.id, ["needs_attention", "done", "failed"]);
    expect(change.status).toBe("needs_attention");
    expect(change.iteration).toBe(1);
    expect(change.error).toContain("can't pass as written");
    expect(change.checkpoint?.kind).toBe("needs_you");
    const detail = await w.get(`/changes/${w.row.id}`);
    expect(detail.disputes).toEqual([DISPUTE]);
    expect(w.prompts().find((p) => p.phase === "implement")!.prompt).toContain("testDisputes");
  }, 90_000);

  it("keeps the test on request: implementation goes on with that feedback and a repeated dispute is ignored", async () => {
    const w = await world("keep", [1, 2]);
    await until(w.store, w.row.id, ["needs_attention"]);
    const r = await w.post(`/changes/${w.row.id}/disputes`, { decision: "keep", note: "Opening it twice is the point." });
    expect(r.status).toBe(200);
    const change = await until(w.store, w.row.id, ["done", "failed", "needs_attention"]);
    expect(change.status).toBe("done");
    const implement2 = w.prompts().filter((p) => p.phase === "implement")[1].prompt;
    expect(implement2).toContain("KEEPS these tests as written");
    expect(implement2).toContain("Opening it twice is the point.");
    expect(w.store.getChangeRow(w.row.id)!.state.keptTests).toEqual([`${DISPUTE.file}::${DISPUTE.test}`]);
    expect(w.store.listCheckpoints(w.row.id).at(-1)).toMatchObject({ kind: "needs_you", answer: "resolved" });
  }, 120_000);

  it("reruns the acceptance tests on request, telling the tests agent to rewrite only the disputed ones", async () => {
    const w = await world("rewrite", [1]);
    await until(w.store, w.row.id, ["needs_attention"]);
    const r = await w.post(`/changes/${w.row.id}/disputes`, { decision: "rewrite", note: "Release the lock first." });
    expect(r.status).toBe(200);
    const change = await until(w.store, w.row.id, ["done", "failed", "needs_attention"]);
    expect(change.error).toBe("");
    expect(change.status).toBe("done");
    const tests = w.prompts().filter((p) => p.phase === "tests");
    expect(tests).toHaveLength(2);
    expect(tests[1].prompt).toContain("Rewrite only these tests");
    expect(tests[1].prompt).toContain(DISPUTE.test);
    expect(tests[1].prompt).toContain("Release the lock first.");
  }, 120_000);

  it("refuses a decision when nothing is disputed", async () => {
    const w = await world("none", []);
    await until(w.store, w.row.id, ["done", "failed", "needs_attention"]);
    const r = await w.post(`/changes/${w.row.id}/disputes`, { decision: "keep" });
    expect(r.status).toBe(409);
    expect((await w.post(`/changes/${w.row.id}/disputes`, { decision: "maybe" })).status).toBe(409);
  }, 90_000);

  it("names the platform in the tests and implement prompts, with Windows' file-locking rules on Windows", () => {
    expect(platformBlock("linux")).toContain("run on Linux");
    expect(platformBlock("linux")).not.toContain("exclusive lock");
    const win = platformBlock("win32");
    expect(win).toContain("run on Windows");
    expect(win).toContain("the same process included");
  });
});
