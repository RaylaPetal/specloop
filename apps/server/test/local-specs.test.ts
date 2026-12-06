import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-local-specs-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { ensureOpenSpec } = await import("../src/openspec.js");
const { git } = await import("../src/shell.js");
const { api } = await import("../src/api.js");
const { DOCS_DIR } = await import("../src/paths.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };

const ID = ["-c", "user.name=t", "-c", "user.email=t@localhost"];

describe("repositories that git-ignore openspec/", () => {
  it("works from the checkout's own specs, mirrors the change there, and archives it there on request", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "repo"));
    const repo = project.repoPath;
    // The maintainer keeps OpenSpec local: initialized in the checkout, ignored by git, with a spec of their own.
    await ensureOpenSpec(repo);
    mkdirSync(join(repo, "openspec/specs/existing"), { recursive: true });
    writeFileSync(join(repo, "openspec/specs/existing/spec.md"), "# existing\n\n## Purpose\nAlready here.\n\n## Requirements\n");
    writeFileSync(join(repo, ".gitignore"), "node_modules\njunit.xml\nopenspec/\n.claude/\n.agents/\n.codex/\n");
    await git(repo, ["add", "-A"]);
    await git(repo, [...ID, "commit", "-q", "-m", "ignore openspec"]);

    const row = newChangeRow(project, "Add slugify utility", "Add slugify", DEMO_PIPELINE);
    store.insertChange(row);
    engine.enqueue(row.id);
    const start = Date.now();
    while (!["done", "failed", "needs_attention"].includes(store.getChange(row.id)!.status)) {
      if (Date.now() - start > 60_000) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 50));
    }
    const change = store.getChange(row.id)!;
    expect(change.status).toBe("done");
    expect(change.specsLocal).toBe(true);
    expect(change.specArchive).toBe("");
    // The agents saw the maintainer's specs.
    expect(existsSync(join(change.worktreePath, "openspec/specs/existing/spec.md"))).toBe(true);
    // The change's documents are in the checkout, active, and not on the branch.
    expect(existsSync(join(repo, "openspec/changes", change.slug, "proposal.md"))).toBe(true);
    expect(existsSync(join(repo, "openspec/changes", change.slug, "tasks.md"))).toBe(true);
    expect(await git(repo, ["ls-tree", "-r", "--name-only", change.branch, "--", "openspec"])).toBe("");

    const res = await app.request(`/api/changes/${change.id}/archive-spec`, { method: "POST" });
    expect(res.status).toBe(200);
    const { archive } = (await res.json()) as { archive: string };
    expect(archive).toMatch(new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${change.slug}$`));
    expect(store.getChange(change.id)!.specArchive).toBe(archive);
    expect(existsSync(join(repo, "openspec/changes", change.slug))).toBe(false);
    expect(existsSync(join(repo, "openspec/changes/archive", archive, "proposal.md"))).toBe(true);
    // Deltas applied to the checkout's specs, next to the maintainer's own.
    const caps = readdirSync(join(repo, "openspec/specs"));
    expect(caps).toContain("existing");
    expect(caps.length).toBeGreaterThan(1);
    // Nothing committed in the checkout.
    expect(await git(repo, ["status", "--porcelain"])).toBe("");

    // Archiving again is a no-op.
    const again = await app.request(`/api/changes/${change.id}/archive-spec`, { method: "POST" });
    expect(((await again.json()) as { archive: string }).archive).toBe(archive);

    // Traceability reads the change's documents from the checkout's archive once its worktree and kept copy are gone.
    expect((await engine.removeWorktree(change.id)).removed).toBe(true);
    rmSync(join(DOCS_DIR, change.id), { recursive: true, force: true });
    expect(existsSync(change.worktreePath)).toBe(false);
    const trace = (await (await app.request(`/api/projects/${project.id}/trace/slugify`)).json()) as {
      local: boolean;
      requirements: { name: string; changes: { id: string; op: string }[] }[];
    };
    expect(trace.local).toBe(true);
    expect(trace.requirements.map((r) => r.name)).toEqual(["URL-safe slugs", "Maximum length"]);
    for (const r of trace.requirements) expect(r.changes.map((c) => [c.id, c.op])).toEqual([[change.id, "added"]]);
  }, 90_000);
});
