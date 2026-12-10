// The skills an agent can be given: folders with a SKILL.md, in the repository and in the maintainer's own folders.
// Specloop lists them to Claude and Codex alike, by name, description and path; the agent reads the file when it fits.
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SkillInfo } from "@specloop/shared";

const REPO_DIRS = [".claude/skills", ".agents/skills"];
const userDirs = () => {
  const home = homedir();
  return [join(home, ".claude", "skills"), join(process.env.CODEX_HOME || join(home, ".codex"), "skills"), join(home, ".agents", "skills")];
};

/** `name` and `description` from a SKILL.md's front matter: plain, quoted, or a block (`>` or `|`) of indented lines. */
export function frontMatter(text: string): { name: string; description: string } {
  const head = text.replace(/^﻿/, "").match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  const lines = head.split(/\r?\n/);
  const field = (key: string) => {
    const i = lines.findIndex((l) => l.startsWith(`${key}:`));
    if (i < 0) return "";
    const first = lines[i].slice(key.length + 1).trim();
    const more: string[] = [];
    for (let n = i + 1; n < lines.length && (/^\s+\S/.test(lines[n]) || !lines[n].trim()); n++) more.push(lines[n].trim());
    const value = [/^[>|][+-]?$/.test(first) ? "" : first, ...more].filter(Boolean).join(" ");
    return value.replace(/^(["'])([\s\S]*)\1$/, "$2");
  };
  return { name: field("name"), description: field("description") };
}

/** Skills one level under a folder. An unreadable one is left out. */
function scan(dir: string, source: SkillInfo["source"], shownAs = dir): SkillInfo[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => !n.startsWith(".")).sort();
  } catch {
    return [];
  }
  const out: SkillInfo[] = [];
  for (const folder of names) {
    try {
      const { name, description } = frontMatter(readFileSync(join(dir, folder, "SKILL.md"), "utf8"));
      const id = name || folder;
      // OpenSpec's workflow skills do what the pipeline's steps already do.
      if (folder.startsWith("openspec-") || id.startsWith("openspec-")) continue;
      out.push({ id: `${source}:${id}`, name: id, description, source, path: source === "repo" ? `${shownAs}/${folder}/SKILL.md` : join(dir, folder, "SKILL.md") });
    } catch {
      // Not a skill folder.
    }
  }
  return out;
}

/** The first skill of each name wins. */
const unique = (list: SkillInfo[]) => [...new Map([...list].reverse().map((s) => [s.id, s])).values()].sort((a, b) => a.name.localeCompare(b.name));

/** The repository's skills, with paths relative to it. */
export const repoSkills = (repo: string) => unique(REPO_DIRS.flatMap((d) => scan(join(repo, d), "repo", d)));
/** The maintainer's own skills, for Claude Code or Codex. */
export const userSkills = (dirs = userDirs()) => unique(dirs.flatMap((d) => scan(d, "user")));
