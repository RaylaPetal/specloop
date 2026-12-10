import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-repo-changes-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine } = await import("../src/engine.js");
const { DEMO_PIPELINE, seedDemo } = await import("../src/demo.js");
const { ensureOpenSpec } = await import("../src/openspec.js");
const { api } = await import("../src/api.js");
const { adapters } = await import("../src/agents/index.js");
const { git, gitRun } = await import("../src/shell.js");
import type { AgentRunRequest } from "../src/agents/types.js";
import type { Change, PipelineConfig, RepoChange, RepoChanges } from "@specloop/shared";

const root = process.env.SPECLOOP_DATA!;
const ID = ["-c", "user.name=t", "-c", "user.email=t@localhost"];
const runFake = adapters.fake.run;
afterEach(() => void (adapters.fake.run = runFake));
const gates = (proposalGate: boolean): PipelineConfig => ({ ...DEMO_PIPELINE, loop: { ...DEMO_PIPELINE.loop, proposalGate } });

const PROPOSAL = "## Why\nTitles need slugs.\n\n## What Changes\n- Add slugify.\n\n## Capabilities\n### New Capabilities\n- `slugify`: slugs\n\n## Impact\n- none\n";
const SPEC = "## ADDED Requirements\n\n### Requirement: Slugs\nThe system SHALL make slugs.\n\n#### Scenario: Words\n- **WHEN** slugify is called\n- **THEN** it returns a slug\n";
const tasks = (done: number, total: number) => `## 1. All\n\n${Array.from({ length: total }, (_, i) => `- [${i < done ? "x" : " "}] 1.${i + 1} Task ${i + 1}`).join("\n")}\n`;

async function setup() {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const project = await seedDemo(store, mkdtempSync(join(root, "repo-")));
  store.updateProject(project.id, { pipeline: gates(false) });
  const repo = project.repoPath;
  const at = (...args: string[]) => git(repo, [...ID, ...args]);
  const put = (slug: string, files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) {
      const p = join(repo, "openspec/changes", slug, f);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
  };
  const commitAll = async (msg: string) => (await at("add", "-A"), await at("commit", "-q", "-m", msg));
  await ensureOpenSpec(repo);
  await commitAll("openspec init");
  const app = api(store, engine);
  const call = (method: string, path: string, body?: unknown) =>
    app.request(`/api${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const list = async (q = "") => (await (await call("GET", `/repo-changes${q}`)).json()) as RepoChanges;
  const adopt = (slug: string, body: object = {}) => call("POST", `/projects/${project.id}/repo-changes/${slug}/adopt`, body);
  const until = async (id: string) => {
    const t = Date.now();
    for (;;) {
      const c = store.getChange(id)!;
      if (["done", "failed", "needs_attention", "awaiting_approval"].includes(c.status)) return c;
      if (Date.now() - t > 80_000) throw new Error(`timeout; status=${c.status}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  };
  /** Takes it over and runs it to its next stop; returns the prompts of each step. */
  const take = async (slug: string, body: object = {}) => {
    const requests: AgentRunRequest[] = [];
    adapters.fake.run = (r) => (requests.push(r), runFake.call(adapters.fake, r));
    const res = await adopt(slug, body);
    expect(res.status).toBe(200);
    const change = await until(((await res.json()) as Change).id);
    return { change, requests, steps: [...new Set(requests.map((r) => r.phase))], log: store.listEvents(change.id).map((e) => `${e.kind}: ${e.title}\n${e.body}`).join("\n") };
  };
  return { store, engine, project, repo, at, put, commitAll, call, list, adopt, take };
}

describe("open changes in the repository", () => {
  it("lists committed and uncommitted ones with their progress, and not archived ones", async () => {
    const t = await setup();
    t.put("add-export", { "proposal.md": PROPOSAL, "specs/a/spec.md": SPEC, "specs/b/c/spec.md": SPEC, "tasks.md": tasks(18, 25) });
    t.put("archive/2026-01-01-old", { "proposal.md": PROPOSAL });
    await t.commitAll("specs");
    t.put("just-an-idea", { "proposal.md": PROPOSAL });
    mkdirSync(join(t.repo, "openspec/changes/empty"));
    const { changes, errors } = await t.list();
    expect(errors).toEqual([]);
    expect(changes.map((c) => c.slug).sort()).toEqual(["add-export", "just-an-idea"]);
    const by = (slug: string) => changes.find((c) => c.slug === slug)!;
    expect(by("add-export")).toMatchObject({ projectId: t.project.id, docs: { exploration: false, proposal: true, specs: 2, design: false, tasks: true }, tasksDone: 18, tasksTotal: 25, committed: "yes" });
    expect(by("just-an-idea")).toMatchObject({ docs: { proposal: true, specs: 0, tasks: false }, tasksTotal: 0, committed: "no" });
    expect(Date.now() - by("just-an-idea").editedAt).toBeLessThan(60_000);
    t.put("add-export", { "tasks.md": tasks(19, 25) });
    expect((await t.list()).changes.find((c) => c.slug === "add-export")).toMatchObject({ tasksDone: 19, committed: "no" });
  });

  it("includes the base branch's when another branch is checked out, and reads them", async () => {
    const t = await setup();
    await t.at("switch", "-q", "-c", "other");
    await t.at("switch", "-q", "main");
    t.put("on-main", { "proposal.md": PROPOSAL, "tasks.md": tasks(1, 2) });
    await t.commitAll("spec");
    await t.at("switch", "-q", "other");
    const [c] = (await t.list()).changes;
    expect(c).toMatchObject({ slug: "on-main", tasksDone: 1, tasksTotal: 2, committed: "yes" });
    expect(c.editedAt).toBeGreaterThan(Date.now() - 60_000);
    const one = (await (await t.call("GET", `/projects/${t.project.id}/repo-changes/on-main`)).json()) as { change: RepoChange; docs: Record<string, string> };
    expect(Object.keys(one.docs)).toEqual(["proposal.md", "tasks.md"]);
    expect(one.docs["proposal.md"]).toContain("Titles need slugs");
  });

  it("marks ignored ones, names a project it can't read and filters by project", async () => {
    const t = await setup();
    writeFileSync(join(t.repo, ".gitignore"), "openspec/\n");
    t.put("local", { "proposal.md": PROPOSAL });
    const gone = t.store.createProject({ name: "gone", repoPath: join(root, "gone"), baseBranch: "main", testCommand: "", setupCommand: "", junitPath: "", extraRepos: [], notes: "", pipeline: null });
    const all = await t.list();
    expect(all.changes).toMatchObject([{ slug: "local", committed: "ignored" }]);
    expect(all.errors).toEqual([{ projectId: gone.id, message: expect.stringContaining("not found") }]);
    expect((await t.list(`?projectId=${t.project.id}`)).errors).toEqual([]);
  });

  it("is a 404 for anything not in the list", async () => {
    const t = await setup();
    t.put("archive/2026-01-01-old", { "proposal.md": PROPOSAL });
    for (const slug of ["nope", "archive", encodeURIComponent("../changes/archive"), encodeURIComponent("..")]) {
      const res = await t.call("GET", `/projects/${t.project.id}/repo-changes/${slug}`);
      expect(res.status, slug).toBe(404);
    }
    expect((await t.adopt("nope")).status).toBe(404);
  });
});

describe("taking one over", () => {
  it("runs a complete one from the tests to done, without rewriting its documents", async () => {
    const t = await setup();
    const docs = { "proposal.md": PROPOSAL, "specs/slugify/spec.md": SPEC, "tasks.md": tasks(0, 2) };
    t.put("add-slugs", docs);
    const { change, steps, requests } = await t.take("add-slugs");
    expect(change.error).toBe("");
    expect(change).toMatchObject({ status: "done", slug: "add-slugs", title: "Add slugs", request: "Titles need slugs.\n\n- Add slugify." });
    expect(steps).toEqual(["tests", "implement", "review"]);
    expect(requests[0].prompt).toContain("Titles need slugs.");
    for (const [f, text] of Object.entries(docs)) expect(await t.at("show", `${change.baseCommit}:openspec/changes/add-slugs/${f}`)).toBe(text.trimEnd());
    expect(await t.at("log", "-1", "--format=%s", "main")).toBe("specloop(add-slugs): spec by the maintainer");
    expect(change.specArchive).toMatch(/add-slugs$/);
    expect((await t.list()).changes).toEqual([]);
    const again = await t.adopt("add-slugs");
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toContain('"Add slugs"');
    expect((await t.call("POST", `/changes/${change.id}/apply`)).status).toBe(200);
    expect(readFileSync(join(t.repo, "src/slugify.js"), "utf8")).toContain("slugify");
  }, 90_000);

  it("starts at the first missing document", async () => {
    const t = await setup();
    const cases: [string, Record<string, string>, object, string[]][] = [
      ["no-proposal", { "notes.md": "idea\n" }, {}, ["propose", "design", "tasks"]],
      ["proposal-only", { "proposal.md": PROPOSAL }, {}, ["design", "tasks"]],
      ["no-tasks", { "proposal.md": PROPOSAL, "specs/slugify/spec.md": SPEC }, {}, ["tasks"]],
      ["quick-partial", { "proposal.md": PROPOSAL }, { depth: "quick" }, ["propose"]],
      ["bad-full", { "proposal.md": PROPOSAL, "specs/slugify/spec.md": "nothing\n", "tasks.md": tasks(0, 1) }, {}, ["tasks"]],
      ["bad-quick", { "proposal.md": PROPOSAL, "specs/slugify/spec.md": "nothing\n", "tasks.md": tasks(0, 1) }, { depth: "quick" }, ["propose"]],
    ];
    t.store.updateProject(t.project.id, { pipeline: { ...gates(false), loop: { ...gates(false).loop, approvalGate: true } } });
    for (const [slug, docs, body, steps] of cases) {
      t.put(slug, docs);
      // The scripted tasks step doesn't write the delta spec of a feature: the test repairs it.
      const r = await (async () => {
        const taken = t.take(slug, body);
        if (slug === "bad-full") {
          const spy = adapters.fake.run;
          adapters.fake.run = async (q) => {
            writeFileSync(join(q.cwd, q.meta.changeDir, "specs/slugify/spec.md"), SPEC);
            return spy(q);
          };
        }
        return taken;
      })();
      const phases = r.steps.filter((p) => ["propose", "design", "tasks"].includes(p));
      expect(phases, slug).toEqual(steps);
      if (slug.startsWith("bad")) {
        expect(r.requests[0].prompt, slug).toContain("openspec validate");
        expect(r.log, slug).toContain("doesn't pass OpenSpec's validation");
      }
    }
  }, 150_000);

  it("stops for the proposal to be accepted before going on", async () => {
    const t = await setup();
    t.store.updateProject(t.project.id, { pipeline: gates(true) });
    t.put("proposal-only", { "proposal.md": PROPOSAL });
    const { change, requests } = await t.take("proposal-only");
    expect(change).toMatchObject({ status: "awaiting_approval", phase: "design" });
    expect(requests).toEqual([]);
    expect(change.checkpoint?.kind).toBe("proposal");
  }, 60_000);

  it("goes on with a partly implemented one, openly", async () => {
    const t = await setup();
    t.put("half-done", { "proposal.md": PROPOSAL, "specs/slugify/spec.md": SPEC, "tasks.md": tasks(1, 2) });
    const { change, requests, log } = await t.take("half-done");
    expect(change.status).toBe("done");
    expect(log).toMatch(/warning: Red-before-green check skipped\nThe change was taken over with ticked tasks/);
    expect(requests.find((r) => r.phase === "implement")!.prompt).toContain("the ticked tasks");
    expect(t.store.getChangeRow(change.id)!.state.startedOutside).toBe(true);
  }, 90_000);

  it("works from the folder when specs aren't kept on the base branch", async () => {
    const t = await setup();
    t.store.updateProject(t.project.id, { specsOnBase: false });
    const head = await t.at("rev-parse", "main");
    t.put("off", { "proposal.md": PROPOSAL, "specs/slugify/spec.md": SPEC, "tasks.md": tasks(0, 1) });
    const { change, steps } = await t.take("off");
    expect(change).toMatchObject({ status: "done", specsOnBase: false });
    expect(steps[0]).toBe("tests");
    expect(await t.at("rev-parse", "main")).toBe(head);
    expect(existsSync(join(t.repo, "openspec/changes/off/proposal.md"))).toBe(true);
  }, 90_000);

  it("refuses a spike, a busy base and a second press", async () => {
    const t = await setup();
    t.put("x", { "proposal.md": PROPOSAL });
    expect((await t.adopt("x", { type: "spike" })).status).toBe(400);
    const git_ = join(t.repo, ".git");
    writeFileSync(join(git_, "MERGE_HEAD"), await t.at("rev-parse", "main"));
    const busy = await t.adopt("x");
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { error: string }).error).toContain("in the middle of a merge");
    expect(t.store.listChanges()).toEqual([]);
    await gitRun(t.repo, ["merge", "--quit"]);
    const both = await Promise.all([t.adopt("x"), t.adopt("x")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(t.store.listChanges()).toHaveLength(1);
    await t.engine.cancel(t.store.listChanges()[0].id);
    await t.engine.settled(t.store.listChanges()[0].id);
  }, 60_000);
});
