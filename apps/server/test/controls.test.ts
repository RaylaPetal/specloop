import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-controls-test-"));

const { openDb, emptyState } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { buildPrompt } = await import("../src/prompts.js");
const { api } = await import("../src/api.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
import type { StreamMessage } from "@specloop/shared";

/** Every waiting change the store emits must carry an open checkpoint; returns the ones that didn't. */
function watchCheckpoints(store: InstanceType<typeof Store>) {
  const problems: string[] = [];
  store.bus.on("message", (m: StreamMessage) => {
    if (m.type === "change" && ["awaiting_approval", "needs_attention"].includes(m.change.status) && !m.change.checkpoint)
      problems.push(`${m.change.status} without a checkpoint`);
  });
  return problems;
}

async function waitFor(store: InstanceType<typeof Store>, id: string, statuses: string[]) {
  const start = Date.now();
  while (Date.now() - start < 60_000) {
    const c = store.getChange(id)!;
    if (statuses.includes(c.status)) return c;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout; status=${store.getChange(id)!.status}`);
}

describe("run controls", () => {
  it("stops at the cost cap, and resuming allows another cap's worth", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "a"));
    const problems = watchCheckpoints(store);
    // The scripted agent reports $0.01 per step: a $0.015 cap stops after the second step.
    const row = newChangeRow(project, "Capped", "Add slugify", { ...DEMO_PIPELINE, loop: { ...DEMO_PIPELINE.loop, maxCostUsd: 0.015 } });
    store.insertChange(row);
    engine.enqueue(row.id);

    const first = await waitFor(store, row.id, ["needs_attention", "done", "failed"]);
    expect(first.status).toBe("needs_attention");
    expect(first.error).toMatch(/cost cap/);
    expect(first.phase).toBe("tasks");
    expect(first.checkpoint).toMatchObject({ kind: "needs_you", answeredAt: null });

    engine.resume(row.id);
    expect(store.listCheckpoints(row.id)[0]).toMatchObject({ id: first.checkpoint!.id, answer: "resumed" });
    const second = await waitFor(store, row.id, ["needs_attention", "done", "failed"]);
    expect(second.status).toBe("needs_attention");
    expect(second.phase).not.toBe("tasks"); // got further before stopping again
    expect(second.checkpoint).toMatchObject({ kind: "needs_you", answeredAt: null });
    expect(second.checkpoint!.id).not.toBe(first.checkpoint!.id);
    expect(problems).toEqual([]);
  }, 90_000);

  it("passes the rerun instruction to every phase of the rerun, and lists changed files", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "b"));
    const row = newChangeRow(project, "Rerun", "Add slugify", DEMO_PIPELINE);
    store.insertChange(row);
    engine.enqueue(row.id);
    await waitFor(store, row.id, ["done"]);

    const files = (await (await app.request(`/api/changes/${row.id}/files`)).json()) as { path: string; added: number; test: boolean }[];
    expect(files.find((f) => f.path === "src/slugify.js")?.added).toBeGreaterThan(0);
    expect(files.some((f) => f.test)).toBe(true);
    expect(files.some((f) => f.path.startsWith("openspec/"))).toBe(false);

    expect((await app.request(`/api/changes/${row.id}/retry`, { method: "POST", body: JSON.stringify({ phase: "review", instruction: "Check the CLI too." }) })).status).toBe(200);
    const state = store.getChangeRow(row.id)!.state;
    expect(state.instruction).toBe("Check the CLI too.");
    const prompt = buildPrompt("review", { project, change: store.getChange(row.id)!, state, decisions: [], baseCommit: "", guide: "" });
    expect(prompt).toContain("Maintainer's instruction for this rerun");
    expect(prompt).toContain("Check the CLI too.");
    await waitFor(store, row.id, ["done"]);

    // A rerun without an instruction drops the old one.
    engine.retryFrom(row.id, "review");
    expect(store.getChangeRow(row.id)!.state.instruction).toBe("");
    expect(buildPrompt("review", { project, change: store.getChange(row.id)!, state: emptyState(), decisions: [], baseCommit: "", guide: "" })).not.toContain("instruction for this rerun");
    await waitFor(store, row.id, ["done"]);
  }, 90_000);
});
