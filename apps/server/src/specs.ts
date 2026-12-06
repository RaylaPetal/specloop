// A project's OpenSpec capabilities (openspec/specs/**/spec.md), read by Specloop itself: from the base branch
// through git, so it works whatever is checked out, or from the checkout when the project keeps its specs local.
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { Capability, Project } from "@specloop/shared";
import { specsIgnored } from "./openspec.js";
import { git } from "./shell.js";

const SPECS = "openspec/specs";

/** Path, Purpose text and requirement names of one spec file. */
export function parseSpec(path: string, text: string): Capability {
  const purpose = text.match(/^##\s+Purpose\s*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/m)?.[1].trim() ?? "";
  const requirements = [...text.matchAll(/^###\s+Requirement:\s*(.+?)\s*$/gm)].map((m) => m[1]);
  return { path, purpose, requirements };
}

interface Loaded {
  key: string;
  local: boolean;
  caps: Capability[];
  texts: Map<string, string>;
}
const cache = new Map<string, Loaded>();

async function localFiles(repo: string): Promise<string[]> {
  const root = join(repo, SPECS);
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (e.isFile() && e.name === "spec.md") out.push(relative(root, join(e.parentPath, e.name)).split(sep).join("/"));
  }
  return out.sort();
}

/** Every capability, with the spec texts, cached until the base branch (or a local spec file) changes. */
async function load(project: Project): Promise<Loaded> {
  const local = await specsIgnored(project.repoPath);
  let key: string;
  let files: string[];
  if (local) {
    files = await localFiles(project.repoPath);
    const times = await Promise.all(files.map((f) => stat(join(project.repoPath, SPECS, f)).then((s) => s.mtimeMs, () => 0)));
    key = `local:${files.map((f, i) => `${f}@${times[i]}`).join("|")}`;
  } else {
    const head = await git(project.repoPath, ["rev-parse", project.baseBranch]).catch(() => "");
    key = `git:${head}`;
    const hit = cache.get(project.id);
    if (hit?.key === key) return hit;
    const listed = head ? await git(project.repoPath, ["ls-tree", "-r", "--name-only", head, "--", SPECS]).catch(() => "") : "";
    files = listed
      .split("\n")
      .filter((f) => f.endsWith("/spec.md"))
      .map((f) => f.slice(SPECS.length + 1))
      .sort();
  }
  const hit = cache.get(project.id);
  if (hit?.key === key) return hit;
  const texts = new Map<string, string>();
  const head = key.startsWith("git:") ? key.slice(4) : "";
  for (const f of files) {
    const text = local
      ? await readFile(join(project.repoPath, SPECS, f), "utf8").catch(() => "")
      : await git(project.repoPath, ["show", `${head}:${SPECS}/${f}`]).catch(() => "");
    texts.set(f.replace(/\/spec\.md$/, ""), text);
  }
  const caps = [...texts].map(([path, text]) => parseSpec(path, text));
  const loaded = { key, local, caps, texts };
  cache.set(project.id, loaded);
  return loaded;
}

export async function listCapabilities(project: Project): Promise<{ local: boolean; capabilities: Capability[] }> {
  const { local, caps } = await load(project);
  return { local, capabilities: caps };
}

export async function readCapability(project: Project, path: string): Promise<string | null> {
  return (await load(project)).texts.get(path) ?? null;
}

const STOP = new Set(
  "the and for with that this from into when then than should would could will shall must also only each every have has had are was were been being not but can its our your their there here what which who how why all any add make use using new change changes support update fix able like just more most some such them they very want need".split(
    " ",
  ),
);

/** Lowercased words of 3+ letters, minus common ones, with a plural "s" or "es" dropped. */
export function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (let w of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length <= 2 || STOP.has(w)) continue;
    if (w.length > 4 && /(ch|sh|x|z|ss)es$/.test(w)) w = w.slice(0, -2);
    else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
    out.add(w);
  }
  return out;
}

/**
 * The capabilities that look most related to a request: each request word scores 3 when it is in the capability's
 * path, 2 when in a requirement name, 1 when in the purpose. Top `limit` with a score above 0.
 */
export function rankRelated(caps: Capability[], text: string, limit = 8): Capability[] {
  const words = tokens(text);
  if (!words.size) return [];
  return caps
    .map((c, i) => {
      const path = tokens(c.path.replace(/[/_-]/g, " "));
      const reqs = tokens(c.requirements.join(" "));
      const purpose = tokens(c.purpose);
      let score = 0;
      for (const w of words) score += (path.has(w) ? 3 : 0) + (reqs.has(w) ? 2 : 0) + (purpose.has(w) ? 1 : 0);
      return { c, score, i };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.c);
}

/** Related capabilities for a change's spec phases; never throws (an empty list just means none found). */
export async function relatedCapabilities(project: Project, title: string, request: string): Promise<Capability[]> {
  try {
    return rankRelated((await load(project)).caps, `${title}\n${request}`);
  } catch {
    return [];
  }
}
