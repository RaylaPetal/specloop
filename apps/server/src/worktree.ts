import type { Project } from "@specloop/shared";
import type { EngineState } from "./db.js";
import { toPosix } from "./fsutil.js";
import { git } from "./shell.js";

/**
 * What Specloop itself leaves in a change's worktree, which doesn't count as the maintainer's edits: test reports,
 * the CodeGraph index, and files its setup/test/gate commands created (restore lock files, build outputs).
 * Folders end with "/".
 */
export function leftovers(state: Pick<EngineState, "junitPath" | "generated">, project: Pick<Project, "junitPath">): string[] {
  return [state.junitPath || project.junitPath, ".codegraph/", ".specloop-results/", ...state.generated]
    .filter(Boolean)
    .map((p) => toPosix(p).replace(/^\.\//, ""));
}

/** Uncommitted edits in a worktree (repo-relative paths), not counting `skip` (see leftovers) and openspec/. */
export async function worktreeEdits(wt: string, skip: string[]): Promise<string[]> {
  // -z: paths as they are (no quoting); a rename is "R  new\0old\0".
  const parts = (await git(wt, ["status", "--porcelain", "-z"])).split("\0");
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    files.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") i++;
  }
  const skipped = (f: string) => skip.some((p) => f === p || f.startsWith(p.endsWith("/") ? p : `${p}/`));
  return files.filter((f) => !skipped(f) && !f.startsWith("openspec/"));
}
