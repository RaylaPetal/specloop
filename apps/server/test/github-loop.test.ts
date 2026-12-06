import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-github-loop-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
import { installFakeGh, jsonl } from "./fake-gh.js";
import { DEFAULT_PIPELINE } from "@specloop/shared";

const root = process.env.SPECLOOP_DATA;

/** The three tables this change extends, as they were before it. */
const OLD_DDL = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, base_branch TEXT NOT NULL,
  setup_command TEXT NOT NULL DEFAULT '', test_command TEXT NOT NULL DEFAULT '', junit_path TEXT NOT NULL DEFAULT '',
  lint_command TEXT NOT NULL DEFAULT '', typecheck_command TEXT NOT NULL DEFAULT '',
  gate_modes TEXT NOT NULL DEFAULT '{"lint":"blocking","typecheck":"blocking"}',
  extra_repos TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '', pipeline TEXT, setup TEXT, created_at INTEGER NOT NULL);
CREATE TABLE changes (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL,
  status TEXT NOT NULL, phase TEXT NOT NULL, iteration INTEGER NOT NULL DEFAULT 0, branch TEXT NOT NULL DEFAULT '',
  worktree_path TEXT NOT NULL DEFAULT '', base_commit TEXT NOT NULL DEFAULT '', lock_commit TEXT NOT NULL DEFAULT '',
  cost_usd REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '', pr_url TEXT NOT NULL DEFAULT '', explore INTEGER NOT NULL DEFAULT 0, type TEXT NOT NULL DEFAULT 'feature', applied_commit TEXT NOT NULL DEFAULT '', specs_local INTEGER NOT NULL DEFAULT 0, spec_archive TEXT NOT NULL DEFAULT '', pr_state TEXT NOT NULL DEFAULT '', applied_base TEXT NOT NULL DEFAULT '', shipped_at INTEGER, ship_note TEXT NOT NULL DEFAULT '', sync_conflicts TEXT NOT NULL DEFAULT '[]', parent_id TEXT NOT NULL DEFAULT '', estimate TEXT, pipeline TEXT NOT NULL, state TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE review_comments (
  id TEXT PRIMARY KEY, change_id TEXT NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, line_text TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL, round INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
`;

describe("schema", () => {
  it("adds the GitHub columns to an older database, with defaults for existing rows", () => {
    const file = join(root, "old.db");
    const old = new Database(file);
    old.exec(OLD_DDL);
    old.prepare("INSERT INTO projects (id, name, repo_path, base_branch, created_at) VALUES ('p1', 'P', '/tmp/x', 'main', 1)").run();
    old
      .prepare(
        "INSERT INTO changes (id, project_id, slug, title, request, status, phase, pipeline, state, created_at, updated_at) VALUES ('c1', 'p1', 's', 'T', 'R', 'done', 'review', 'null', '{}', 1, 1)",
      )
      .run();
    old.prepare("INSERT INTO review_comments (id, change_id, file, line, body, round, created_at, updated_at) VALUES ('r1', 'c1', 'a.ts', 3, 'Fix', 1, 1, 1)").run();
    old.close();

    const store = new Store(openDb(file));
    expect(store.getProject("p1")).toMatchObject({ issueComments: false });
    expect(store.getChange("c1")).toMatchObject({ issueNumber: null, issueUrl: "" });
    expect(store.listComments("c1")).toEqual([
      expect.objectContaining({ id: "r1", source: "specloop", githubId: "", author: "", selected: true, dismissed: false, round: 1 }),
    ]);
    // Opening it again is harmless.
    expect(() => openDb(file)).not.toThrow();
    const indexes = new Database(file).prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'review_comments'").all() as { name: string }[];
    expect(indexes.map((i) => i.name)).toContain("review_comments_github");
  });
});

// ---- with a stand-in gh and the demo project

const gh = installFakeGh(root);
const { Engine, newChangeRow } = await import("../src/engine.js");
const newChangeRowFor = (p: Parameters<typeof newChangeRow>[0]) => newChangeRow(p, "Add slugify utility", "Add slugify", p.pipeline ?? DEFAULT_PIPELINE);
const { seedDemo } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const { git } = await import("../src/shell.js");
const { DeliveryWatcher } = await import("../src/delivery.js");

type S = InstanceType<typeof Store>;

async function until(store: S, id: string, statuses: string[]) {
  const start = Date.now();
  while (!statuses.includes(store.getChange(id)!.status)) {
    if (Date.now() - start > 60_000) throw new Error(`timeout waiting for ${statuses}; at ${store.getChange(id)!.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return store.getChange(id)!;
}

async function waitUntil(check: () => boolean, ms = 10_000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A demo project with a bare remote, its API, and helpers to call it. */
async function world(name: string) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const app = api(store, engine);
  const project = await seedDemo(store, join(root, name));
  // The demo pipeline without its proposal checkpoint, so changes run straight to done.
  const pipeline = { ...project.pipeline!, loop: { ...project.pipeline!.loop, proposalGate: false } };
  store.updateProject(project.id, { pipeline });
  await git(root, ["init", "-q", "--bare", join(root, `${name}.git`)]);
  await git(project.repoPath, ["remote", "add", "origin", join(root, `${name}.git`)]);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  return { store, engine, app, project: store.getProject(project.id)!, call };
}

const issueCalls = () => gh.calls().filter((a) => a[0] === "issue" && a[1] === "comment");

describe("issues routes", () => {
  it("lists and reads issues, and reports why gh can't instead of failing", async () => {
    const { call, project } = await world("routes");
    gh.reset();
    gh.answer("issue-list", JSON.stringify([{ number: 42, title: "Slugs drop accents", labels: [{ name: "bug" }], url: "https://github.com/acme/demo/issues/42", updatedAt: "2026-11-01T10:00:00Z" }]));
    gh.answer("issue-view", JSON.stringify({ number: 42, title: "Slugs drop accents", body: "Café → caf", url: "https://github.com/acme/demo/issues/42", comments: [] }));

    const list = await call("GET", `/projects/${project.id}/issues?q=accents`);
    expect(list.status).toBe(200);
    expect(list.json).toEqual({ issues: [{ number: 42, title: "Slugs drop accents", labels: ["bug"], url: "https://github.com/acme/demo/issues/42", updatedAt: "2026-11-01T10:00:00Z" }], unavailable: "" });
    expect(gh.calls()[0]).toContain("--search");

    const one = await call("GET", `/projects/${project.id}/issues/42`);
    expect(one.json).toEqual({ number: 42, title: "Slugs drop accents", url: "https://github.com/acme/demo/issues/42", request: "Café → caf\n\nGitHub issue #42: https://github.com/acme/demo/issues/42" });

    gh.fail("*", "not logged in\n");
    const out = await call("GET", `/projects/${project.id}/issues`);
    gh.unfail("*");
    expect(out.status).toBe(200);
    expect(out.json).toEqual({ issues: [], unavailable: expect.stringMatching(/^GitHub CLI is not logged in/) });

    const saved = process.env.PATH;
    process.env.PATH = join(root, "nowhere");
    const missing = await call("GET", `/projects/${project.id}/issues`);
    process.env.PATH = saved;
    expect(missing.status).toBe(200);
    expect(missing.json.unavailable).toMatch(/^GitHub CLI \(gh\) not found/);

    expect((await call("GET", `/projects/nope/issues`)).status).toBe(404);
  });
});

describe("a change started from an issue", () => {
  it("keeps the link, its PR closes the issue, follow-ups aren't linked, and nothing is posted with the setting off", async () => {
    const { store, engine, call, project } = await world("linked");
    gh.reset();
    const created = await call("POST", "/changes", { projectId: project.id, title: "Keep accents", request: "Edited request", issueNumber: 42, issueUrl: "https://github.com/acme/demo/issues/42" });
    expect(created.json).toMatchObject({ issueNumber: 42, issueUrl: "https://github.com/acme/demo/issues/42", request: "Edited request" });
    expect((await until(store, created.json.id, ["done", "failed", "needs_attention"])).status).toBe("done");
    expect((await call("GET", `/changes/${created.json.id}`)).json.change).toMatchObject({ issueNumber: 42 });

    const pr = await call("POST", `/changes/${created.json.id}/pr`);
    expect(pr.json).toMatchObject({ created: true });
    const create = gh.calls().find((a) => a[0] === "pr" && a[1] === "create")!;
    const body = create[create.indexOf("--body") + 1];
    expect(body.startsWith("## Summary\n\nCloses #42\n")).toBe(true);
    expect(issueCalls()).toEqual([]);

    const followUp = await call("POST", "/changes", { projectId: project.id, title: "More", request: "More", parentId: created.json.id });
    expect(followUp.json).toMatchObject({ issueNumber: null, issueUrl: "" });
    engine.cancel(followUp.json.id);
  }, 90_000);

  it("comments on the issue at start and when the PR opens, not on Push updates, with the setting on", async () => {
    const { store, call, project } = await world("comments");
    // Saved the way the project form saves it: every field, so nothing else is blanked.
    const { name, baseBranch, setupCommand, testCommand, junitPath, lintCommand, typecheckCommand, gateModes, notes, pipeline, extraRepos } = project;
    const saved = await call("PATCH", `/projects/${project.id}`, { name, baseBranch, setupCommand, testCommand, junitPath, lintCommand, typecheckCommand, gateModes, notes, pipeline, extraRepos, issueComments: true });
    expect(saved.json).toMatchObject({ issueComments: true, name: project.name, baseBranch: "main" });
    // A save that leaves the setting out keeps it.
    expect((await call("PATCH", `/projects/${project.id}`, { name, baseBranch, setupCommand, testCommand, junitPath, lintCommand, typecheckCommand, gateModes, notes, pipeline, extraRepos })).json.issueComments).toBe(true);
    // A partial save changes only what it sends.
    const partial = await call("PATCH", `/projects/${project.id}`, { notes: "only the notes" });
    expect(partial.json).toMatchObject({ notes: "only the notes", issueComments: true, name: project.name, baseBranch: "main", testCommand: project.testCommand, extraRepos: project.extraRepos, pipeline: project.pipeline });

    gh.reset();
    gh.clear("pr-list");
    const created = await call("POST", "/changes", { projectId: project.id, title: "Keep accents", request: "r", issueNumber: 42, issueUrl: "https://github.com/acme/demo/issues/42" });
    await waitUntil(() => issueCalls().length === 1);
    const change = await until(store, created.json.id, ["done", "failed", "needs_attention"]);
    expect(change.status).toBe("done");
    expect(issueCalls()[0]).toEqual(["issue", "comment", "42", "--body", `Specloop started work on this issue: **Keep accents** (branch \`${change.branch}\`).`]);

    expect((await call("POST", `/changes/${change.id}/pr`)).json).toMatchObject({ created: true });
    expect(issueCalls()).toHaveLength(2);
    expect(issueCalls()[1]).toEqual(["issue", "comment", "42", "--body", "Pull request opened: https://github.com/acme/demo/pull/7"]);

    // Push updates: same PR, no new comment.
    writeFileSync(join(change.worktreePath, "NOTES.md"), "more\n");
    await git(change.worktreePath, ["add", "-A"]);
    await git(change.worktreePath, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "more"]);
    expect((await call("POST", `/changes/${change.id}/pr`)).json).toMatchObject({ created: false });
    expect(issueCalls()).toHaveLength(2);
  }, 90_000);

  it("logs a failed issue comment as a warning and still runs the change", async () => {
    const { store, call, project } = await world("comment-fails");
    store.updateProject(project.id, { issueComments: true });
    gh.fail("issue-comment", "HTTP 403: Resource not accessible\n");
    try {
      const created = await call("POST", "/changes", { projectId: project.id, title: "Keep accents", request: "r", issueNumber: 42, issueUrl: "u" });
      expect((await until(store, created.json.id, ["done", "failed", "needs_attention"])).status).toBe("done");
      const warning = store.listEvents(created.json.id).find((e) => e.title === "Couldn't comment on issue #42");
      expect(warning).toMatchObject({ kind: "warning" });
      expect(warning!.body).toContain("403");
    } finally {
      gh.unfail("issue-comment");
    }
  }, 90_000);
});

describe("importing pull request comments", () => {
  const fetched = (over: Partial<Record<string, { body?: string }>> = {}, ids = ["comment:1", "comment:2", "review:R1"]) =>
    ids.map((githubId, i) => ({
      githubId,
      file: githubId.startsWith("review:") ? "" : "src/slugify.js",
      line: githubId.startsWith("review:") ? 0 : i + 1,
      lineText: githubId.startsWith("review:") ? "" : `line ${i + 1}`,
      body: over[githubId]?.body ?? `body of ${githubId}`,
      author: "ana",
      createdAt: 1000 + i,
    }));

  function storeWithChange() {
    const store = new Store(openDb(":memory:"));
    const project = store.createProject({ name: "P", repoPath: "/nowhere", baseBranch: "main", setupCommand: "", testCommand: "", junitPath: "", extraRepos: [], notes: "", pipeline: null });
    const row = { ...newChangeRowFor(project), status: "done" as const };
    store.insertChange(row);
    return { store, id: row.id };
  }

  it("adds new comments unselected, once", () => {
    const { store, id } = storeWithChange();
    expect(store.syncGithubComments(id, fetched())).toBe(3);
    expect(store.syncGithubComments(id, fetched())).toBe(0);
    const list = store.listComments(id);
    expect(list).toHaveLength(3);
    expect(list.every((c) => c.source === "github" && !c.selected && !c.dismissed && c.round === null && c.author === "ana")).toBe(true);
    expect(list.map((c) => c.createdAt)).toEqual([1000, 1001, 1002]);
    expect(store.newPrComments()).toEqual([{ changeId: id, count: 3, since: 1000 }]);
  });

  it("updates unsent text, keeps sent and dismissed ones, and removes unsent ones GitHub no longer returns", () => {
    const { store, id } = storeWithChange();
    store.syncGithubComments(id, fetched(undefined, ["comment:1", "comment:2", "comment:3", "review:R1"]));
    const byGh = () => new Map(store.listComments(id).map((c) => [c.githubId, c]));
    // comment:1 sent in round 1, comment:2 dismissed.
    store.stampComments([byGh().get("comment:1")!.id], 1);
    store.flagGithubComment(id, byGh().get("comment:2")!.id, { dismissed: true });

    // Every one edited on GitHub; comment:3 resolved since (gone from the fetch), comment:1 too.
    const edited = { "comment:1": { body: "edited 1" }, "comment:2": { body: "edited 2" }, "review:R1": { body: "edited summary" } };
    expect(store.syncGithubComments(id, fetched(edited, ["comment:2", "review:R1"]))).toBe(0);
    const after = byGh();
    expect([...after.keys()].sort()).toEqual(["comment:1", "comment:2", "review:R1"]);
    expect(after.get("comment:1")).toMatchObject({ body: "body of comment:1", round: 1 });
    expect(after.get("comment:2")).toMatchObject({ body: "body of comment:2", dismissed: true });
    expect(after.get("review:R1")).toMatchObject({ body: "edited summary", round: null });
    expect(store.newPrComments()).toEqual([{ changeId: id, count: 1, since: expect.any(Number) }]);

    // Shipped changes have nothing new.
    store.updateChange(id, { shippedAt: Date.now() });
    expect(store.newPrComments()).toEqual([]);
  });
});

describe("PR comment routes", () => {
  it("checks now, reports the status, selects and dismisses imports, and refuses editing or deleting them", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const watcher = new DeliveryWatcher(store, engine);
    const app = api(store, engine, watcher);
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(`/api${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } });
      return { status: res.status, json: (await res.json()) as any };
    };
    const project = await seedDemo(store, join(root, "comment-routes"));
    const row = { ...newChangeRowFor(project), status: "done" as const, prUrl: "https://github.com/acme/demo/pull/7", prState: "open" as const };
    store.insertChange(row);
    const base = `/changes/${row.id}`;

    expect((await call("GET", `${base}/comments/github-status`)).json).toEqual({ checkedAt: null, problem: "" });

    // gh logged out: the problem is reported, nothing imported.
    gh.fail("*", "not logged in\n");
    let res = await call("POST", `${base}/github-comments/refresh`);
    gh.unfail("*");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ checkedAt: expect.any(Number), problem: expect.stringMatching(/^GitHub CLI is not logged in/), comments: [] });

    gh.answer(
      "api-comments",
      jsonl([
        { id: 1, path: "src/slugify.js", line: 1, original_line: 1, side: "RIGHT", subject_type: "line", body: "One", diff_hunk: "@@\n+a", user: "ana", created_at: "2026-11-02T10:00:00Z" },
        { id: 2, path: "src/slugify.js", line: 2, original_line: 2, side: "RIGHT", subject_type: "line", body: "Two", diff_hunk: "@@\n+b", user: "ana", created_at: "2026-11-02T10:01:00Z" },
      ]),
    );
    gh.answer("graphql", JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }));
    gh.answer("pr-reviews", "");
    res = await call("POST", `${base}/github-comments/refresh`);
    expect(res.json.problem).toBe("");
    expect(res.json.comments.map((c: any) => c.githubId)).toEqual(["comment:1", "comment:2"]);
    expect((await call("GET", `${base}/comments/github-status`)).json).toEqual({ checkedAt: expect.any(Number), problem: "" });

    const [one, two] = res.json.comments;
    expect((await call("PATCH", `${base}/comments/${one.id}`, { selected: true })).json).toMatchObject({ selected: true });
    expect((await call("PATCH", `${base}/comments/${one.id}`, { selected: false })).json).toMatchObject({ selected: false });
    expect((await call("PATCH", `${base}/comments/${two.id}`, { dismissed: true })).json).toMatchObject({ dismissed: true });
    // A dismissed one can't be selected again; GitHub text can't be edited or deleted here.
    expect((await call("PATCH", `${base}/comments/${two.id}`, { selected: true })).status).toBe(409);
    const edit = await call("PATCH", `${base}/comments/${one.id}`, { body: "mine" });
    expect(edit).toMatchObject({ status: 409, json: { error: "A GitHub comment can't be edited here; edit it on GitHub" } });
    const del = await call("DELETE", `${base}/comments/${one.id}`);
    expect(del).toMatchObject({ status: 409, json: { error: "A GitHub comment can't be deleted; dismiss it instead" } });

    // Specloop comments can't be selected or dismissed; a mixed body is refused.
    const mine = (await call("POST", `${base}/comments`, { file: "src/slugify.js", line: 3, lineText: "x", body: "Mine" })).json;
    expect(mine).toMatchObject({ source: "specloop", selected: true });
    expect((await call("PATCH", `${base}/comments/${mine.id}`, { dismissed: true })).status).toBe(409);
    expect((await call("PATCH", `${base}/comments/${mine.id}`, { body: "x", selected: true })).status).toBe(400);

    // The next check keeps the dismissed one dismissed (not imported again).
    await call("POST", `${base}/github-comments/refresh`);
    expect(store.listComments(row.id).filter((c) => c.source === "github").map((c) => [c.githubId, c.dismissed])).toEqual([
      ["comment:1", false],
      ["comment:2", true],
    ]);
    expect((await call("POST", `/changes/nope/github-comments/refresh`)).status).toBe(404);
  });
});
