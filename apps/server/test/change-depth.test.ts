import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-depth-test-"));

const { openDb, emptyState } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { DEMO_PIPELINE, seedDemo } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const { adapters } = await import("../src/agents/index.js");
const { buildPrompt } = await import("../src/prompts.js");
const { buildPrBody } = await import("../src/pr.js");
const { estimateCost } = await import("../src/estimate.js");
const { CHANGE_TYPES, changePhases, depthFor, exploreFor, gateOf, nextPhase, parseTasks, phaseLabel, quickPipeline, skippedPhases } = await import("@specloop/shared");
import type { ChangeType, Depth, PipelineConfig } from "@specloop/shared";

type S = InstanceType<typeof Store>;
const root = process.env.SPECLOOP_DATA!;
const runFake = adapters.fake.run;
afterEach(() => void (adapters.fake.run = runFake));

const gates = (proposalGate: boolean, approvalGate: boolean): PipelineConfig => ({ ...DEMO_PIPELINE, loop: { ...DEMO_PIPELINE.loop, proposalGate, approvalGate } });
const withEffort = (effort: "low" | "high", runs: number): PipelineConfig => ({
  ...DEMO_PIPELINE,
  phases: Object.fromEntries(Object.entries(DEMO_PIPELINE.phases).map(([k, v]) => [k, { ...v, effort }])) as PipelineConfig["phases"],
  loop: { ...DEMO_PIPELINE.loop, consistencyRuns: runs },
});

async function waitFor(store: S, id: string, statuses = ["done", "failed", "needs_attention", "awaiting_approval"], ms = 80_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const c = store.getChange(id)!;
    if (statuses.includes(c.status)) return c;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timeout; status=${store.getChange(id)!.status}`);
}
async function demoRun(type: ChangeType, pipeline: PipelineConfig, depth: Depth = "quick") {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const project = await seedDemo(store, join(root, `demo-${type}-${Math.random().toString(36).slice(2, 6)}`));
  const row = newChangeRow(project, `Quick ${type}`, "Add slugify", pipeline, false, type, undefined, depth);
  store.insertChange(row);
  engine.enqueue(row.id);
  return { store, engine, project, id: row.id, app: api(store, engine) };
}
function bare(pipeline = DEMO_PIPELINE) {
  const store = new Store(openDb(":memory:"));
  const project = store.createProject({ name: "p", repoPath: join(root, "missing"), baseBranch: "main", testCommand: "", setupCommand: "", junitPath: "", extraRepos: [], notes: "", pipeline });
  return { store, project, app: api(store, new Engine(store)) };
}
const post = (app: ReturnType<typeof api>, path: string, body: unknown) =>
  app.request(`/api${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const phasesRun = (store: S, id: string) => [...new Set(store.listRuns(id).map((r) => r.phase))];
const docsDir = (c: { worktreePath: string; slug: string }) => {
  const archive = join(c.worktreePath, "openspec/changes/archive");
  const name = existsSync(archive) && readdirSync(archive).find((d) => d.endsWith(`-${c.slug}`));
  return name ? join(archive, name) : join(c.worktreePath, "openspec/changes", c.slug);
};

describe("steps and settings", () => {
  it("merges the spec steps of every type at Quick and leaves Full as it was", () => {
    const quick = ["propose", "tests", "implement", "verify", "review"];
    for (const type of CHANGE_TYPES.filter((t) => t !== "spike")) {
      expect(changePhases({ type, explore: true, depth: "quick" }), type).toEqual(quick);
      expect(changePhases({ type, explore: false, depth: "full" }), type).toEqual(changePhases({ type, explore: false }));
    }
    expect(changePhases({ type: "spike", explore: true, depth: "quick" })).toEqual(["explore"]);
    expect(nextPhase({ type: "feature", explore: false, depth: "quick" }, "propose")).toBe("tests");
    expect(exploreFor("feature", true, "quick")).toBe(false);
    expect(exploreFor("feature", true, "full")).toBe(true);
    expect(depthFor("spike", "quick")).toBe("full");
    expect(skippedPhases({ type: "bugfix", depth: "quick" })).toEqual([]);
    expect([phaseLabel({ depth: "quick" }, "propose"), phaseLabel({ depth: "full" }, "propose"), phaseLabel({ depth: "quick" }, "tests")]).toEqual(["Spec", "Proposal", "Acceptance tests"]);
  });

  it("caps effort and passing runs, and never raises them", () => {
    const high = quickPipeline(withEffort("high", 3));
    expect([high.phases.propose.effort, high.phases.tests.effort, high.phases.implement.effort, high.phases.review.effort]).toEqual(["medium", "medium", "medium", "low"]);
    expect(high.loop.consistencyRuns).toBe(2);
    const low = quickPipeline(withEffort("low", 1));
    expect([low.phases.implement.effort, low.phases.review.effort, low.loop.consistencyRuns]).toEqual(["low", "low", 1]);
  });

  it("reads tasks and their criteria from tasks.md", () => {
    expect(parseTasks("# T\n## 1. A\n\n- [ ] 1.1 First\n  - crit a\n    more\r\n- [x] 1.2 Second\n## 2. B\ntext\n- [ ] Third\n")).toEqual([
      { id: "1.1", title: "First", acceptanceCriteria: ["crit a", "more"], done: false },
      { id: "1.2", title: "Second", acceptanceCriteria: [], done: true },
      { id: "3", title: "Third", acceptanceCriteria: [], done: false },
    ]);
  });
});

describe("creating", () => {
  it("is Full unless asked, rejects other depths, and never makes a spike Quick or explore at Quick", async () => {
    const { store, project, app } = bare();
    const make = async (b: object) => (await post(app, "/changes", { projectId: project.id, title: "t", request: "r", ...b })).json();
    expect(await make({})).toMatchObject({ depth: "full", phase: "propose" });
    expect((await post(app, "/changes", { projectId: project.id, title: "t", request: "r", depth: "tiny" })).status).toBe(400);
    expect(store.listChanges()).toHaveLength(1);
    expect(await make({ type: "spike", depth: "quick" })).toMatchObject({ depth: "full", phase: "explore" });
    expect(await make({ depth: "quick", explore: true })).toMatchObject({ depth: "quick", explore: false, phase: "propose" });
  });

  it("caps inherited settings but not agents chosen for the change", async () => {
    const high = withEffort("high", 3);
    const { store, project, app } = bare(high);
    const a = await (await post(app, "/changes", { projectId: project.id, title: "a", request: "r", depth: "quick" })).json();
    expect(a.pipeline.phases.implement.effort).toBe("medium");
    expect(store.getChangeRow(a.id)!.state.fullPipeline!.phases.implement.effort).toBe("high");
    const b = await (await post(app, "/changes", { projectId: project.id, title: "b", request: "r", depth: "quick", pipeline: high })).json();
    expect(b.pipeline.phases.implement.effort).toBe("high");
    expect(store.getChangeRow(b.id)!.state.fullPipeline).toBeNull();
  });

  it("reads changes and runs from before depths and cached tokens", () => {
    const file = join(root, "old.db");
    const db = openDb(file);
    db.$client.close();
    const raw = new Database(file);
    raw.exec("ALTER TABLE changes DROP COLUMN depth; ALTER TABLE changes DROP COLUMN tokens_cached; ALTER TABLE phase_runs DROP COLUMN tokens_cached;");
    raw.exec(`INSERT INTO changes (id, project_id, slug, title, request, status, phase, tokens_in, pipeline, state, created_at, updated_at) VALUES ('c', 'p', 's', 't', 'r', 'paused', 'design', 500, '${JSON.stringify(DEMO_PIPELINE)}', '{}', 1, 1)`);
    raw.exec("INSERT INTO phase_runs (id, change_id, phase, iteration, agent, model, effort, status, tokens_in, started_at) VALUES ('r', 'c', 'propose', 0, 'claude', '', 'high', 'succeeded', 500, 1)");
    raw.close();
    const store = new Store(openDb(file));
    expect(store.getChange("c")).toMatchObject({ depth: "full", phase: "design", tokensIn: 500, tokensCached: null });
    expect(store.listRuns("c")[0].tokensCached).toBeNull();
    // Unknown stays unknown: later usage can't make the old part's split known.
    store.addUsage("c", { costUsd: 0, tokensIn: 10, tokensCached: 5, tokensOut: 1 });
    expect(store.getChange("c")).toMatchObject({ tokensIn: 510, tokensCached: null });
  });
});

describe("the Quick spec prompt", () => {
  const prompt = (type: ChangeType, state = {}) => {
    const { store, project } = bare();
    const row = newChangeRow(project, "t", "r", DEMO_PIPELINE, false, type, undefined, "quick");
    store.insertChange(row);
    return buildPrompt("propose", { project, change: store.getChange(row.id)!, state: { ...emptyState(), ...state }, decisions: [], baseCommit: "", guide: "" });
  };
  it("asks for the documents each type has", () => {
    expect(prompt("feature")).toMatch(/specs\/<capability>\/spec\.md/);
    expect(prompt("feature")).toMatch(/design\.md`, ONLY if/);
    expect(prompt("feature")).toMatch(/at most 8 tasks/);
    expect(prompt("bugfix")).toMatch(/specs\/<capability>\/spec\.md/);
    expect(prompt("bugfix")).not.toMatch(/design\.md`, ONLY/);
    expect(prompt("bugfix")).toMatch(/first task reproduces the bug/);
    for (const t of ["refactor", "upgrade"] as const) {
      expect(prompt(t), t).not.toMatch(/one delta spec per capability/);
      expect(prompt(t), t).toMatch(/skip_specs/);
    }
    expect(prompt("refactor")).toMatch(/design\.md`, ONLY if/);
  });
  it("says whether the maintainer or the validation asked for a fix", () => {
    expect(prompt("feature", { feedback: "X", feedbackFrom: "maintainer" })).toMatch(/The maintainer asked for changes to the spec[\s\S]*X/);
    const v = prompt("feature", { feedback: "X", feedbackFrom: "validation" });
    expect(v).toMatch(/## Fix this first\nX/);
    expect(v).not.toMatch(/maintainer asked/);
  });
});

describe("running Quick", () => {
  for (const type of ["feature", "bugfix", "refactor", "upgrade"] as const)
    it(`runs a ${type} to done without stopping when both checkpoints are off`, async () => {
      const { store, id, project } = await demoRun(type, gates(false, false));
      const c = await waitFor(store, id);
      expect(c.error).toBe("");
      expect(c.status).toBe("done");
      expect(phasesRun(store, id)).toEqual(["propose", "tests", "implement", "verify", "review"]);
      expect(store.listCheckpoints(id)).toEqual([]);
      expect(store.listEvents(id).map((e) => e.title)).toContain("OpenSpec validation passed");
      const dir = docsDir(c);
      expect(existsSync(join(dir, "tasks.md"))).toBe(true);
      expect(existsSync(join(dir, "design.md"))).toBe(false);
      expect(existsSync(join(dir, "specs"))).toBe(type === "feature" || type === "bugfix");
      const body = buildPrBody({ ...c, change: c, project, runs: store.listRuns(id), testRuns: [], decisions: [], lockedFiles: [] } as never);
      expect(body).toContain("**1.2** Support maxLength");
    }, 90_000);

  it("stops once with both checkpoints on, revises on request, and accepting approves everything", async () => {
    const { store, engine, id } = await demoRun("feature", gates(true, true));
    let c = await waitFor(store, id);
    expect([c.status, c.phase, gateOf(c)]).toEqual(["awaiting_approval", "tests", "proposal"]);
    const prompts: string[] = [];
    adapters.fake.run = (req) => (prompts.push(`${req.phase}\n${req.prompt}`), runFake(req));
    engine.requestProposalChanges(id, "Use underscores");
    c = await waitFor(store, id);
    expect([c.status, gateOf(c)]).toEqual(["awaiting_approval", "proposal"]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/^propose\n[\s\S]*Revise the existing documents together[\s\S]*Use underscores/);
    await engine.approve(id);
    c = await waitFor(store, id);
    expect(c.error).toBe("");
    expect(c.status).toBe("done");
    expect(store.listCheckpoints(id)).toHaveLength(2);
  }, 90_000);

  it("stops once when only the spec approval is on", async () => {
    const { store, engine, id } = await demoRun("refactor", gates(false, true));
    expect(gateOf(await waitFor(store, id))).toBe("proposal");
    await engine.approve(id);
    expect((await waitFor(store, id)).status).toBe("done");
  }, 90_000);

  it("sends validation problems back to the spec agent, and stops after two fixes", async () => {
    const prompts: string[] = [];
    let fixAt = 1;
    adapters.fake.run = async (req) => {
      const out = await runFake(req);
      if (req.phase === "propose") {
        prompts.push(req.prompt);
        if (prompts.length <= fixAt) await writeFile(join(req.cwd, req.meta.changeDir, "specs/slugify/spec.md"), "## ADDED Requirements\n\n### Requirement: Slugs\nThe system SHALL slug.\n");
      }
      return out;
    };
    const a = await demoRun("feature", gates(false, true));
    expect(gateOf(await waitFor(a.store, a.id))).toBe("proposal");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toMatch(/## Fix this first\n[\s\S]*--strict/);
    prompts.length = 0;
    fixAt = 9;
    const b = await demoRun("feature", gates(false, true));
    const c = await waitFor(b.store, b.id);
    expect(c.status).toBe("needs_attention");
    expect(c.error).toMatch(/validate --strict/);
    expect(prompts).toHaveLength(3);
  }, 90_000);
});

describe("rerunning as Full", () => {
  it("runs the separate steps with the uncapped settings, from the existing documents", async () => {
    const { store, id, app } = await demoRun("feature", withEffort("high", 1));
    expect((await waitFor(store, id)).status).toBe("awaiting_approval");
    expect(store.listRuns(id)[0].effort).toBe("medium");
    expect((await post(app, `/changes/${id}/retry`, { phase: "tests", depth: "full" })).status).toBe(400);
    const prompts: Record<string, string> = {};
    adapters.fake.run = (req) => ((prompts[req.phase] = req.prompt), runFake(req));
    const res = await post(app, `/changes/${id}/retry`, { phase: "propose", depth: "full" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ depth: "full" });
    await waitFor(store, id);
    expect(prompts.propose).toMatch(/## Documents already written[\s\S]*proposal\.md/);
    expect((await post(app, `/changes/${id}/approve`, {})).status).toBe(200);
    const c = await waitFor(store, id, ["done", "failed", "needs_attention"]);
    expect(c.error).toBe("");
    expect(phasesRun(store, id)).toEqual(["propose", "design", "tasks", "tests", "implement", "verify", "review"]);
    expect(store.listRuns(id).filter((r) => r.phase === "design")[0].effort).toBe("high");
    expect((await post(app, `/changes/${id}/retry`, { phase: "propose", depth: "quick" })).status).toBe(400);
  }, 90_000);
});

describe("estimates by depth", () => {
  it("keeps the history of Quick spec runs and Full proposals apart", () => {
    const { store, project } = bare();
    const done = (depth: Depth, cost: number) => {
      const row = newChangeRow(project, `h-${depth}`, "r", DEMO_PIPELINE, false, "feature", undefined, depth);
      store.insertChange({ ...row, status: "done" });
      for (const phase of ["propose", "implement"]) {
        const cfg = DEMO_PIPELINE.phases[phase as "propose"];
        const run = store.startRun({ changeId: row.id, phase, iteration: 1, agent: cfg.agent, model: cfg.model, effort: cfg.effort } as never);
        store.finishRun(run.id, { status: "succeeded", costUsd: cost });
      }
    };
    done("full", 1);
    const quick = () => estimateCost(store, project.id, DEMO_PIPELINE, { type: "feature", explore: false, depth: "quick" })!;
    expect(quick().unknownPhases).toEqual(["propose", "tests", "review"]);
    expect(quick().high).toBe(1);
    done("quick", 3);
    expect(quick().unknownPhases).toEqual(["tests", "review"]);
    expect(estimateCost(store, project.id, DEMO_PIPELINE, { type: "feature", explore: false })!.unknownPhases).not.toContain("propose");
  });
});
