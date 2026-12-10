// Commits one folder to a local branch (a change's documents to the base branch) without touching anything else: the
// commit is built with git plumbing, so it doesn't matter what is checked out or what is staged there.
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { toPosix } from "./fsutil.js";
import { checkoutOf, COMMIT_ID, git, gitRun, worktreesOf } from "./shell.js";

export interface PublishResult {
  /** The commit made on the branch, or null when none was. */
  commit: string | null;
  /** `busy`: the branch's checkout is in the middle of a merge, rebase, cherry-pick or revert. */
  skipped: "" | "busy" | "unchanged";
  /** Files of the folder with the maintainer's own uncommitted edits, left as they are in the checkout. */
  kept: string[];
}

/** One publish at a time per repository. */
const locks = new Map<string, Promise<unknown>>();
function locked<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(repo) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  locks.set(repo, tail);
  void tail.then(() => locks.get(repo) === tail && locks.delete(repo));
  return run;
}

/** Whether a merge, rebase, cherry-pick or revert of `branch` is under way in any of the repository's checkouts. */
export async function branchBusy(repo: string, branch: string): Promise<boolean> {
  const checkout = await checkoutOf(repo, branch);
  const at = async (cwd: string, name: string) => git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", name]).catch(() => "");
  if (checkout)
    for (const f of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "index.lock"]) {
      const p = await at(checkout, f);
      if (p && existsSync(p)) return true;
    }
  // A rebase detaches HEAD, so its worktree no longer says which branch it is on: the rebase's own notes do.
  for (const w of await worktreesOf(repo)) {
    if (!existsSync(w.path)) continue;
    for (const dir of ["rebase-merge", "rebase-apply"]) {
      const p = await at(w.path, `${dir}/head-name`);
      if (p && existsSync(p) && (await readFile(p, "utf8")).trim() === `refs/heads/${branch}`) return true;
    }
  }
  return false;
}

/** Regular files under a folder, as repository-style paths relative to it. */
async function filesIn(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  return (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => toPosix(relative(dir, join(e.parentPath, e.name))));
}

/** Files of a folder in a commit, by path, with their blob ids. */
async function blobs(repo: string, ref: string, folder: string): Promise<Map<string, string>> {
  const out = await git(repo, ["ls-tree", "-r", "-z", ref, "--", `${folder}/`]);
  return new Map(out.split("\0").filter(Boolean).map((l) => [l.slice(l.indexOf("\t") + 1), l.split(/[ \t]/)[2]]));
}

/** The id of a folder's tree on a ref, or "" when the ref doesn't have it. */
export const folderTree = (repo: string, ref: string, folder: string) => git(repo, ["rev-parse", "--verify", "--quiet", `${ref}:${folder}`]).catch(() => "");

/**
 * Makes `folder` on `branch` equal to the files in `from` (or removes it when null), as one commit. When the branch is
 * checked out, the folder is updated there too, except files with the maintainer's own edits. Never pushes.
 */
export function publishFolder(o: { repo: string; branch: string; from: string | null; folder: string; message: string }): Promise<PublishResult> {
  return locked(o.repo, () => publish(o));
}

async function publish({ repo, branch, from, folder, message }: Parameters<typeof publishFolder>[0]): Promise<PublishResult> {
  // A git command of the maintainer's may be running right now: give it a moment.
  for (let i = 0; await branchBusy(repo, branch); i++) {
    if (i >= 2) return { commit: null, skipped: "busy", kept: [] };
    await new Promise((r) => setTimeout(r, 150));
  }
  const ref = `refs/heads/${branch}`;
  const temp = await mkdtemp(join(tmpdir(), "specloop-index-"));
  const env = { GIT_INDEX_FILE: join(temp, "index") };
  try {
    const added: string[] = [];
    for (const f of from ? await filesIn(from) : []) {
      const path = `${folder}/${f}`;
      const id = await git(repo, ["hash-object", "-w", `--path=${path}`, join(from!, f)]);
      added.push("--cacheinfo", `100644,${id},${path}`);
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const old = await git(repo, ["rev-parse", "--verify", ref]);
      const before = await blobs(repo, old, folder);
      await git(repo, ["read-tree", old], undefined, env);
      if (before.size) await git(repo, ["update-index", "--force-remove", "--", ...before.keys()], undefined, env);
      if (added.length) await git(repo, ["update-index", "--add", ...added], undefined, env);
      const tree = await git(repo, ["write-tree"], undefined, env);
      if (tree === (await git(repo, ["rev-parse", `${old}^{tree}`]))) return { commit: null, skipped: "unchanged", kept: [] };
      const commit = await git(repo, [...COMMIT_ID, "commit-tree", tree, "-p", old, "-m", message]);
      const checkout = await checkoutOf(repo, branch);
      const dirty = checkout ? await dirtyFiles(checkout, folder) : new Set<string>();
      // Fails when the branch moved since `old` was read: start again from its new head.
      if ((await gitRun(repo, ["update-ref", "-m", message, ref, commit, old])).code !== 0) continue;
      const kept = checkout ? await refresh(checkout, folder, commit, before, await blobs(repo, commit, folder), dirty) : [];
      return { commit, skipped: "", kept };
    }
    return { commit: null, skipped: "busy", kept: [] };
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

async function dirtyFiles(checkout: string, folder: string): Promise<Set<string>> {
  const parts = (await git(checkout, ["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames", "--", `${folder}/`])).split("\0");
  return new Set(parts.filter(Boolean).map((l) => l.slice(3)));
}

/** Brings the checkout's copy of the folder to `commit`. Files with other edits stay; only their index entry moves. */
async function refresh(checkout: string, folder: string, commit: string, before: Map<string, string>, after: Map<string, string>, dirty: Set<string>): Promise<string[]> {
  const restore: string[] = [];
  const kept: string[] = [];
  const index = new Set((await git(checkout, ["ls-files", "-z", "--", `${folder}/`])).split("\0"));
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    // Gone from the commit and from the index: nothing to restore (git would refuse the path).
    if (!after.has(path) && !index.has(path)) continue;
    const here = join(checkout, path);
    const mine = !dirty.has(path) ? null : existsSync(here) ? await git(checkout, ["hash-object", "--", path]) : "";
    (mine === null || mine === (after.get(path) ?? "") ? restore : kept).push(path);
  }
  const run = async (args: string[], paths: string[]) => {
    if (!paths.length) return;
    const specs = paths.map((p) => `:(literal)${p}`);
    // Another git command may hold the index for a moment.
    for (let i = 0; ; i++) {
      try {
        return void (await git(checkout, ["restore", `--source=${commit}`, ...args, "--", ...specs]));
      } catch (e) {
        if (i >= 20) throw e;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  };
  await run(["--staged", "--worktree"], restore);
  await run(["--staged"], kept);
  return kept.sort();
}
