import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-merge-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { git } = await import("../src/shell.js");
const { api } = await import("../src/api.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };

const ID = ["-c", "user.name=t", "-c", "user.email=t@localhost"];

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

async function commitOnMain(repo: string, file: string, content: string) {
  writeFileSync(join(repo, file), content);
  await git(repo, ["add", "-A"]);
  await git(repo, [...ID, "commit", "-q", "-m", `main: ${file}`]);
}

describe("apply to the base branch, uncommitted", () => {
  it("stages the change's edits in the base checkout without committing or moving any branch", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "a"));
    const change = await runToDone(store, engine, project.id);
    await commitOnMain(project.repoPath, "CHANGELOG.md", "meanwhile on main\n");
    writeFileSync(join(project.repoPath, "NOTES.txt"), "my own untracked notes\n");
    const mainBefore = await git(project.repoPath, ["rev-parse", "main"]);
    const branchBefore = await git(project.repoPath, ["rev-parse", change.branch]);

    const res = await app.request(`/api/changes/${change.id}/apply`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: string[] };
    expect(body.files).toContain("src/slugify.js");

    expect(await git(project.repoPath, ["rev-parse", "main"])).toBe(mainBefore);
    expect(await git(project.repoPath, ["rev-parse", change.branch])).toBe(branchBefore);
    expect(readFileSync(join(project.repoPath, "src/slugify.js"), "utf8")).toContain("slugify");
    const status = await git(project.repoPath, ["status", "--porcelain"]);
    expect(status).toContain("A  src/slugify.js");
    expect(status).toContain("?? NOTES.txt");
    expect(store.getChange(change.id)!.appliedCommit).toBe(branchBefore);
    expect(store.getChange(change.id)!.appliedBase).toBe(mainBefore);
    expect(store.getChange(change.id)!.delivery).toBe("applied");
  }, 90_000);

  it("touches nothing when the change conflicts with the base branch", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "b"));
    const change = await runToDone(store, engine, project.id);
    await commitOnMain(project.repoPath, "src/slugify.js", "export const slugify = () => 'mine';\n");
    const mainBefore = await git(project.repoPath, ["rev-parse", "main"]);

    const res = await app.request(`/api/changes/${change.id}/apply`, { method: "POST" });
    expect(res.status).toBe(409);
    const { error } = (await res.json()) as { error: string };
    expect(error).toMatch(/conflicts with main/);
    expect(error).toContain("src/slugify.js");
    expect(await git(project.repoPath, ["rev-parse", "main"])).toBe(mainBefore);
    expect(await git(project.repoPath, ["status", "--porcelain"])).toBe("");
    expect(store.getChange(change.id)!.appliedCommit).toBe("");
  }, 90_000);

  it("keeps files made by setup and test commands out of the change, so a checkout that has them still applies", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "lockfile"));
    // Like `dotnet restore` with NuGet lock files on: setup writes a lock file the repository doesn't track.
    store.updateProject(project.id, { setupCommand: `node -e "require('fs').writeFileSync('packages.lock.json', '{\\"from\\":\\"worktree\\"}')"` });
    const change = await runToDone(store, engine, project.id);
    expect(change.status).toBe("done");

    const tracked = await git(project.repoPath, ["ls-tree", "-r", "--name-only", change.branch]);
    expect(tracked.split("\n")).not.toContain("packages.lock.json");
    expect(tracked.split("\n")).toContain("src/slugify.js");
    expect(store.getChangeRow(change.id)!.state.generated).toContain("packages.lock.json");

    // The maintainer's own restore made one too, with other content.
    writeFileSync(join(project.repoPath, "packages.lock.json"), '{"from":"checkout"}');
    const res = await app.request(`/api/changes/${change.id}/apply`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(readFileSync(join(project.repoPath, "packages.lock.json"), "utf8")).toBe('{"from":"checkout"}');
  }, 90_000);

  it("replaces an identical untracked copy of a file the change adds, and refuses a different one", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "untracked"));
    const change = await runToDone(store, engine, project.id);
    const added = await git(project.repoPath, ["show", `${change.branch}:src/slugify.js`]);
    const target = join(project.repoPath, "src/slugify.js");

    writeFileSync(target, "// my own draft\n");
    const refused = await app.request(`/api/changes/${change.id}/apply`, { method: "POST" });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain("src/slugify.js");
    expect(readFileSync(target, "utf8")).toBe("// my own draft\n");
    expect(await git(project.repoPath, ["diff", "--cached", "--name-only"])).toBe("");

    writeFileSync(target, `${added}\n`);
    const res = await app.request(`/api/changes/${change.id}/apply`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await git(project.repoPath, ["status", "--porcelain"])).toContain("A  src/slugify.js");
  }, 90_000);
});
