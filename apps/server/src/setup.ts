import type { Project, ProjectSetup, SetupStep } from "@specloop/shared";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { detectProject } from "./detect.js";
import { removeDir } from "./fsutil.js";
import { ensureOpenSpec, isOpenSpecRepo, seedProjectContext } from "./openspec.js";
import { WORKTREES_DIR } from "./paths.js";
import { PrError, pushBranchAndOpenPr } from "./pr.js";
import { COMMIT_ID, git } from "./shell.js";
import type { Store } from "./store.js";
import { installTool, toolStatus } from "./tools.js";

export const SETUP_BRANCH = "specloop/setup";

const STEPS: Pick<SetupStep, "id" | "label">[] = [
  { id: "detect", label: "Detect stack, install, test, lint and typecheck commands" },
  { id: "tools", label: "Install AI tools (OpenSpec, CodeGraph, RTK, Context7)" },
  { id: "openspec", label: `Initialize OpenSpec on branch ${SETUP_BRANCH}` },
  { id: "pr", label: "Open the setup pull request" },
];

const running = new Set<string>();

export const isSetupRunning = (projectId: string) => running.has(projectId);

/**
 * Prepares a project for Specloop without touching the user's checkout. Runs in the background; progress is
 * stored on the project and polled by the UI. Safe to rerun: every step skips work that is already done.
 */
export function startSetup(store: Store, projectId: string): ProjectSetup {
  const project = store.getProject(projectId)!;
  const setup: ProjectSetup = {
    status: "running",
    steps: STEPS.map((s) => ({ ...s, status: "pending", detail: "" })),
    stack: project.setup?.stack ?? [],
    branch: "",
    prUrl: project.setup?.prUrl ?? "",
    updatedAt: Date.now(),
  };
  if (running.has(projectId)) return project.setup ?? setup;
  running.add(projectId);
  store.setProjectSetup(projectId, setup);
  void runSetup(store, projectId, setup).finally(() => running.delete(projectId));
  return setup;
}

async function runSetup(store: Store, projectId: string, setup: ProjectSetup) {
  const save = () => store.setProjectSetup(projectId, setup);
  const step = async (id: SetupStep["id"], fn: (s: SetupStep) => Promise<void>) => {
    const s = setup.steps.find((x) => x.id === id)!;
    s.status = "running";
    save();
    try {
      await fn(s);
      if (s.status === "running") s.status = "done";
    } catch (e) {
      s.status = "failed";
      s.detail = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      save();
    }
  };

  try {
    const project = () => store.getProject(projectId)!;

    await step("detect", async (s) => {
      const d = await detectProject(project().repoPath);
      setup.stack = d.stack;
      // Only fill what the user hasn't set by hand.
      const p = project();
      const patch: Partial<Project> = {};
      if (!p.setupCommand && d.setupCommand) patch.setupCommand = d.setupCommand;
      if (!p.testCommand && d.testCommand) patch.testCommand = d.testCommand;
      if (!p.junitPath && d.junitPath) patch.junitPath = d.junitPath;
      if (!p.lintCommand && d.lintCommand) patch.lintCommand = d.lintCommand;
      if (!p.typecheckCommand && d.typecheckCommand) patch.typecheckCommand = d.typecheckCommand;
      if (Object.keys(patch).length) store.updateProject(projectId, patch);
      const q = project();
      s.detail = [
        d.stack.length ? d.stack.join(", ") : "No known stack; agents will work it out",
        q.setupCommand ? `install: ${q.setupCommand}` : "",
        q.testCommand ? `tests: ${q.testCommand}` : "tests: chosen by the tests agent (no test project yet)",
        q.lintCommand ? `lint: ${q.lintCommand}` : "",
        q.typecheckCommand ? `typecheck: ${q.typecheckCommand}` : "",
        q.lintCommand || q.typecheckCommand ? "" : "no lint/typecheck found",
      ].filter(Boolean).join("\n");
    });

    await step("tools", async (s) => {
      const lines: string[] = [];
      for (const t of await toolStatus(true)) {
        if (t.installed) {
          lines.push(`✓ ${t.label} ${t.version}`);
          continue;
        }
        s.detail = [...lines, `Installing ${t.label}…`].join("\n");
        store.setProjectSetup(projectId, setup);
        try {
          const after = await installTool(t.id);
          lines.push(`✓ ${t.label} ${after.version} (installed)`);
        } catch (e) {
          if (t.required) throw e;
          lines.push(`✗ ${t.label}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
        }
      }
      s.detail = lines.join("\n");
    });

    let committed = false;
    await step("openspec", async (s) => {
      const p = project();
      if (isOpenSpecRepo(p.repoPath)) {
        // Checkout already has it (setup PR merged, or the repo used OpenSpec before).
        s.status = "skipped";
        s.detail = "openspec/ already exists in the repository";
        return;
      }
      await mkdir(WORKTREES_DIR, { recursive: true });
      const wt = join(WORKTREES_DIR, `setup-${projectId}`);
      await git(p.repoPath, ["worktree", "prune"]);
      if (!existsSync(join(wt, ".git"))) {
        // A folder left from an interrupted setup (its `.git` gone) would make `worktree add` fail.
        const left = existsSync(wt) ? await removeDir(wt) : "";
        if (left) throw new Error(`An old setup folder is in use and can't be replaced: ${left}`);
        const exists = await git(p.repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${SETUP_BRANCH}`]).then(() => true, () => false);
        await git(p.repoPath, exists ? ["worktree", "add", wt, SETUP_BRANCH] : ["worktree", "add", "-b", SETUP_BRANCH, wt, p.baseBranch]);
      }
      setup.branch = SETUP_BRANCH;
      const initialized = await ensureOpenSpec(wt);
      const seeded = await seedProjectContext(wt, contextLines(p, setup.stack));
      await git(wt, ["add", "-A"]);
      const dirty = (await git(wt, ["status", "--porcelain"])).trim() !== "";
      if (dirty) await git(wt, [...COMMIT_ID, "commit", "--no-verify", "-q", "-m", "Set up OpenSpec for spec-driven changes (Specloop)"]);
      committed = dirty || (await git(p.repoPath, ["rev-list", "--count", `${p.baseBranch}..${SETUP_BRANCH}`])) !== "0";
      await git(p.repoPath, ["worktree", "remove", "--force", wt]).catch(async () => {
        await removeDir(wt);
        await git(p.repoPath, ["worktree", "prune"]).catch(() => {});
      });
      s.detail = [
        initialized ? "openspec init --tools claude,codex" : "OpenSpec already initialized on the branch",
        seeded ? "Project context written to openspec/config.yaml" : "",
        `Branch ${SETUP_BRANCH}${committed ? "" : " (nothing to commit)"}`,
      ].filter(Boolean).join("\n");
    });

    await step("pr", async (s) => {
      if (!committed) {
        s.status = "skipped";
        s.detail = setup.branch ? "Nothing to merge" : "Not needed";
        return;
      }
      const p = project();
      try {
        const pr = await pushBranchAndOpenPr({
          repo: p.repoPath,
          branch: SETUP_BRANCH,
          base: p.baseBranch,
          title: "Set up OpenSpec for spec-driven changes",
          body: () => setupPrBody(setup.stack),
        });
        setup.prUrl = pr.url;
        s.detail = pr.url;
      } catch (e) {
        if (!(e instanceof PrError)) throw e;
        // No remote / no gh: not fatal. Changes initialize OpenSpec in their own branch meanwhile.
        s.status = "skipped";
        s.detail = `${e.message}\nMerge it locally instead: git merge ${SETUP_BRANCH}`;
      }
    });

    setup.status = "ready";
  } catch {
    setup.status = "failed";
  } finally {
    save();
  }
}

function contextLines(p: Project, stack: string[]): string[] {
  return [
    stack.length ? `Stack: ${stack.join("; ")}` : "",
    p.setupCommand ? `Install dependencies: ${p.setupCommand}` : "",
    p.testCommand ? `Full test suite: ${p.testCommand}` : "",
    p.lintCommand ? `Lint: ${p.lintCommand}` : "",
    p.typecheckCommand ? `Typecheck: ${p.typecheckCommand}` : "",
    p.notes.trim() ? `Maintainer notes: ${p.notes.trim().replace(/\n/g, " ")}` : "",
  ].filter(Boolean);
}

function setupPrBody(stack: string[]) {
  return [
    "Adds [OpenSpec](https://github.com/Fission-AI/OpenSpec) so changes are planned as specs before they are built.",
    "",
    "- `openspec/`: config (with the detected project context) and the specs folder.",
    "- `.claude/` and `.agents/`: OpenSpec skills and `/opsx` commands for Claude Code and Codex.",
    "",
    stack.length ? `Detected stack: ${stack.join("; ")}.` : "",
    "",
    "Nothing else in the repository changes. Specloop works before this is merged (each change initializes OpenSpec in its own branch); merging it makes the specs shared.",
    "",
    "---",
    "_Opened by Specloop._",
  ].join("\n");
}
