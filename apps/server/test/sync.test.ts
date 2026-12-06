import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-sync-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { git } = await import("../src/shell.js");
const { api } = await import("../src/api.js");
const { gateOf } = await import("@specloop/shared");
import type { StreamMessage } from "@specloop/shared";
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
const ID = ["-c", "user.name=t", "-c", "user.email=t@localhost"];

type S = InstanceType<typeof Store>;

async function until(store: S, id: string, statuses: string[]) {
  const start = Date.now();
  while (!statuses.includes(store.getChange(id)!.status)) {
    if (Date.now() - start > 60_000) throw new Error(`timeout waiting for ${statuses}; at ${store.getChange(id)!.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return store.getChange(id)!;
}

/** Every waiting change the store emits must carry an open checkpoint; returns the ones that didn't. */
function watchCheckpoints(store: S) {
  const problems: string[] = [];
  store.bus.on("message", (m: StreamMessage) => {
    if (m.type === "change" && ["awaiting_approval", "needs_attention"].includes(m.change.status) && !m.change.checkpoint)
      problems.push(`${m.change.status} without a checkpoint`);
  });
  return problems;
}

async function finished(name: string) {
  const store = new Store(openDb(":memory:"));
  const problems = watchCheckpoints(store);
  const engine = new Engine(store);
  const app = api(store, engine);
  const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, name));
  const row = newChangeRow(project, "Add slugify utility", "Add slugify", DEMO_PIPELINE);
  store.insertChange(row);
  engine.enqueue(row.id);
  const change = await until(store, row.id, ["done", "failed", "needs_attention"]);
  expect(change.status).toBe("done");
  const onMain = async (file: string, content: string, msg = `main: ${file}`) => {
    mkdirSync(dirname(join(project.repoPath, file)), { recursive: true });
    writeFileSync(join(project.repoPath, file), content);
    await git(project.repoPath, ["add", "-A"]);
    await git(project.repoPath, [...ID, "commit", "-q", "-m", msg]);
  };
  const detail = async () => (await (await app.request(`/api/changes/${row.id}`)).json()) as { behind: { count: number; conflicts: string[] } | null };
  const reviews = () => store.listRuns(row.id).filter((r) => r.phase === "review").length;
  return { store, engine, app, project, change, onMain, detail, reviews, problems };
}

describe("behind the base branch", () => {
  it("counts new base commits and names the files a merge would conflict in", async () => {
    const { onMain, detail } = await finished("behind");
    expect((await detail()).behind).toEqual({ count: 0, conflicts: [] });
    await onMain("CHANGELOG.md", "news\n");
    await onMain("NOTES.md", "more\n");
    expect((await detail()).behind).toEqual({ count: 2, conflicts: [] });
    await onMain("src/slugify.js", "export const slugify = () => 'main';\n");
    expect((await detail()).behind).toEqual({ count: 3, conflicts: ["src/slugify.js"] });
  }, 90_000);
});

describe("sync with base", () => {
  it("merges a clean base and only verifies again (no new review)", async () => {
    const { store, app, project, change, onMain, detail, reviews } = await finished("clean");
    await onMain("CHANGELOG.md", "news\n");
    const before = reviews();
    const res = await app.request(`/api/changes/${change.id}/sync`, { method: "POST", body: JSON.stringify({ mode: "merge" }), headers: { "content-type": "application/json" } });
    expect(res.status).toBe(200);
    const done = await until(store, change.id, ["done", "failed", "needs_attention"]);
    expect(done.status).toBe("done");
    expect(reviews()).toBe(before);
    expect(await git(project.repoPath, ["log", "-1", "--format=%s", change.branch])).toContain("sync with main");
    expect((await detail()).behind).toEqual({ count: 0, conflicts: [] });
    expect(store.getChangeRow(change.id)!.state.verifyOnly).toBe(false);
    // The diff still shows only the change's own work, not what came from main.
    const diff = await (await app.request(`/api/changes/${change.id}/diff`)).text();
    expect(diff).toContain("src/slugify.js");
    expect(diff).not.toContain("CHANGELOG.md");
    // The archived spec stays archived, and nothing is left uncommitted (Apply needs a clean worktree).
    expect(await git(done.worktreePath, ["status", "--porcelain"])).toBe("");
    expect(store.getChange(change.id)!.specArchive).not.toBe("");
  }, 120_000);

  it("refuses a conflicting merge in merge mode and touches nothing", async () => {
    const { app, project, change, onMain } = await finished("refuse");
    await onMain("src/slugify.js", "export const slugify = () => 'main';\n");
    const head = await git(project.repoPath, ["rev-parse", change.branch]);
    const res = await app.request(`/api/changes/${change.id}/sync`, { method: "POST", body: JSON.stringify({ mode: "merge" }), headers: { "content-type": "application/json" } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("src/slugify.js");
    expect(await git(project.repoPath, ["rev-parse", change.branch])).toBe(head);
    expect(await git(change.worktreePath, ["status", "--porcelain", "--untracked-files=no"])).toBe("");
  }, 90_000);

  it("stops at the sync checkpoint for a manual resolution, then verifies once the merge is committed", async () => {
    const { store, engine, app, change, onMain, problems } = await finished("manual");
    await onMain("src/slugify.js", "export const slugify = () => 'main';\n");
    await engine.syncWithBase(change.id, "manual");
    const waiting = store.getChange(change.id)!;
    expect(waiting.status).toBe("awaiting_approval");
    expect(waiting.syncConflicts).toEqual(["src/slugify.js"]);
    expect(gateOf(waiting)).toBe("sync");
    expect(waiting.checkpoint).toMatchObject({ kind: "sync", answeredAt: null });
    expect(readFileSync(join(change.worktreePath, "src/slugify.js"), "utf8")).toContain("<<<<<<<");

    // Continue before committing: refused with the reason.
    let res = await app.request(`/api/changes/${change.id}/approve`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/isn't committed/);
    expect(store.getChange(change.id)!.checkpoint).toMatchObject({ id: waiting.checkpoint!.id, answeredAt: null });

    // Keep the change's version (the tests are for it), commit the merge, continue.
    await git(change.worktreePath, ["checkout", "--ours", "src/slugify.js"]);
    await git(change.worktreePath, ["add", "src/slugify.js"]);
    await git(change.worktreePath, [...ID, "commit", "--no-edit", "-q"]);
    res = await app.request(`/api/changes/${change.id}/approve`, { method: "POST" });
    expect(res.status).toBe(200);
    const done = await until(store, change.id, ["done", "failed", "needs_attention"]);
    expect(done.status).toBe("done");
    expect(done.syncConflicts).toEqual([]);
    expect(store.listCheckpoints(change.id).map((k) => [k.kind, k.answer])).toEqual([["sync", "resolved"]]);
    expect(done.checkpoint).toBeNull();
    expect(problems).toEqual([]);
  }, 120_000);

  it("won't hand conflicts in locked acceptance tests to the agent", async () => {
    const { store, engine, change, onMain } = await finished("locked");
    const locked = store.getChangeRow(change.id)!.state.testFiles[0];
    expect(locked).toBeTruthy();
    await onMain(locked, "// replaced on main\n");
    await expect(engine.syncWithBase(change.id, "agent")).rejects.toThrow(/locked acceptance tests/);
    expect(store.getChange(change.id)!.status).toBe("done");
  }, 90_000);

  it("hands other conflicts to the implement agent, then verifies", async () => {
    const { store, engine, change, onMain, reviews } = await finished("agent");
    await onMain("src/slugify.js", "export const slugify = () => 'main';\n");
    const before = reviews();
    await engine.syncWithBase(change.id, "agent");
    expect(store.getChangeRow(change.id)!.state.feedback).toContain("src/slugify.js");
    const end = await until(store, change.id, ["done", "failed", "needs_attention"]);
    // The scripted agent rewrites slugify.js without markers and commits, which concludes the merge.
    expect(end.status).toBe("done");
    expect(reviews()).toBe(before);
  }, 120_000);
});
