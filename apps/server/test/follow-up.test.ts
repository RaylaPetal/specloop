import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-followup-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const { git } = await import("../src/shell.js");
const { adapters } = await import("../src/agents/index.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };

type S = InstanceType<typeof Store>;

// The propose prompt of each change, by change slug.
const proposePrompts = new Map<string, string>();
const run = adapters.fake.run.bind(adapters.fake);
adapters.fake.run = (req) => {
  if (req.phase === "propose") proposePrompts.set(req.meta.changeSlug, req.prompt);
  return run(req);
};

async function until(store: S, id: string, statuses: string[]) {
  const start = Date.now();
  while (!statuses.includes(store.getChange(id)!.status)) {
    if (Date.now() - start > 60_000) throw new Error(`timeout waiting for ${statuses}; at ${store.getChange(id)!.status}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return store.getChange(id)!;
}

async function parentDone(name: string) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const app = api(store, engine);
  const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, name));
  const row = newChangeRow(project, "Add slugify utility", "Add slugify", DEMO_PIPELINE);
  store.insertChange(row);
  engine.enqueue(row.id);
  const parent = await until(store, row.id, ["done", "failed", "needs_attention"]);
  expect(parent.status).toBe("done");
  const post = async (path: string, body: unknown) => {
    const res = await app.request(`/api${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    return { status: res.status, json: (await res.json()) as any };
  };
  const get = async (path: string) => (await (await app.request(`/api${path}`)).json()) as any;
  const followUp = async (title: string, issues: number[] = []) => {
    const r = await post("/changes", { projectId: project.id, title, request: "Make it handle emoji", pipeline: DEMO_PIPELINE, parentId: parent.id, issues });
    expect(r.status).toBe(200);
    return r.json.id as string;
  };
  return { store, engine, app, project, parent, post, get, followUp };
}

describe("follow-up changes", () => {
  it("branches from an unshipped parent's branch, and the propose prompt names the parent", async () => {
    const { store, project, parent, followUp, get } = await parentDone("unshipped");
    const parentHead = await git(project.repoPath, ["rev-parse", parent.branch]);
    const id = await followUp("Slugify emoji");
    const child = await until(store, id, ["done", "failed", "needs_attention"]);
    expect(child.baseCommit).toBe(parentHead);
    expect(await git(project.repoPath, ["merge-base", "--is-ancestor", parentHead, child.branch]).then(() => true, () => false)).toBe(true);

    const prompt = proposePrompts.get(child.slug)!;
    expect(prompt).toContain("## Follows up on: Add slugify utility");
    expect(prompt).toContain("`src/slugify.js`");
    expect(prompt).toContain(`Its spec documents: archived at \`openspec/changes/archive/${parent.specArchive}/\` on branch \`${parent.branch}\``);
    expect(prompt).toContain("Its commits are already on this branch");

    const detail = await get(`/changes/${id}`);
    expect(detail.parent).toMatchObject({ id: parent.id, title: parent.title });
    expect((await get(`/changes/${parent.id}`)).followUps.map((f: any) => f.id)).toEqual([id]);
  }, 150_000);

  it("branches from the base branch once the parent has shipped", async () => {
    const { store, engine, project, parent, followUp } = await parentDone("shipped");
    await engine.ship(parent.id, "manual");
    const baseHead = await git(project.repoPath, ["rev-parse", project.baseBranch]);
    const id = await followUp("Slugify emoji");
    const child = await until(store, id, ["done", "failed", "needs_attention"]);
    expect(child.baseCommit).toBe(baseHead);
    const prompt = proposePrompts.get(child.slug)!;
    expect(prompt).toContain("## Follows up on: Add slugify utility");
    expect(prompt).toMatch(/archived at `openspec\/changes\/archive\/[^`]+-add-slugify-utility\/` on the base branch/);
    expect(prompt).not.toContain("Its commits are already on this branch");
  }, 150_000);

  it("adds the selected leftover review issues to the request", async () => {
    const { store, parent, get, post, project } = await parentDone("issues");
    // Give the parent's last review three minor issues and a blocking one.
    const review = store.listRuns(parent.id).filter((r) => r.phase === "review").pop()!;
    store.finishRun(review.id, {
      status: "succeeded",
      output: {
        verdict: "approve",
        specCompliance: "ok",
        decisions: [],
        issues: [
          { severity: "minor", file: "src/a.js", description: "First" },
          { severity: "blocking", file: "src/b.js", description: "Not offered" },
          { severity: "minor", file: "src/c.js", description: "Second" },
          { severity: "minor", file: "", description: "Third" },
        ],
      },
    });
    const leftovers = await get(`/changes/${parent.id}/leftover-issues`);
    expect(leftovers.map((i: any) => i.description)).toEqual(["First", "Second", "Third"]);
    const r = await post("/changes", { projectId: project.id, title: "Tidy up", request: "Tidy slugify", pipeline: DEMO_PIPELINE, parentId: parent.id, issues: [0, 2] });
    expect(r.status).toBe(200);
    expect(r.json.parentId).toBe(parent.id);
    expect(r.json.request).toBe('Tidy slugify\n\nAlso address these issues the review of "Add slugify utility" left open:\n- `src/a.js`: First\n- Third');
    await until(store, r.json.id, ["done", "failed", "needs_attention"]);
  }, 150_000);

  it("refuses a follow-up of a change that isn't done", async () => {
    const { store, parent, post, project } = await parentDone("notdone");
    store.updateChange(parent.id, { status: "needs_attention" });
    const r = await post("/changes", { projectId: project.id, title: "x", request: "y", parentId: parent.id });
    expect(r.status).toBe(409);
  }, 90_000);
});
