// How far a change's branch is behind its base branch, and which files a merge of the base would conflict in.
// Reads the main repository only (no checkout touched), cached by both branch heads.
import type { Change, Project } from "@specloop/shared";
import { git, gitRun } from "./shell.js";

export interface Behind {
  count: number;
  conflicts: string[];
}

const cache = new Map<string, Behind>();

/** A change with a pull request whose branch has moved past what was pushed (its upstream). */
export async function unpushed(change: Change, repo: string): Promise<boolean> {
  if (!change.prUrl || !change.branch || change.delivery === "shipped") return false;
  const [up, head] = await Promise.all([
    gitRun(repo, ["rev-parse", "--verify", "-q", `${change.branch}@{upstream}`]),
    gitRun(repo, ["rev-parse", "--verify", "-q", change.branch]),
  ]);
  return up.code === 0 && head.code === 0 && up.stdout.trim() !== head.stdout.trim();
}

export async function behindBase(change: Change, project: Project): Promise<Behind | null> {
  if (!change.branch || change.delivery === "shipped" || change.status === "cancelled") return null;
  const repo = project.repoPath;
  const [baseHead, branchHead] = await Promise.all([
    git(repo, ["rev-parse", "--verify", "--quiet", project.baseBranch]).catch(() => ""),
    git(repo, ["rev-parse", "--verify", "--quiet", change.branch]).catch(() => ""),
  ]);
  if (!baseHead || !branchHead) return null;
  const key = `${baseHead}:${branchHead}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const count = Number(await git(repo, ["rev-list", "--count", `${branchHead}..${baseHead}`]));
  let conflicts: string[] = [];
  if (count > 0) {
    // Exit 1 means conflicts: the tree id, then the conflicting paths, one per line.
    const r = await gitRun(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", branchHead, baseHead]);
    if (r.code === 1) conflicts = r.stdout.split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
    // Anything else is git failing (a git older than 2.38 has no `--write-tree`): unknown, not "no conflicts".
    else if (r.code !== 0) return null;
  }
  const out = { count, conflicts };
  if (cache.size > 500) cache.clear();
  cache.set(key, out);
  return out;
}
