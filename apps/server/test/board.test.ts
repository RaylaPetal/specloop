import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Slow enough to watch the steps go by.
process.env.FAKE_DELAY_MS = "60";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-board-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };

describe("the board's live line", () => {
  it("shows the running agent's latest step, changing over time, and nothing once it stops", async () => {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "live"));
    const row = newChangeRow(project, "Add slugify utility", "Add slugify", DEMO_PIPELINE);
    store.insertChange(row);
    engine.enqueue(row.id);
    const seen = new Set<string>();
    const start = Date.now();
    let last: any;
    while (Date.now() - start < 90_000) {
      last = ((await (await app.request("/api/changes")).json()) as any[]).find((c) => c.id === row.id);
      if (last.status === "running" && last.lastStep) {
        expect(["tool", "command", "file"]).toContain(last.lastStep.kind);
        seen.add(last.lastStep.title);
      }
      if (["done", "failed", "needs_attention"].includes(last.status)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(last.status).toBe("done");
    expect(seen.size).toBeGreaterThan(2);
    expect([...seen].some((t) => t.startsWith("$ "))).toBe(true);
    expect([...seen].some((t) => t.includes("src/slugify.js"))).toBe(true);
    expect(last.lastStep).toBeNull();
  }, 120_000);
});
