import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-trust-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const { adapters } = await import("../src/agents/index.js");
const { outputJsonSchema } = await import("../src/schema.js");
const { resultsFor } = await import("../src/junit.js");
const { judge, runRedGreen } = await import("../src/redgreen.js");
const { gateMode } = await import("../src/gates.js");
const { buildPrompt } = await import("../src/prompts.js");
const { emptyState } = await import("../src/db.js");
const { effectiveExpectation, matchesTestName, TestsOutput } = await import("@specloop/shared");
import type { GateResult, Project, TestCaseResult, TestLabel } from "@specloop/shared";

const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
const root = process.env.SPECLOOP_DATA;
type S = InstanceType<typeof Store>;

const label = (name: string, expectation: "new" | "keeps" = "new", file = "test/a.test.js"): TestLabel => ({
  file,
  name,
  capability: "slugify",
  requirement: "URL-safe slugs",
  criterion: name,
  expectation,
});
const own = (l: TestLabel) => l.expectation;

// Per-change overrides of the scripted agent, by change slug.
type Hook = (req: Parameters<typeof adapters.fake.run>[0], attempt: number) => void;
const hooks = new Map<string, { tests?: Hook; implement?: Hook }>();
const prompts = new Map<string, string[]>();
const fakeRun = adapters.fake.run.bind(adapters.fake);
adapters.fake.run = async (req) => {
  const key = `${req.meta.changeSlug}:${req.phase}`;
  prompts.set(key, [...(prompts.get(key) ?? []), req.prompt]);
  const attempt = prompts.get(key)!.length;
  const res = await fakeRun(req);
  const h = hooks.get(req.meta.changeSlug);
  if (req.phase === "tests" && h?.tests) h.tests(Object.assign(req, { output: res.output }) as never, attempt);
  if (req.phase === "implement" && h?.implement) h.implement(req, attempt);
  return res;
};

/** Adds a trivially passing test labelled `new` to the tests output. */
function weakTest(req: { cwd: string; output?: unknown }) {
  mkdirSync(join(req.cwd, "test"), { recursive: true });
  writeFileSync(join(req.cwd, "test/trivial.test.js"), `import { test } from "node:test";\ntest("always true", () => {});\n`);
  const out = req.output as { testFiles: string[]; tests: TestLabel[] };
  out.testFiles = [...out.testFiles, "test/trivial.test.js"];
  out.tests = [...out.tests, label("always true", "new", "test/trivial.test.js")];
}

async function until(store: S, id: string, statuses: string[], ms = 90_000) {
  const start = Date.now();
  while (!statuses.includes(store.getChange(id)!.status)) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${statuses}; at ${store.getChange(id)!.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return store.getChange(id)!;
}

async function demoChange(name: string, project: Partial<Project> = {}, title = `Slugify ${name}`) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const seeded = await seedDemo(store, join(root, name));
  const p = Object.keys(project).length ? store.updateProject(seeded.id, project)! : seeded;
  const row = newChangeRow(p, title, "Add slugify", DEMO_PIPELINE);
  return { store, engine, project: p, row, start: () => (store.insertChange(row), engine.enqueue(row.id)) };
}

const lastVerifyGates = (store: S, id: string) =>
  ((store.listRuns(id).filter((r) => r.phase === "verify").at(-1)?.output as { gates?: GateResult[] } | null)?.gates ?? []);

describe("contracts", () => {
  it("asks the tests agent for labels and a file command", () => {
    const s = outputJsonSchema("tests") as { required: string[]; properties: Record<string, { items?: { required: string[] } }> };
    expect(s.required).toEqual(expect.arrayContaining(["tests", "fileCommand"]));
    expect(s.properties.tests.items!.required).toEqual(["file", "name", "capability", "requirement", "criterion", "expectation"]);
  });

  it("rejects an expectation other than new or keeps", () => {
    const out = { testFiles: [], testCommand: "x", junitPath: "", coverage: [], fileCommand: "", decisions: [], tests: [{ ...label("a"), expectation: "maybe" }] };
    expect(() => TestsOutput.parse(out)).toThrow();
    expect(TestsOutput.parse({ ...out, tests: [label("a")] }).tests).toHaveLength(1);
  });

  it("matches test names as runners report them", () => {
    expect(matchesTestName("strips accents", "strips accents")).toBe(true);
    expect(matchesTestName("slugify › strips accents", "strips accents")).toBe(true);
    expect(matchesTestName("Demo.Tests.SlugTests.StripsAccents", "StripsAccents")).toBe(true);
    expect(matchesTestName("tests/test_slug.py::test_strips_accents", "test_strips_accents")).toBe(true);
    expect(matchesTestName("slugify › strips accents", "accents twice")).toBe(false);
    expect(matchesTestName("unstrips accents", "strips accents")).toBe(false);
    expect(effectiveExpectation(label("a", "keeps"), { id: "x", type: "feature" })).toBe("keeps");
    expect(effectiveExpectation(label("a", "new"), { id: "x", type: "feature" })).toBe("new");
  });

  it("finds a test's report entries", () => {
    const results: TestCaseResult[] = [
      { name: "slugify › strips accents", status: "failed" },
      { name: "other › strips accents", status: "passed" },
      { name: "trims", status: "passed" },
    ];
    expect(resultsFor(results, "strips accents").map((r) => r.status)).toEqual(["failed", "passed"]);
    expect(resultsFor(results, "nothing")).toEqual([]);
  });
});

describe("red-before-green judge", () => {
  const report = (...r: [string, TestCaseResult["status"]][]) => r.map(([name, status]) => ({ name, status }));

  it("meets expectations per test: new fails, keeps passes", () => {
    const checks = judge([label("adds"), label("kept", "keeps")], own, report(["adds", "failed"], ["kept", "passed"]), null);
    expect(checks.map((c) => [c.result, c.by])).toEqual([["met", "test"], ["met", "test"]]);
  });

  it("reports a new test that passes, a kept test that fails and a skipped new test", () => {
    const checks = judge(
      [label("adds"), label("kept", "keeps"), label("skipped")],
      own,
      report(["adds", "passed"], ["kept", "failed"], ["skipped", "skipped"]),
      null,
    );
    expect(checks.map((c) => c.result)).toEqual(["mismatch", "mismatch", "mismatch"]);
    expect(checks[0].reason).toContain("passes without the feature");
    expect(checks[1].reason).toContain("fails");
    expect(checks[2].reason).toContain("skipped");
  });

  it("judges each test by its own result, also inside a suite", () => {
    const checks = judge([label("one"), label("strips accents")], own, report(["one", "failed"], ["slugify › strips accents", "passed"]), null);
    expect(checks.map((c) => c.result)).toEqual(["met", "mismatch"]);
  });

  it("applies the effective expectation, not the label's", () => {
    const checks = judge([label("adds", "new")], () => "keeps", report(["adds", "passed"]), null);
    expect(checks[0]).toMatchObject({ result: "met", expectation: "keeps" });
  });

  it("falls back to the file: only new, only keeps, mixed, and no way to run it", () => {
    const fails = (m: Record<string, boolean>) => new Map(Object.entries(m));
    const onlyNew = [label("a", "new", "n.js"), label("b", "new", "n.js")];
    expect(judge(onlyNew, own, null, fails({ "n.js": true })).map((c) => [c.result, c.by])).toEqual([["met", "file"], ["met", "file"]]);
    expect(judge(onlyNew, own, null, fails({ "n.js": false }))[0]).toMatchObject({ result: "mismatch", reason: "file passes without the feature" });

    const onlyKeeps = [label("k", "keeps", "k.js")];
    expect(judge(onlyKeeps, own, null, fails({ "k.js": true }))[0]).toMatchObject({ result: "mismatch", by: "file" });
    expect(judge(onlyKeeps, own, null, fails({ "k.js": false }))[0]).toMatchObject({ result: "met" });

    const mixed = [label("a", "new", "m.js"), label("k", "keeps", "m.js")];
    expect(judge(mixed, own, null, fails({ "m.js": false })).map((c) => c.result)).toEqual(["mismatch", "met"]);
    expect(judge(mixed, own, null, fails({ "m.js": true })).map((c) => c.result)).toEqual(["met", "unconfirmed"]);

    expect(judge(onlyNew, own, null, null).map((c) => [c.result, c.by])).toEqual([["unchecked", "none"], ["unchecked", "none"]]);
  });

  it("uses the report where it has an entry and the file for the rest", () => {
    const checks = judge([label("in report"), label("missing")], own, report(["in report", "failed"]), new Map([["test/a.test.js", true]]));
    expect(checks.map((c) => c.by)).toEqual(["test", "file"]);
  });

  it("asks again when test files come without labels", () => {
    const checks = judge([], own, null, null);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ result: "mismatch" });
    expect(checks[0].reason).toContain("no tests labelled");
  });

  it("runs a node repo whose module is missing: the file fails, the labels are met by file", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "specloop-rg-"));
    mkdirSync(join(cwd, "test"));
    writeFileSync(join(cwd, "package.json"), `{ "type": "module" }\n`);
    writeFileSync(join(cwd, "test/it's.test.js"), `import { test } from "node:test";\nimport { f } from "../src/f.js";\ntest("works", () => f());\ntest("also works", () => f());\n`);
    const labels = [label("works", "new", "test/it's.test.js"), label("also works", "new", "test/it's.test.js")];
    const commands: string[] = [];
    const { checks } = await runRedGreen({
      cwd,
      labels,
      expectationOf: own,
      testFiles: ["test/it's.test.js"],
      testCommand: "node --test",
      fileCommand: "node --test --test-reporter=junit --test-reporter-destination=junit.xml {files}",
      junitPath: "junit.xml",
      signal: new AbortController().signal,
      onCommand: (c) => commands.push(c),
    });
    expect(checks.map((c) => [c.result, c.by])).toEqual([["met", "file"], ["met", "file"]]);
    expect(commands).toHaveLength(2); // the main run, then the file alone
    expect(commands[1]).toContain(`'test/it'\\''s.test.js'`);
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("gate modes", () => {
  const p = (lint: "blocking" | "advisory") => ({ gateModes: { lint, typecheck: "blocking" as const } });
  it("is blocking only with a passing baseline and a blocking project setting", () => {
    expect(gateMode(p("blocking"), { lint: true }, "lint")).toEqual({ mode: "blocking", reason: "" });
    expect(gateMode(p("advisory"), { lint: true }, "lint")).toEqual({ mode: "advisory", reason: "set to advisory on the project" });
    expect(gateMode(p("blocking"), { lint: false }, "lint")).toEqual({ mode: "advisory", reason: "failed before this change" });
    expect(gateMode(p("blocking"), {}, "lint").reason).toMatch(/^no baseline/);
  });
});

describe("prompts", () => {
  const ctx = (state = {}, gates?: GateResult[]) => ({
    project: { testCommand: "", junitPath: "", extraRepos: [], notes: "" } as unknown as Project,
    change: { title: "T", request: "R", slug: "t", explore: false, iteration: 1 } as never,
    state: { ...emptyState(), ...state },
    decisions: [],
    baseCommit: "abc",
    guide: "",
    gates,
  });

  it("asks the tests agent for labels and feeds back mismatches", () => {
    const plain = buildPrompt("tests", ctx());
    expect(plain).toContain("Label every test you wrote in `tests`");
    expect(plain).toContain("`fileCommand`");
    expect(plain).toContain("`{files}`");
    expect(plain).toContain("separate files");
    expect(plain).not.toContain("## Fix this first");
    const again = buildPrompt("tests", ctx({ feedback: "- `test/a.js` › adds: passes without the feature" }));
    expect(again).toContain("## Fix this first\n- `test/a.js` › adds: passes without the feature");
  });

  it("tells the reviewer the gate results", () => {
    const gate = (over: Partial<GateResult>): GateResult => ({ gate: "lint", command: "pnpm lint", exitCode: 0, passed: true, durationMs: 1, mode: "blocking", reason: "", outputTail: "", ...over });
    const p = buildPrompt("review", ctx({}, [gate({}), gate({ gate: "typecheck", command: "tsc", exitCode: 2, passed: false, mode: "advisory", reason: "set to advisory on the project", outputTail: "TS2322 here" })]));
    expect(p).toContain("## Quality gates");
    expect(p).toContain("Lint `pnpm lint`: passed");
    expect(p).toContain("Typecheck `tsc`: failed (exit 2), advisory (set to advisory on the project)");
    expect(p).toContain("they do not block on their own");
    expect(p).toContain("TS2322 here");
    expect(buildPrompt("review", ctx())).not.toContain("## Quality gates");
  });
});

describe("storage and API", () => {
  it("reads old change state and old project rows with defaults", async () => {
    const file = join(root, "old.db");
    const old = new Database(file);
    old.exec(`CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, base_branch TEXT NOT NULL,
      setup_command TEXT NOT NULL DEFAULT '', test_command TEXT NOT NULL DEFAULT '', junit_path TEXT NOT NULL DEFAULT '',
      extra_repos TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '', pipeline TEXT, setup TEXT, created_at INTEGER NOT NULL);
      INSERT INTO projects (id, name, repo_path, base_branch, created_at) VALUES ('p1', 'Old', '/tmp/old', 'main', 1);`);
    old.close();
    const store = new Store(openDb(file));
    expect(store.getProject("p1")).toMatchObject({ lintCommand: "", typecheckCommand: "", gateModes: { lint: "blocking", typecheck: "blocking" } });

    const { testLabels: _l, gateBaseline: _g, ...oldState } = emptyState();
    const row = { ...newChangeRow(store.getProject("p1")!, "Old change", "x", DEMO_PIPELINE), state: oldState as never };
    store.insertChange(row);
    expect(store.getChangeRow(row.id)!.state.testLabels).toEqual([]);
    expect(store.getChangeRow(row.id)!.state.gateBaseline).toEqual({});
  });

  it("seeds the demo with no gates, saves gate settings and returns labels with the change", async () => {
    const store = new Store(openDb(":memory:"));
    const app = api(store, new Engine(store));
    const project = await seedDemo(store, join(root, "api-repo"));
    expect(store.getProject(project.id)).toMatchObject({ lintCommand: "", typecheckCommand: "", gateModes: { lint: "blocking", typecheck: "blocking" } });

    const res = await app.request(`/api/projects/${project.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lintCommand: "pnpm lint", typecheckCommand: "pnpm typecheck", gateModes: { typecheck: "advisory" } }),
    });
    expect(res.status).toBe(200);
    expect(store.getProject(project.id)).toMatchObject({ lintCommand: "pnpm lint", typecheckCommand: "pnpm typecheck", gateModes: { lint: "blocking", typecheck: "advisory" } });

    const row = newChangeRow(project, "Detail", "x", DEMO_PIPELINE);
    store.insertChange({ ...row, status: "done" });
    store.updateState(row.id, { testLabels: [label("adds")], gateBaseline: { lint: true } });
    const detail = (await (await app.request(`/api/changes/${row.id}`)).json()) as { testLabels: TestLabel[]; gateBaseline: unknown };
    expect(detail.testLabels).toEqual([label("adds")]);
    expect(detail.gateBaseline).toEqual({ lint: true });
  });
});

describe("tests phase with the red-before-green check", () => {
  it("stops for the maintainer when the tests stay weak after 2 retries", async () => {
    const { store, row, start } = await demoChange("weak");
    hooks.set(row.slug, { tests: (req) => weakTest(req as never) });
    start();
    const c = await until(store, row.id, ["done", "failed", "needs_attention"]);
    expect(c.status).toBe("needs_attention");
    expect(c.error).toContain("red-before-green");
    expect(store.listRuns(row.id).filter((r) => r.phase === "tests" && r.agent === "fake")).toHaveLength(3);
    expect(store.listEvents(row.id).some((e) => e.kind === "warning" && e.title === "Red-before-green mismatch: always true")).toBe(true);
    expect(c.lockCommit).toBe("");
  }, 120_000);

  it("locks the tests once the retry fixes them, with the mismatch fed back", async () => {
    const { store, row, start } = await demoChange("weak-once");
    hooks.set(row.slug, {
      tests: (req, attempt) => {
        if (attempt === 1) weakTest(req as never);
        else rmSync(join((req as { cwd: string }).cwd, "test/trivial.test.js"), { force: true });
      },
    });
    start();
    const c = await until(store, row.id, ["done", "failed", "needs_attention"]);
    expect(c.error).toBe("");
    expect(c.status).toBe("done");
    const testPrompts = prompts.get(`${row.slug}:tests`)!;
    expect(testPrompts).toHaveLength(2);
    expect(testPrompts[1]).toContain("## Fix this first");
    expect(testPrompts[1]).toContain("always true");
    const checks = store.listRuns(row.id).filter((r) => r.phase === "tests" && r.agent === "system");
    expect(checks.map((r) => r.status)).toEqual(["failed", "succeeded"]);
    expect(store.getChangeRow(row.id)!.state.testLabels).toHaveLength(5);
    // No gates on the project: no baseline taken.
    expect(store.listEvents(row.id).some((e) => e.title === "Taking the quality gate baseline")).toBe(false);
  }, 120_000);

  it("skips the check on a rerun from the tests step after implementation, keeping the gate baseline", async () => {
    const { store, engine, row, start } = await demoChange("rerun");
    start();
    expect((await until(store, row.id, ["done", "failed", "needs_attention"])).status).toBe("done");
    store.updateState(row.id, { gateBaseline: { lint: true } });
    engine.retryFrom(row.id, "tests");
    expect(store.getChangeRow(row.id)!.state.testLabels).toEqual([]);
    expect(store.getChangeRow(row.id)!.state.gateBaseline).toEqual({ lint: true });
    const c = await until(store, row.id, ["done", "failed", "needs_attention"]);
    expect(c.status).toBe("done");
    expect(store.listEvents(row.id).some((e) => e.kind === "warning" && e.title === "Red-before-green check skipped")).toBe(true);
    expect(store.listRuns(row.id).filter((r) => r.phase === "tests" && r.agent === "system")).toHaveLength(1);
    expect(store.getChangeRow(row.id)!.state.testLabels).toHaveLength(5);
  }, 150_000);
});

describe("quality gates in Verify", () => {
  it("records the baseline and fails rounds on a blocking gate that broke", async () => {
    const { store, row, start } = await demoChange("gate-blocking", { lintCommand: "test ! -f src/slugify.js" });
    start();
    const c = await until(store, row.id, ["done", "failed", "needs_attention"]);
    expect(c.status).toBe("needs_attention");
    const state = store.getChangeRow(row.id)!.state;
    expect(state.gateBaseline).toEqual({ lint: true });
    expect(state.feedback).toContain("Lint failed (`test ! -f src/slugify.js`, exit 1)");
    const events = store.listEvents(row.id);
    expect(events.some((e) => e.title === "Taking the quality gate baseline")).toBe(true);
    expect(events.filter((e) => e.title.startsWith("Stalled")).length).toBeGreaterThan(0);
    expect(c.error).toContain("Stalled");
    expect(lastVerifyGates(store, row.id)[0]).toMatchObject({ gate: "lint", passed: false, mode: "blocking", exitCode: 1 });
    // The gate isn't stored as a test result.
    expect(store.listTestRuns(row.id).every((r) => r.results.every((t) => !t.name.startsWith("gate:")))).toBe(true);
  }, 120_000);

  it("lets an advisory gate fail without blocking", async () => {
    const { store, row, start } = await demoChange("gate-advisory", { lintCommand: "test ! -f src/slugify.js", gateModes: { lint: "advisory", typecheck: "blocking" } });
    start();
    const c = await until(store, row.id, ["done", "failed", "needs_attention"]);
    expect(c.status).toBe("done");
    expect(lastVerifyGates(store, row.id)[0]).toMatchObject({ passed: false, mode: "advisory", reason: "set to advisory on the project" });
    expect(prompts.get(`${row.slug}:review`)!.at(-1)).toContain("they do not block on their own");
  }, 120_000);

  it("makes a gate that failed before the change advisory", async () => {
    const { store, row, start } = await demoChange("gate-false", { lintCommand: "false" });
    start();
    const c = await until(store, row.id, ["done", "failed", "needs_attention"]);
    expect(c.status).toBe("done");
    expect(store.getChangeRow(row.id)!.state.gateBaseline).toEqual({ lint: false });
    expect(lastVerifyGates(store, row.id)[0]).toMatchObject({ passed: false, mode: "advisory", reason: "failed before this change" });
  }, 120_000);

  it("makes a gate set after the lock advisory: no baseline", async () => {
    const { store, project, row, start } = await demoChange("gate-late");
    hooks.set(row.slug, { implement: () => void store.updateProject(project.id, { lintCommand: "false" }) });
    start();
    const c = await until(store, row.id, ["done", "failed", "needs_attention"]);
    expect(c.status).toBe("done");
    expect(store.getChangeRow(row.id)!.state.gateBaseline).toEqual({});
    expect(lastVerifyGates(store, row.id)[0]).toMatchObject({ passed: false, mode: "advisory" });
    expect(lastVerifyGates(store, row.id)[0].reason).toMatch(/^no baseline/);
  }, 120_000);
});
