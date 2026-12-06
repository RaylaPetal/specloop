import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-delivery-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { ensureOpenSpec } = await import("../src/openspec.js");
const { git } = await import("../src/shell.js");
const { api } = await import("../src/api.js");
const { DeliveryWatcher } = await import("../src/delivery.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
const ID = ["-c", "user.name=t", "-c", "user.email=t@localhost"];

type S = InstanceType<typeof Store>;
type E = InstanceType<typeof Engine>;

export async function runToDone(store: S, engine: E, projectId: string, title = "Add slugify utility") {
  const row = newChangeRow(store.getProject(projectId)!, title, "Add slugify", DEMO_PIPELINE);
  store.insertChange(row);
  engine.enqueue(row.id);
  const start = Date.now();
  while (!["done", "failed", "needs_attention"].includes(store.getChange(row.id)!.status)) {
    if (Date.now() - start > 60_000) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 50));
  }
  return store.getChange(row.id)!;
}

function setup(name: string) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  return { store, engine, app: api(store, engine), dir: join(process.env.SPECLOOP_DATA!, name) };
}

describe("shipping a finished change", () => {
  it("archives, keeps the documents and removes a clean worktree; files, diff and docs still read", async () => {
    const { store, engine, app, dir } = setup("clean");
    const project = await seedDemo(store, dir);
    const change = await runToDone(store, engine, project.id);
    expect(change.delivery).toBe("none");

    await engine.ship(change.id, "manual");
    const shipped = store.getChange(change.id)!;
    expect(shipped.delivery).toBe("shipped");
    expect(shipped.shippedAt).toBeGreaterThan(0);
    expect(shipped.specArchive).not.toBe("");
    expect(shipped.shipNote).toBe("");
    expect(existsSync(change.worktreePath)).toBe(false);
    expect(await git(project.repoPath, ["rev-parse", "--verify", change.branch])).toMatch(/^[0-9a-f]{40}$/);

    const files = (await (await app.request(`/api/changes/${change.id}/files`)).json()) as { path: string }[];
    expect(files.map((f) => f.path)).toContain("src/slugify.js");
    const diff = await (await app.request(`/api/changes/${change.id}/diff?file=src/slugify.js`)).text();
    expect(diff).toContain("slugify");
    const docs = (await (await app.request(`/api/changes/${change.id}/docs`)).json()) as Record<string, string>;
    expect(Object.keys(docs)).toContain("proposal.md");

    // Shipping again is harmless.
    await engine.ship(change.id, "manual");
    expect(store.getChange(change.id)!.shippedAt).toBe(shipped.shippedAt);
  }, 90_000);

  it("keeps a worktree with uncommitted edits and says which files", async () => {
    const { store, engine, dir } = setup("dirty");
    const project = await seedDemo(store, dir);
    const change = await runToDone(store, engine, project.id);
    writeFileSync(join(change.worktreePath, "scratch.txt"), "my notes\n");

    await engine.ship(change.id, "manual");
    const after = store.getChange(change.id)!;
    expect(after.delivery).toBe("shipped");
    expect(existsSync(change.worktreePath)).toBe(true);
    expect(after.shipNote).toContain("scratch.txt");
  }, 90_000);

  it("archives local specs in the maintainer's checkout", async () => {
    const { store, engine, dir } = setup("local");
    const project = await seedDemo(store, dir);
    const repo = project.repoPath;
    await ensureOpenSpec(repo);
    mkdirSync(join(repo, "openspec/specs/existing"), { recursive: true });
    writeFileSync(join(repo, "openspec/specs/existing/spec.md"), "# existing\n\n## Purpose\nAlready here.\n\n## Requirements\n");
    writeFileSync(join(repo, ".gitignore"), "node_modules\njunit.xml\nopenspec/\n.claude/\n.agents/\n.codex/\n");
    await git(repo, ["add", "-A"]);
    await git(repo, [...ID, "commit", "-q", "-m", "ignore openspec"]);
    const change = await runToDone(store, engine, project.id);
    expect(change.specsLocal).toBe(true);

    await engine.ship(change.id, "manual");
    const after = store.getChange(change.id)!;
    expect(after.specArchive).not.toBe("");
    expect(existsSync(join(repo, "openspec/changes/archive", after.specArchive, "proposal.md"))).toBe(true);
    expect(readdirSync(join(repo, "openspec/specs"))).toContain("existing");
    expect(existsSync(change.worktreePath)).toBe(false);
  }, 90_000);

  it("undoes shipping and stops automatic shipping for that change", async () => {
    const { store, engine, dir } = setup("undo");
    const project = await seedDemo(store, dir);
    const change = await runToDone(store, engine, project.id);
    await store.updateChange(change.id, { prUrl: "https://github.com/o/r/pull/1", prState: "open" });
    await engine.ship(change.id, "manual");
    engine.unship(change.id);
    const after = store.getChange(change.id)!;
    expect(after.shippedAt).toBeNull();
    expect(after.delivery).toBe("pr");
    expect(store.getChangeRow(change.id)!.state.autoShipOff).toBe(true);
  }, 90_000);
});

/**
 * A stand-in `gh`: `pr view` prints the state written to a file; the pull request comment calls (`api`, `api graphql`,
 * `pr view --json reviews`) print theirs. Every call is logged; with a `gh-fail` file it prints that and exits 1.
 */
const ghDir = process.env.SPECLOOP_DATA!;
const ghState = join(ghDir, "gh-state");
const ghLog = join(ghDir, "gh-calls.log");
const ghFail = join(ghDir, "gh-fail");
const ghBin = join(ghDir, "bin");
mkdirSync(ghBin, { recursive: true });
writeFileSync(
  join(ghBin, "gh"),
  `#!/bin/sh
echo "$*" >> "${ghLog}"
if [ -f "${ghFail}" ]; then cat "${ghFail}" >&2; exit 1; fi
case "$1 $2" in
  "api graphql") cat "${ghDir}/gh-graphql" 2>/dev/null ;;
  api*) cat "${ghDir}/gh-api-comments" 2>/dev/null ;;
  *) case "$*" in
       *"--json reviews"*) cat "${ghDir}/gh-reviews" 2>/dev/null ;;
       *) cat "${ghState}" ;;
     esac ;;
esac
exit 0
`,
);
chmodSync(join(ghBin, "gh"), 0o755);
process.env.PATH = `${ghBin}:${process.env.PATH}`;
const ghCalls = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8").trim().split("\n").filter(Boolean) : []);

describe("delivery watcher", () => {
  async function applied(name: string) {
    const s = setup(name);
    const project = await seedDemo(s.store, s.dir);
    const change = await runToDone(s.store, s.engine, project.id);
    expect((await s.app.request(`/api/changes/${change.id}/apply`, { method: "POST" })).status).toBe(200);
    return { ...s, project, change, watcher: new DeliveryWatcher(s.store, s.engine) };
  }

  it("ships an applied change once its edits are committed on the base branch", async () => {
    const { store, project, change, watcher } = await applied("commit");
    await git(project.repoPath, [...ID, "commit", "-q", "-m", "slugify"]);
    expect(await watcher.check(change.id)).toBe("shipped");
    expect(store.getChange(change.id)!.delivery).toBe("shipped");
    expect(existsSync(change.worktreePath)).toBe(false);
  }, 90_000);

  it("waits while the applied edits are only staged", async () => {
    const { store, change, watcher } = await applied("staged");
    expect(await watcher.check(change.id)).toBe("waiting");
    expect(store.getChange(change.id)!.delivery).toBe("applied");
  }, 90_000);

  it("waits when the maintainer altered the edits before committing", async () => {
    const { store, project, change, watcher } = await applied("altered");
    writeFileSync(join(project.repoPath, "src/slugify.js"), "export const slugify = (s) => s; // mine\n");
    await git(project.repoPath, ["add", "-A"]);
    await git(project.repoPath, [...ID, "commit", "-q", "-m", "my slugify"]);
    expect(await watcher.check(change.id)).toBe("waiting");
    expect(store.getChange(change.id)!.delivery).toBe("applied");
  }, 90_000);

  it("ships when gh says the PR was merged, and records a closed PR without shipping", async () => {
    const { store, engine, dir } = setup("pr");
    const project = await seedDemo(store, dir);
    const merged = await runToDone(store, engine, project.id, "Merged one");
    const closed = await runToDone(store, engine, project.id, "Closed one");
    store.updateChange(merged.id, { prUrl: "https://github.com/o/r/pull/1", prState: "open" });
    store.updateChange(closed.id, { prUrl: "https://github.com/o/r/pull/2", prState: "open" });
    const watcher = new DeliveryWatcher(store, engine);

    writeFileSync(ghState, "MERGED\n");
    expect(await watcher.check(merged.id, true)).toBe("shipped");
    expect(store.getChange(merged.id)!.prState).toBe("merged");
    expect(store.getChange(merged.id)!.delivery).toBe("shipped");

    writeFileSync(ghState, "CLOSED\n");
    expect(await watcher.check(closed.id, true)).toBe("closed");
    expect(store.getChange(closed.id)!.prState).toBe("closed");
    expect(store.getChange(closed.id)!.delivery).toBe("none");
    expect(store.listEvents(closed.id, 0).some((e) => e.title.includes("closed without merging"))).toBe(true);
  }, 120_000);

  it("leaves a change alone after its shipping was undone", async () => {
    const { store, engine, dir } = setup("off");
    const project = await seedDemo(store, dir);
    const change = await runToDone(store, engine, project.id);
    store.updateChange(change.id, { prUrl: "https://github.com/o/r/pull/3", prState: "open" });
    await engine.ship(change.id, "manual");
    engine.unship(change.id);
    writeFileSync(ghState, "MERGED\n");
    expect(await new DeliveryWatcher(store, engine).check(change.id, true)).toBe("skipped");
  }, 90_000);
});

describe("pull request comments", () => {
  const PR = "https://github.com/o/r/pull/9";
  function answerComments() {
    writeFileSync(
      join(ghDir, "gh-api-comments"),
      [
        { id: 11, path: "src/slugify.js", line: 1, original_line: 1, side: "RIGHT", subject_type: "line", body: "Trim first", diff_hunk: "@@ -0,0 +1 @@\n+export function slugify", user: "ana", created_at: "2026-11-02T10:00:00Z" },
        { id: 12, path: "src/slugify.js", line: 2, original_line: 2, side: "RIGHT", subject_type: "line", body: "Resolved", diff_hunk: "@@\n+x", user: "bo", created_at: "2026-11-02T10:01:00Z" },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );
    writeFileSync(
      join(ghDir, "gh-graphql"),
      JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: true, comments: { nodes: [{ databaseId: 12 }] } }] } } } } }),
    );
    writeFileSync(join(ghDir, "gh-reviews"), JSON.stringify({ id: "PRR_1", author: "ana", body: "Please add tests for empty input", state: "COMMENTED", submittedAt: "2026-11-02T11:00:00Z" }));
  }

  it("imports the comments of a done change's open PR", async () => {
    const { store, engine, dir } = setup("comments");
    const project = await seedDemo(store, dir);
    const change = await runToDone(store, engine, project.id);
    store.updateChange(change.id, { prUrl: PR, prState: "open" });
    answerComments();
    const watcher = new DeliveryWatcher(store, engine);
    expect(await watcher.checkComments(change.id, true)).toBe(2);
    expect(store.listComments(change.id).map((c) => [c.githubId, c.file, c.line, c.selected])).toEqual([
      ["comment:11", "src/slugify.js", 1, false],
      ["review:PRR_1", "", 0, false],
    ]);
    expect(store.listEvents(change.id).some((e) => e.title === "2 new comments from the pull request")).toBe(true);
    expect(watcher.commentsStatus(change.id)).toMatchObject({ checkedAt: expect.any(Number), problem: "" });
    // Throttled without force; nothing new with it.
    expect(await watcher.checkComments(change.id)).toBe(0);
    expect(await watcher.checkComments(change.id, true)).toBe(0);
    expect(store.listComments(change.id)).toHaveLength(2);
    expect(store.getChange(change.id)!.status).toBe("done");
  }, 90_000);

  it("leaves shipped changes and closed PRs alone", async () => {
    const { store, engine, dir } = setup("comments-off");
    const project = await seedDemo(store, dir);
    const shipped = await runToDone(store, engine, project.id, "Shipped one");
    const closed = await runToDone(store, engine, project.id, "Closed one");
    store.updateChange(shipped.id, { prUrl: PR, prState: "merged", shippedAt: Date.now() });
    store.updateChange(closed.id, { prUrl: PR, prState: "closed" });
    answerComments();
    rmSync(ghLog, { force: true });
    const watcher = new DeliveryWatcher(store, engine);
    await watcher.checkAll();
    expect(await watcher.checkComments(shipped.id, true)).toBe(0);
    expect(await watcher.checkComments(closed.id, true)).toBe(0);
    expect(ghCalls()).toEqual([]);
    expect(store.listComments(shipped.id)).toEqual([]);
  }, 90_000);

  it("logs a logged-out gh once and leaves the change as it is", async () => {
    const { store, engine, dir } = setup("comments-gh");
    const project = await seedDemo(store, dir);
    const change = await runToDone(store, engine, project.id);
    store.updateChange(change.id, { prUrl: PR, prState: "open" });
    writeFileSync(ghFail, "not logged in\n");
    try {
      const watcher = new DeliveryWatcher(store, engine);
      expect(await watcher.checkComments(change.id, true)).toBe(0);
      expect(await watcher.checkComments(change.id, true)).toBe(0);
      const warnings = store.listEvents(change.id).filter((e) => e.title === "Couldn't read the pull request's comments");
      expect(warnings).toHaveLength(1);
      expect(warnings[0].body).toMatch(/^GitHub CLI is not logged in/);
      expect(watcher.commentsStatus(change.id).problem).toMatch(/gh auth login/);
      expect(store.getChange(change.id)).toMatchObject({ status: "done", prState: "open", delivery: "pr" });
    } finally {
      rmSync(ghFail, { force: true });
    }
  }, 90_000);
});

describe("delivery routes", () => {
  it("ships and unships through the API, reports worktree usage and cleans up shipped and cancelled ones", async () => {
    const { store, engine, app, dir } = setup("routes");
    const project = await seedDemo(store, dir);
    const shipped = await runToDone(store, engine, project.id, "Ship me");
    const kept = await runToDone(store, engine, project.id, "Keep my edits");
    const open = await runToDone(store, engine, project.id, "Still open");

    const usage = (await (await app.request("/api/worktrees/usage")).json()) as { totalBytes: number; worktrees: { changeId: string; bytes: number }[] };
    expect(usage.worktrees.map((w) => w.changeId).sort()).toEqual([shipped.id, kept.id, open.id].sort());
    expect(usage.totalBytes).toBeGreaterThan(0);

    // Undo before anything is removed, then mark both shipped by hand (the second with an edit left in it).
    let res = await app.request(`/api/changes/${shipped.id}/ship`, { method: "POST" });
    expect(res.status).toBe(200);
    res = await app.request(`/api/changes/${shipped.id}/unship`, { method: "POST" });
    expect(((await res.json()) as { change: { delivery: string } }).change.delivery).toBe("none");
    store.updateChange(shipped.id, { shippedAt: Date.now() }); // shipped again, worktree already gone
    writeFileSync(join(kept.worktreePath, "notes.txt"), "mine\n");
    store.updateChange(kept.id, { shippedAt: Date.now() });

    res = await app.request("/api/worktrees/cleanup", { method: "POST" });
    const out = (await res.json()) as { removed: string[]; kept: { changeId: string; files: string[] }[]; usage: { worktrees: { changeId: string }[] } };
    expect(out.kept).toEqual([expect.objectContaining({ changeId: kept.id, files: ["notes.txt"] })]);
    expect(out.usage.worktrees.map((w) => w.changeId).sort()).toEqual([kept.id, open.id].sort());
    expect(existsSync(open.worktreePath)).toBe(true);

    // Unknown change.
    expect((await app.request(`/api/changes/nope/ship`, { method: "POST" })).status).toBe(404);
  }, 150_000);
});
