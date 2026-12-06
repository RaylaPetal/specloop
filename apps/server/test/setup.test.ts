import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FAKE_DELAY_MS = "0";
process.env.SPECLOOP_SKIP_TOOL_INSTALL = "1";
process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-setup-test-"));

const { openDb } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow } = await import("../src/engine.js");
const { seedDemo, DEMO_PIPELINE: DEMO_GATED } = await import("../src/demo.js");
// These tests run straight through; the proposal checkpoint has its own test.
const DEMO_PIPELINE = { ...DEMO_GATED, loop: { ...DEMO_GATED.loop, proposalGate: false } };
const { git } = await import("../src/shell.js");
const { api } = await import("../src/api.js");
const { SETUP_BRANCH, startSetup } = await import("../src/setup.js");
const { detectProject } = await import("../src/detect.js");

const root = process.env.SPECLOOP_DATA;

function fakeGh() {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
case "$1 $2" in
  "--version "*) echo "gh fake";;
  "pr list") echo "[]";;
  "pr create") echo "https://github.com/acme/demo/pull/1";;
  *) exit 1;;
esac
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
}

async function until(fn: () => boolean, ms = 60_000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("project setup", () => {
  it("adds a project from just its path: detects commands, sets up OpenSpec on a branch, opens a PR", async () => {
    fakeGh();
    const store = new Store(openDb(":memory:"));
    const engine = new Engine(store);
    const app = api(store, engine);

    // A repo with a remote; seedDemo only builds the git repo here, the project comes from the API.
    const seeded = await seedDemo(store, join(root, "repo"));
    store.deleteProject(seeded.id);
    const repo = seeded.repoPath;
    await git(root, ["init", "-q", "--bare", join(root, "remote.git")]);
    await git(repo, ["remote", "add", "origin", join(root, "remote.git")]);

    const res = await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoPath: repo }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string; name: string; baseBranch: string };
    expect(created.name).toBe("repo");
    expect(created.baseBranch).toBe("main");

    await until(() => store.getProject(created.id)!.setup?.status !== "running");
    const p = store.getProject(created.id)!;
    const steps = Object.fromEntries(p.setup!.steps.map((s) => [s.id, s]));
    expect(p.setup!.status).toBe("ready");
    expect(p.setup!.stack).toEqual(["Node (npm)"]);
    expect(p.setupCommand).toBe("npm install");
    expect(steps.detect.detail).toContain("no lint/typecheck found");
    expect(steps.openspec.status).toBe("done");
    expect(steps.pr.status).toBe("done");
    expect(p.setup!.prUrl).toBe("https://github.com/acme/demo/pull/1");

    // The setup branch has OpenSpec with the detected context; the user's checkout is untouched.
    const config = await git(repo, ["show", `${SETUP_BRANCH}:openspec/config.yaml`]);
    expect(config).toContain("context: |");
    expect(config).toContain("Stack: Node (npm)");
    expect(existsSync(join(repo, "openspec"))).toBe(false);
    expect(await git(repo, ["status", "--porcelain"])).toBe("");
    expect(await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(await git(join(root, "remote.git"), ["rev-parse", "--verify", `refs/heads/${SETUP_BRANCH}`])).toBeTruthy();

    // A change made before the setup PR is merged builds on the setup branch instead of re-initializing.
    const project = store.updateProject(created.id, { pipeline: DEMO_PIPELINE })!;
    const row = newChangeRow(project, "Add slugify utility", "Add slugify", DEMO_PIPELINE);
    store.insertChange(row);
    engine.enqueue(row.id);
    await until(() => ["done", "failed", "needs_attention"].includes(store.getChange(row.id)!.status));
    expect(store.getChange(row.id)!.status).toBe("done");
    const events = store.listEvents(row.id).map((e) => e.title);
    expect(events).toContain(`Merged ${SETUP_BRANCH} (OpenSpec setup) into this branch`);
    expect(events).not.toContain("Initialized OpenSpec in this branch");
  }, 120_000);

  it("keeps a hand-set lint command and fills a detected typecheck command", async () => {
    const store = new Store(openDb(":memory:"));
    const repo = join(root, "ts-repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "ts", devDependencies: { eslint: "9", typescript: "5" } }));
    writeFileSync(join(repo, "tsconfig.json"), "{}\n");
    await git(repo, ["init", "-q", "-b", "main"]);
    await git(repo, ["add", "-A"]);
    await git(repo, ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "init"]);
    const p = store.createProject({ name: "ts", repoPath: repo, baseBranch: "main", setupCommand: "", testCommand: "", junitPath: "", extraRepos: [], notes: "", pipeline: null, lintCommand: "make lint" });
    startSetup(store, p.id);
    await until(() => store.getProject(p.id)!.setup?.status !== "running");
    const after = store.getProject(p.id)!;
    expect(after.lintCommand).toBe("make lint");
    expect(after.typecheckCommand).toBe("npx tsc --noEmit");
    const detail = after.setup!.steps.find((s) => s.id === "detect")!.detail;
    expect(detail).toContain("lint: make lint");
    expect(detail).toContain("typecheck: npx tsc --noEmit");
  }, 120_000);
});

describe("gate detection", () => {
  const repo = (name: string, files: Record<string, string>) => {
    const dir = join(root, "detect", name);
    mkdirSync(dir, { recursive: true });
    for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
    return dir;
  };

  it("uses lint and typecheck scripts", async () => {
    const d = await detectProject(repo("scripts", { "package.json": JSON.stringify({ scripts: { lint: "eslint .", typecheck: "tsc" } }), "pnpm-lock.yaml": "" }));
    expect(d.lintCommand).toBe("pnpm run lint");
    expect(d.typecheckCommand).toBe("pnpm run typecheck");
  });

  it("runs tsc when TypeScript and a tsconfig.json are there without a script", async () => {
    const d = await detectProject(repo("tsc", { "package.json": JSON.stringify({ devDependencies: { typescript: "5" } }), "tsconfig.json": "{}", "pnpm-lock.yaml": "" }));
    expect(d.typecheckCommand).toBe("pnpm exec tsc --noEmit");
    expect(d.lintCommand).toBe("");
  });

  it("finds Ruff and mypy in pyproject.toml under uv", async () => {
    const d = await detectProject(repo("py", { "pyproject.toml": "[project]\nname = 'x'\n\n[tool.ruff]\nline-length = 100\n\n[tool.mypy]\nstrict = true\n", "uv.lock": "" }));
    expect(d.lintCommand).toBe("uv run ruff check .");
    expect(d.typecheckCommand).toBe("uv run mypy .");
  });

  it("finds nothing in an empty repo", async () => {
    const d = await detectProject(repo("empty", { "README.md": "hi" }));
    expect(d.lintCommand).toBe("");
    expect(d.typecheckCommand).toBe("");
  });
});
