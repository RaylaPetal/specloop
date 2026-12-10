import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-sessions-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { DEMO_PIPELINE, seedDemo } = await import("../src/demo.js");
const { adapters } = await import("../src/agents/index.js");
const { claudeOptions, claudeUsage } = await import("../src/agents/claude.js");
const { codexConfig, codexUsage } = await import("../src/agents/codex.js");
const { expandVars, repoMcpServers, wantsDocs } = await import("../src/tools.js");
const { changeDocsBlock, diffBlock } = await import("../src/context.js");
const { outputJsonSchema } = await import("../src/schema.js");
const { git, COMMIT_ID } = await import("../src/shell.js");
import type { AgentRunRequest } from "../src/agents/types.js";
import type { SessionTools } from "../src/tools.js";
import type { AgentPhase, PipelineConfig } from "@specloop/shared";

const root = process.env.SPECLOOP_DATA!;
const temp = (name: string) => mkdtempSync(join(root, `${name}-`));
const put = (dir: string, rel: string, text: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const TOOLS: SessionTools = { mcpServers: {}, repoServers: {}, warnings: [], rtk: false, instructions: "" };
const req = (over: Partial<AgentRunRequest> = {}): AgentRunRequest => ({
  phase: "propose", cwd: "/r", additionalDirectories: [], systemPrompt: "S", prompt: "P", outputSchema: outputJsonSchema("propose"),
  config: { agent: "claude", model: "m", effort: "medium", maxTurns: null, budgetUsd: 2 }, docs: true, readOnly: false, signal: new AbortController().signal,
  meta: { changeSlug: "s", iteration: 0, changeDir: "d", changeType: "feature", depth: "full" }, onEvent: () => {}, ...over,
});
const runs = { fake: adapters.fake.run, claude: adapters.claude.run };
afterEach(() => {
  adapters.fake.run = runs.fake;
  adapters.claude.run = runs.claude;
});

describe("what a Claude session is given", () => {
  it("allows only the tools the step uses and no connectors of the user", () => {
    const o = claudeOptions(req(), TOOLS);
    expect(o.tools).toEqual(["Bash", "Read", "Grep", "Glob", "Edit", "Write"]);
    expect(o).toMatchObject({ strictMcpConfig: true, skills: [], settingSources: ["project"], maxBudgetUsd: 2 });
    expect(claudeOptions(req({ readOnly: true }), TOOLS).tools).toEqual(["Bash", "Read", "Grep", "Glob"]);
  });

  it("gives the three spec steps the same options, so a continued session finds its cache", () => {
    const of = (phase: AgentPhase) => claudeOptions(req({ phase, outputSchema: outputJsonSchema(phase), docs: wantsDocs("feature", phase) }), TOOLS);
    expect(of("design")).toEqual(of("propose"));
    expect(of("tasks")).toEqual(of("propose"));
    expect(new Set((["propose", "design", "tasks"] as const).map((p) => wantsDocs("bugfix", p)))).toEqual(new Set([true]));
  });

  it("lets Specloop's MCP server win over the repository's of the same name", () => {
    const o = claudeOptions(req(), { ...TOOLS, repoServers: { db: { type: "http", url: "u" }, codegraph: { command: "theirs" } }, mcpServers: { codegraph: { command: "ours", args: [] } } });
    expect(o.mcpServers).toEqual({ db: { type: "http", url: "u" }, codegraph: { type: "stdio", command: "ours", args: [] } });
  });
});

describe("the repository's .mcp.json", () => {
  it("expands variables and defaults, and leaves unset ones as written", () => {
    const missing = new Set<string>();
    expect(expandVars("${A}/${B:-b}/${A:-x}/${C}/$A", { A: "1" }, missing)).toBe("1/b/1/${C}/$A");
    expect([...missing]).toEqual(["C"]);
  });

  it("reads stdio and http servers, and warns about the rest", () => {
    const cwd = temp("mcp");
    put(cwd, ".mcp.json", JSON.stringify({ mcpServers: { a: { command: "${BIN:-run}", args: ["${T}"], env: { K: "${T}" } }, b: { type: "http", url: "https://x/${T}", headers: { Auth: "${NOPE}" } }, c: { foo: 1 } } }));
    const r = repoMcpServers(cwd, { T: "tok" });
    expect(r.servers).toEqual({ a: { type: "stdio", command: "run", args: ["tok"], env: { K: "tok" } }, b: { type: "http", url: "https://x/tok", headers: { Auth: "${NOPE}" } } });
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings.join()).toMatch(/"b" uses variables that aren't set: NOPE[\s\S]*"c" is left out/);
  });

  it("is a warning when broken and nothing when missing", () => {
    expect(repoMcpServers(temp("none"))).toEqual({ servers: {}, warnings: [] });
    const cwd = temp("broken");
    put(cwd, ".mcp.json", "{nope");
    expect(repoMcpServers(cwd)).toMatchObject({ servers: {}, warnings: [expect.stringMatching(/Couldn't read it/)] });
  });
});

describe("what a Codex session is given", () => {
  it("turns off the user's own servers and plugins, and every skill it would find itself", () => {
    const home = temp("codex-home");
    const cwd = temp("codex-repo");
    put(home, "config.toml", '[mcp_servers.mine]\ncommand = "x"\n[mcp_servers.mine.env]\nA = "1"\n[mcp_servers.shared]\ncommand = "y"\n');
    put(home, "skills/personal/SKILL.md", "x");
    put(cwd, ".agents/skills/openspec-apply-change/SKILL.md", "x");
    put(cwd, ".agents/skills/repo-skill/SKILL.md", "x");
    const { config, warnings } = codexConfig(cwd, { ...TOOLS, repoServers: { shared: { command: "repo" }, web: { type: "http", url: "u", headers: { A: "b" } }, old: { type: "sse", url: "u" } } }, home);
    expect(config).toMatchObject({
      features: { apps: false, plugins: false },
      mcp_servers: { mine: { enabled: false }, shared: { command: "repo", args: [] }, web: { url: "u", http_headers: { A: "b" } } },
      skills: { bundled: { enabled: false } },
    });
    const off = (config.skills as { config: { path: string }[] }).config.map((s) => s.path);
    expect(off).toContain(join(home, "skills/personal/SKILL.md"));
    expect(off).toContain(join(cwd, ".agents/skills/openspec-apply-change/SKILL.md"));
    expect(off).toContain(join(cwd, ".agents/skills/repo-skill/SKILL.md"));
    expect(warnings).toEqual([expect.stringMatching(/"old".*SSE/)]);
  });
});

describe("usage of one run", () => {
  it("counts Claude's cache writes as input and cache reads apart", () => {
    const usage = { input_tokens: 114, cache_creation_input_tokens: 227_575, cache_read_input_tokens: 8_350_794, output_tokens: 9 };
    expect(claudeUsage({ total_cost_usd: 0.75, usage })).toEqual({ costUsd: 0.75, tokensIn: 8_578_483, tokensCached: 8_350_794, tokensOut: 9 });
  });

  it("takes what the session was already charged off a running total", () => {
    const before = (costUsd: number) => ({ costUsd, tokensIn: 0, tokensCached: 0, tokensOut: 0 });
    expect(claudeUsage({ total_cost_usd: 1.9 }, before(0.57)).costUsd).toBeCloseTo(1.33);
    expect(claudeUsage({ total_cost_usd: 0.2 }, before(0.57)).costUsd).toBe(0.2);
  });

  it("doesn't count Codex's cached input or reasoning twice, nor a resumed thread's earlier turns", () => {
    const first = codexUsage({ input_tokens: 130_174, cached_input_tokens: 100_224, output_tokens: 662 });
    expect(first).toEqual({ costUsd: 0, tokensIn: 130_174, tokensCached: 100_224, tokensOut: 662 });
    expect(codexUsage({ input_tokens: 200_000, cached_input_tokens: 150_224, output_tokens: 900 }, first)).toEqual({ costUsd: 0, tokensIn: 69_826, tokensCached: 50_000, tokensOut: 238 });
    expect(codexUsage({ input_tokens: 10, cached_input_tokens: 5, output_tokens: 1 }, first)).toMatchObject({ tokensIn: 10, tokensCached: 5, tokensOut: 1 });
  });
});

describe("what comes with the prompt", () => {
  it("includes whole documents up to the limit and lists the rest", async () => {
    const dir = temp("docs");
    put(dir, "proposal.md", "PROPOSAL");
    put(dir, "design.md", "DESIGN");
    put(dir, "specs/a/spec.md", "SPEC");
    put(dir, "tasks.md", "TASKS");
    put(dir, "exploration.md", "EXPLORATION");
    const small = await changeDocsBlock(dir, "openspec/changes/x");
    expect(small.match(/TASKS|SPEC|DESIGN|PROPOSAL|EXPLORATION/g)).toEqual(["TASKS", "SPEC", "DESIGN", "PROPOSAL"]);
    expect(small).not.toContain("Too long");
    for (const f of ["proposal.md", "design.md", "specs/a/spec.md"]) put(dir, f, f[0].repeat(30_000));
    const big = await changeDocsBlock(dir, "openspec/changes/x");
    expect(big).toContain("s".repeat(30_000));
    expect(big).toContain("Too long to include here, read them yourself:\n- `openspec/changes/x/design.md`\n- `openspec/changes/x/proposal.md`");
    expect(big.length).toBeLessThan(62_000);
  });

  it("gives the review the diff, or the changed files when it is long", async () => {
    const cwd = temp("diff");
    await git(cwd, ["init", "-q"]);
    const commit = () => git(cwd, ["add", "-A"]).then(() => git(cwd, [...COMMIT_ID, "commit", "-q", "-m", "x"]));
    put(cwd, "a.txt", "one\n");
    await commit();
    const base = await git(cwd, ["rev-parse", "HEAD"]);
    put(cwd, "a.txt", "two\n");
    put(cwd, "openspec/changes/x/tasks.md", "HIDDEN");
    await commit();
    const small = await diffBlock(cwd, base);
    expect(small).toContain("+two");
    expect(small).not.toContain("HIDDEN");
    const stat = await diffBlock(cwd, base, 20);
    expect(stat).toMatch(/a\.txt \|/);
    expect(stat).not.toContain("+two");
  });
});

describe("sessions and usage through a run", () => {
  const pipeline = (effort: Partial<Record<AgentPhase, "low" | "high">> = {}, proposalGate = false): PipelineConfig => ({
    ...DEMO_PIPELINE,
    phases: Object.fromEntries(
      Object.entries(DEMO_PIPELINE.phases).map(([k, v]) => [k, ["explore", "propose", "design", "tasks"].includes(k) ? { ...v, agent: "claude", model: "m", effort: effort[k as AgentPhase] ?? "medium" } : v]),
    ) as PipelineConfig["phases"],
    loop: { ...DEMO_PIPELINE.loop, proposalGate, approvalGate: true },
  });
  /** Claude stub: the scripted agent's work, reporting a running total of cost for the session it continues. */
  function stub(totals: Record<string, number>, fail?: AgentPhase) {
    const seen: AgentRunRequest[] = [];
    let failed = false;
    adapters.claude.run = async (r) => {
      seen.push(r);
      const out = await runs.fake(r);
      const sessionId = r.resumeSessionId ?? `s${seen.length}`;
      const u = claudeUsage({ total_cost_usd: totals[r.phase], usage: { input_tokens: 10, output_tokens: 1 } }, r.sessionUsage);
      if (r.phase === fail && !failed) {
        failed = true;
        throw Object.assign(new Error("boom"), { partial: { sessionId, ...u } });
      }
      return { ...out, sessionId, ...u };
    };
    return seen;
  }
  async function start(p: PipelineConfig, explore = false) {
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const project = await seedDemo(store, join(root, `demo-${Math.random().toString(36).slice(2, 8)}`));
    const row = newChangeRow(project, "Session", "Add slugify", p, explore);
    store.insertChange(row);
    engine.enqueue(row.id);
    const wait = async (statuses = ["done", "failed", "needs_attention", "awaiting_approval"]) => {
      for (let i = 0; i < 1500; i++) {
        const c = store.getChange(row.id)!;
        if (statuses.includes(c.status)) return c;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error("timeout");
    };
    return { store, engine, id: row.id, wait };
  }

  it("charges each step of a shared session for itself", async () => {
    const seen = stub({ propose: 0.57, design: 1.9, tasks: 3.03 });
    const { store, id, wait } = await start(pipeline());
    const c = await wait();
    expect(c.error).toMatch(/Spec ready/);
    expect(seen.map((r) => r.resumeSessionId)).toEqual([undefined, "s1", "s1"]);
    const costs = store.listRuns(id).map((r) => r.costUsd);
    [0.57, 1.33, 1.13].forEach((v, i) => expect(costs[i]).toBeCloseTo(v));
    expect(c.costUsd).toBeCloseTo(3.03);
  }, 60_000);

  it("records what a failed attempt spent on the run, and starts the retry fresh", async () => {
    const seen = stub({ propose: 0.5, design: 0.8, tasks: 1 }, "design");
    const { store, id, wait } = await start(pipeline());
    const c = await wait();
    // Design: 0.3 in the failed continued attempt, then a new session at 0.8. Tasks continues that one.
    expect(seen.map((r) => r.resumeSessionId)).toEqual([undefined, "s1", undefined, "s3"]);
    const costs = store.listRuns(id).map((r) => r.costUsd);
    [0.5, 1.1, 0.2].forEach((v, i) => expect(costs[i]).toBeCloseTo(v));
    expect(c.costUsd).toBeCloseTo(costs.reduce((a, b) => a + b, 0));
  }, 60_000);

  it("starts a new session for another effort, after Explore, and after 50 minutes", async () => {
    const seen = stub({ explore: 1, propose: 1, design: 1, tasks: 1 });
    const { store, engine, id, wait } = await start(pipeline({ design: "high" }, true), true);
    await wait();
    await engine.approve(id, "go");
    await wait();
    expect(seen.map((r) => r.resumeSessionId)).toEqual([undefined, undefined]);
    await engine.approve(id);
    await wait();
    expect(seen.map((r) => r.resumeSessionId)).toEqual([undefined, undefined, undefined, undefined]);
    const tasks = store.listRuns(id).at(-1)!;
    const session = (engine as unknown as { specSession(id: string, p: AgentPhase, c: object, key: string): string | undefined }).specSession.bind(engine);
    const cfg = { agent: "claude", model: "m", effort: "medium" };
    const key = store.getChangeRow(id)!.state.sessionKey;
    expect(session(id, "tasks", cfg, key)).toBe(tasks.sessionId);
    expect(session(id, "tasks", cfg, "other instructions")).toBeUndefined();
    store.finishRun(tasks.id, { status: "succeeded" });
    store.db.$client.prepare("UPDATE phase_runs SET ended_at = ? WHERE id = ?").run(Date.now() - 51 * 60_000, tasks.id);
    expect(session(id, "tasks", cfg, key)).toBeUndefined();
  }, 60_000);

  it("hands notes to later steps, cut to 3,000 characters, and drops those of the steps that run again", async () => {
    const prompts: Record<string, string> = {};
    adapters.fake.run = async (r) => {
      prompts[r.phase] = r.prompt;
      const out = await runs.fake(r);
      const notes = { propose: "REUSE normalizeTitle() ", tests: "T".repeat(5000) }[r.phase as "propose"];
      return notes ? { ...out, output: { ...(out.output as object), handoff: notes } } : out;
    };
    const { store, engine, id, wait } = await start({ ...DEMO_PIPELINE, loop: { ...DEMO_PIPELINE.loop, proposalGate: false } });
    const c = await wait();
    expect(c.status).toBe("done");
    expect(prompts.implement).toContain("REUSE normalizeTitle()");
    expect(prompts.implement).toContain("- [ ] 1.1 Implement slugify");
    expect(prompts.implement).toContain("#### Scenario: Truncation");
    expect(prompts.review).toContain("+export function slugify");
    expect(store.getChangeRow(id)!.state.handoff.tests).toHaveLength(3000);
    engine.retryFrom(id, "tests");
    engine.pause(id);
    expect(store.getChangeRow(id)!.state.handoff).toEqual({ propose: "REUSE normalizeTitle()" });
  }, 60_000);
});
