import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-estimate-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { api } = await import("../src/api.js");
const { estimateCost, percentile } = await import("../src/estimate.js");
const { DEFAULT_PIPELINE } = await import("@specloop/shared");
const FEATURE = { type: "feature" as const, explore: false };
type Phase = "explore" | "propose" | "design" | "tasks" | "tests" | "implement" | "review";

function setup() {
  const store = new Store(openDb(":memory:"));
  const project = (name: string) =>
    store.createProject({ name, repoPath: `/tmp/${name}`, baseBranch: "main", testCommand: "", setupCommand: "", junitPath: "", extraRepos: [], notes: "", pipeline: null });
  /** A finished (or not) change whose phases cost the given amounts, each run with the default pipeline's agent and model. */
  const change = (projectId: string, costs: Partial<Record<Phase, number | number[]>>, status = "done", model?: string) => {
    const p = store.getProject(projectId)!;
    const row = newChangeRow(p, "c", "r", DEFAULT_PIPELINE);
    store.insertChange({ ...row, status });
    for (const [phase, v] of Object.entries(costs)) {
      for (const cost of [v].flat()) {
        const cfg = DEFAULT_PIPELINE.phases[phase as Phase];
        const run = store.startRun({ changeId: row.id, phase: phase as Phase, iteration: 0, agent: cfg.agent, model: model ?? cfg.model, effort: cfg.effort });
        store.finishRun(run.id, { status: "succeeded", costUsd: cost as number });
      }
    }
    return row.id;
  };
  return { store, project, change };
}

describe("percentile", () => {
  it("interpolates between samples", () => {
    expect(percentile([1, 2, 3, 4, 5], 0.25)).toBe(2);
    expect(percentile([1, 2, 3, 4, 5], 0.9)).toBeCloseTo(4.6);
    expect(percentile([7], 0.9)).toBe(7);
  });
});

describe("estimating a change's cost", () => {
  it("says there is no history on a brand-new install", () => {
    const { store, project } = setup();
    expect(estimateCost(store, project("a").id, DEFAULT_PIPELINE, FEATURE)).toBeNull();
  });

  it("uses this project's finished changes, summing every run of a phase per change", () => {
    const { store, project, change } = setup();
    const a = project("a").id;
    // Implement ran twice in the first change: 1 + 1 = 2.
    change(a, { propose: 1, design: 1, tasks: 1, tests: 1, implement: [1, 1], review: 1 });
    change(a, { propose: 2, design: 2, tasks: 2, tests: 2, implement: 4, review: 2 });
    change(a, { propose: 3, design: 3, tasks: 3, tests: 3, implement: 6, review: 3 });
    // Not finished: ignored.
    change(a, { propose: 100 }, "running");
    const e = estimateCost(store, a, DEFAULT_PIPELINE, FEATURE)!;
    // p25 of [1,2,3] = 1.5 for 5 phases, plus implement [2,4,6] → 3. p90 = 2.8 ×5, implement 5.6.
    expect(e.low).toBeCloseTo(1.5 * 5 + 3);
    expect(e.high).toBeCloseTo(2.8 * 5 + 5.6);
    expect(e.scope).toBe("project");
    expect(e.unknownPhases).toEqual([]);
  });

  it("falls back to all projects for a phase with fewer than 3 changes here", () => {
    const { store, project, change } = setup();
    const a = project("a").id;
    const b = project("b").id;
    for (const c of [1, 2, 3]) change(a, { propose: c, design: c, tasks: c, tests: c, implement: c, review: c });
    // Project b has only one change: every phase falls back to all four changes.
    change(b, { propose: 10, design: 10, tasks: 10, tests: 10, implement: 10, review: 10 });
    const e = estimateCost(store, b, DEFAULT_PIPELINE, FEATURE)!;
    expect(e.scope).toBe("all");
    expect(e.low).toBeCloseTo(percentile([1, 2, 3, 10], 0.25) * 6);
  });

  it("names phases with no history and leaves them out; explore counts only when chosen", () => {
    const { store, project, change } = setup();
    const a = project("a").id;
    for (const c of [1, 2, 3]) change(a, { propose: c, design: c, tasks: c, tests: c, implement: c, review: c });
    // A model nothing has run with yet, for implement.
    const pipeline = structuredClone(DEFAULT_PIPELINE);
    pipeline.phases.implement.model = "brand-new-model";
    const e = estimateCost(store, a, pipeline, { type: "feature", explore: true })!;
    expect(e.unknownPhases).toEqual(["explore", "implement"]);
    expect(e.low).toBeCloseTo(1.5 * 5);
    expect(estimateCost(store, a, pipeline, FEATURE)!.unknownPhases).toEqual(["implement"]);
  });

  it("counts only the steps the change's type runs", async () => {
    const { store, project, change } = setup();
    const a = project("a");
    for (const c of [1, 2, 3]) change(a.id, { explore: c, propose: c, design: c, tasks: c, tests: c, implement: c, review: c });
    // A bugfix leaves out Explore and Specs & design, and doesn't list them as missing.
    const bug = estimateCost(store, a.id, DEFAULT_PIPELINE, { type: "bugfix", explore: true })!;
    expect(bug.low).toBeCloseTo(1.5 * 5);
    expect(bug.unknownPhases).toEqual([]);
    // A spike covers Explore only.
    const spike = estimateCost(store, a.id, DEFAULT_PIPELINE, { type: "spike", explore: false })!;
    expect(spike.low).toBeCloseTo(1.5);
    expect(spike.high).toBeCloseTo(2.8);
    // Served by type, and stored with a new change of that type.
    const app = api(store, new Engine(store));
    const served = async (t: string) => (await app.request(`/api/projects/${a.id}/estimate?type=${t}&explore=1`)).json();
    expect((await served("bugfix")).estimate).toEqual(bug);
    expect((await served("spike")).estimate).toEqual(spike);
    expect((await app.request(`/api/projects/${a.id}/estimate?type=hotfix`)).status).toBe(400);
    const created = await (await app.request("/api/changes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: a.id, title: "t", request: "r", pipeline: DEFAULT_PIPELINE, type: "bugfix" }) })).json();
    expect(store.getChange(created.id)!.estimate).toEqual(bug);
  });

  it("is served for a pipeline and stored on a new change", async () => {
    const { store, project, change } = setup();
    const a = project("a");
    for (const c of [1, 2, 3]) change(a.id, { propose: c, design: c, tasks: c, tests: c, implement: c, review: c });
    const app = api(store, new Engine(store));
    const economy = structuredClone(DEFAULT_PIPELINE);
    economy.phases.review.model = "cheap";
    const q = (p: unknown) => `/api/projects/${a.id}/estimate?pipeline=${encodeURIComponent(JSON.stringify(p))}`;
    const full = (await (await app.request(q(DEFAULT_PIPELINE))).json()).estimate;
    const eco = (await (await app.request(q(economy))).json()).estimate;
    expect(full.unknownPhases).toEqual([]);
    expect(eco.unknownPhases).toEqual(["review"]);
    expect(eco.high).toBeLessThan(full.high);
    // Created with the project's pipeline: the estimate is kept on the change. (The run itself fails: no repo.)
    const created = await (await app.request("/api/changes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: a.id, title: "t", request: "r", pipeline: DEFAULT_PIPELINE }) })).json();
    expect(store.getChange(created.id)!.estimate).toEqual(full);
  });
});
