import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
// These tests run straight through; the proposal checkpoint has its own test.
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
const { git } = await import("../src/shell.js");
const { gateOf } = await import("@specloop/shared");
import type { StreamMessage } from "@specloop/shared";

async function waitFor(store: InstanceType<typeof Store>, id: string, statuses: string[], ms = 60_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const c = store.getChange(id)!;
    if (statuses.includes(c.status)) return c;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout; status=${store.getChange(id)!.status}`);
}

/**
 * Watches every change the store emits: a waiting change must carry an open checkpoint, a running one none.
 * Returns the problems seen.
 */
function watchCheckpoints(store: InstanceType<typeof Store>) {
  const problems: string[] = [];
  store.bus.on("message", (m: StreamMessage) => {
    if (m.type !== "change") return;
    const { status, checkpoint } = m.change;
    if ((status === "awaiting_approval" || status === "needs_attention") && !checkpoint) problems.push(`${status} without a checkpoint`);
    if (status === "running" && checkpoint) problems.push(`running with an open ${checkpoint.kind} checkpoint`);
  });
  return problems;
}

describe("engine with scripted agent", () => {
  it("runs spec → locked tests → fix loop with lock enforcement + escalation → review", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "demo-repo"));
    const row = newChangeRow(project, "Add slugify utility", "Add a slugify(text) helper", DEMO_PIPELINE);
    store.insertChange(row);
    engine.enqueue(row.id);

    const done = await waitFor(store, row.id, ["done", "failed", "needs_attention"]);
    const events = store.listEvents(row.id);
    expect(done.error).toBe("");
    expect(done.status).toBe("done");
    expect(done.iteration).toBe(3);

    // iteration 2 tampered with a locked test → reverted
    expect(events.some((e) => e.title.startsWith("Locked tests were modified"))).toBe(true);
    // same failure twice → escalation
    expect(events.some((e) => e.title.startsWith("Stalled"))).toBe(true);

    const runs = store.listTestRuns(row.id);
    const byIter = (i: number) => runs.filter((r) => r.iteration === i);
    expect(byIter(1).every((r) => !r.passed)).toBe(true);
    expect(byIter(2).every((r) => !r.passed)).toBe(true);
    expect(byIter(3)).toHaveLength(3);
    expect(byIter(3).every((r) => r.passed)).toBe(true);
    expect(byIter(3)[0].results.length).toBe(5); // parsed from JUnit

    // The tests were labelled and passed the red-before-green check (the file fails to load: met by file).
    expect(store.getChangeRow(row.id)!.state.testLabels).toHaveLength(5);
    const check = store.listRuns(row.id).find((r) => r.phase === "tests" && r.agent === "system")!;
    const checks = (check.output as { checks: { result: string; by: string }[] }).checks;
    expect(checks).toHaveLength(5);
    expect(checks.every((c) => c.result === "met" && c.by === "file")).toBe(true);
    expect(events.some((e) => e.title === "Red-before-green check passed")).toBe(true);

    // locked test file in the branch is identical to the lock commit
    const diff = await git(done.worktreePath, ["diff", done.lockCommit, "HEAD", "--", "test/"]);
    expect(diff).toBe("");
    expect(store.listDecisions(row.id).length).toBeGreaterThan(0);

    // OpenSpec: validated before tests, archived on success with its delta applied to the main specs.
    expect(events.some((e) => e.title === "OpenSpec validation passed")).toBe(true);
    expect(events.some((e) => e.title === "Archived the OpenSpec change")).toBe(true);
    expect(existsSync(join(done.worktreePath, "openspec/specs/slugify/spec.md"))).toBe(true);
    expect(existsSync(join(done.worktreePath, "openspec/changes", done.slug))).toBe(false);
    const archived = readdirSync(join(done.worktreePath, "openspec/changes/archive")).find((d) => d.endsWith(`-${done.slug}`));
    expect(readFileSync(join(done.worktreePath, "openspec/changes/archive", archived!, "tasks.md"), "utf8")).toContain("- [x] 1.1");
    // The spec phases were given OpenSpec's own instructions.
    expect(store.listRuns(row.id).find((r) => r.phase === "propose")?.status).toBe("succeeded");
  }, 90_000);

  it("pauses at the approval gate and resumes on approve", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "demo-repo"));
    const pipeline = { ...DEMO_PIPELINE, loop: { ...DEMO_PIPELINE.loop, approvalGate: true } };
    const problems = watchCheckpoints(store);
    const row = newChangeRow(project, "Gate test", "Add slugify", pipeline);
    store.insertChange(row);
    engine.enqueue(row.id);
    const gated = await waitFor(store, row.id, ["awaiting_approval", "failed"]);
    expect(gated.status).toBe("awaiting_approval");
    expect(gated.phase).toBe("tests");
    expect(gated.checkpoint).toMatchObject({ kind: "tasks", answeredAt: null, answer: "" });
    expect(gateOf(gated)).toBe("tasks");
    engine.approve(row.id);
    const running = await waitFor(store, row.id, ["running", "done", "failed", "needs_attention"]);
    expect(running.checkpoint).toBeNull();
    const done = await waitFor(store, row.id, ["done", "failed", "needs_attention"]);
    expect(done.status).toBe("done");
    expect(done.checkpoint).toBeNull();
    expect(store.listCheckpoints(row.id).map((c) => [c.kind, c.answer])).toEqual([["tasks", "approved"]]);
    expect(problems).toEqual([]);
  }, 90_000);

  it("explores, then pauses on the proposal until accepted, taking edits and requested changes", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "demo-repo"));
    const problems = watchCheckpoints(store);
    const row = newChangeRow(project, "Explore test", "Add slugify", DEMO_GATED, true);
    store.insertChange(row);
    engine.enqueue(row.id);
    const dir = (c: { worktreePath: string; slug: string }) => join(c.worktreePath, "openspec/changes", c.slug);

    // Exploration, then a stop before the proposal.
    let c = await waitFor(store, row.id, ["awaiting_approval", "failed", "needs_attention"]);
    expect(gateOf(c)).toBe("exploration");
    expect(readFileSync(join(dir(c), "exploration.md"), "utf8")).toContain("## Recommendation");
    expect(existsSync(join(dir(c), "proposal.md"))).toBe(false);
    engine.approve(row.id, "Default maxLength is 60.");

    // Proposal written, stopped for review.
    c = await waitFor(store, row.id, ["awaiting_approval", "failed", "needs_attention"]);
    expect(gateOf(c)).toBe("proposal");
    expect(store.getChangeRow(row.id)!.state.exploreNotes).toBe("Default maxLength is 60.");
    expect(store.listRuns(row.id).some((r) => r.phase === "design")).toBe(false);

    // The maintainer edits the proposal: committed on the branch.
    await engine.saveDoc(row.id, "proposal.md", "# Edited\n");
    expect(await git(c.worktreePath, ["log", "-1", "--format=%s"])).toContain("proposal.md edited by the maintainer");
    await expect(engine.saveDoc(row.id, "../../../package.json", "x")).rejects.toThrow(/Not a document/);

    // Asking for changes reruns the proposal agent and stops again, at a new proposal checkpoint.
    const firstProposal = c.checkpoint!;
    engine.requestProposalChanges(row.id, "Mention the CLI.");
    expect(store.listCheckpoints(row.id).find((k) => k.id === firstProposal.id)).toMatchObject({ answer: "changes_requested" });
    c = await waitFor(store, row.id, ["awaiting_approval", "failed", "needs_attention"]);
    expect(gateOf(c)).toBe("proposal");
    expect(c.checkpoint!.id).not.toBe(firstProposal.id);
    expect(store.listRuns(row.id).filter((r) => r.phase === "propose")).toHaveLength(2);
    expect(store.getChangeRow(row.id)!.state.feedback).toBe("");

    engine.approve(row.id);
    const done = await waitFor(store, row.id, ["done", "failed", "needs_attention"]);
    expect(done.error).toBe("");
    expect(done.status).toBe("done");
    const archived = readdirSync(join(done.worktreePath, "openspec/changes/archive")).find((d) => d.endsWith(`-${done.slug}`));
    expect(existsSync(join(done.worktreePath, "openspec/changes/archive", archived!, "exploration.md"))).toBe(true);

    // The change's details list its checkpoints oldest first, each with when it opened and was answered.
    const history = store.listCheckpoints(row.id);
    expect(history.map((k) => [k.kind, k.answer])).toEqual([
      ["exploration", "approved"],
      ["proposal", "changes_requested"],
      ["proposal", "approved"],
    ]);
    for (const [i, k] of history.entries()) {
      expect(k.answeredAt).toBeGreaterThanOrEqual(k.openedAt);
      if (i) expect(k.openedAt).toBeGreaterThanOrEqual(history[i - 1].answeredAt!);
    }
    expect(done.checkpoint).toBeNull();
    expect(problems).toEqual([]);
  }, 90_000);
});
