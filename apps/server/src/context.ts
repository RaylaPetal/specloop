// What a step's prompt carries so its agent doesn't have to look it up: the change's documents and its code diff.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { toPosix } from "./fsutil.js";
import { SPEC_DIFF_EXCLUDES } from "./openspec.js";
import { git } from "./shell.js";

/** Most characters of documents, and of diff, put in one prompt. */
export const PROMPT_TEXT_MAX = 60_000;

/** Tasks first, then delta specs, design and proposal: the order later steps need them in. */
const DOC_ORDER = ["tasks.md", "specs/", "design.md", "proposal.md"];
const rank = (f: string) => {
  const i = DOC_ORDER.findIndex((p) => f.startsWith(p));
  return i < 0 ? DOC_ORDER.length : i;
};

/** The Markdown documents in a change's folder, as paths relative to it. */
export async function changeDocs(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  return (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => toPosix(relative(dir, join(e.parentPath, e.name))))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/**
 * The text of the change's documents for a prompt: whole files while they fit in `limit`, and the rest by path.
 * `shownAs` is the folder as the agent knows it (relative to the repository).
 */
export async function changeDocsBlock(dir: string, shownAs: string, limit = PROMPT_TEXT_MAX): Promise<string> {
  const files = (await changeDocs(dir)).filter((f) => DOC_ORDER.some((p) => f.startsWith(p)));
  const parts: string[] = [];
  const left: string[] = [];
  let used = 0;
  for (const f of files) {
    const text = (await readFile(join(dir, f), "utf8")).trim();
    if (used + text.length > limit) {
      left.push(f);
      continue;
    }
    used += text.length;
    parts.push(`<document path="${shownAs}/${f}">\n${text}\n</document>`);
  }
  if (!files.length) return "";
  return `\n## The change's documents\n${parts.length ? `Their full text; don't read these files again.\n${parts.join("\n")}\n` : ""}${
    left.length ? `Too long to include here, read them yourself:\n${left.map((f) => `- \`${shownAs}/${f}\``).join("\n")}\n` : ""
  }`;
}

/** The change's code diff for the review prompt, or only the changed files with line counts when it is too long. */
export async function diffBlock(cwd: string, base: string, limit = PROMPT_TEXT_MAX): Promise<string> {
  const args = [`${base}...HEAD`, "--", ".", ...SPEC_DIFF_EXCLUDES];
  const diff = await git(cwd, ["diff", ...args]);
  if (diff.length <= limit) return `\n## The diff\nThe whole code change (OpenSpec documents left out); don't run it again.\n<diff>\n${diff || "(no code changes)"}\n</diff>\n`;
  const stat = await git(cwd, ["diff", "--stat=200", ...args]);
  return `\n## Changed files\nThe diff is too long to include (${diff.length} characters). Read it in parts with \`git diff ${base}...HEAD -- <files>\`.\n\`\`\`\n${stat}\n\`\`\`\n`;
}

/**
 * A follow-up review's diff: only what changed since the reviewer last asked for changes (`since`), whole while it
 * fits, and the whole change's file list for orientation.
 */
export async function followUpDiffBlock(cwd: string, base: string, since: string, limit = PROMPT_TEXT_MAX): Promise<string> {
  const excludes = ["--", ".", ...SPEC_DIFF_EXCLUDES];
  const diff = await git(cwd, ["diff", `${since}..HEAD`, ...excludes]);
  const whole = await git(cwd, ["diff", "--stat=200", `${base}...HEAD`, ...excludes]);
  const recent =
    diff.length <= limit
      ? `<diff>\n${diff || "(no code changes)"}\n</diff>`
      : `Too long to include (${diff.length} characters). Read it in parts with \`git diff ${since}..HEAD -- <files>\`.\n\`\`\`\n${await git(cwd, ["diff", "--stat=200", `${since}..HEAD`, ...excludes])}\n\`\`\``;
  return `\n## What changed since your last review\nThe code changes since commit \`${since.slice(0, 12)}\` (OpenSpec documents left out); don't run it again.\n${recent}\n\n## The whole change, by file\n\`\`\`\n${whole}\n\`\`\`\n`;
}
