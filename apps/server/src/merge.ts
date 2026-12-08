import { existsSync } from "node:fs";
import { deliveryRefusal } from "@specloop/shared";
import { PrError } from "./pr.js";
import { git, gitRun } from "./shell.js";
import type { Store } from "./store.js";

const inFlight = new Set<string>();
const gitTooOld = "git 2.38 or newer is needed (see Settings → This computer).";
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).trim();

/** Worktree that has `branch` checked out, if any (the main checkout counts). */
async function checkoutOf(repo: string, branch: string): Promise<string | null> {
  const list = await git(repo, ["worktree", "list", "--porcelain"]);
  for (const block of list.split("\n\n")) {
    const path = block.match(/^worktree (.+)$/m)?.[1];
    if (path && block.split("\n").includes(`branch refs/heads/${branch}`)) return path;
  }
  return null;
}

/**
 * Brings a finished change into the base branch's checkout as uncommitted (staged) edits, without a PR and without
 * committing: a squash merge of the change's branch. The base branch itself does not move; the maintainer reviews
 * and commits. Refuses up front, touching nothing, when the change would conflict with the base branch.
 */
export async function applyToBase(store: Store, id: string): Promise<{ base: string; checkout: string; files: string[] }> {
  if (inFlight.has(id)) throw new PrError("Already applying this change", 409);
  inFlight.add(id);
  try {
    const change = store.getChange(id);
    if (!change) throw new PrError("not found");
    if (deliveryRefusal(change)) throw new PrError(deliveryRefusal(change), 409);
    if (change.status !== "done") throw new PrError("Only finished changes can be applied", 409);
    const project = store.getProject(change.projectId);
    if (!project) throw new PrError("Project no longer exists");
    const repo = project.repoPath;
    const base = project.baseBranch;
    if (!change.branch || !change.worktreePath || !existsSync(change.worktreePath)) throw new PrError("This change has no branch to apply");
    if (await git(change.worktreePath, ["status", "--porcelain"])) throw new PrError(`The change's worktree has uncommitted edits. Commit or discard them first:\n${change.worktreePath}`);

    const checkout = await checkoutOf(repo, base);
    if (!checkout) throw new PrError(`${base} isn't checked out anywhere. Check it out in ${repo} first; the changes land there as uncommitted edits.`, 409);

    // Dry run: a merge in memory that touches neither the checkout nor any branch.
    // Exit 1 means conflicts (the tree id, then the conflicting paths); anything else is git failing, e.g. a git older
    // than 2.38, which has no `merge-tree --write-tree`.
    const dry = await gitRun(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, change.branch]);
    if (dry.code === 1) {
      const files = dry.stdout.split("\n").slice(1).filter(Boolean).join("\n");
      throw new PrError(`The change conflicts with ${base}; nothing was changed. Rebase the change's branch by hand, or open a PR instead.\n${files}`, 409);
    }
    if (dry.code !== 0) throw new PrError(`Could not check the change for conflicts with ${base}: ${gitTooOld}`, 500);

    store.addEvent(id, null, "command", `Applying ${change.branch} to ${base} (uncommitted)`, checkout);
    await git(checkout, ["merge", "--squash", "-q", change.branch]).catch((e) => {
      throw new PrError(`Could not apply the change to ${checkout}. ${errText(e)}`, 409);
    });
    const files = (await git(checkout, ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean);
    store.updateChange(id, { appliedCommit: await git(repo, ["rev-parse", change.branch]), appliedBase: await git(repo, ["rev-parse", base]) });
    store.addEvent(id, null, "status", `Applied to ${base} as uncommitted changes`, `${files.length} file(s) staged in ${checkout}. Nothing was committed or pushed.`);
    return { base, checkout, files };
  } catch (e) {
    const err = e instanceof PrError ? e : new PrError(errText(e), 500);
    store.addEvent(id, null, "error", "Applying to the base branch failed", err.message);
    throw err;
  } finally {
    inFlight.delete(id);
  }
}
