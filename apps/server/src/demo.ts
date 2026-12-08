import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PIPELINE, type PipelineConfig } from "@specloop/shared";
import { git } from "./shell.js";
import type { Store } from "./store.js";

export const DEMO_PIPELINE: PipelineConfig = {
  phases: Object.fromEntries(
    Object.entries(DEFAULT_PIPELINE.phases).map(([k, v]) => [k, { ...v, agent: "fake" }]),
  ) as PipelineConfig["phases"],
  loop: { ...DEFAULT_PIPELINE.loop, escalation: { agent: "fake", model: "", effort: "xhigh", maxTurns: null, budgetUsd: null } },
};

/** Creates a tiny git repo + a project wired to the scripted agent. */
export async function seedDemo(store: Store, dir: string) {
  if (!existsSync(join(dir, ".git"))) {
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo-slugs", type: "module", private: true }, null, 2) + "\n");
    await writeFile(join(dir, "README.md"), "# demo-slugs\n\nTurns titles into URL-safe ASCII slugs.\n");
    await writeFile(join(dir, "src/index.js"), "export {};\n");
    await writeFile(join(dir, ".gitignore"), "node_modules\njunit.xml\n");
    await git(dir, ["init", "-q", "-b", "main"]);
    await git(dir, ["add", "-A"]);
    await git(dir, ["-c", "user.name=demo", "-c", "user.email=demo@localhost", "commit", "-q", "-m", "init"]);
  }
  const existing = store.listProjects().find((p) => p.repoPath === dir);
  if (existing) return existing;
  return store.createProject({
    name: "Demo slugs library",
    repoPath: dir,
    baseBranch: "main",
    setupCommand: "",
    testCommand: "",
    junitPath: "",
    extraRepos: [],
    notes: "Plain ESM, no dependencies. Tests use node:test.",
    pipeline: DEMO_PIPELINE,
  });
}

// CLI: pnpm demo
// Run directly (not imported)? Compared as paths: a file URL differs from argv on Windows (drive letter, slashes).
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { openDb } = await import("./db.js");
  const { Store } = await import("./store.js");
  const { DATA_DIR } = await import("./paths.js");
  const store = new Store(openDb());
  const p = await seedDemo(store, join(DATA_DIR, "demo-repo"));
  console.log(`Demo project ready: ${p.name} → ${p.repoPath}`);
  console.log(`Open the UI and create a change like "Add slugify utility".`);
}
