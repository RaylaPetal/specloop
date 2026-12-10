import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-types-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { DEMO_PIPELINE: DEMO_GATED, seedDemo } = await import("../src/demo.js");
// Most runs here go straight through; the bugfix run stops at the proposal checkpoint.
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
const { api } = await import("../src/api.js");
const { judge, withTypeRules } = await import("../src/redgreen.js");
const { buildPrompt } = await import("../src/prompts.js");
const { emptyState } = await import("../src/db.js");
const { CHANGE_TYPES, CHANGE_TYPE_PRESETS, changePhases, effectiveExpectation, exploreFor, gateOf, nextPhase, skippedPhases, typeTestIssues } = await import("@specloop/shared");
import type { ChangeType, TestCaseResult, TestLabel } from "@specloop/shared";

const root = process.env.SPECLOOP_DATA!;

const UPGRADE_PROPOSAL = `## Why
left-pad 1.x is unmaintained and has a known bug with wide characters; 2.0.0 fixes it.

## What Changes
- Bump left-pad from 1.3.0 to 2.0.0.
- Breaking: the default fill character is now a space; call sites that relied on "0" pass it explicitly.

## Capabilities
### New Capabilities
### Modified Capabilities

## Impact
- package.json and the lockfile; two call sites in src/.
`;
type S = InstanceType<typeof Store>;

async function waitFor(store: S, id: string, statuses: string[], ms = 60_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const c = store.getChange(id)!;
    if (statuses.includes(c.status)) return c;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout; status=${store.getChange(id)!.status}`);
}
const STOPPED = ["done", "failed", "needs_attention", "awaiting_approval", "cancelled"];

/** Runs a change of the given type on its own demo repo with the scripted agent. */
async function demoRun(type: ChangeType, pipeline = DEMO_PIPELINE) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const project = await seedDemo(store, join(root, `demo-${type}-${Math.random().toString(36).slice(2, 6)}`));
  const row = newChangeRow(project, `Demo ${type}`, "Add slugify", pipeline, false, type);
  store.insertChange(row);
  engine.enqueue(row.id);
  return { store, engine, project, id: row.id, app: api(store, engine) };
}
const archivedDir = (c: { worktreePath: string; slug: string }) => {
  const name = readdirSync(join(c.worktreePath, "openspec/changes/archive")).find((d) => d.endsWith(`-${c.slug}`));
  return name ? join(c.worktreePath, "openspec/changes/archive", name) : "";
};
const phasesRun = (store: S, id: string) => [...new Set(store.listRuns(id).map((r) => r.phase))];
const titles = (store: S, id: string) => store.listEvents(id).map((e) => e.title);

/** A store with one project whose repository doesn't exist (a change queued on it fails right away). */
function bare() {
  const store = new Store(openDb(":memory:"));
  const project = store.createProject({ name: "p", repoPath: join(root, "missing"), baseBranch: "main", testCommand: "", setupCommand: "", junitPath: "", extraRepos: [], notes: "", pipeline: DEMO_PIPELINE });
  return { store, project, app: api(store, new Engine(store)) };
}
const post = (app: ReturnType<typeof api>, path: string, body: unknown) =>
  app.request(`/api${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("presets and steps", () => {
  it("lists each type's steps in pipeline order", () => {
    expect(changePhases({ type: "feature", explore: false })).toEqual(["propose", "design", "tasks", "tests", "implement", "verify", "review"]);
    expect(changePhases({ type: "feature", explore: true })).toEqual(["explore", "propose", "design", "tasks", "tests", "implement", "verify", "review"]);
    expect(changePhases({ type: "bugfix", explore: true })).toEqual(["propose", "tasks", "tests", "implement", "verify", "review"]);
    expect(changePhases({ type: "refactor", explore: false })).toEqual(["propose", "design", "tasks", "tests", "implement", "verify", "review"]);
    expect(changePhases({ type: "upgrade", explore: false })).toEqual(["propose", "tasks", "tests", "implement", "verify", "review"]);
    expect(changePhases({ type: "spike", explore: false })).toEqual(["explore"]);
  });

  it("finds the step after the proposal for each type, and none after a spike's exploration", () => {
    expect(nextPhase({ type: "feature", explore: false }, "propose")).toBe("design");
    expect(nextPhase({ type: "refactor", explore: false }, "propose")).toBe("design");
    expect(nextPhase({ type: "bugfix", explore: false }, "propose")).toBe("tasks");
    expect(nextPhase({ type: "upgrade", explore: false }, "propose")).toBe("tasks");
    expect(nextPhase({ type: "spike", explore: true }, "explore")).toBeNull();
    expect(nextPhase({ type: "feature", explore: true }, "explore")).toBe("propose");
    expect(nextPhase({ type: "feature", explore: false }, "review")).toBeNull();
  });

  it("decides exploring by type: an option only for a feature", () => {
    const asked = (type: ChangeType) => [exploreFor(type, true), exploreFor(type, false)];
    expect(asked("feature")).toEqual([true, false]);
    expect(asked("bugfix")).toEqual([false, false]);
    expect(asked("refactor")).toEqual([false, false]);
    expect(asked("upgrade")).toEqual([false, false]);
    expect(asked("spike")).toEqual([true, true]);
  });

  it("names the skipped steps and has a preset for every type", () => {
    expect(skippedPhases({ type: "feature" })).toEqual([]);
    expect(skippedPhases({ type: "bugfix" })).toEqual(["explore", "design"]);
    expect(skippedPhases({ type: "spike" })).not.toContain("explore");
    for (const t of CHANGE_TYPES) expect(CHANGE_TYPE_PRESETS[t].label).toBeTruthy();
  });

  it("works out the checkpoint of a change waiting before checkpoints were stored from the step its type runs next", () => {
    // A database from before the checkpoints table: the migration opens one per waiting change, deduced from its step.
    const file = join(root, "legacy-gates.db");
    const cases: [ChangeType, string, string][] = [
      ["feature", "design", "proposal"],
      ["bugfix", "tasks", "proposal"],
      ["upgrade", "tasks", "proposal"],
      ["bugfix", "tests", "tasks"],
      ["feature", "tests", "tasks"],
      ["feature", "propose", "exploration"],
      ["bugfix", "propose", "exploration"],
    ];
    const db = openDb(file);
    db.$client.exec("DROP TABLE checkpoints");
    const insert = db.$client.prepare(
      "INSERT INTO changes (id, project_id, slug, title, request, status, phase, type, pipeline, state, created_at, updated_at) VALUES (?, 'p1', ?, 'x', 'x', 'awaiting_approval', ?, ?, ?, '{}', 1, 1)",
    );
    cases.forEach(([type, phase], i) => insert.run(`c${i}`, `s${i}`, phase, type, JSON.stringify(DEMO_PIPELINE)));
    db.$client.close();
    const store = new Store(openDb(file));
    cases.forEach(([type, phase, gate], i) => expect([type, phase, gateOf(store.getChange(`c${i}`)!)]).toEqual([type, phase, gate]));
  });
});

describe("storage and creation", () => {
  it("reads a change from before change types as a Feature that keeps its Explore", () => {
    const file = join(root, "old.db");
    const old = new Database(file);
    old.exec(`CREATE TABLE changes (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL,
      status TEXT NOT NULL, phase TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, branch TEXT NOT NULL DEFAULT '',
      worktree_path TEXT NOT NULL DEFAULT '', base_commit TEXT NOT NULL DEFAULT '', lock_commit TEXT NOT NULL DEFAULT '',
      cost_usd REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '', pr_url TEXT NOT NULL DEFAULT '', explore INTEGER NOT NULL DEFAULT 0, applied_commit TEXT NOT NULL DEFAULT '', specs_local INTEGER NOT NULL DEFAULT 0, spec_archive TEXT NOT NULL DEFAULT '', pr_state TEXT NOT NULL DEFAULT '', applied_base TEXT NOT NULL DEFAULT '', shipped_at INTEGER, ship_note TEXT NOT NULL DEFAULT '', sync_conflicts TEXT NOT NULL DEFAULT '[]', parent_id TEXT NOT NULL DEFAULT '', estimate TEXT, pipeline TEXT NOT NULL, state TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO changes (id, project_id, slug, title, request, status, phase, explore, pipeline, state, created_at, updated_at)
      VALUES ('c1', 'p1', 'old', 'Old', 'x', 'awaiting_approval', 'propose', 1, '${JSON.stringify(DEMO_PIPELINE)}', '{}', 1, 1);`);
    old.close();
    const store = new Store(openDb(file));
    const c = store.getChange("c1")!;
    expect(c).toMatchObject({ type: "feature", explore: true });
    expect(changePhases(c)[0]).toBe("explore");
    expect(gateOf(c)).toBe("exploration");
    // A type this version doesn't know reads as a Feature too.
    store.db.$client.prepare("UPDATE changes SET type = 'epic' WHERE id = 'c1'").run();
    expect(store.getChange("c1")!.type).toBe("feature");
  });

  it("starts a new row at the type's first step, exploring only as the type allows", () => {
    const { project } = bare();
    expect(newChangeRow(project, "b", "r", DEMO_PIPELINE, true, "bugfix")).toMatchObject({ type: "bugfix", explore: false, phase: "propose" });
    expect(newChangeRow(project, "s", "r", DEMO_PIPELINE, false, "spike")).toMatchObject({ type: "spike", explore: true, phase: "explore" });
    expect(newChangeRow(project, "f", "r", DEMO_PIPELINE, true)).toMatchObject({ type: "feature", explore: true, phase: "explore" });
  });

  it("creates changes with a type through the API, Feature by default, and rejects unknown types", async () => {
    const { store, project, app } = bare();
    const plain = await (await post(app, "/changes", { projectId: project.id, title: "a", request: "r" })).json();
    expect(plain.type).toBe("feature");
    const res = await post(app, "/changes", { projectId: project.id, title: "b", request: "r", type: "hotfix" });
    expect(res.status).toBe(400);
    expect(store.listChanges().map((c) => c.title)).toEqual(["a"]);
    const bug = await (await post(app, "/changes", { projectId: project.id, title: "c", request: "r", type: "bugfix", explore: true })).json();
    expect(bug).toMatchObject({ type: "bugfix", explore: false, phase: "propose" });
  });
});

describe("rerun from", () => {
  it("offers only the steps the type runs, and Explore for a Feature", async () => {
    const { store, project, app } = bare();
    const bug = newChangeRow(project, "bug", "r", DEMO_PIPELINE, false, "bugfix");
    const feat = newChangeRow(project, "feat", "r", DEMO_PIPELINE);
    store.insertChange({ ...bug, status: "needs_attention" });
    store.insertChange({ ...feat, status: "needs_attention" });
    const design = await post(app, `/changes/${bug.id}/retry`, { phase: "design" });
    expect(design.status).toBe(400);
    expect((await design.json()).error).toMatch(/doesn't run Specs & design/);
    expect((await post(app, `/changes/${bug.id}/retry`, { phase: "explore" })).status).toBe(400);
    expect(store.getChange(bug.id)!.status).toBe("needs_attention");
    expect((await post(app, `/changes/${bug.id}/retry`, { phase: "tasks" })).status).toBe(200);
    expect(store.getChange(bug.id)!.phase).toBe("tasks");
    expect((await post(app, `/changes/${feat.id}/retry`, { phase: "explore" })).status).toBe(200);
    expect(store.getChange(feat.id)!.explore).toBe(true);
  });
});

describe("skip_specs", () => {
  it("marks a change once, unmarks it, and lets a proposal + tasks change pass strict validation", async () => {
    const { ensureOpenSpec, ensureChange, setSkipSpecs, validateChange } = await import("../src/openspec.js");
    const repo = join(root, "skip-specs");
    mkdirSync(repo, { recursive: true });
    await ensureOpenSpec(repo);
    await ensureChange(repo, "bump-lib");
    const dir = join(repo, "openspec/changes/bump-lib");
    const yaml = () => readFileSync(join(dir, ".openspec.yaml"), "utf8");
    const before = yaml();
    writeFileSync(join(dir, "proposal.md"), UPGRADE_PROPOSAL);
    writeFileSync(join(dir, "tasks.md"), "## 1. Bump\n\n- [ ] 1.1 Bump left-pad to 2.0.0 and fix the breaking changes\n");
    expect((await validateChange(repo, "bump-lib")).valid).toBe(false);

    await setSkipSpecs(repo, "bump-lib", true);
    await setSkipSpecs(repo, "bump-lib", true);
    expect(yaml().match(/skip_specs: true/g)).toHaveLength(1);
    expect(yaml().startsWith(before.trimEnd())).toBe(true);
    const v = await validateChange(repo, "bump-lib");
    expect(v.issues.filter((i) => !i.startsWith("INFO"))).toEqual([]);
    expect(v.valid).toBe(true);

    await setSkipSpecs(repo, "bump-lib", false);
    expect(yaml()).not.toContain("skip_specs");
    expect(yaml().trimEnd()).toBe(before.trimEnd());
  }, 60_000);
});

describe("test expectations by type", () => {
  const label = (name: string, expectation: "new" | "keeps"): TestLabel => ({ file: "test/a.test.js", name, capability: "", requirement: "", criterion: name, expectation });
  const report = (...r: [string, TestCaseResult["status"]][]) => r.map(([name, status]) => ({ name, status }));
  const checksFor = (type: ChangeType, labels: TestLabel[], results: TestCaseResult[]) =>
    withTypeRules(type, labels, judge(labels, (l) => effectiveExpectation(l, { id: "c", type }), results, null));

  it("holds every refactor and upgrade test to keeps, whatever its label", () => {
    expect(effectiveExpectation(label("a", "new"), { id: "c", type: "refactor" })).toBe("keeps");
    expect(effectiveExpectation(label("a", "new"), { id: "c", type: "upgrade" })).toBe("keeps");
    expect(effectiveExpectation(label("a", "new"), { id: "c", type: "feature" })).toBe("new");
    expect(effectiveExpectation(label("a", "new"), { id: "c", type: "bugfix" })).toBe("new");
    // A refactor test labelled new that passes on the current code meets its (keeps) expectation.
    expect(checksFor("refactor", [label("a", "new")], report(["a", "passed"]))).toMatchObject([{ expectation: "keeps", result: "met" }]);
    // One that fails is a mismatch, said in the refactor's words.
    expect(checksFor("refactor", [label("a", "keeps")], report(["a", "failed"]))).toMatchObject([
      { result: "mismatch", reason: "refactor tests must pass on the current code" },
    ]);
  });

  it("asks a bugfix for at least one new test", () => {
    expect(typeTestIssues("bugfix", [label("a", "keeps"), label("b", "keeps")])).toEqual(["a bugfix needs at least one new test that reproduces the bug"]);
    expect(typeTestIssues("bugfix", [label("a", "keeps"), label("b", "new")])).toEqual([]);
    expect(typeTestIssues("feature", [label("a", "keeps")])).toEqual([]);
    const onlyKept = checksFor("bugfix", [label("a", "keeps")], report(["a", "passed"]));
    expect(onlyKept.filter((c) => c.result === "mismatch")).toMatchObject([{ reason: "a bugfix needs at least one new test that reproduces the bug" }]);
    const reproduced = checksFor("bugfix", [label("a", "keeps"), label("b", "new")], report(["a", "passed"], ["b", "failed"]));
    expect(reproduced.every((c) => c.result === "met")).toBe(true);
    // A feature is unaffected: the same labels and results judge the same.
    const labels = [label("a", "keeps"), label("b", "new")];
    const results = report(["a", "passed"], ["b", "passed"]);
    expect(checksFor("feature", labels, results)).toEqual(judge(labels, (l) => l.expectation, results, null));
  });
});

describe("prompts by type", () => {
  const prompt = (type: ChangeType, phase: Parameters<typeof buildPrompt>[0]) => {
    const { store, project } = bare();
    const row = newChangeRow(project, "t", "r", DEMO_PIPELINE, false, type);
    store.insertChange(row);
    return buildPrompt(phase, { project, change: store.getChange(row.id)!, state: emptyState(), decisions: [], baseCommit: "", guide: "" });
  };

  it("names the type and adds its instructions to each step", () => {
    expect(prompt("bugfix", "propose")).toContain("Change type: Bugfix");
    expect(prompt("refactor", "review")).toMatch(/any change in observable behaviour \(outputs, errors, public interfaces, side effects\) is a blocking issue/);
    expect(prompt("bugfix", "tests")).toMatch(/at least one test labelled `new` must reproduce the bug/);
    expect(prompt("bugfix", "tasks")).toMatch(/also write the delta spec/);
    const upgrade = prompt("upgrade", "propose");
    expect(upgrade).toMatch(/the version it goes from and the version it goes to/);
    expect(upgrade).toMatch(/breaking changes/);
    expect(upgrade).toMatch(/no delta specs and no design/);
    expect(prompt("refactor", "tests")).toMatch(/leave `capability` and `requirement` empty/);
    expect(prompt("spike", "explore")).toMatch(/the exploration is the deliverable/);
    expect(prompt("refactor", "review")).toMatch(/\n## Refactor\n/);
  });

  it("gives a Feature no type instructions beyond its name", () => {
    for (const phase of ["explore", "propose", "design", "tasks", "tests", "implement", "review"] as const) {
      const p = prompt("feature", phase);
      expect(p).toContain("Change type: Feature");
      expect(p).not.toMatch(/\n## (Feature|Bugfix|Refactor|Dependency upgrade|Spike)\n/);
    }
  });
});

describe("library docs by type", () => {
  it("gives every spec step Context7, so they can share a session, and not the review", async () => {
    const { wantsDocs } = await import("../src/tools.js");
    for (const phase of ["propose", "design", "tasks"] as const) expect(wantsDocs("feature", phase)).toBe(true);
    expect(wantsDocs("upgrade", "propose")).toBe(true);
    expect(wantsDocs("feature", "implement")).toBe(true);
    expect(wantsDocs("bugfix", "review")).toBe(false);
  });
});

describe("end to end with the scripted agent", () => {
  it("runs a bugfix without Explore or Specs & design, stopping at the proposal before Tasks", async () => {
    const { store, engine, id } = await demoRun("bugfix", DEMO_GATED);
    let c = await waitFor(store, id, STOPPED);
    expect(c.status).toBe("awaiting_approval");
    expect(c.phase).toBe("tasks");
    expect(gateOf(c)).toBe("proposal");
    await engine.approve(id);
    c = await waitFor(store, id, ["done", "failed", "needs_attention"]);
    expect(c.error).toBe("");
    expect(c.status).toBe("done");
    expect(phasesRun(store, id)).toEqual(["propose", "tasks", "tests", "implement", "verify", "review"]);
    expect(titles(store, id)).toContain("OpenSpec validation passed");
    const archived = archivedDir(c);
    expect(existsSync(join(archived, "specs/slugify/spec.md"))).toBe(true);
    expect(existsSync(join(archived, "design.md"))).toBe(false);
    expect(existsSync(join(c.worktreePath, "openspec/specs/slugify/spec.md"))).toBe(true);
  }, 90_000);

  it("runs a refactor with a design and no delta specs, locking its kept tests and leaving the specs alone", async () => {
    const { store, id } = await demoRun("refactor");
    const c = await waitFor(store, id, ["done", "failed", "needs_attention"]);
    expect(c.error).toBe("");
    expect(c.status).toBe("done");
    expect(c.iteration).toBe(1);
    expect(phasesRun(store, id)).toEqual(["propose", "design", "tasks", "tests", "implement", "verify", "review"]);
    expect(titles(store, id)).toContain("OpenSpec validation passed");
    expect(titles(store, id)).toContain("Archived the OpenSpec change");
    const archived = archivedDir(c);
    expect(existsSync(join(archived, "design.md"))).toBe(true);
    expect(existsSync(join(archived, "specs"))).toBe(false);
    expect(readFileSync(join(archived, ".openspec.yaml"), "utf8")).toContain("skip_specs: true");
    expect(existsSync(join(c.worktreePath, "openspec/specs/slugify"))).toBe(false);
    // Labels without capability or requirement were checked as kept and locked.
    const state = store.getChangeRow(id)!.state;
    expect(state.testFiles).toEqual(["test/index.test.js"]);
    expect(state.testLabels).toMatchObject([{ capability: "", requirement: "", expectation: "keeps" }]);
    expect(titles(store, id)).toContain("Red-before-green check passed");
  }, 90_000);

  it("runs a dependency upgrade without a design, validating and archiving with no deltas", async () => {
    const { store, id } = await demoRun("upgrade");
    const c = await waitFor(store, id, ["done", "failed", "needs_attention"]);
    expect(c.error).toBe("");
    expect(c.status).toBe("done");
    expect(phasesRun(store, id)).toEqual(["propose", "tasks", "tests", "implement", "verify", "review"]);
    expect(titles(store, id)).toContain("OpenSpec validation passed");
    const archived = archivedDir(c);
    expect(archived).not.toBe("");
    expect(existsSync(join(archived, "design.md"))).toBe(false);
    expect(readFileSync(join(archived, "proposal.md"), "utf8")).toMatch(/from 18 to 22/);
    expect(existsSync(join(c.worktreePath, "openspec/specs/slugify"))).toBe(false);
  }, 90_000);
});

describe("spike", () => {
  it("ends with its exploration, refuses delivery, and continues as a feature through the proposal to done", async () => {
    const { store, id, app, project } = await demoRun("spike", DEMO_GATED);
    let c = await waitFor(store, id, STOPPED);
    expect(c.error).toBe("");
    expect(c).toMatchObject({ status: "done", phase: "explore", delivery: "none", type: "spike" });
    expect(phasesRun(store, id)).toEqual(["explore"]);
    // Finished, not waiting: no checkpoint and nothing in the inbox.
    expect(c.checkpoint).toBeNull();
    expect(store.listCheckpoints(id)).toEqual([]);
    expect((await (await app.request("/api/inbox")).json()).items.filter((i: { kind: string }) => i.kind === "checkpoint")).toEqual([]);
    const dir = join(c.worktreePath, "openspec/changes", c.slug);
    expect(readFileSync(join(dir, "exploration.md"), "utf8")).toContain("## Recommendation");
    expect(existsSync(join(dir, "proposal.md"))).toBe(false);
    expect(existsSync(join(dir, ".openspec.yaml")) && readFileSync(join(dir, ".openspec.yaml"), "utf8")).not.toContain("skip_specs");

    // Nothing to deliver: push/PR, apply, ship, archive, sync and follow-ups are refused.
    const refusal = "A spike has nothing to deliver; continue it as a feature instead";
    for (const [path, body] of [["pr", {}], ["apply", {}], ["ship", {}], ["archive-spec", {}], ["sync", { mode: "merge" }]] as const) {
      const res = await post(app, `/changes/${id}/${path}`, body);
      expect(res.status, path).toBe(409);
      expect((await res.json()).error, path).toBe(refusal);
    }
    const follow = await post(app, "/changes", { projectId: project.id, title: "f", request: "r", parentId: id });
    expect(follow.status).toBe(409);
    expect((await follow.json()).error).toBe(refusal);
    expect(store.getChange(id)!.delivery).toBe("none");

    // Continue as a feature: proposal from the exploration and the answer, then the proposal checkpoint.
    const res = await post(app, `/changes/${id}/continue`, { notes: "Use the hand-written helper" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ type: "feature", explore: true });
    expect(store.getChangeRow(id)!.state.exploreNotes).toBe("Use the hand-written helper");
    expect(titles(store, id)).toContain("Continued as a feature");
    c = await waitFor(store, id, ["awaiting_approval", "failed", "needs_attention"]);
    expect(gateOf(c)).toBe("proposal");
    expect(c.phase).toBe("design");
    expect(existsSync(join(dir, "proposal.md"))).toBe(true);
    expect((await post(app, `/changes/${id}/approve`, {})).status).toBe(200);
    c = await waitFor(store, id, ["done", "failed", "needs_attention"]);
    expect(c.error).toBe("");
    expect(c.status).toBe("done");
    expect(phasesRun(store, id)).toEqual(["explore", "propose", "design", "tasks", "tests", "implement", "verify", "review"]);
  }, 120_000);

  it("refuses to continue a bugfix or a spike that is still running", async () => {
    const { store, project, app } = bare();
    const bug = newChangeRow(project, "bug", "r", DEMO_PIPELINE, false, "bugfix");
    const spike = newChangeRow(project, "spike", "r", DEMO_PIPELINE, false, "spike");
    store.insertChange({ ...bug, status: "done" });
    store.insertChange({ ...spike, status: "running" });
    const a = await post(app, `/changes/${bug.id}/continue`, { notes: "x" });
    expect(a.status).toBe(409);
    expect((await a.json()).error).toMatch(/Only a spike/);
    const b = await post(app, `/changes/${spike.id}/continue`, {});
    expect(b.status).toBe(409);
    expect(store.getChange(spike.id)).toMatchObject({ type: "spike", status: "running", phase: "explore" });
    expect(store.getChange(bug.id)).toMatchObject({ type: "bugfix", status: "done" });
  });
});
