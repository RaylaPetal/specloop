import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "15";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-limits-test-"));
delete process.env.SPECLOOP_MAX_CHANGES;
delete process.env.SPECLOOP_MAX_CLAUDE;
delete process.env.SPECLOOP_MAX_CODEX;

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };

async function setup(name: string) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const app = api(store, engine);
  const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, name));
  const put = async (body: unknown) => {
    const res = await app.request("/api/settings/limits", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };
  const start = (n: number) =>
    Array.from({ length: n }, (_, i) => {
      const row = newChangeRow(project, `Add slugify ${i}`, "Add slugify", DEMO_PIPELINE);
      store.insertChange(row);
      return row.id;
    });
  /** Polls until every change is done; returns the most that ran at once, and when that first exceeded `mark`. */
  const watch = async (ids: string[], onTick?: (running: number) => void) => {
    let most = 0;
    const t0 = Date.now();
    for (;;) {
      const statuses = ids.map((id) => store.getChange(id)!.status);
      const running = statuses.filter((s) => s === "running").length;
      most = Math.max(most, running);
      onTick?.(running);
      if (statuses.every((s) => ["done", "failed", "needs_attention"].includes(s))) return { most, statuses };
      if (Date.now() - t0 > 120_000) throw new Error(`timeout: ${statuses}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return { store, engine, app, put, start, watch };
}

describe("run limits", () => {
  it("defaults to 3 changes and 2 sessions per agent, from settings", async () => {
    const { app } = await setup("defaults");
    expect(await (await app.request("/api/settings/limits")).json()).toEqual({
      changes: { value: 3, source: "default" },
      claude: { value: 2, source: "default" },
      codex: { value: 2, source: "default" },
    });
  });

  it("runs one change at a time at 1, and starts the queued ones when raised", async () => {
    const { put, start, engine, watch } = await setup("one");
    expect((await put({ changes: 1 })).json.changes).toEqual({ value: 1, source: "setting" });
    const ids = start(3);
    for (const id of ids) engine.enqueue(id);
    // Raise once the first is well under way: the other two start together.
    let raised = false;
    let mostAfter = 0;
    const r = await watch(ids, (running) => {
      if (!raised && running === 1) {
        raised = true;
        void put({ changes: 3 });
      } else if (raised) mostAfter = Math.max(mostAfter, running);
    });
    expect(r.statuses.every((s) => s === "done")).toBe(true);
    expect(mostAfter).toBeGreaterThanOrEqual(2);
  }, 150_000);

  it("never runs two at once while the limit is 1", async () => {
    const { put, start, engine, watch } = await setup("serial");
    await put({ changes: 1 });
    const ids = start(2);
    for (const id of ids) engine.enqueue(id);
    const r = await watch(ids);
    expect(r.statuses).toEqual(["done", "done"]);
    expect(r.most).toBe(1);
  }, 150_000);

  it("rejects values out of range, and reports and protects an environment value", async () => {
    const { put, app } = await setup("env");
    expect((await put({ changes: 0 })).status).toBe(400);
    expect((await put({ claude: 11 })).status).toBe(400);
    process.env.SPECLOOP_MAX_CODEX = "4";
    try {
      expect((await (await app.request("/api/settings/limits")).json()).codex).toEqual({ value: 4, source: "env" });
      const r = await put({ codex: 1 });
      expect(r.status).toBe(409);
      expect(r.json.error).toContain("SPECLOOP_MAX_CODEX");
      expect((await put({ claude: 5 })).json.claude).toEqual({ value: 5, source: "setting" });
    } finally {
      delete process.env.SPECLOOP_MAX_CODEX;
    }
  });
});
