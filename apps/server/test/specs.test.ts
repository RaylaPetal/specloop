import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-specs-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const { git } = await import("../src/shell.js");
const { adapters } = await import("../src/agents/index.js");
const { parseSpec, rankRelated } = await import("../src/specs.js");
const { ensureOpenSpec } = await import("../src/openspec.js");
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
const ID = ["-c", "user.name=t", "-c", "user.email=t@localhost"];

const proposePrompts = new Map<string, string>();
const run = adapters.fake.run.bind(adapters.fake);
adapters.fake.run = (req) => {
  if (req.phase === "propose") proposePrompts.set(req.meta.changeSlug, req.prompt);
  return run(req);
};

const spec = (purpose: string | null, reqs: string[]) =>
  `# Spec\n\n${purpose === null ? "" : `## Purpose\n${purpose}\n\n`}## Requirements\n\n${reqs.map((r) => `### Requirement: ${r}\nText.\n\n#### Scenario: s\n- **WHEN** x\n- **THEN** y\n`).join("\n")}`;

describe("parsing a spec", () => {
  it("reads the purpose and requirement names", () => {
    expect(parseSpec("collar/leash", spec("Keeps the pet\nclose by.", ["Leash length", "Retract on pull"]))).toEqual({
      path: "collar/leash",
      purpose: "Keeps the pet\nclose by.",
      requirements: ["Leash length", "Retract on pull"],
    });
  });
  it("copes with a missing Purpose and no requirements", () => {
    expect(parseSpec("x", "# Nothing here\n")).toEqual({ path: "x", purpose: "", requirements: [] });
    expect(parseSpec("y", spec(null, ["Only one"]))).toEqual({ path: "y", purpose: "", requirements: ["Only one"] });
  });
});

describe("ranking related capabilities", () => {
  const caps = [
    { path: "billing", purpose: "Invoices and payments.", requirements: ["Charge a card"] },
    { path: "collar/leash", purpose: "Leash behaviour.", requirements: ["Leash length"] },
    { path: "outfit", purpose: "Clothes the pet wears, including a leash attachment.", requirements: ["Strip pieces"] },
    { path: "notifications", purpose: "Emails.", requirements: ["Send a leash alert"] },
  ];
  it("weighs path over requirement names over purpose", () => {
    expect(rankRelated(caps, "Change how leashes retract").map((c) => c.path)).toEqual(["collar/leash", "notifications", "outfit"]);
  });
  it("returns nothing when no word matches", () => {
    expect(rankRelated(caps, "Rewrite the build scripts")).toEqual([]);
  });
  it("keeps at most the limit", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ path: `area${i}/leash`, purpose: "", requirements: [] }));
    expect(rankRelated(many, "leash")).toHaveLength(8);
  });
});

async function project(name: string, local = false) {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const app = api(store, engine);
  const p = await seedDemo(store, join(process.env.SPECLOOP_DATA!, name));
  await ensureOpenSpec(p.repoPath);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(p.repoPath, path)), { recursive: true });
    writeFileSync(join(p.repoPath, path), text);
  };
  write("openspec/specs/collar/leash/spec.md", spec("How the leash behaves.", ["Leash length", "Retract on pull"]));
  write("openspec/specs/billing/spec.md", spec("Invoices.", ["Charge a card"]));
  if (local) write(".gitignore", "node_modules\njunit.xml\nopenspec/\n.claude/\n.agents/\n.codex/\n");
  await git(p.repoPath, ["add", "-A"]);
  await git(p.repoPath, [...ID, "commit", "-q", "-m", "specs"]);
  const get = async (path: string) => {
    const res = await app.request(`/api${path}`);
    return { status: res.status, json: (await res.json()) as any };
  };
  return { store, engine, app, project: p, write, get };
}

describe("project specs routes", () => {
  it("lists capabilities from the base branch, whatever is checked out, and serves one", async () => {
    const { get, project: p } = await project("git");
    await git(p.repoPath, ["checkout", "-q", "-b", "other"]);
    await git(p.repoPath, ["rm", "-rq", "openspec/specs/billing"]);
    await git(p.repoPath, [...ID, "commit", "-q", "-m", "drop billing on a branch"]);
    const list = await get(`/projects/${p.id}/specs`);
    expect(list.json.local).toBe(false);
    expect(list.json.capabilities).toEqual([
      { path: "billing", purpose: "Invoices.", requirements: ["Charge a card"] },
      { path: "collar/leash", purpose: "How the leash behaves.", requirements: ["Leash length", "Retract on pull"] },
    ]);
    const one = await get(`/projects/${p.id}/specs/collar/leash`);
    expect(one.json.text).toContain("### Requirement: Retract on pull");
    expect((await get(`/projects/${p.id}/specs/nope`)).status).toBe(404);
  });

  it("reads local specs from the checkout and notices edits", async () => {
    const { get, write, project: p } = await project("local", true);
    const first = await get(`/projects/${p.id}/specs`);
    expect(first.json.local).toBe(true);
    expect(first.json.capabilities.map((c: any) => c.path)).toEqual(["billing", "collar/leash"]);
    await new Promise((r) => setTimeout(r, 20));
    write("openspec/specs/outfit/spec.md", spec("Clothes.", ["Strip pieces"]));
    expect((await get(`/projects/${p.id}/specs`)).json.capabilities.map((c: any) => c.path)).toEqual(["billing", "collar/leash", "outfit"]);
  });

  it("returns an empty list for a project without specs", async () => {
    const store = new Store(openDb(":memory:"));
    const app = api(store, new Engine(store));
    const p = await seedDemo(store, join(process.env.SPECLOOP_DATA!, "none"));
    const res = await (await app.request(`/api/projects/${p.id}/specs`)).json();
    expect(res.capabilities).toEqual([]);
  });
});

describe("related capabilities in the prompts", () => {
  it("lists the related ones in propose, and says when none matched", async () => {
    const { store, engine, project: p } = await project("prompt");
    const until = async (id: string) => {
      while (!["done", "failed", "needs_attention"].includes(store.getChange(id)!.status)) await new Promise((r) => setTimeout(r, 50));
    };
    const a = newChangeRow(p, "Retract the leash on pull", "The leash should retract when pulled.", DEMO_PIPELINE);
    store.insertChange(a);
    engine.enqueue(a.id);
    await until(a.id);
    const prompt = proposePrompts.get(a.slug)!;
    expect(prompt).toContain("## Related capabilities");
    expect(prompt).toContain("- `openspec/specs/collar/leash/spec.md`: How the leash behaves.\n  Requirements: Leash length; Retract on pull");
    expect(prompt).not.toContain("openspec/specs/billing/spec.md");

    const b = newChangeRow(p, "Add slugify utility", "Add slugify", DEMO_PIPELINE);
    store.insertChange(b);
    engine.enqueue(b.id);
    await until(b.id);
    expect(proposePrompts.get(b.slug)).toContain("No existing capability looked related to this request by name. You may still search `openspec/specs/` yourself.");
  }, 150_000);
});
