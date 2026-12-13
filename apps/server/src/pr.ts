import { deliveryRefusal, LOW_CONFIDENCE, parseTasks, type Change, type ChangeDetail, type SpecRunOutput, type PhaseOutput, type PhaseRun } from "@specloop/shared";
import { commentOnIssue } from "./github.js";
import { changeDocsSource, readDocs } from "./openspec.js";
import { exec, git } from "./shell.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Store } from "./store.js";

const NET_TIMEOUT_MS = Number(process.env.SPECLOOP_GIT_NET_TIMEOUT_MS ?? 120_000);

export class PrError extends Error {
  constructor(message: string, readonly status: 400 | 409 | 500 = 400) {
    super(message);
  }
}

const inFlight = new Set<string>();

/**
 * Pushes the change's branch and opens a GitHub PR for it with `gh`, or reuses the open PR for that branch.
 * Safe to call again after more commits land on the branch: it pushes them and returns the same PR.
 */
export async function pushAndOpenPr(store: Store, id: string): Promise<{ url: string; created: boolean }> {
  if (inFlight.has(id)) throw new PrError("A push for this change is already running", 409);
  inFlight.add(id);
  try {
    const change = store.getChange(id);
    if (!change) throw new PrError("not found", 400);
    if (deliveryRefusal(change)) throw new PrError(deliveryRefusal(change), 409);
    if (change.status !== "done") throw new PrError("Only finished changes can be pushed", 409);
    const project = store.getProject(change.projectId);
    if (!project) throw new PrError("Project no longer exists");
    if (!change.branch) throw new PrError("This change has no branch");
    store.addEvent(id, null, "command", `Pushing ${change.branch}`);
    // A change taken over with its tasks written has no step that returned them.
    const source = await changeDocsSource(change, project);
    const tasks = parseTasks((source ? await readDocs(source) : {})["tasks.md"] ?? "");
    const pr = await pushBranchAndOpenPr({
      repo: project.repoPath,
      branch: change.branch,
      base: project.baseBranch,
      title: change.title,
      body: () => buildPrBody(changeDetail(store, change), tasks),
    });
    store.updateChange(id, { prUrl: pr.url, prState: "open" });
    store.addEvent(id, null, "status", pr.created ? "Pull request opened" : "Pushed to the open pull request", pr.url);
    // Only when the PR is new: Push updates says nothing on the issue.
    if (pr.created && change.issueNumber && project.issueComments) {
      const n = change.issueNumber;
      await commentOnIssue(project.repoPath, n, `Pull request opened: ${pr.url}`).catch((e) =>
        store.addEvent(id, null, "warning", `Couldn't comment on issue #${n}`, errText(e)),
      );
    }
    return pr;
  } catch (e) {
    const err = e instanceof PrError ? e : new PrError(errText(e), 500);
    store.addEvent(id, null, "error", "Push / PR failed", err.message);
    throw err;
  } finally {
    inFlight.delete(id);
  }
}

/**
 * Pushes `branch` to the repo's remote and opens a PR against `base`, or reuses the open PR for that branch.
 * Throws PrError with a message meant for the user (no gh, not logged in, no remote, push rejected).
 */
export async function pushBranchAndOpenPr(o: { repo: string; branch: string; base: string; title: string; body: () => string }) {
  await gh(o.repo, ["--version"]);
  const remote = await pickRemote(o.repo);
  await git(o.repo, ["push", "--set-upstream", remote, `refs/heads/${o.branch}:refs/heads/${o.branch}`], NET_TIMEOUT_MS).catch((e) => {
    throw new PrError(`Push failed. ${errText(e)}`);
  });
  const open = JSON.parse(
    (await gh(o.repo, ["pr", "list", "--head", o.branch, "--state", "open", "--json", "url", "--limit", "1"])) || "[]",
  ) as { url: string }[];
  if (open[0]?.url) return { url: open[0].url, created: false };
  const out = await ghWithBody(o.repo, ["pr", "create", "--base", o.base, "--head", o.branch, "--title", o.title], o.body());
  const url = out.split("\n").map((l) => l.trim()).reverse().find((l) => /^https?:\/\//.test(l)) ?? out.trim();
  return { url, created: true };
}

/**
 * Runs `gh` with a long text passed as `--body-file`: a PR body can be longer than Windows allows a command line
 * (32K characters), and a file keeps its newlines and quotes exactly.
 */
export async function ghWithBody(cwd: string, args: string[], body: string) {
  const dir = await mkdtemp(join(tmpdir(), "specloop-gh-"));
  try {
    const file = join(dir, "body.md");
    await writeFile(file, body, "utf8");
    return await gh(cwd, [...args, "--body-file", file]);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Runs `gh`; a missing binary, a logged-out CLI and other failures become PrErrors meant for the user. */
export async function gh(cwd: string, args: string[]) {
  return exec("gh", args, { cwd, timeoutMs: NET_TIMEOUT_MS }).catch((e: Error & { code?: string }) => {
    if (e.code === "ENOENT") throw new PrError("GitHub CLI (gh) not found. Install it from https://cli.github.com and run `gh auth login`.");
    const msg = errText(e);
    if (/auth login|not logged in|authentication/i.test(msg)) throw new PrError("GitHub CLI is not logged in. Run `gh auth login` and try again.");
    throw new PrError(msg, 500);
  });
}

async function pickRemote(cwd: string) {
  const remotes = (await git(cwd, ["remote"])).split("\n").filter(Boolean);
  if (!remotes.length) throw new PrError("This repository has no git remote. Add one (git remote add origin …) and try again.");
  return remotes.includes("origin") ? "origin" : remotes[0];
}

/** Drops the "cmd args:" prefix exec adds, so the user sees what git/gh said. */
export function errText(e: unknown) {
  const m = e instanceof Error ? e.message : String(e);
  return m.replace(/^(git|gh) [^:]*: /, "").trim();
}

function changeDetail(store: Store, change: Change): ChangeDetail {
  return {
    change,
    project: store.getProject(change.projectId)!,
    roundLimit: null,
    disputes: [],
    runs: store.listRuns(change.id),
    testRuns: store.listTestRuns(change.id),
    decisions: store.listDecisions(change.id),
    lockedFiles: store.getChangeRow(change.id)!.state.testFiles,
    testLabels: store.getChangeRow(change.id)!.state.testLabels,
    gateBaseline: store.getChangeRow(change.id)!.state.gateBaseline,
    checkpoints: store.listCheckpoints(change.id),
    behind: null, // not used for the PR description
    unpushed: false,
    baseSpecCommits: 0,
    lastStep: null,
    taskProgress: null,
    parent: change.parentId ? store.link(change.parentId) : null,
    followUps: [],
  };
}

function lastOutput<P extends "propose" | "tasks" | "review">(runs: PhaseRun[], phase: P): (P extends "review" ? PhaseOutput<P> : SpecRunOutput) | null {
  const run = [...runs].reverse().find((r) => r.phase === phase && r.status === "succeeded" && r.output);
  return (run?.output as never) ?? null;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Markdown PR description built from the spec, the final test runs, the review and the decisions. */
export function buildPrBody({ change, runs, testRuns, decisions, lockedFiles }: ChangeDetail, written: { id: string; title: string }[] = []): string {
  const out: string[] = [];
  const proposal = lastOutput(runs, "propose");
  // A Quick change writes its tasks in the proposal step.
  const tasks = lastOutput(runs, "tasks")?.tasks ?? proposal?.tasks ?? written;
  const review = lastOutput(runs, "review");

  out.push("## Summary", "");
  // Merging the PR closes the issue the change started from.
  if (change.issueNumber) out.push(`Closes #${change.issueNumber}`, "");
  out.push(proposal?.summary.trim() || change.request.trim(), "");
  if (proposal?.summary && change.request.trim()) {
    out.push("<details><summary>Original request</summary>", "", change.request.trim(), "", "</details>", "");
  }

  if (tasks?.length) {
    out.push("## Tasks", "");
    for (const t of tasks) out.push(`- [x] **${t.id}** ${oneLine(t.title)}`);
    out.push("");
  }

  const finalRuns = testRuns.filter((r) => r.iteration === change.iteration);
  out.push("## Acceptance tests", "");
  if (finalRuns.length) {
    const passed = finalRuns.filter((r) => r.passed).length;
    const cases = finalRuns[finalRuns.length - 1].results.length;
    out.push(
      `Passed ${passed} of ${finalRuns.length} consecutive full-suite runs${cases ? ` (${cases} test cases)` : ""}` +
        ` after ${change.iteration} implementation round${change.iteration === 1 ? "" : "s"}.`,
    );
  }
  if (lockedFiles.length) {
    out.push("", "Locked test files (written before the implementation, not editable by the implementer):", "");
    for (const f of lockedFiles) out.push(`- \`${f}\``);
  }
  out.push("");

  if (review) {
    out.push("## Review", "", `Verdict: **${review.verdict === "approve" ? "approved" : "changes requested"}**`, "");
    if (review.specCompliance.trim()) out.push(review.specCompliance.trim(), "");
    const minor = review.issues.filter((i) => i.severity === "minor");
    if (minor.length) {
      out.push("Minor issues left for a human:", "");
      for (const i of minor) out.push(`- ${i.file ? `\`${i.file}\`: ` : ""}${oneLine(i.description)}`);
      out.push("");
    }
  }

  if (decisions.length) {
    out.push("## Decisions made by the agents", "");
    out.push("| Question | Decision | Confidence |", "|---|---|---|");
    const cell = (s: string) => oneLine(s).replace(/\|/g, "\\|");
    for (const d of decisions) {
      const decided = d.override ? `${cell(d.override)} *(overridden by you)*` : cell(d.decision);
      const conf = `${Math.round(d.confidence * 100)}%${!d.override && d.confidence < LOW_CONFIDENCE ? " ⚠️" : ""}`;
      out.push(`| ${cell(d.question)} | ${decided} | ${conf} |`);
    }
    out.push("");
  }

  out.push(
    change.specsLocal
      ? `Full spec: OpenSpec change \`${change.slug}\` (proposal, delta specs, design, tasks), kept outside git (\`openspec/\` is ignored in this repository).`
      : `Full spec: OpenSpec change \`${change.slug}\` (proposal, delta specs, design, tasks) under \`openspec/changes/\`; delta specs are applied to \`openspec/specs/\` when archived.`,
    "",
    "---",
    "_Opened by Specloop._",
  );
  return out.join("\n");
}
