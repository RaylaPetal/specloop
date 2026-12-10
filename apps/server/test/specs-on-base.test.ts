import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-base-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { DEMO_PIPELINE, seedDemo } = await import("../src/demo.js");
const { ensureOpenSpec } = await import("../src/openspec.js");
const { api } = await import("../src/api.js");
const { adapters } = await import("../src/agents/index.js");
const { git, gitRun } = await import("../src/shell.js");
const { baseSpecCommits, behindBase } = await import("../src/sync.js");
import type { AgentRunRequest } from "../src/agents/types.js";
import type { ChangeType, PipelineConfig } from "@specloop/shared";

const root = process.env.SPECLOOP_DATA!;
const ID = ["-c", "user.name=t", "-c", "user.email=t@localhost"];
const FOLDER = "openspec/changes/add-slugify";
const runFake = adapters.fake.run;
afterEach(() => void (adapters.fake.run = runFake));
const gates = (proposalGate: boolean, approvalGate = false): PipelineConfig => ({ ...DEMO_PIPELINE, loop: { ...DEMO_PIPELINE.loop, proposalGate, approvalGate } });
/** Runs `before` with each agent request, then the scripted agent. */
const onStep = (before: (r: AgentRunRequest) => void | Promise<void>) =>
  (adapters.fake.run = async (r) => {
    await before(r);
    return runFake.call(adapters.fake, r);
  });

async function setup(openspec = true) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const project = await seedDemo(store, mkdtempSync(join(root, "repo-")));
  const repo = project.repoPath;
  const at = (...args: string[]) => git(repo, [...ID, ...args]);
  const put = (rel: string, text: string) => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  };
  const commitAll = async (msg: string) => (await at("add", "-A"), await at("commit", "-q", "-m", msg));
  if (openspec) {
    await ensureOpenSpec(repo);
    await commitAll("openspec init");
  }
  const app = api(store, engine);
  const call = (method: string, path: string, body?: unknown) =>
    app.request(`/api${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const start = (pipeline: PipelineConfig, o: { title?: string; type?: ChangeType; parentId?: string; depth?: "quick" | "full" } = {}) => {
    const row = newChangeRow(store.getProject(project.id)!, o.title ?? "Add slugify", "Add slugify", pipeline, false, o.type ?? "feature", undefined, o.depth ?? "full", true);
    store.insertChange({ ...row, parentId: o.parentId ?? "" });
    engine.enqueue(row.id);
    return row.id;
  };
  const until = async (id: string, ms = 80_000) => {
    const t = Date.now();
    for (;;) {
      const c = store.getChange(id)!;
      if (["done", "failed", "needs_attention", "awaiting_approval", "cancelled"].includes(c.status)) return c;
      if (Date.now() - t > ms) throw new Error(`timeout; status=${c.status}`);
      await new Promise((r) => setTimeout(r, 40));
    }
  };
  const log = (id: string) => store.listEvents(id).map((e) => `${e.kind}: ${e.title}\n${e.body}`).join("\n");
  return { store, engine, project, repo, at, put, commitAll, app, call, start, until, log };
}

describe("planning on the base branch", () => {
  it("commits each document to main, makes the branch at the tests, and the code stays on it", async () => {
    const t = await setup();
    t.put("README.md", "my unsaved work\n");
    const before = await t.at("rev-parse", "main");
    const id = t.start(gates(true));
    const planned = await t.until(id);
    expect(planned).toMatchObject({ status: "awaiting_approval", branch: "", baseCommit: "", specsOnBase: true });
    expect(await t.at("diff", "--name-only", before, "main")).toBe(`${FOLDER}/.openspec.yaml\n${FOLDER}/proposal.md`);
    expect(await t.at("rev-list", "--count", `${before}..main`)).toBe("1");
    expect(await t.at("branch", "--list", "specloop/*")).toBe("");
    expect(await t.at("status", "--porcelain")).toBe(" M README.md");
    expect(await (await t.call("GET", `/changes/${id}/diff`)).text()).toBe("");
    expect(Object.keys((await (await t.call("GET", `/changes/${id}/docs`)).json()) as object)).toContain("proposal.md");

    // An edit made in the maintainer's checkout reaches the next step.
    t.put(`${FOLDER}/proposal.md`, "## Why\nEdited by me.\n\n## What Changes\n- x\n");
    const seen: Record<string, string> = {};
    let baseAtTests = "";
    onStep(async (r) => {
      seen[r.phase] ??= r.prompt + readFileSync(join(r.cwd, r.meta.changeDir, "proposal.md"), "utf8");
      if (r.phase === "tests") baseAtTests = await t.at("rev-parse", "main");
    });
    await t.engine.approve(id);
    const done = await t.until(id);
    expect(done.error).toBe("");
    expect(done.status).toBe("done");
    expect(seen.design).toContain("Edited by me.");
    expect(await t.at("log", "--format=%s", `${before}..main`)).toBe(
      ["tasks", "design", "spec edited by the maintainer", "propose"].map((m) => `specloop(add-slugify): ${m}`).join("\n"),
    );
    expect(done.baseCommit).toBe(baseAtTests);
    expect(await t.at("show", `${done.baseCommit}:${FOLDER}/tasks.md`)).toContain("- [ ] 1.1");
    const files = (await (await t.call("GET", `/changes/${id}/files`)).json()) as { path: string }[];
    expect(files.map((f) => f.path).sort()).toEqual(["src/slugify.js", "test/slugify.test.js"]);
    expect((await gitRun(t.repo, ["cat-file", "-e", "main:src/slugify.js"])).code).not.toBe(0);

    // Merging the branch moves the documents to the archive and leaves no conflict.
    await t.at("checkout", "-q", "--", "README.md");
    await t.at("merge", "-q", "--no-edit", done.branch);
    expect(await t.at("ls-tree", "-d", "--name-only", "main", "openspec/changes/")).toBe("openspec/changes/archive");
  }, 120_000);

  it("keeps edits made while a step runs, warns, and uses them next", async () => {
    const t = await setup();
    let design = "";
    onStep((r) => {
      if (r.phase === "design") t.put(`${FOLDER}/proposal.md`, "## Why\nMine.\n\n## What Changes\n- x\n");
      if (r.phase === "design") t.put(`${FOLDER}/design.md`, "my design\n");
      if (r.phase === "tasks") design = readFileSync(join(r.cwd, r.meta.changeDir, "design.md"), "utf8");
    });
    const id = t.start(gates(false, true));
    expect((await t.until(id)).status).toBe("awaiting_approval");
    expect(t.log(id)).toMatch(/warning: You edited the spec while the step ran[\s\S]*design\.md/);
    expect(design).toBe("my design\n");
    expect(await t.at("show", `main:${FOLDER}/proposal.md`)).toContain("Mine.");
  }, 60_000);

  it("saving one document keeps another that was edited on main", async () => {
    const t = await setup();
    const id = t.start(gates(false, true));
    const c = await t.until(id);
    t.put(`${FOLDER}/design.md`, "edited on main\n");
    await t.commitAll("my design");
    await t.engine.saveDoc(id, "proposal.md", readFileSync(join(c.worktreePath, FOLDER, "proposal.md"), "utf8") + "\nMore.\n");
    expect(await t.at("show", `main:${FOLDER}/design.md`)).toBe("edited on main");
    expect(await t.at("show", `main:${FOLDER}/proposal.md`)).toContain("More.");
    expect(await t.at("status", "--porcelain")).toBe("");
  }, 60_000);

  it("publishes later when main is in the middle of a merge", async () => {
    const t = await setup();
    await t.at("switch", "-q", "-c", "other");
    t.put("README.md", "other\n");
    await t.commitAll("other");
    await t.at("switch", "-q", "main");
    t.put("README.md", "main\n");
    await t.commitAll("main");
    expect((await gitRun(t.repo, [...ID, "merge", "other"])).code).toBe(1);
    const head = await t.at("rev-parse", "main");
    onStep(async (r) => {
      if (r.phase === "implement" && r.meta.iteration === 1) await t.at("merge", "--abort");
    });
    const id = t.start(gates(false));
    const done = await t.until(id);
    expect(done.error).toBe("");
    expect(done.status).toBe("done");
    expect(done.baseCommit).toBe(head);
    expect(t.log(id).match(/main is busy/g)).toHaveLength(1);
    expect(await t.at("log", "--format=%s", `${head}..main`)).toBe("specloop(add-slugify): tasks");
    expect(await t.at("show", `${done.branch}~1:openspec/changes/add-slugify/proposal.md`)).toContain("slugify");
  }, 120_000);

  it("starts a follow-up's branch from its parent's, with its own documents", async () => {
    const t = await setup();
    const parent = await t.until(t.start(gates(false)));
    expect(parent.status).toBe("done");
    const prompts: string[] = [];
    onStep((r) => void (r.phase === "propose" && prompts.push(r.prompt)));
    const id = t.start(gates(true), { title: "Follow up", parentId: parent.id, type: "refactor" });
    expect(await t.until(id)).toMatchObject({ status: "awaiting_approval", branch: "" });
    expect(prompts[0]).toContain("Its commits are already on this branch");
    expect(await t.at("ls-tree", "-d", "--name-only", "main", "openspec/changes/")).toContain("openspec/changes/follow-up");
    t.put("openspec/changes/follow-up/proposal.md", "## Why\nEdited follow-up.\n\n## What Changes\n- x\n");
    await t.engine.approve(id);
    const c = await t.until(id);
    expect(c.error).toBe("");
    expect(c.baseCommit).toBe(await t.at("rev-parse", parent.branch));
    expect(await t.at("show", `${c.branch}:src/slugify.js`)).toContain("slugify");
    expect(await t.at("grep", "-l", "Edited follow-up", c.branch, "--", "openspec")).toContain("follow-up/proposal.md");
  }, 120_000);

  it("merges without conflicts after a rerun from the proposal", async () => {
    const t = await setup();
    const id = t.start(gates(false));
    const first = await t.until(id);
    adapters.fake.run = async (r) => {
      const out = await runFake.call(adapters.fake, r);
      if (r.phase === "design") writeFileSync(join(r.cwd, r.meta.changeDir, "design.md"), "## Context\nSecond design.\n");
      return out;
    };
    t.engine.retryFrom(id, "propose");
    const again = await t.until(id);
    expect(again.error).toBe("");
    expect(again.status).toBe("done");
    expect(again.branch).toBe(first.branch);
    expect(await t.at("show", `main:${FOLDER}/design.md`)).toContain("Second design");
    expect((await gitRun(t.repo, ["merge-tree", "--write-tree", "main", again.branch])).code).toBe(0);
    const files = (await (await t.call("GET", `/changes/${id}/files`)).json()) as { path: string }[];
    expect(files.map((f) => f.path).sort()).toEqual(["src/slugify.js", "test/slugify.test.js"]);
  }, 150_000);
});

describe("when the documents stay on the branch", () => {
  it("does so with the setting off", async () => {
    const t = await setup();
    expect(await (await t.call("PATCH", `/projects/${t.project.id}`, { specsOnBase: false })).json()).toMatchObject({ specsOnBase: false });
    const head = await t.at("rev-parse", "main");
    const c = await t.until(t.start(gates(true)));
    expect(c.branch).not.toBe("");
    expect(await t.at("rev-parse", "main")).toBe(head);
    // Leaving it out of a later save keeps it.
    expect(await (await t.call("PATCH", `/projects/${t.project.id}`, { notes: "n" })).json()).toMatchObject({ specsOnBase: false });
  }, 60_000);

  it("says why when the base has no OpenSpec yet", async () => {
    const t = await setup(false);
    const id = t.start(gates(true));
    const c = await t.until(id);
    expect(c).toMatchObject({ specsOnBase: false });
    expect(c.branch).not.toBe("");
    expect(t.log(id)).toMatch(/stays on its own branch[\s\S]*Merge the project setup/);
  }, 60_000);

  it("keeps ignored specs in the checkout, and doesn't publish a spike", async () => {
    const t = await setup(false);
    t.put(".gitignore", "node_modules\njunit.xml\nopenspec/\n");
    await t.commitAll("ignore");
    const head = await t.at("rev-parse", "main");
    const c = await t.until(t.start(gates(true)));
    expect(c).toMatchObject({ specsOnBase: false, specsLocal: true });
    expect(existsSync(join(t.repo, FOLDER, "proposal.md"))).toBe(true);
    expect(await t.at("rev-parse", "main")).toBe(head);

    const s = await setup();
    const at = await s.at("rev-parse", "main");
    const id = s.start(gates(true), { type: "spike" });
    expect(await s.until(id)).toMatchObject({ status: "done", specsOnBase: false });
    expect(await s.at("rev-parse", "main")).toBe(at);
    s.engine.continueAsFeature(id);
    const on = await s.until(id);
    expect(on).toMatchObject({ status: "awaiting_approval", specsOnBase: true });
    expect(await s.at("ls-tree", "-r", "--name-only", "main", `${FOLDER}/`)).toMatch(/exploration\.md[\s\S]*proposal\.md/);
  }, 90_000);

  it("is the old way for changes from before, while projects get the setting", () => {
    const file = join(mkdtempSync(join(root, "db-")), "old.db");
    const db = openDb(file);
    const store = new Store(db);
    const p = store.createProject({ name: "p", repoPath: "/x", baseBranch: "main", testCommand: "", setupCommand: "", junitPath: "", extraRepos: [], notes: "", pipeline: DEMO_PIPELINE });
    const row = newChangeRow(p, "Old", "r", DEMO_PIPELINE);
    store.insertChange(row);
    const raw = new Database(file);
    raw.exec("ALTER TABLE projects DROP COLUMN specs_on_base; ALTER TABLE changes DROP COLUMN specs_on_base;");
    raw.close();
    const upgraded = new Store(openDb(file));
    expect(upgraded.getProject(p.id)!.specsOnBase).toBe(true);
    expect(upgraded.getChange(row.id)!.specsOnBase).toBe(false);
  });
});

describe("effects on the rest", () => {
  it("numbers a name that is taken", async () => {
    const t = await setup();
    const make = async (title: string) => ((await (await t.call("POST", "/changes", { projectId: t.project.id, title, request: "r", pipeline: gates(true) })).json()) as { id: string; slug: string });
    t.put("openspec/changes/on-base/proposal.md", "x\n");
    await t.commitAll("on base");
    await t.at("switch", "-q", "-c", "other");
    await t.at("rm", "-rq", "openspec/changes/on-base");
    t.put("openspec/changes/in-checkout/proposal.md", "x\n");
    expect((await make("On base")).slug).toBe("on-base-2");
    expect((await make("In checkout")).slug).toBe("in-checkout-2");
    const a = await make("Same");
    expect([a.slug, (await make("Same")).slug]).toEqual(["same", "same-2"]);
    await t.until(a.id);
    t.store.updateChange(a.id, { status: "done", shippedAt: 1 });
    await t.engine.settled(a.id);
    rmSync(join(t.repo, "openspec/changes/same"), { recursive: true, force: true });
    await t.at("switch", "-q", "-f", "main");
    await t.at("rm", "-rq", "openspec/changes/same");
    await t.at("commit", "-q", "-m", "gone");
    expect((await make("Same")).slug).toBe("same");
  }, 90_000);

  it("doesn't call a change behind because of spec commits", async () => {
    const t = await setup();
    const c = await t.until(t.start(gates(false)));
    expect((await behindBase(c, t.project))!.count).toBe(0);
    t.put("openspec/changes/another/proposal.md", "x\n");
    await t.commitAll("spec");
    expect((await behindBase(c, t.project))!.count).toBe(0);
    t.put("code.js", "x\n");
    await t.commitAll("code");
    expect((await behindBase(c, t.project))!.count).toBe(1);
  }, 90_000);

  it("removes the open spec a squash merge leaves behind", async () => {
    const t = await setup();
    const c = await t.until(t.start(gates(false)));
    expect(c.specArchive).toMatch(/add-slugify$/);
    // The remote's main never had the spec commits: squash there, then bring it into the local main.
    await t.at("switch", "-q", "-c", "remote-main", `${c.baseCommit}~3`);
    await t.at("merge", "--squash", "-q", c.branch);
    await t.at("commit", "-q", "-m", "squashed");
    await t.at("switch", "-q", "main");
    await t.engine.ship(c.id, "merged");
    expect(existsSync(join(t.repo, FOLDER))).toBe(true);
    await t.at("merge", "-q", "--no-edit", "remote-main");
    expect(existsSync(join(t.repo, FOLDER))).toBe(true);
    await t.engine.tidyBase(c.id);
    expect(await t.at("ls-tree", "-d", "--name-only", "main", "openspec/changes/")).toBe("openspec/changes/archive");
    expect(existsSync(join(t.repo, FOLDER))).toBe(false);
    expect(existsSync(join(t.repo, "openspec/changes/archive", c.specArchive, "proposal.md"))).toBe(true);
    expect(await t.at("status", "--porcelain")).toBe("");
  }, 90_000);

  it("removes the spec with the change only when asked", async () => {
    const t = await setup();
    const has = async (slug: string) => (await gitRun(t.repo, ["cat-file", "-e", `main:openspec/changes/${slug}`])).code === 0;
    const ids = ["One", "Two", "Three", "Four"].map((title) => t.start(gates(true), { title }));
    for (const id of ids) await t.until(id);
    const listed = async () => ((await (await t.call("GET", "/repo-changes")).json()) as { changes: { slug: string }[] }).changes.map((c) => c.slug);
    expect(await listed()).toEqual([]);
    await t.call("DELETE", `/changes/${ids[0]}`);
    await t.call("DELETE", `/changes/${ids[1]}?removeSpec=1`);
    await t.call("POST", `/changes/${ids[2]}/cancel`, {});
    await t.call("POST", `/changes/${ids[3]}/cancel`, { removeSpec: true });
    expect(await Promise.all(["one", "two", "three", "four"].map(has))).toEqual([true, false, true, false]);
    expect(await t.at("show", "--name-status", "--format=%s", "main")).toBe("specloop(four): remove the spec\n\nD\topenspec/changes/four/.openspec.yaml\nD\topenspec/changes/four/proposal.md");
    expect(await listed()).toEqual(["one"]);
  }, 90_000);

  it("removes the spec of a running change once it has stopped", async () => {
    const t = await setup();
    let there!: () => void;
    const reached = new Promise<void>((r) => (there = r));
    onStep((r) => (r.phase === "design" ? (there(), new Promise((_, no) => r.signal.addEventListener("abort", () => no(new Error("aborted"))))) : undefined));
    const id = t.start(gates(false));
    await reached;
    await t.call("POST", `/changes/${id}/cancel`, { removeSpec: true });
    expect((await t.until(id)).status).toBe("cancelled");
    await t.engine.settled(id);
    await new Promise((r) => setTimeout(r, 500));
    expect(existsSync(join(t.repo, FOLDER))).toBe(false);
  }, 60_000);

  it("counts the base branch's unpushed spec commits", async () => {
    const t = await setup();
    expect(await baseSpecCommits(t.project)).toBe(0);
    const remote = mkdtempSync(join(root, "remote-"));
    await git(remote, ["init", "-q", "--bare"]);
    await t.at("remote", "add", "origin", remote);
    await t.at("push", "-q", "-u", "origin", "main");
    const id = t.start(gates(false, true));
    await t.until(id);
    t.put("code.js", "x\n");
    await t.commitAll("code");
    expect(((await (await t.call("GET", `/changes/${id}`)).json()) as { baseSpecCommits: number }).baseSpecCommits).toBe(3);
  }, 60_000);
});
