import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-pr-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
// These tests run straight through; the proposal checkpoint has its own test.
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
const { git } = await import("../src/shell.js");
const { api } = await import("../src/api.js");

const root = process.env.SPECLOOP_DATA;

/** A stand-in `gh` that records its calls and remembers the PR it "created". */
function installFakeGh() {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(root, "gh-calls.jsonl");
  const state = join(root, "gh-prs.json");
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
// A body passed as a file is logged as --body <text>.
const bf = args.indexOf("--body-file");
if (bf >= 0) args.splice(bf, 2, "--body", fs.readFileSync(args[bf + 1], "utf8"));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "--version") { console.log("gh version 0.0.0-fake"); process.exit(0); }
if (args[0] === "pr" && args[1] === "list") {
  console.log(fs.existsSync(${JSON.stringify(state)}) ? fs.readFileSync(${JSON.stringify(state)}, "utf8") : "[]");
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  const url = "https://github.com/acme/demo/pull/7";
  fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify([{ url }]));
  console.log("Creating pull request…");
  console.log(url);
  process.exit(0);
}
console.error("unexpected gh call: " + args.join(" "));
process.exit(1);
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []);
}

async function waitFor(store: InstanceType<typeof Store>, id: string, statuses: string[], ms = 60_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const c = store.getChange(id)!;
    if (statuses.includes(c.status)) return c;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout; status=${store.getChange(id)!.status}`);
}

describe("push & open PR", () => {
  it("pushes the branch, opens a PR with gh once, and reuses it on the next push", async () => {
    const calls = installFakeGh();
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(root, "demo-repo"));
    const remote = join(root, "remote.git");
    await git(root, ["init", "-q", "--bare", remote]);
    await git(project.repoPath, ["remote", "add", "origin", remote]);

    const row = newChangeRow(project, "Add slugify utility", "Add a slugify(text) helper", DEMO_PIPELINE);
    store.insertChange(row);

    // Not finished yet → refused.
    const early = await app.request(`/api/changes/${row.id}/pr`, { method: "POST" });
    expect(early.status).toBe(409);

    engine.enqueue(row.id);
    const done = await waitFor(store, row.id, ["done", "failed", "needs_attention"]);
    expect(done.status).toBe("done");

    const res = await app.request(`/api/changes/${row.id}/pr`, { method: "POST" });
    const body = (await res.json()) as { url: string; created: boolean };
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ url: "https://github.com/acme/demo/pull/7", created: true });
    expect(store.getChange(row.id)!.prUrl).toBe(body.url);
    expect(store.getChange(row.id)!.prState).toBe("open");
    expect(store.getChange(row.id)!.delivery).toBe("pr");

    // The branch reached the remote at the change's HEAD.
    const head = await git(done.worktreePath, ["rev-parse", "HEAD"]);
    expect(await git(remote, ["rev-parse", `refs/heads/${done.branch}`])).toBe(head);

    const create = calls().find((a) => a[0] === "pr" && a[1] === "create")!;
    const arg = (flag: string) => create[create.indexOf(flag) + 1];
    expect(arg("--base")).toBe("main");
    expect(arg("--head")).toBe(done.branch);
    expect(arg("--title")).toBe("Add slugify utility");
    const prBody = arg("--body");
    expect(prBody).toContain("## Acceptance tests");
    expect(prBody).toContain("Passed 3 of 3 consecutive full-suite runs");
    expect(prBody).toContain("## Decisions made by the agents");
    // Not started from an issue: nothing to close.
    expect(prBody).not.toContain("Closes");

    // New commit on the branch, push again → same PR, no second `gh pr create`.
    writeFileSync(join(done.worktreePath, "NOTES.md"), "follow-up\n");
    await git(done.worktreePath, ["add", "-A"]);
    await git(done.worktreePath, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "follow-up"]);
    const again = await app.request(`/api/changes/${row.id}/pr`, { method: "POST" });
    expect(await again.json()).toMatchObject({ url: body.url, created: false });
    expect(await git(remote, ["rev-parse", `refs/heads/${done.branch}`])).toBe(await git(done.worktreePath, ["rev-parse", "HEAD"]));
    expect(calls().filter((a) => a[0] === "pr" && a[1] === "create")).toHaveLength(1);
  }, 90_000);

  it("closes the linked issue from the PR description", async () => {
    const calls = installFakeGh();
    rmSync(join(root, "gh-prs.json"), { force: true });
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(root, "issue-repo"));
    await git(root, ["init", "-q", "--bare", join(root, "issue-remote.git")]);
    await git(project.repoPath, ["remote", "add", "origin", join(root, "issue-remote.git")]);
    const row = newChangeRow(project, "Keep accents", "Keep accents in slugs", DEMO_PIPELINE, false, "feature", { number: 42, url: "https://github.com/acme/demo/issues/42" });
    store.insertChange(row);
    engine.enqueue(row.id);
    await waitFor(store, row.id, ["done"]);
    const before = calls().length;
    expect((await app.request(`/api/changes/${row.id}/pr`, { method: "POST" })).status).toBe(200);
    const create = calls().slice(before).find((a) => a[0] === "pr" && a[1] === "create")!;
    const prBody = create[create.indexOf("--body") + 1];
    expect(prBody).toMatch(/^## Summary\n\nCloses #42\n\n/);
  }, 90_000);

  it("explains a missing remote instead of failing opaquely", async () => {
    installFakeGh();
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(root, "no-remote-repo"));
    const row = newChangeRow(project, "No remote", "Add slugify", DEMO_PIPELINE);
    store.insertChange(row);
    engine.enqueue(row.id);
    await waitFor(store, row.id, ["done"]);
    const res = await app.request(`/api/changes/${row.id}/pr`, { method: "POST" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/no git remote/);
    expect(store.getChange(row.id)!.prUrl).toBe("");
  }, 90_000);
});
