import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { parseTasks, type Change, type Project, type TaskProgress } from "@specloop/shared";
import { toPosix } from "./fsutil.js";
import { DOCS_DIR } from "./paths.js";
import { exec, execCode, git, gitRun } from "./shell.js";

/** Agents OpenSpec writes skills/commands for. */
const OPENSPEC_TOOLS = "claude,codex";
const T = 2 * 60_000;

export const openspecChangeDir = (slug: string) => `openspec/changes/${slug}`;

export const isOpenSpecRepo = (cwd: string) => existsSync(join(cwd, "openspec", "config.yaml"));

/** Runs `openspec init` unless the repo already has OpenSpec. Returns true if it initialized. */
export async function ensureOpenSpec(cwd: string): Promise<boolean> {
  if (isOpenSpecRepo(cwd)) return false;
  await exec("openspec", ["init", "--tools", OPENSPEC_TOOLS, "--no-animation", "."], { cwd, timeoutMs: T }).catch((e: Error & { code?: string }) => {
    if (e.code === "ENOENT") throw new Error("OpenSpec CLI not found. Run the project setup, or: npm install -g @fission-ai/openspec@latest");
    throw e;
  });
  return true;
}

/** Creates the OpenSpec change folder if it doesn't exist yet. */
export async function ensureChange(cwd: string, slug: string) {
  if (existsSync(join(cwd, openspecChangeDir(slug)))) return;
  await exec("openspec", ["new", "change", slug], { cwd, timeoutMs: T });
}

/**
 * Marks the change as changing no spec-level behaviour (`skip_specs: true` in its `.openspec.yaml`), or unmarks it.
 * OpenSpec then validates it without delta specs and archives it without touching openspec/specs.
 */
export async function setSkipSpecs(cwd: string, slug: string, on: boolean) {
  const file = join(cwd, openspecChangeDir(slug), ".openspec.yaml");
  const yaml = existsSync(file) ? await readFile(file, "utf8") : "";
  const without = yaml.replace(/^skip_specs:.*\n?/gm, "");
  const next = on ? `${without.trimEnd()}${without.trim() ? "\n" : ""}skip_specs: true\n` : without;
  if (next !== yaml) await writeFile(file, next);
}

/** OpenSpec's own authoring instructions for one artifact (format, sections, where to write). */
export async function artifactInstructions(cwd: string, artifact: "proposal" | "specs" | "design" | "tasks", slug: string) {
  const out = await exec("openspec", ["instructions", artifact, "--change", slug], { cwd, timeoutMs: T }).catch(() => "");
  return out.replace(/^- Generating instructions\.\.\.\s*/m, "").trim();
}

/** `openspec instructions apply`: how to implement this change, including the project context. */
export async function applyInstructions(cwd: string, slug: string) {
  const out = await exec("openspec", ["instructions", "apply", "--change", slug], { cwd, timeoutMs: T }).catch(() => "");
  return out.replace(/^- Generating apply instructions\.\.\.\s*/m, "").trim();
}

/** Only the project context / rules section of the apply instructions (for test-writing and review). */
export async function projectContext(cwd: string, slug: string) {
  const apply = await applyInstructions(cwd, slug);
  const m = apply.match(/### Project Context[^\n]*\n([\s\S]*?)(?=\n### |$)/);
  return m ? `### Project context (from openspec/config.yaml)\n${m[1].trim()}` : "";
}

/** Adds a `context:` block to openspec/config.yaml when it has none, so every phase sees the stack. */
export async function seedProjectContext(cwd: string, lines: string[]) {
  const file = join(cwd, "openspec", "config.yaml");
  if (!lines.length || !existsSync(file)) return false;
  const yaml = await readFile(file, "utf8");
  if (/^context:/m.test(yaml)) return false;
  const block = `context: |\n${lines.map((l) => `  ${l}`).join("\n")}\n`;
  const withBlock = yaml.replace(/^(schema:.*\n)/m, `$1\n${block}`);
  await writeFile(file, withBlock !== yaml ? withBlock : `${yaml.trimEnd()}\n\n${block}`);
  return true;
}

export interface ValidationResult {
  valid: boolean;
  issues: string[];
}

export async function validateChange(cwd: string, slug: string): Promise<ValidationResult> {
  // argv, not a shell line: no shell to start, and the slug is never parsed by one.
  const r = await execCode("openspec", ["validate", slug, "--strict", "--json", "--no-interactive"], { cwd, timeoutMs: T });
  try {
    const j = JSON.parse(r.stdout) as { items: { valid: boolean; issues: { level: string; path: string; message: string }[] }[] };
    const item = j.items[0];
    return { valid: !!item?.valid, issues: (item?.issues ?? []).map((i) => `${i.level} ${i.path}: ${i.message}`) };
  } catch {
    return { valid: r.code === 0, issues: r.code === 0 ? [] : [`${r.stderr}\n${r.stdout}`.trim().slice(-2000)] };
  }
}

/** Archives the change: applies its spec deltas to openspec/specs and moves it under changes/archive. */
export async function archiveChange(cwd: string, slug: string) {
  return exec("openspec", ["archive", slug, "-y"], { cwd, timeoutMs: T });
}

/** Folder name of the change's archived copy (`<date>-<slug>`), if it has been archived. */
export async function archivedName(cwd: string, slug: string): Promise<string> {
  const dir = await changeDocsDir(cwd, slug);
  return dir && dir.includes(`${join("changes", "archive")}`) ? dir.split(/[\\/]/).pop()! : "";
}

/** Where the change's documents are now: the active folder, or its archived copy. */
export async function changeDocsDir(cwd: string, slug: string): Promise<string | null> {
  const active = join(cwd, openspecChangeDir(slug));
  if (existsSync(active)) return active;
  const archive = join(cwd, "openspec", "changes", "archive");
  if (!existsSync(archive)) return null;
  const hit = (await readdir(archive)).filter((d) => d.endsWith(`-${slug}`)).sort().pop();
  return hit ? join(archive, hit) : null;
}

/** Where a change's OpenSpec documents can be read: a folder on disk, or a folder of a git ref. */
export type DocsSource = { kind: "dir"; dir: string } | { kind: "git"; repo: string; ref: string; dir: string };

/**
 * Finds a change's documents, in this order: its worktree (active or archived folder); the copy kept in data/docs
 * when its worktree was removed; for local specs, the maintainer's checkout (active, else archived); otherwise its
 * branch through git (archived folder, else active). `dirsOnly` stops before git, for routes that read files.
 */
export async function changeDocsSource(
  change: Pick<Change, "id" | "slug" | "worktreePath" | "specsLocal" | "specArchive" | "branch">,
  project: Pick<Project, "repoPath"> | undefined,
  dirsOnly = false,
): Promise<DocsSource | null> {
  if (change.worktreePath && existsSync(change.worktreePath)) {
    const dir = await changeDocsDir(change.worktreePath, change.slug);
    if (dir) return { kind: "dir", dir };
  }
  const kept = join(DOCS_DIR, change.id);
  if (existsSync(kept)) return { kind: "dir", dir: kept };
  if (!project || !existsSync(project.repoPath)) return null;
  if (change.specsLocal) {
    const named = change.specArchive && join(project.repoPath, "openspec", "changes", "archive", change.specArchive);
    if (named && existsSync(named)) return { kind: "dir", dir: named };
    const dir = await changeDocsDir(project.repoPath, change.slug);
    return dir ? { kind: "dir", dir } : null;
  }
  if (dirsOnly || !change.branch) return null;
  const ref = await git(project.repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${change.branch}`]).catch(() => "");
  if (!ref) return null;
  const listed = await git(project.repoPath, ["ls-tree", "-d", "--name-only", ref, "--", "openspec/changes/", "openspec/changes/archive/"]).catch(() => "");
  const dirs = listed.split("\n").filter(Boolean);
  const archived = dirs.filter((d) => d.startsWith("openspec/changes/archive/") && (change.specArchive ? d.endsWith(`/${change.specArchive}`) : d.endsWith(`-${change.slug}`)));
  const dir = archived.sort().pop() ?? dirs.find((d) => d === openspecChangeDir(change.slug));
  return dir ? { kind: "git", repo: project.repoPath, ref, dir } : null;
}

/** exploration → proposal → specs → design → tasks, the order the documents are written in. */
const docRank = (f: string) => {
  const i = ["exploration.md", "proposal.md", "specs/", "design.md", "tasks.md"].findIndex((p) => f.startsWith(p));
  return i < 0 ? 9 : i;
};

/** A change's Markdown documents by path in its folder (forward slashes on every OS), in the order they are written. */
export async function readDocs(source: DocsSource): Promise<Record<string, string>> {
  const files =
    source.kind === "dir"
      ? (await readdir(source.dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => toPosix(relative(source.dir, join(e.parentPath, e.name))))
      : (await git(source.repo, ["ls-tree", "-r", "-z", "--name-only", source.ref, "--", `${source.dir}/`])).split("\0").map((f) => f.slice(source.dir.length + 1));
  const docs: Record<string, string> = {};
  for (const f of files.filter((f) => f.endsWith(".md")).sort((a, b) => docRank(a) - docRank(b) || a.localeCompare(b)))
    docs[f] = source.kind === "dir" ? await readFile(join(source.dir, f), "utf8") : await git(source.repo, ["show", `${source.ref}:${source.dir}/${f}`]);
  return docs;
}

/** How many of a change's tasks are ticked, from its tasks document; null without one. */
export async function taskProgress(source: DocsSource | null): Promise<TaskProgress | null> {
  if (!source) return null;
  const text =
    source.kind === "dir"
      ? await readFile(join(source.dir, "tasks.md"), "utf8").catch(() => "")
      : await git(source.repo, ["show", `${source.ref}:${source.dir}/tasks.md`]).catch(() => "");
  const tasks = parseTasks(text);
  return tasks.length ? { done: tasks.filter((t) => t.done).length, total: tasks.length } : null;
}

/** Text of a change's delta specs (`specs/<capability>/spec.md`), by capability path. */
export async function readDeltas(source: DocsSource): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (source.kind === "dir") {
    const root = join(source.dir, "specs");
    if (!existsSync(root)) return out;
    for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!e.isFile() || e.name !== "spec.md" || e.parentPath === root) continue;
      const cap = relative(root, e.parentPath).split(sep).join("/");
      out[cap] = await readFile(join(e.parentPath, e.name), "utf8").catch(() => "");
    }
    return out;
  }
  const root = `${source.dir}/specs/`;
  const listed = await git(source.repo, ["ls-tree", "-r", "--name-only", source.ref, "--", root]).catch(() => "");
  for (const f of listed.split("\n").filter((f) => f.startsWith(root) && f.endsWith("/spec.md"))) {
    out[f.slice(root.length, -"/spec.md".length)] = await git(source.repo, ["show", `${source.ref}:${f}`]).catch(() => "");
  }
  return out;
}

/**
 * True when the repository git-ignores openspec/: the maintainer keeps specs in their own checkout, outside git.
 * Then a change's worktree starts without them and its commits can't carry them, so Specloop copies them in and out.
 */
export async function specsIgnored(repo: string): Promise<boolean> {
  return (await gitRun(repo, ["check-ignore", "-q", "openspec/config.yaml"])).code === 0;
}

/** Whether git ignores new documents of changes, also in a repository that ignored openspec/ after tracking its config. */
export async function changesIgnored(repo: string): Promise<boolean> {
  return (await gitRun(repo, ["check-ignore", "-q", "openspec/changes/x/proposal.md"])).code === 0;
}

/** Copies the checkout's OpenSpec setup and specs (not other changes or the archive) into a fresh worktree. */
export async function seedLocalSpecs(repo: string, worktree: string) {
  const from = join(repo, "openspec");
  const to = join(worktree, "openspec");
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from)) {
    if (entry === "changes") continue;
    await cp(join(from, entry), join(to, entry), { recursive: true, force: true });
  }
  await mkdir(join(to, "changes", "archive"), { recursive: true });
}

/**
 * Mirrors the change's documents from the worktree into the checkout's openspec/changes/<slug> (replacing what was
 * there), and the OpenSpec config too when the checkout has none yet. The worktree's copy may already be archived
 * (older runs archived on the branch); it still lands as the active change, ready to archive in the checkout.
 */
export async function syncLocalChange(worktree: string, repo: string, slug: string): Promise<string | null> {
  const src = await changeDocsDir(worktree, slug);
  if (!src) return null;
  const root = join(repo, "openspec");
  if (!isOpenSpecRepo(repo)) {
    await mkdir(join(root, "specs"), { recursive: true });
    await cp(join(worktree, "openspec", "config.yaml"), join(root, "config.yaml"));
  }
  const dest = join(repo, openspecChangeDir(slug));
  await rm(dest, { recursive: true, force: true });
  await mkdir(dirname(dest), { recursive: true });
  await cp(src, dest, { recursive: true });
  return dest;
}

/** Pathspecs that hide OpenSpec documents and its generated agent files from code diffs. */
export const SPEC_DIFF_EXCLUDES = [
  ":(exclude)openspec",
  ":(exclude,glob).claude/skills/openspec-*/**",
  ":(exclude,glob).claude/commands/opsx/**",
  ":(exclude,glob).agents/skills/openspec-*/**",
  ":(exclude,glob).agents/skills/.openspec-target",
];
