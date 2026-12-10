// The OpenSpec changes a project's repository holds that Specloop didn't make (proposed in an editor, say). They are
// read from the checkout and the base branch on every request, never stored, so they are always what the repository has.
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseTasks, presetOf, type Change, type ChangeType, type Depth, type PipelineConfig, type Project, type RepoChange, type RepoChanges } from "@specloop/shared";
import { newChangeRow, type Engine } from "./engine.js";
import { estimateCost } from "./estimate.js";
import { changesIgnored, openspecChangeDir, readDocs, type DocsSource } from "./openspec.js";
import { folderTree, publishFolder } from "./publish.js";
import { git } from "./shell.js";
import type { Store } from "./store.js";

const FOLDER = "openspec/changes";
/** One slow or broken repository must not hold up the board. */
const TIMEOUT_MS = 5000;

interface Found {
  change: RepoChange;
  source: DocsSource;
}

/** The Specloop change a folder belongs to. A shipped one lets go of its name once its open spec is gone from the base branch. */
export function ownerOf(store: Store, projectId: string, slug: string): Change | undefined {
  return store.listChanges(projectId).find((c) => {
    if (c.slug !== slug) return false;
    const state = store.getChangeRow(c.id)?.state;
    if (c.delivery === "shipped") return c.specsOnBase && !state?.baseTidied;
    // A cancelled change that never put its documents in the repository has nothing there to own.
    return c.status !== "cancelled" || c.specsLocal || !!state?.specTree;
  });
}

const progress = (tasks = "") => {
  const list = parseTasks(tasks);
  return { tasksDone: list.filter((t) => t.done).length, tasksTotal: list.length };
};

async function summary(projectId: string, slug: string, source: DocsSource, editedAt: number, committed: RepoChange["committed"]): Promise<Found> {
  const docs = await readDocs(source);
  return {
    source,
    change: {
      projectId,
      slug,
      docs: {
        exploration: "exploration.md" in docs,
        proposal: "proposal.md" in docs,
        specs: Object.keys(docs).filter((f) => f.startsWith("specs/")).length,
        design: "design.md" in docs,
        tasks: "tasks.md" in docs,
      },
      ...progress(docs["tasks.md"]),
      editedAt,
      committed,
    },
  };
}

/** Every open change of one project's repository that no Specloop change owns; `only` narrows it to one name. */
async function read(store: Store, project: Project, only?: string): Promise<Found[]> {
  const repo = project.repoPath;
  if (!existsSync(repo)) throw new Error(`Repository not found: ${repo}`);
  const run = (...args: string[]) => git(repo, args, TIMEOUT_MS);
  const wanted = (slug: string) => slug !== "archive" && !slug.startsWith(".") && (only === undefined || slug === only) && !ownerOf(store, project.id, slug);
  const out: Found[] = [];
  const root = join(repo, FOLDER);
  const here = existsSync(root) ? (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && wanted(e.name)).map((e) => e.name) : [];
  const ignored = await changesIgnored(repo);
  const open = ignored || !here.length ? [] : (await run("status", "--porcelain", "-z", "--untracked-files=all", "--no-renames", "--", `${FOLDER}/`)).split("\0").map((l) => l.slice(3));
  for (const slug of here) {
    const dir = join(root, slug);
    const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
    if (!files.length) continue;
    const times = await Promise.all(files.map((f) => stat(join(f.parentPath, f.name)).then((s) => s.mtimeMs, () => 0)));
    const committed = ignored ? "ignored" : open.some((f) => f.startsWith(`${FOLDER}/${slug}/`)) ? "no" : "yes";
    out.push(await summary(project.id, slug, { kind: "dir", dir }, Math.max(...times), committed));
  }
  // On another branch the checkout doesn't show what the base branch has.
  if ((await run("rev-parse", "--abbrev-ref", "HEAD")) !== project.baseBranch) {
    const listed = (await run("ls-tree", "-d", "--name-only", project.baseBranch, "--", `${FOLDER}/`)).split("\n").map((d) => d.split("/").pop()!);
    for (const slug of listed) {
      if (!slug || !wanted(slug) || out.some((f) => f.change.slug === slug)) continue;
      const dir = openspecChangeDir(slug);
      const at = Number(await run("log", "-1", "--format=%ct", project.baseBranch, "--", dir)) * 1000;
      out.push(await summary(project.id, slug, { kind: "git", repo, ref: project.baseBranch, dir }, at, "yes"));
    }
  }
  return out;
}

const timed = <T>(work: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("Reading the repository took too long")), TIMEOUT_MS)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

export async function listRepoChanges(store: Store, projects: Project[]): Promise<RepoChanges> {
  const out: RepoChanges = { changes: [], errors: [] };
  await Promise.all(
    projects.map(async (p) => {
      try {
        out.changes.push(...(await timed(read(store, p))).map((f) => f.change));
      } catch (e) {
        out.errors.push({ projectId: p.id, message: e instanceof Error ? e.message : String(e) });
      }
    }),
  );
  out.changes.sort((a, b) => b.editedAt - a.editedAt || a.slug.localeCompare(b.slug));
  return out;
}

/** One listed change with its documents; null when it isn't in the list. */
export async function readRepoChange(store: Store, project: Project, slug: string): Promise<{ change: RepoChange; docs: Record<string, string> } | null> {
  const [found] = await read(store, project, slug);
  return found ? { change: found.change, docs: await readDocs(found.source) } : null;
}

export class AdoptError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

/** The proposal's Why and What Changes, which is what the maintainer asked for. */
function requestFrom(docs: Record<string, string>, slug: string): string {
  const text = docs["proposal.md"] ?? "";
  const section = (name: string) => text.match(new RegExp(`^##\\s+${name}\\s*\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, "mi"))?.[1].trim() ?? "";
  return [section("Why"), section("What Changes")].filter(Boolean).join("\n\n") || text.trim() || `Plan and build the change "${slug}", starting from the documents in its folder.`;
}

/** Takeovers being made, so that pressing twice makes one change. */
const taking = new Set<string>();

/**
 * Hands a repository change to the agents: a Specloop change with the same name and the documents as they are. The
 * engine picks its first step once the worktree is there (see Engine.pickStart).
 */
export async function adoptChange(
  store: Store,
  engine: Engine,
  project: Project,
  slug: string,
  o: { type: ChangeType; depth: Depth; pipeline?: PipelineConfig },
): Promise<Change> {
  const refuseOwned = () => {
    const owner = ownerOf(store, project.id, slug);
    if (owner) throw new AdoptError(`Specloop already has this change: "${owner.title}"`, 409);
  };
  if (!presetOf(o.type).delivers) throw new AdoptError("A spike only explores. Choose a type that builds the change", 400);
  refuseOwned();
  const key = `${project.id}:${slug}`;
  if (taking.has(key)) throw new AdoptError("This change is already being taken over", 409);
  taking.add(key);
  try {
    const [found] = await read(store, project, slug);
    if (!found) throw new AdoptError(`No open change "${slug}" in ${project.name}`, 404);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) throw new AdoptError(`OpenSpec change names are lowercase words joined by dashes. Rename the folder "${slug}" first`, 409);
    const docs = await readDocs(found.source);
    const title = slug.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());
    const row = newChangeRow(project, title, requestFrom(docs, slug), o.pipeline ?? project.pipeline ?? store.defaultPipeline(), false, o.type, undefined, o.depth, !!o.pipeline);
    row.slug = slug;
    row.state.takeover = true;
    const folder = openspecChangeDir(slug);
    const onBase = row.specsOnBase && found.change.committed !== "ignored" && !!(await folderTree(project.repoPath, project.baseBranch, "openspec"));
    if (found.source.kind === "dir") {
      if (onBase) {
        const r = await publishFolder({ repo: project.repoPath, branch: project.baseBranch, from: found.source.dir, folder, message: `specloop(${slug}): spec by the maintainer` });
        if (r.skipped === "busy") throw new AdoptError(`${project.baseBranch} is in the middle of a merge, rebase, cherry-pick or revert. Finish it first`, 409);
      } else row.state.seedFrom = found.source.dir;
    }
    if (onBase) row.state.specTree = await folderTree(project.repoPath, project.baseBranch, folder);
    store.insertChange({ ...row, estimate: estimateCost(store, project.id, row.pipeline, row) });
    engine.enqueue(row.id);
    return store.getChange(row.id)!;
  } finally {
    taking.delete(key);
  }
}
