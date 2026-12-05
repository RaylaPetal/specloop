import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-cleanup-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
// These tests run straight through; the proposal checkpoint has its own test.
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
const { git } = await import("../src/shell.js");
const { api, removeOrphanChanges } = await import("../src/api.js");

async function runToDone(store: InstanceType<typeof Store>, engine: InstanceType<typeof Engine>, projectId: string) {
  const row = newChangeRow(store.getProject(projectId)!, "Add slugify utility", "Add slugify", DEMO_PIPELINE);
  store.insertChange(row);
  engine.enqueue(row.id);
  const start = Date.now();
  while (!["done", "failed", "needs_attention"].includes(store.getChange(row.id)!.status)) {
    if (Date.now() - start > 60_000) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 50));
  }
  return store.getChange(row.id)!;
}

describe("removing projects", () => {
  it("removes the project's changes and worktrees but keeps their branches", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "a"));
    const change = await runToDone(store, engine, project.id);
    expect(existsSync(change.worktreePath)).toBe(true);

    expect((await app.request(`/api/projects/${project.id}`, { method: "DELETE" })).status).toBe(200);
    expect(store.listChanges()).toHaveLength(0);
    expect(existsSync(change.worktreePath)).toBe(false);
    expect(await git(project.repoPath, ["rev-parse", "--verify", `refs/heads/${change.branch}`])).toBeTruthy();
    expect(await git(project.repoPath, ["worktree", "list"])).not.toContain(change.worktreePath);
  }, 90_000);

  it("cleans up changes orphaned by older versions, and their page says why instead of crashing", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "b"));
    const change = await runToDone(store, engine, project.id);
    store.deleteProject(project.id); // what the old DELETE did

    const res = await app.request(`/api/changes/${change.id}`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toMatch(/project was removed/);

    expect(await removeOrphanChanges(store, engine)).toBe(1);
    expect(store.listChanges()).toHaveLength(0);
    expect(existsSync(change.worktreePath)).toBe(false);
    expect(await git(project.repoPath, ["worktree", "list"])).not.toContain(change.worktreePath);
  }, 90_000);
});
