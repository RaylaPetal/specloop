import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-open-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine } = await import("../src/engine.js");
const { seedDemo } = await import("../src/demo.js");
const { api } = await import("../src/api.js");

describe("open in editor", () => {
  it("reports a missing or failing editor instead of silently doing nothing", async () => {
    const store = new Store(openDb(":memory:"));
    const app = api(store, new Engine(store));
    const project = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "repo"));
    const open = async (editor: string) => {
      store.setSetting("editor", editor);
      const res = await app.request("/api/open", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: project.id }),
      });
      return { status: res.status, body: (await res.json()) as { error?: string; opened?: string } };
    };

    const missing = await open("definitely-not-an-editor-xyz");
    expect(missing.status).toBe(500);
    expect(missing.body.error).toMatch(/not found.*Settings/);

    const failing = await open("false");
    expect(failing.status).toBe(500);
    expect(failing.body.error).toMatch(/exited with code 1/);

    const ok = await open("true");
    expect(ok.status).toBe(200);
    expect(ok.body.opened).toBe(project.repoPath);
  });
});
