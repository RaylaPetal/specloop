// A project's OpenSpec capabilities (openspec/specs/**/spec.md), read by Specloop itself: from the base branch
// through git, so it works whatever is checked out, or from the checkout when the project keeps its specs local.
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type {
  Capability,
  CapabilityTrace,
  Change,
  Project,
  ProjectSpecs,
  RequirementTrace,
  TestCaseResult,
  TestLabel,
  TestRun,
  TraceChange,
  TraceOp,
  TraceResult,
  TraceTest,
} from "@specloop/shared";
import { resultsFor } from "./junit.js";
import { changeDocsSource, readDeltas, specsIgnored } from "./openspec.js";
import { git } from "./shell.js";
import type { Store } from "./store.js";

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

// ---------- Traceability: delta specs, requirement keys and the replay ----------

export interface ParsedDelta {
  added: string[];
  modified: string[];
  removed: string[];
  renamed: { from: string; to: string }[];
}

const REQ_HEADING = /^#{3}\s+Requirement:\s*(.+?)\s*$/;
/** `### Requirement: <name>` inside a RENAMED FROM/TO line, with bullets, bold and backticks around it. */
const renameLine = (line: string): { side: "from" | "to"; name: string } | null => {
  const m = line.match(/^\s*(?:[-*+]\s+)?(?:\*\*|__)?(FROM|TO)\s*:?\s*(?:\*\*|__)?\s*:?\s*(.*)$/i);
  if (!m) return null;
  const rest = m[2].replace(/`/g, "").replace(/\*\*|__/g, "").trim();
  const name = rest.match(/^#{3}\s+Requirement:\s*(.+?)\s*$/)?.[1] ?? rest.replace(/^Requirement:\s*/i, "").trim();
  return name ? { side: m[1].toLowerCase() as "from" | "to", name } : null;
};

/** The requirement names a change's delta spec adds, modifies, removes and renames (see design D3). */
export function parseDelta(text: string): ParsedDelta {
  const out: ParsedDelta = { added: [], modified: [], removed: [], renamed: [] };
  let section: keyof ParsedDelta | null = null;
  let from: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      const kind = h2[1].match(/^(ADDED|MODIFIED|REMOVED|RENAMED)\s+Requirements$/i)?.[1].toLowerCase();
      section = (kind as keyof ParsedDelta | undefined) ?? null;
      from = null;
      continue;
    }
    if (!section) continue;
    if (section === "renamed") {
      const r = renameLine(line);
      if (!r) continue;
      if (r.side === "from") from = r.name;
      else if (from !== null) {
        out.renamed.push({ from, to: r.name });
        from = null;
      }
      continue;
    }
    const req = line.match(REQ_HEADING);
    if (req) out[section].push(req[1]);
  }
  return out;
}

const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

/** Matching key of a requirement: capability path and name, trimmed, whitespace collapsed, case ignored. */
export function requirementKey(capability: string, name: string): string {
  const cap = norm(capability.replace(/\\/g, "/")).replace(/^\.?\/?openspec\/specs\//, "").replace(/\/spec\.md$/, "").replace(/^\/+|\/+$/g, "");
  return `${cap}\0${norm(name.trim().replace(/^Requirement:\s*/i, ""))}`;
}

/** Each `### Requirement:` of a base spec with its markdown up to the next `###`/`##` heading, in file order. */
export function requirementBlocks(text: string): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  let cur: { name: string; lines: string[] } | null = null;
  const close = () => {
    if (cur) out.push({ name: cur.name, text: cur.lines.join("\n").trim() });
    cur = null;
  };
  for (const line of text.split(/\r?\n/)) {
    const req = line.match(REQ_HEADING);
    if (req) {
      close();
      cur = { name: req[1], lines: [] };
    } else if (/^#{1,3}\s/.test(line)) close();
    else cur?.lines.push(line);
  }
  close();
  return out;
}

/** One change as the replay sees it. */
export interface ReplayChange {
  change: Pick<Change, "id" | "title" | "status" | "delivery" | "branch" | "prUrl" | "prState" | "createdAt">;
  /** Parsed delta specs by capability path. */
  deltas: Record<string, ParsedDelta>;
  /** Its test labels with their latest results. */
  tests: { label: TestLabel; result: TraceResult; bySuite: boolean; runAt: number | null }[];
}

const OP_RANK: Record<TraceOp, number> = { added: 3, modified: 2, renamed: 1 };

/**
 * Links the changes and labelled tests of a project to the requirements of one capability (design D4): changes
 * replayed oldest first, renames moving what was linked, removals dropping it. Cancelled changes are left out.
 */
export function replayTrace(capability: { path: string; text: string },changes: ReplayChange[]): RequirementTrace[] {
  type Linked = { changes: Map<string, TraceChange>; tests: TraceTest[] };
  const linked = new Map<string, Linked>();
  const at = (key: string) => {
    let l = linked.get(key);
    if (!l) linked.set(key, (l = { changes: new Map(), tests: [] }));
    return l;
  };
  const link = (key: string, c: ReplayChange["change"], op: TraceOp) => {
    const l = at(key);
    const prev = l.changes.get(c.id);
    if (prev && OP_RANK[prev.op] >= OP_RANK[op]) return;
    l.changes.set(c.id, { id: c.id, title: c.title, status: c.status, delivery: c.delivery, branch: c.branch, prUrl: c.prUrl, prState: c.prState, createdAt: c.createdAt, op });
  };
  const ordered = changes.filter((c) => c.change.status !== "cancelled").sort((a, b) => a.change.createdAt - b.change.createdAt);
  for (const rc of ordered) {
    const deltas = Object.entries(rc.deltas);
    for (const [cap, d] of deltas)
      for (const r of d.renamed) {
        const from = requirementKey(cap, r.from);
        const to = requirementKey(cap, r.to);
        if (from !== to) {
          const moved = linked.get(from);
          linked.delete(from);
          if (moved) {
            const target = at(to);
            for (const [id, c] of moved.changes) if (!target.changes.has(id) || OP_RANK[target.changes.get(id)!.op] < OP_RANK[c.op]) target.changes.set(id, c);
            target.tests.push(...moved.tests);
          }
        }
        link(to, rc.change, "renamed");
      }
    for (const [cap, d] of deltas) for (const name of d.removed) linked.delete(requirementKey(cap, name));
    for (const [cap, d] of deltas) {
      for (const name of d.added) link(requirementKey(cap, name), rc.change, "added");
      for (const name of d.modified) link(requirementKey(cap, name), rc.change, "modified");
    }
    for (const t of rc.tests) {
      if (!t.label.capability.trim() || !t.label.requirement.trim()) continue;
      at(requirementKey(t.label.capability, t.label.requirement)).tests.push({ changeId: rc.change.id, changeTitle: rc.change.title, ...t });
    }
  }
  return requirementBlocks(capability.text).map((b) => {
    const l = linked.get(requirementKey(capability.path, b.name));
    return {
      name: b.name,
      text: b.text,
      changes: l ? [...l.changes.values()].sort((a, b) => b.createdAt - a.createdAt) : [],
      tests: l ? [...l.tests] : [],
    };
  });
}

/**
 * Latest result of a labelled test (design D6): from the runs of the change's highest iteration, per test when they
 * have a report, else the whole suite's (`bySuite`).
 */
export function latestResult(runs: TestRun[], label: Pick<TestLabel, "name">): { result: TraceResult; bySuite: boolean; runAt: number | null } {
  if (!runs.length) return { result: "not_run", bySuite: false, runAt: null };
  const top = Math.max(...runs.map((r) => r.iteration));
  const latest = runs.filter((r) => r.iteration === top);
  const runAt = Math.max(...latest.map((r) => r.createdAt));
  const perTest = latest.filter((r) => r.results.some((t) => t.name !== SUITE));
  const verdict = (s: Set<TestCaseResult["status"]>): TraceResult =>
    s.has("passed") && s.has("failed") ? "flaky" : s.has("failed") ? "failed" : s.has("passed") ? "passed" : "skipped";
  if (!perTest.length) return { result: verdict(new Set(latest.map((r) => (r.passed ? "passed" : "failed")))), bySuite: true, runAt };
  const seen = new Set<TestCaseResult["status"]>();
  for (const r of perTest) {
    const hits = resultsFor(r.results, label.name);
    if (!hits.length) continue;
    // One run's entries for the test (parameterised cases): failed if any failed, skipped if all skipped.
    seen.add(hits.some((h) => h.status === "failed") ? "failed" : hits.every((h) => h.status === "skipped") ? "skipped" : "passed");
  }
  if (!seen.size) return { result: "missing", bySuite: false, runAt };
  return { result: verdict(seen), bySuite: false, runAt };
}

/** The name the engine records for the whole suite when the test command writes no report. */
const SUITE = "(suite)";

const deltaCache = new Map<string, { key: string; deltas: Record<string, ParsedDelta> }>();

/** A change's parsed delta specs, cached per change id, `updatedAt` and where its documents were read from. */
async function changeDeltas(change: Change, project: Project): Promise<Record<string, ParsedDelta>> {
  const source = await changeDocsSource(change, project);
  if (!source) return {};
  const key = `${change.updatedAt}|${source.kind === "dir" ? source.dir : `${source.ref}:${source.dir}`}`;
  const hit = deltaCache.get(change.id);
  if (hit?.key === key) return hit.deltas;
  const texts = await readDeltas(source).catch(() => ({}) as Record<string, string>);
  const deltas = Object.fromEntries(Object.entries(texts).map(([cap, text]) => [cap, parseDelta(text)]));
  deltaCache.set(change.id, { key, deltas });
  return deltas;
}

/**
 * One capability with, per requirement, the project's changes behind it and the labelled tests that check it.
 * Null when the project has no such capability.
 */
export async function traceCapability(store: Store, project: Project, path: string): Promise<CapabilityTrace | null> {
  const loaded = await load(project);
  const text = loaded.texts.get(path);
  if (text === undefined) return null;
  const changes = store.listChanges(project.id).filter((c) => c.status !== "cancelled");
  const replay: ReplayChange[] = await Promise.all(
    changes.map(async (c) => {
      const labels = store.getChangeRow(c.id)?.state.testLabels ?? [];
      const runs = labels.length ? store.listTestRuns(c.id) : [];
      return {
        change: c,
        deltas: await changeDeltas(c, project),
        tests: labels.map((label) => ({ label, ...latestResult(runs, label) })),
      };
    }),
  );
  const cap = parseSpec(path, text);
  return { path, purpose: cap.purpose, local: loaded.local, requirements: replayTrace({ path, text }, replay) };
}

/** Every project's capabilities for the Specs page; a project whose specs can't be read carries the error. */
export async function allSpecs(projects: Project[]): Promise<ProjectSpecs[]> {
  return Promise.all(
    projects.map(async (p) => {
      const project = { id: p.id, name: p.name, baseBranch: p.baseBranch };
      try {
        if (!existsSync(p.repoPath)) throw new Error(`Repository not found: ${p.repoPath}`);
        return { project, ...(await listCapabilities(p)), error: "" };
      } catch (e) {
        return { project, local: false, capabilities: [], error: e instanceof Error ? e.message : String(e) };
      }
    }),
  );
}
