import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-specs-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const { git } = await import("../src/shell.js");
const { adapters } = await import("../src/agents/index.js");
const { parseSpec, rankRelated, parseDelta, requirementKey, requirementBlocks, replayTrace, latestResult } = await import("../src/specs.js");
const { ensureOpenSpec } = await import("../src/openspec.js");
const { DOCS_DIR } = await import("../src/paths.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
const ID = ["-c", "user.name=t", "-c", "user.email=t@localhost"];

const proposePrompts = new Map<string, string>();
const run = adapters.fake.run.bind(adapters.fake);
adapters.fake.run = (req) => {
  if (req.phase === "propose") proposePrompts.set(req.meta.changeSlug, req.prompt);
  return run(req);
};

const spec = (purpose: string | null, reqs: string[]) =>
  `# Spec\n\n${purpose === null ? "" : `## Purpose\n${purpose}\n\n`}## Requirements\n\n${reqs.map((r) => `### Requirement: ${r}\nText.\n\n#### Scenario: s\n- **WHEN** x\n- **THEN** y\n`).join("\n")}`;

describe("parsing a spec", () => {
  it("reads the purpose and requirement names", () => {
    expect(parseSpec("collar/leash", spec("Keeps the pet\nclose by.", ["Leash length", "Retract on pull"]))).toEqual({
      path: "collar/leash",
      purpose: "Keeps the pet\nclose by.",
      requirements: ["Leash length", "Retract on pull"],
    });
  });
  it("copes with a missing Purpose and no requirements", () => {
    expect(parseSpec("x", "# Nothing here\n")).toEqual({ path: "x", purpose: "", requirements: [] });
    expect(parseSpec("y", spec(null, ["Only one"]))).toEqual({ path: "y", purpose: "", requirements: ["Only one"] });
  });
});

describe("ranking related capabilities", () => {
  const caps = [
    { path: "billing", purpose: "Invoices and payments.", requirements: ["Charge a card"] },
    { path: "collar/leash", purpose: "Leash behaviour.", requirements: ["Leash length"] },
    { path: "outfit", purpose: "Clothes the pet wears, including a leash attachment.", requirements: ["Strip pieces"] },
    { path: "notifications", purpose: "Emails.", requirements: ["Send a leash alert"] },
  ];
  it("weighs path over requirement names over purpose", () => {
    expect(rankRelated(caps, "Change how leashes retract").map((c) => c.path)).toEqual(["collar/leash", "notifications", "outfit"]);
  });
  it("returns nothing when no word matches", () => {
    expect(rankRelated(caps, "Rewrite the build scripts")).toEqual([]);
  });
  it("keeps at most the limit", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ path: `area${i}/leash`, purpose: "", requirements: [] }));
    expect(rankRelated(many, "leash")).toHaveLength(8);
  });
});

describe("parsing delta specs", () => {
  const delta = [
    "# Delta",
    "",
    "## Purpose",
    "Not a section.",
    "### Requirement: Ignored before any section",
    "",
    "## ADDED Requirements",
    "",
    "### Requirement: Retract on pull",
    "Text.",
    "#### Scenario: s",
    "- **WHEN** x",
    "",
    "### Requirement:   Leash length  ",
    "",
    "##   modified   requirements",
    "### Requirement: Charge a card",
    "",
    "## REMOVED Requirements",
    "### Requirement: Old thing",
    "**Reason**: gone",
    "",
    "## RENAMED Requirements",
    "- FROM: `### Requirement: Login`",
    "- TO: `### Requirement: User Authentication`",
    "**FROM:** ### Requirement: A",
    "**TO:** ### Requirement: B",
    "FROM: Requirement: C",
    "TO: D",
    "",
    "## Notes",
    "### Requirement: Not counted",
  ].join("\n");

  it("reads each section kind, ending a section at any other ## heading", () => {
    expect(parseDelta(delta)).toEqual({
      added: ["Retract on pull", "Leash length"],
      modified: ["Charge a card"],
      removed: ["Old thing"],
      renamed: [
        { from: "Login", to: "User Authentication" },
        { from: "A", to: "B" },
        { from: "C", to: "D" },
      ],
    });
  });

  it("ends a section at an unrelated ## Purpose", () => {
    expect(parseDelta("## ADDED Requirements\n### Requirement: One\n## Purpose\n### Requirement: Two\n").added).toEqual(["One"]);
  });

  it("keys requirements by capability and name, ignoring case and spacing", () => {
    expect(requirementKey("collar/leash", "Retract on pull")).toBe(requirementKey(" openspec/specs/collar/leash/spec.md", "Requirement:  retract  on Pull "));
    expect(requirementKey("collar/leash", "Retract on pull")).not.toBe(requirementKey("billing", "Retract on pull"));
  });
});

describe("requirement blocks of a base spec", () => {
  it("cuts each requirement with its scenarios, in file order", () => {
    const blocks = requirementBlocks(spec("Purpose.", ["Leash length", "Retract on pull"]));
    expect(blocks.map((b) => b.name)).toEqual(["Leash length", "Retract on pull"]);
    expect(blocks[0].text).toBe("Text.\n\n#### Scenario: s\n- **WHEN** x\n- **THEN** y");
    expect(blocks[0].text).not.toContain("Retract");
  });
});

describe("replaying changes onto a capability", () => {
  const leash = { path: "collar/leash", text: spec("Leash.", ["Leash length", "Retract on pull", "Retract when pulled"]) };
  let t = 0;
  const change = (id: string, deltas: Record<string, string>, extra: Partial<{ status: string; delivery: string; prUrl: string; prState: string }> = {}, tests: any[] = []) => ({
    change: { id, title: `Change ${id}`, status: "done", delivery: "none", branch: `b-${id}`, prUrl: "", prState: "", createdAt: ++t, ...extra } as any,
    deltas: Object.fromEntries(Object.entries(deltas).map(([k, v]) => [k, parseDelta(v)])),
    tests,
  });
  const add = (...names: string[]) => `## ADDED Requirements\n${names.map((n) => `### Requirement: ${n}\n`).join("")}`;
  const mod = (...names: string[]) => `## MODIFIED Requirements\n${names.map((n) => `### Requirement: ${n}\n`).join("")}`;
  const label = (requirement: string, name: string, expectation = "new", capability = "collar/leash") => ({
    label: { file: "t.test.ts", name, capability, requirement, criterion: "c", expectation },
    result: "passed",
    bySuite: false,
    runAt: 1,
  });
  const of = (trace: any[], name: string) => trace.find((r) => r.name === name)!;

  it("lists added then modified newest first, without cancelled changes", () => {
    const tr = replayTrace(leash, [
      change("c1", { "collar/leash": add("Retract on pull") }, { delivery: "shipped", prUrl: "https://x/pr/1", prState: "merged" }),
      change("c2", { "collar/leash": mod("Retract on pull") }, { delivery: "applied" }),
      change("c3", { "collar/leash": mod("Retract on pull") }, { status: "cancelled" }),
    ]);
    expect(of(tr, "Retract on pull").changes.map((c: any) => [c.id, c.op, c.delivery, c.prUrl])).toEqual([
      ["c2", "modified", "applied", ""],
      ["c1", "added", "shipped", "https://x/pr/1"],
    ]);
  });

  it("matches across case and spacing but not across capabilities", () => {
    const tr = replayTrace(leash, [change("c1", { "collar/leash": add("retract  on Pull") }), change("c2", { billing: add("Leash length") })]);
    expect(of(tr, "Retract on pull").changes.map((c: any) => c.id)).toEqual(["c1"]);
    expect(of(tr, "Leash length").changes).toEqual([]);
  });

  it("follows renames and starts over after a removal", () => {
    const tr = replayTrace(leash, [
      change("c1", { "collar/leash": add("Retract on pull", "Leash length") }, {}, [label("Retract on pull", "retracts")]),
      change("c2", { "collar/leash": "## RENAMED Requirements\n- FROM: `### Requirement: Retract on pull`\n- TO: `### Requirement: Retract when pulled`\n\n## REMOVED Requirements\n### Requirement: Leash length\n" }),
      change("c3", { "collar/leash": add("Leash length") }),
    ]);
    expect(of(tr, "Retract when pulled").changes.map((c: any) => [c.id, c.op])).toEqual([
      ["c2", "renamed"],
      ["c1", "added"],
    ]);
    expect(of(tr, "Retract when pulled").tests.map((x: any) => x.label.name)).toEqual(["retracts"]);
    expect(of(tr, "Retract on pull").changes).toEqual([]);
    expect(of(tr, "Leash length").changes.map((c: any) => c.id)).toEqual(["c3"]);
  });

  it("keeps a hand-written requirement without changes or tests", () => {
    const tr = replayTrace(leash, []);
    expect(tr.map((r) => r.name)).toEqual(["Leash length", "Retract on pull", "Retract when pulled"]);
    expect(of(tr, "Leash length")).toMatchObject({ changes: [], tests: [] });
    expect(of(tr, "Leash length").text).toContain("#### Scenario: s");
  });

  it("lists labelled tests from two changes, and skips labels without capability or requirement", () => {
    const tr = replayTrace(leash, [
      change("c1", { "collar/leash": add("Retract on pull") }, {}, [label("Retract on pull", "new one")]),
      change("c2", {}, {}, [label("requirement: retract on pull", "kept one", "keeps", "openspec/specs/collar/leash/spec.md"), label("", "refactor", "keeps", "")]),
    ]);
    expect(of(tr, "Retract on pull").tests.map((x: any) => [x.changeId, x.label.name, x.label.expectation])).toEqual([
      ["c1", "new one", "new"],
      ["c2", "kept one", "keeps"],
    ]);
    expect(of(tr, "Retract on pull").changes.map((c: any) => c.id)).toEqual(["c1"]);
    expect(of(tr, "Leash length").tests).toEqual([]);
  });
});

describe("latest result of a labelled test", () => {
  let n = 0;
  const run = (iteration: number, passed: boolean, results: [string, "passed" | "failed" | "skipped"][]) =>
    ({ id: `r${++n}`, changeId: "c", iteration, run: n, exitCode: passed ? 0 : 1, passed, durationMs: 1, results: results.map(([name, status]) => ({ name, status })), outputTail: "", signature: "", createdAt: n }) as any;
  const L = { name: "retracts on pull" };

  it("passes, fails or is flaky across the latest round's runs", () => {
    expect(latestResult([run(1, true, [["leash › retracts on pull", "passed"]]), run(1, true, [["leash › retracts on pull", "passed"]])], L).result).toBe("passed");
    expect(latestResult([run(1, false, [["retracts on pull", "failed"]])], L).result).toBe("failed");
    expect(latestResult([run(1, true, [["retracts on pull", "passed"]]), run(1, false, [["retracts on pull", "failed"]]), run(1, true, [["retracts on pull", "passed"]])], L).result).toBe("flaky");
    expect(latestResult([run(1, true, [["retracts on pull", "skipped"]])], L).result).toBe("skipped");
  });

  it("only counts the highest iteration", () => {
    const r = latestResult([run(1, false, [["retracts on pull", "failed"]]), run(2, true, [["retracts on pull", "passed"]])], L);
    expect(r).toMatchObject({ result: "passed", bySuite: false });
    expect(r.runAt).not.toBeNull();
  });

  it("falls back to the suite without a per-test report", () => {
    expect(latestResult([run(1, false, [["(suite)", "failed"]])], L)).toMatchObject({ result: "failed", bySuite: true });
    expect(latestResult([run(1, true, [])], L)).toMatchObject({ result: "passed", bySuite: true });
  });

  it("is missing when the report lacks the test, and not run without runs", () => {
    expect(latestResult([run(1, true, [["something else", "passed"]])], L)).toMatchObject({ result: "missing", bySuite: false });
    expect(latestResult([], L)).toEqual({ result: "not_run", bySuite: false, runAt: null });
  });
});

async function project(name: string, local = false) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const app = api(store, engine);
  const p = await seedDemo(store, join(process.env.SPECLOOP_DATA!, name));
  await ensureOpenSpec(p.repoPath);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(p.repoPath, path)), { recursive: true });
    writeFileSync(join(p.repoPath, path), text);
  };
  write("openspec/specs/collar/leash/spec.md", spec("How the leash behaves.", ["Leash length", "Retract on pull"]));
  write("openspec/specs/billing/spec.md", spec("Invoices.", ["Charge a card"]));
  if (local) write(".gitignore", "node_modules\njunit.xml\nopenspec/\n.claude/\n.agents/\n.codex/\n");
  await git(p.repoPath, ["add", "-A"]);
  await git(p.repoPath, [...ID, "commit", "-q", "-m", "specs"]);
  const get = async (path: string) => {
    const res = await app.request(`/api${path}`);
    return { status: res.status, json: (await res.json()) as any };
  };
  return { store, engine, app, project: p, write, get };
}

describe("project specs routes", () => {
  it("lists capabilities from the base branch, whatever is checked out, and serves one", async () => {
    const { get, project: p } = await project("git");
    await git(p.repoPath, ["checkout", "-q", "-b", "other"]);
    await git(p.repoPath, ["rm", "-rq", "openspec/specs/billing"]);
    await git(p.repoPath, [...ID, "commit", "-q", "-m", "drop billing on a branch"]);
    const list = await get(`/projects/${p.id}/specs`);
    expect(list.json.local).toBe(false);
    expect(list.json.capabilities).toEqual([
      { path: "billing", purpose: "Invoices.", requirements: ["Charge a card"] },
      { path: "collar/leash", purpose: "How the leash behaves.", requirements: ["Leash length", "Retract on pull"] },
    ]);
    const one = await get(`/projects/${p.id}/specs/collar/leash`);
    expect(one.json.text).toContain("### Requirement: Retract on pull");
    expect((await get(`/projects/${p.id}/specs/nope`)).status).toBe(404);
  });

  it("reads local specs from the checkout and notices edits", async () => {
    const { get, write, project: p } = await project("local", true);
    const first = await get(`/projects/${p.id}/specs`);
    expect(first.json.local).toBe(true);
    expect(first.json.capabilities.map((c: any) => c.path)).toEqual(["billing", "collar/leash"]);
    await new Promise((r) => setTimeout(r, 20));
    write("openspec/specs/outfit/spec.md", spec("Clothes.", ["Strip pieces"]));
    expect((await get(`/projects/${p.id}/specs`)).json.capabilities.map((c: any) => c.path)).toEqual(["billing", "collar/leash", "outfit"]);
  });

  it("returns an empty list for a project without specs", async () => {
    const store = new Store(openDb(":memory:"));
    const app = api(store, new Engine(store));
    const p = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "none"));
    const res = await (await app.request(`/api/projects/${p.id}/specs`)).json();
    expect(res.capabilities).toEqual([]);
  });
});

describe("traceability routes", () => {
  const until = async (store: any, id: string) => {
    const start = Date.now();
    while (!["done", "failed", "needs_attention"].includes(store.getChange(id)!.status)) {
      if (Date.now() - start > 90_000) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  it("lists every project's capabilities, carrying an error for unreadable ones", async () => {
    const { store, app, project: a } = await project("all-a");
    const b = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "all-b"));
    mkdirSync(join(b.repoPath, "openspec/specs/outfit"), { recursive: true });
    writeFileSync(join(b.repoPath, "openspec/specs/outfit/spec.md"), spec("Clothes.", ["Strip pieces"]));
    await git(b.repoPath, ["add", "-A"]);
    await git(b.repoPath, [...ID, "commit", "-q", "-m", "outfit"]);
    const gone = store.createProject({ ...b, name: "Gone", repoPath: join(process.env.SPECLOOP_DATA!, "missing-repo") } as any);
    const list = (await (await app.request("/api/specs")).json()) as any[];
    const byId = (id: string) => list.find((x) => x.project.id === id);
    expect(byId(a.id)).toMatchObject({ local: false, error: "", project: { id: a.id, name: a.name, baseBranch: "main" } });
    expect(byId(a.id).capabilities.map((c: any) => [c.path, c.requirements.length])).toEqual([
      ["billing", 1],
      ["collar/leash", 2],
    ]);
    expect(byId(b.id).capabilities).toEqual([{ path: "outfit", purpose: "Clothes.", requirements: ["Strip pieces"] }]);
    expect(byId(gone.id).capabilities).toEqual([]);
    expect(byId(gone.id).error).not.toBe("");
  });

  it("traces a shipped change, its labelled tests and hand-written requirements", async () => {
    const { store, engine, get, write, project: p } = await project("trace");
    const row = newChangeRow(p, "Add slugify utility", "Add slugify", DEMO_PIPELINE);
    store.insertChange(row);
    engine.enqueue(row.id);
    await until(store, row.id);
    expect(store.getChange(row.id)!.status).toBe("done");

    // Labels as the maintainer (or a later version of the agent) recorded them.
    store.updateState(row.id, {
      testLabels: [
        { file: "test/slugify.test.js", name: "strips accents", capability: "slugify", requirement: "url-safe  SLUGS", criterion: "strip accents", expectation: "new" },
        { file: "test/slugify.test.js", name: "not in the report", capability: "openspec/specs/slugify/spec.md", requirement: "Maximum length", criterion: "x", expectation: "keeps" },
        { file: "test/index.test.js", name: "the index module loads", capability: "", requirement: "", criterion: "loads", expectation: "keeps" },
      ],
    });
    // Ship it: the worktree goes, its documents stay in data/docs.
    await engine.ship(row.id, "manual");
    const shipped = store.getChange(row.id)!;
    expect(shipped.delivery).toBe("shipped");
    expect(existsSync(shipped.worktreePath)).toBe(false);
    expect(existsSync(join(DOCS_DIR, row.id, "specs/slugify/spec.md"))).toBe(true);

    // A cancelled change whose kept documents modify a requirement.
    const cancelled = newChangeRow(p, "Cancelled", "x", DEMO_PIPELINE);
    store.insertChange(cancelled);
    store.updateChange(cancelled.id, { status: "cancelled" });
    mkdirSync(join(DOCS_DIR, cancelled.id, "specs/slugify"), { recursive: true });
    writeFileSync(join(DOCS_DIR, cancelled.id, "specs/slugify/spec.md"), "## MODIFIED Requirements\n### Requirement: URL-safe slugs\nChanged.\n");

    // The capability reached the base branch, next to a requirement written by hand.
    write("openspec/specs/slugify/spec.md", spec("Slugs.", ["URL-safe slugs", "Maximum length", "Hand written"]));
    await git(p.repoPath, ["add", "-A"]);
    await git(p.repoPath, [...ID, "commit", "-q", "-m", "slugify spec"]);

    const res = await get(`/projects/${p.id}/trace/slugify`);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ path: "slugify", purpose: "Slugs.", local: false });
    const req = (name: string) => res.json.requirements.find((r: any) => r.name === name);
    expect(res.json.requirements.map((r: any) => r.name)).toEqual(["URL-safe slugs", "Maximum length", "Hand written"]);
    expect(req("URL-safe slugs").changes).toEqual([
      expect.objectContaining({ id: row.id, title: "Add slugify utility", op: "added", delivery: "shipped", status: "done" }),
    ]);
    expect(req("Maximum length").changes.map((c: any) => c.id)).toEqual([row.id]);
    expect(req("URL-safe slugs").tests).toEqual([
      expect.objectContaining({ changeId: row.id, result: "passed", bySuite: false, label: expect.objectContaining({ name: "strips accents" }) }),
    ]);
    expect(req("Maximum length").tests.map((t: any) => [t.label.name, t.result])).toEqual([["not in the report", "missing"]]);
    expect(req("Hand written")).toMatchObject({ changes: [], tests: [] });
    expect(req("Hand written").text).toContain("#### Scenario: s");

    // Without the kept copy, the documents are read from the change's branch through git.
    rmSync(join(DOCS_DIR, row.id), { recursive: true, force: true });
    const fromBranch = await get(`/projects/${p.id}/trace/slugify`);
    expect(fromBranch.json.requirements[0].changes.map((c: any) => [c.id, c.op])).toEqual([[row.id, "added"]]);

    expect((await get(`/projects/${p.id}/trace/nope`)).status).toBe(404);
    expect((await get(`/projects/missing/trace/slugify`)).status).toBe(404);
  }, 150_000);
});

describe("related capabilities in the prompts", () => {
  it("lists the related ones in propose, and says when none matched", async () => {
    const { store, engine, project: p } = await project("prompt");
    const until = async (id: string) => {
      while (!["done", "failed", "needs_attention"].includes(store.getChange(id)!.status)) await new Promise((r) => setTimeout(r, 50));
    };
    const a = newChangeRow(p, "Retract the leash on pull", "The leash should retract when pulled.", DEMO_PIPELINE);
    store.insertChange(a);
    engine.enqueue(a.id);
    await until(a.id);
    const prompt = proposePrompts.get(a.slug)!;
    expect(prompt).toContain("## Related capabilities");
    expect(prompt).toContain("- `openspec/specs/collar/leash/spec.md`: How the leash behaves.\n  Requirements: Leash length; Retract on pull");
    expect(prompt).not.toContain("openspec/specs/billing/spec.md");

    const b = newChangeRow(p, "Add slugify utility", "Add slugify", DEMO_PIPELINE);
    store.insertChange(b);
    engine.enqueue(b.id);
    await until(b.id);
    expect(proposePrompts.get(b.slug)).toContain("No existing capability looked related to this request by name. You may still search `openspec/specs/` yourself.");
  }, 150_000);
});
