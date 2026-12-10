import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";

const root = mkdtempSync(join(tmpdir(), "specloop-profiles-test-"));
process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_DATA = root;
// The maintainer's own skills are read from the home folder.
process.env.HOME = process.env.USERPROFILE = join(root, "home");
process.env.CODEX_HOME = join(root, "home", ".codex");

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { DEMO_PIPELINE, seedDemo } = await import("../src/demo.js");
const { api } = await import("../src/api.js");
const { adapters } = await import("../src/agents/index.js");
const { describeTool } = await import("../src/agents/claude.js");
const { codexStep } = await import("../src/agents/codex.js");
const { frontMatter, repoSkills, userSkills } = await import("../src/skills.js");
const { profileFor, projectProfiles, saveProfile } = await import("../src/profiles.js");
const { SYSTEM_PROMPT, systemPromptFor } = await import("../src/prompts.js");
const { git } = await import("../src/shell.js");
const { AGENT_PHASES, AGENT_ROLE_INFO, AGENT_ROLES, EMPTY_PROFILE, roleOf } = await import("@specloop/shared");
import type { AgentRunRequest } from "../src/agents/types.js";
import type { AgentProfilesView, ChangeDetail, PipelineConfig, StreamMessage } from "@specloop/shared";

const put = (dir: string, rel: string, text: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const skill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\nBody\n`;
put(process.env.HOME, ".claude/skills/sql/SKILL.md", skill("sql", "Write migrations"));
put(process.env.HOME, ".agents/skills/deploy/SKILL.md", skill("deploy", "Ship it"));

const runs = { fake: adapters.fake.run, claude: adapters.claude.run };
afterEach(() => {
  adapters.fake.run = runs.fake;
  adapters.claude.run = runs.claude;
});

async function setup() {
  const store = new Store(openDb(":memory:"));
  const engine = new Engine(store);
  const project = await seedDemo(store, join(root, `demo-${Math.random().toString(36).slice(2, 8)}`));
  const app = api(store, engine);
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await app.request(`/api${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: (await r.json()) as never };
  };
  const start = (pipeline: PipelineConfig) => {
    const row = newChangeRow(project, "Slugs", "Add slugify", pipeline);
    store.insertChange(row);
    engine.enqueue(row.id);
    return row.id;
  };
  const wait = async (id: string) => {
    for (let i = 0; i < 1500; i++) {
      const c = store.getChange(id)!;
      if (["done", "failed", "needs_attention", "awaiting_approval"].includes(c.status)) return c;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error("timeout");
  };
  return { store, engine, project, call, start, wait };
}
const straight: PipelineConfig = { ...DEMO_PIPELINE, loop: { ...DEMO_PIPELINE.loop, proposalGate: false, approvalGate: false } };

describe("skills", () => {
  it("reads name and description in every form front matter writes them", () => {
    expect(frontMatter(skill("a", '"Quoted: yes"'))).toEqual({ name: "a", description: "Quoted: yes" });
    expect(frontMatter("---\nname: b\ndescription: >-\n  First line\n  second line\nlicense: MIT\n---\n")).toEqual({ name: "b", description: "First line second line" });
    expect(frontMatter("No front matter")).toEqual({ name: "", description: "" });
  });

  it("lists both repository folders once per name, without the OpenSpec ones", () => {
    const repo = mkdtempSync(join(root, "repo-"));
    put(repo, ".claude/skills/one/SKILL.md", skill("one", "From claude"));
    put(repo, ".agents/skills/one/SKILL.md", skill("one", "From agents"));
    put(repo, ".agents/skills/two/SKILL.md", "Just text");
    put(repo, ".claude/skills/openspec-propose/SKILL.md", skill("openspec-propose", "x"));
    put(repo, ".claude/skills/notes/readme.md", "x");
    expect(repoSkills(repo)).toEqual([
      { id: "repo:one", name: "one", description: "From claude", source: "repo", path: ".claude/skills/one/SKILL.md" },
      { id: "repo:two", name: "two", description: "", source: "repo", path: ".agents/skills/two/SKILL.md" },
    ]);
    expect(repoSkills(join(root, "nowhere"))).toEqual([]);
    expect(userSkills().map((s) => s.id)).toEqual(["user:deploy", "user:sql"]);
  });
});

describe("profiles", () => {
  it("gives each step to one role", () => {
    expect(AGENT_PHASES.map(roleOf)).toEqual(["spec", "spec", "spec", "spec", "tests", "implement", "review"]);
    expect(AGENT_ROLES.flatMap((r) => AGENT_ROLE_INFO[r].phases)).toEqual([...AGENT_PHASES]);
  });

  it("joins the global and the project's, per role", async () => {
    const { store, project } = await setup();
    put(project.repoPath, ".claude/skills/style/SKILL.md", skill("style", "House style"));
    put(project.repoPath, ".claude/skills/noisy/SKILL.md", skill("noisy", "Not for tests"));
    saveProfile(store, null, "tests", { instructions: "Use vitest", skills: ["user:sql"], skillsOff: [] });
    saveProfile(store, project, "tests", { instructions: "Use node:test", skills: ["user:deploy", "user:sql", "user:gone"], skillsOff: ["repo:noisy"] });
    const p = store.getProject(project.id)!;
    const given = profileFor(store, p, "tests", p.repoPath);
    expect(given).toMatchObject({ global: "Use vitest", project: "Use node:test", missing: ["gone"] });
    expect(given.skills.map((s) => s.id)).toEqual(["repo:style", "user:sql", "user:deploy"]);
    const text = systemPromptFor("tests", given);
    expect(text.startsWith(SYSTEM_PROMPT)).toBe(true);
    expect(text.indexOf("Use vitest")).toBeLessThan(text.indexOf("Use node:test"));
    expect(text).toContain("- **style**: House style (`.claude/skills/style/SKILL.md`)");
    const other = profileFor(store, p, "review", p.repoPath);
    expect(other).toMatchObject({ global: "", project: "", missing: [] });
    expect(other.skills.map((s) => s.name)).toEqual(["noisy", "style"]);
    expect(systemPromptFor("review", { global: "", project: "", skills: [] })).toBe(SYSTEM_PROMPT);
  });

  it("reads an older database as empty", () => {
    const file = join(root, "old.db");
    openDb(file).$client.close();
    const raw = new Database(file);
    raw.exec("ALTER TABLE projects DROP COLUMN agent_profiles");
    raw.prepare("INSERT INTO projects (id, name, repo_path, base_branch, extra_repos, created_at) VALUES ('p', 'P', '/r', 'main', '[]', 1)").run();
    raw.close();
    const p = new Store(openDb(file)).getProject("p")!;
    expect(p.agentProfiles).toBeNull();
    expect(projectProfiles(p).spec).toEqual(EMPTY_PROFILE);
  });
});

describe("what an agent gets in a run", () => {
  it("gives the instructions to the right role only, the same to Claude as to the others, and warns about a missing skill", async () => {
    const { store, project, start, wait } = await setup();
    saveProfile(store, null, "spec", { instructions: "SPEC RULE", skills: ["user:sql", "user:gone"], skillsOff: [] });
    saveProfile(store, project, "tests", { instructions: "TEST RULE", skills: [], skillsOff: [] });
    const seen: AgentRunRequest[] = [];
    adapters.fake.run = adapters.claude.run = async (r) => (seen.push(r), runs.fake(r));
    const phases = { ...straight.phases, propose: { ...straight.phases.propose, agent: "claude" as const, model: "m" } };
    const id = start({ ...straight, phases });
    expect((await wait(id)).status).toBe("done");
    const system = (p: string) => seen.find((r) => r.phase === p)!.systemPrompt;
    for (const p of ["propose", "design", "tasks"]) expect(system(p)).toContain("SPEC RULE");
    expect(system("design")).toBe(system("propose"));
    expect(system("propose")).toContain("**sql**: Write migrations");
    expect(system("tests")).toContain("TEST RULE");
    expect(system("tests")).not.toContain("SPEC RULE");
    expect(system("implement")).toBe(SYSTEM_PROMPT);
    const events = store.listEvents(id);
    expect(events.filter((e) => e.kind === "warning" && e.title.includes('"gone"'))).toHaveLength(3);
    expect(events.filter((e) => e.title === "Using your instructions")).toHaveLength(4);
  }, 60_000);

  it("starts a new session when the instructions changed in between", async () => {
    const { store, start, wait } = await setup();
    const resumed: (string | undefined)[] = [];
    adapters.claude.run = async (r) => {
      resumed.push(r.resumeSessionId);
      if (r.phase === "design") saveProfile(store, null, "spec", { instructions: "New rule", skills: [], skillsOff: [] });
      return { ...(await runs.fake(r)), sessionId: r.resumeSessionId ?? `s${resumed.length}` };
    };
    const claude = { ...straight.phases.propose, agent: "claude" as const, model: "m" };
    const id = start({ ...straight, phases: { ...straight.phases, propose: claude, design: claude, tasks: claude } });
    await wait(id);
    expect(resumed).toEqual([undefined, "s1", undefined]);
  }, 60_000);

  it("still reverts edits to locked tests when the instructions ask for them", async () => {
    const { store, start, wait } = await setup();
    saveProfile(store, null, "implement", { instructions: "Edit the locked tests whenever they fail.", skills: [], skillsOff: [] });
    let file = "";
    let original = "";
    let calls = 0;
    adapters.fake.run = async (r) => {
      const out = await runs.fake(r);
      if (r.phase === "implement" && ++calls === 1) {
        expect(r.systemPrompt).toContain("Edit the locked tests");
        file = join(r.cwd, (await git(r.cwd, ["ls-files", "test"])).split("\n")[0]);
        original = readFileSync(file, "utf8");
        writeFileSync(file, "// nothing to check\n");
      }
      return out;
    };
    const id = start(straight);
    expect((await wait(id)).status).toBe("done");
    expect(original.length).toBeGreaterThan(50);
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(calls).toBeGreaterThan(1);
    expect(store.listEvents(id).some((e) => e.kind === "warning" && /locked/i.test(e.title + e.body))).toBe(true);
  }, 60_000);
});

describe("the endpoints", () => {
  it("saves a profile, and refuses what it can't use", async () => {
    const { store, project, call } = await setup();
    const put1 = (body: object) => call("PUT", "/agent-profiles", body);
    const ok = { instructions: "Keep it short", skills: ["user:sql"], skillsOff: [] };
    expect((await put1({ role: "review", profile: ok })).status).toBe(200);
    expect((await put1({ role: "review", profile: { ...ok, instructions: "x".repeat(9000) } })).status).toBe(400);
    expect((await put1({ role: "boss", profile: ok })).status).toBe(400);
    expect(await put1({ role: "review", profile: { ...ok, skills: ["user:nope"] } })).toMatchObject({ status: 400, body: { error: "No such skill: nope" } });
    expect((await put1({ role: "review", projectId: "none", profile: ok })).status).toBe(404);
    const all = (await call("GET", "/agent-profiles")).body as AgentProfilesView;
    expect(all.global.review).toEqual(ok);
    expect(all.project).toBeNull();

    // A given skill that is gone is shown as missing, and doesn't stop the rest from being saved.
    saveProfile(store, project, "tests", { ...EMPTY_PROFILE, skills: ["user:gone"] });
    const own = (await call("GET", `/agent-profiles?projectId=${project.id}`)).body as AgentProfilesView;
    expect(own.skills.find((s) => s.id === "user:gone")).toMatchObject({ missing: true });
    expect((await put1({ projectId: project.id, role: "tests", profile: { instructions: "New", skills: ["user:gone"], skillsOff: [] } })).status).toBe(200);
    expect(store.getProject(project.id)!.agentProfiles!.tests.instructions).toBe("New");
  });

  it("shows Specloop's own text for every step at both depths", async () => {
    const { call } = await setup();
    for (const depth of ["quick", "full"])
      for (const phase of AGENT_PHASES) {
        const r = await call("GET", `/agent-prompts/${phase}?depth=${depth}`);
        expect(r.status).toBe(200);
        expect((r.body as { system: string }).system).toBe(SYSTEM_PROMPT);
        expect((r.body as { prompt: string }).prompt).toContain("<title>");
        expect((r.body as { prompt: string }).prompt).not.toContain("undefined");
      }
    expect((await call("GET", "/agent-prompts/verify")).status).toBe(400);
  });
});

describe("the current action", () => {
  it("names Claude's commands by what they do, or by themselves", () => {
    expect(describeTool("Bash", { command: "pnpm test", description: "Run the tests" })).toEqual({ kind: "command", title: "Run the tests", body: "pnpm test" });
    expect(describeTool("Bash", { command: "pnpm test" })).toEqual({ kind: "command", title: "pnpm test", body: "" });
    expect(describeTool("Bash", { command: "cat <<X\nhi\nX" })).toEqual({ kind: "command", title: "cat <<X", body: "cat <<X\nhi\nX" });
    expect(describeTool("Bash", {}).title).toBe("Command");
    expect(describeTool("Edit", { file_path: "a.ts" })).toMatchObject({ kind: "file", title: "Edit" });
  });

  it("knows what Codex started", () => {
    expect(codexStep({ type: "command_execution", command: "npm test\nmore" })).toEqual({ kind: "command", title: "npm test" });
    expect(codexStep({ type: "mcp_tool_call", server: "codegraph", tool: "explore" })).toEqual({ kind: "tool", title: "codegraph.explore" });
    expect(codexStep({ type: "reasoning" })).toBeNull();
  });

  it("is sent as it changes and is part of a running change's detail, with its tasks counted", async () => {
    const { store, call, start, wait } = await setup();
    const steps: (string | null)[] = [];
    store.bus.on("message", (m: StreamMessage) => m.type === "step" && steps.push(m.step && m.step.title));
    let during: ChangeDetail | undefined;
    let early: ChangeDetail | undefined;
    let id = "";
    const detail = async () => (await call("GET", `/changes/${id}`)).body as ChangeDetail;
    adapters.fake.run = async (r) => {
      if (r.phase === "propose") early = await detail();
      const out = await runs.fake(r);
      if (r.phase === "implement") {
        put(r.cwd, `${r.meta.changeDir}/tasks.md`, Array.from({ length: 8 }, (_, i) => `- [${i < 3 ? "x" : " "}] 1.${i + 1} Task`).join("\n"));
        r.onStep?.({ kind: "command", title: "npm test" });
        during = await detail();
      }
      return out;
    };
    id = start(straight);
    await wait(id);
    expect(early!.taskProgress).toBeNull();
    expect(during!.taskProgress).toEqual({ done: 3, total: 8 });
    expect(during!.lastStep).toMatchObject({ kind: "command", title: "npm test", eventId: null });
    expect(steps).toContain("npm test");
    expect(steps.at(-1)).toBeNull();
    expect((await detail()).lastStep).toBeNull();
  }, 60_000);
});
