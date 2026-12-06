import PQueue from "p-queue";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  AGENT_KINDS,
  PIPELINE,
  gateOf,
  PHASE_LABEL,
  type AgentConfig,
  type AgentKind,
  type AgentPhase,
  type Change,
  type Phase,
  type PhaseOutput,
  type Project,
  type LastStep,
  type TestCaseResult,
} from "@specloop/shared";
import { adapters, AgentError, tail } from "./agents/index.js";
import { emptyState, type EngineState } from "./db.js";
import { failureSignature, parseTestReport } from "./junit.js";
import { DOCS_DIR, WORKTREES_DIR } from "./paths.js";
import {
  applyInstructions,
  archiveChange,
  archivedName,
  artifactInstructions,
  changeDocsDir,
  ensureChange,
  ensureOpenSpec,
  isOpenSpecRepo,
  projectContext,
  seedLocalSpecs,
  specsIgnored,
  syncLocalChange,
  validateChange,
  SPEC_DIFF_EXCLUDES,
} from "./openspec.js";
import { SETUP_BRANCH } from "./setup.js";
import { behindBase } from "./sync.js";
import { relatedCapabilities } from "./specs.js";
import { readLimits } from "./limits.js";
import { buildPrompt, changeDir, reviewFeedback, SYSTEM_PROMPT, type ParentContext } from "./prompts.js";
import { outputJsonSchema, parseOutput } from "./schema.js";
import { exec, git, gitRun, sh } from "./shell.js";
import { toolStatus } from "./tools.js";
import type { Store } from "./store.js";

const COMMIT_ID = ["-c", "user.name=Specloop", "-c", "user.email=specloop@localhost"];
const TEST_TIMEOUT_MS = Number(process.env.SPECLOOP_TEST_TIMEOUT_MS ?? 15 * 60_000);

class Interrupted extends Error {
  constructor(readonly reason: "pause" | "cancel") {
    super(reason);
  }
}

/** Halts the run loop and moves the change to a terminal or waiting status. */
class Halt extends Error {
  constructor(readonly status: Change["status"], message: string) {
    super(message);
  }
}

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

export function slugify(s: string) {
  return (
    s
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/, "") || "change"
  );
}

export class Engine {
  // Sized by applyLimits(): Settings, or the SPECLOOP_MAX_* environment variables.
  private changeQueue = new PQueue({ concurrency: 3 });
  private agentQueues = Object.fromEntries(
    AGENT_KINDS.map((k) => [k, new PQueue({ concurrency: Number(process.env[`SPECLOOP_MAX_${k.toUpperCase()}`] ?? (k === "fake" ? 10 : 2)) })]),
  ) as Record<AgentKind, PQueue>;
  private active = new Map<string, { abort: AbortController; reason?: "pause" | "cancel" }>();
  private readonly steps = new Map<string, LastStep>();
  private queued = new Set<string>();

  constructor(private store: Store) {
    this.applyLimits();
  }

  /**
   * Resizes the queues to the current limits. Running work is never interrupted: a lower limit only holds back the
   * next starts, and a higher one starts queued work right away.
   */
  applyLimits() {
    const l = readLimits(this.store);
    this.changeQueue.concurrency = l.changes.value;
    this.agentQueues.claude.concurrency = l.claude.value;
    this.agentQueues.codex.concurrency = l.codex.value;
  }

  /** Re-queue anything that was mid-flight when the server stopped. */
  recover() {
    for (const c of this.store.listChanges()) {
      if (c.status === "running" || c.status === "queued") {
        this.store.updateChange(c.id, { status: "queued" });
        this.enqueue(c.id);
      }
    }
  }

  enqueue(id: string) {
    if (this.queued.has(id) || this.active.has(id)) return;
    this.queued.add(id);
    void this.changeQueue.add(async () => {
      this.queued.delete(id);
      await this.run(id);
    });
  }

  pause(id: string) {
    const a = this.active.get(id);
    if (a) {
      a.reason = "pause";
      a.abort.abort();
    } else this.store.updateChange(id, { status: "paused" });
  }

  cancel(id: string) {
    const a = this.active.get(id);
    if (a) {
      a.reason = "cancel";
      a.abort.abort();
    } else this.store.updateChange(id, { status: "cancelled" });
  }

  resume(id: string) {
    const row = this.store.getChangeRow(id);
    const cap = row?.pipeline.loop.maxCostUsd;
    // Resuming after hitting the cost cap allows another cap's worth of spend.
    if (row && cap && row.costUsd - row.state.costCapBase >= cap) this.store.updateState(id, { costCapBase: row.costUsd });
    this.store.updateChange(id, { status: "queued", error: "" });
    this.enqueue(id);
  }

  /** Lets a change stopped at a human checkpoint go on. Notes are the maintainer's answers to an exploration. */
  async approve(id: string, notes = "") {
    const change = this.store.getChange(id);
    if (!change) return;
    const gate = gateOf(change);
    if (gate === "sync") return this.continueSync(id);
    if (gate === "exploration") this.store.updateState(id, { exploreNotes: notes.trim() });
    else if (gate === "proposal") {
      this.store.updateState(id, { proposalApproved: true });
      this.log(id, "status", "Proposal accepted");
    } else this.store.updateState(id, { tasksApproved: true });
    this.resume(id);
  }

  /** Saves the maintainer's edit to one of the change's OpenSpec documents and commits it. */
  async saveDoc(id: string, file: string, content: string) {
    const { change } = this.ctx(id);
    if (this.active.has(id) || change.status === "running" || change.status === "queued") throw new Error("Pause the change before editing its documents");
    const dir = join(change.worktreePath, changeDir(change));
    const path = resolve(dir, file);
    if (!file.endsWith(".md") || !path.startsWith(dir + "/") || !existsSync(path)) throw new Error(`Not a document of this change: ${file}`);
    await writeFile(path, content.endsWith("\n") ? content : content + "\n");
    if (!(await git(change.worktreePath, ["status", "--porcelain", "--", path]))) return;
    await this.commit(change.worktreePath, `specloop(${change.slug}): ${file} edited by the maintainer`);
    await this.syncSpecs(id);
    this.log(id, "file", `You edited ${file}`);
  }

  /** Sends the proposal back to its agent with the maintainer's feedback. */
  requestProposalChanges(id: string, feedback: string) {
    this.store.updateState(id, { feedback: feedback.trim(), proposalApproved: false });
    this.store.updateChange(id, { phase: "propose" });
    this.log(id, "status", "Changes requested on the proposal", feedback.trim());
    this.resume(id);
  }

  /** Restart from a given phase. Restarting at or before `tests` drops the test lock. */
  retryFrom(id: string, phase: Phase, instruction = "") {
    const idx = PIPELINE.indexOf(phase);
    if (idx <= PIPELINE.indexOf("tests")) {
      const row = this.store.getChangeRow(id)!;
      this.store.updateState(id, {
        ...emptyState(),
        tasksApproved: row.state.tasksApproved && idx > PIPELINE.indexOf("tasks"),
        exploreNotes: idx > PIPELINE.indexOf("explore") ? row.state.exploreNotes : "",
        proposalApproved: row.state.proposalApproved && idx > PIPELINE.indexOf("propose"),
        costCapBase: row.state.costCapBase,
      });
      this.store.updateChange(id, { phase, iteration: 0, lockCommit: "", ...(phase === "explore" ? { explore: true } : {}) });
    } else {
      this.store.updateState(id, { stallCount: 0, lastSignature: "" });
      this.store.updateChange(id, { phase });
    }
    this.store.updateState(id, { instruction: instruction.trim() });
    if (instruction.trim()) this.log(id, "status", `Rerun from ${PHASE_LABEL[phase]} with your instruction`, instruction.trim());
    this.resume(id);
  }

  // ------------------------------------------------------------------

  private log(changeId: string, kind: Parameters<Store["addEvent"]>[2], title: string, body = "", runId: string | null = null) {
    this.store.addEvent(changeId, runId, kind, title, body);
    if (kind === "tool" || kind === "command" || kind === "file") {
      const detail = kind === "command" ? "" : body.split("\n")[0].trim();
      this.steps.set(changeId, { kind, title: `${title}${detail ? ` ${detail}` : ""}`.slice(0, 200), at: Date.now() });
    }
  }

  /** What the change's agent did last (a tool call, command or file edit), kept in memory for the board. */
  lastStep(changeId: string): LastStep | null {
    return this.steps.get(changeId) ?? null;
  }

  private async run(id: string) {
    const abort = new AbortController();
    const slot: { abort: AbortController; reason?: "pause" | "cancel" } = { abort };
    this.active.set(id, slot);
    try {
      const change = this.store.getChange(id);
      if (!change || change.status !== "queued") return;
      this.store.updateChange(id, { status: "running", error: "" });
      await this.ensureWorktree(id);
      await this.prepareWorktree(id);
      await this.loop(id, abort.signal, slot);
    } catch (err) {
      if (err instanceof Interrupted || slot.reason) {
        const reason = err instanceof Interrupted ? err.reason : slot.reason!;
        this.store.updateChange(id, { status: reason === "pause" ? "paused" : "cancelled" });
        this.log(id, "status", reason === "pause" ? "Paused" : "Cancelled");
      } else if (err instanceof Halt) {
        this.store.updateChange(id, { status: err.status, error: err.status === "done" ? "" : err.message });
        this.log(id, err.status === "done" ? "status" : err.status === "awaiting_approval" ? "status" : "error", err.message);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        this.store.updateChange(id, { status: "failed", error: msg });
        this.log(id, "error", "Run failed", msg);
      }
    } finally {
      this.active.delete(id);
      await this.syncSpecs(id);
    }
  }

  /** Local specs (openspec/ git-ignored): mirrors the change's documents into the maintainer's checkout. */
  private async syncSpecs(id: string) {
    const change = this.store.getChange(id);
    const project = change && this.store.getProject(change.projectId);
    if (!change?.specsLocal || !project || change.specArchive || !change.worktreePath || !existsSync(change.worktreePath)) return;
    await syncLocalChange(change.worktreePath, project.repoPath, change.slug).catch((e: Error) =>
      this.log(id, "warning", "Could not copy the OpenSpec change into your checkout", e.message),
    );
  }

  /**
   * Archives the finished change's OpenSpec documents: applies its spec deltas to openspec/specs and moves it under
   * openspec/changes/archive. Local specs are archived in the maintainer's checkout; otherwise on the change's branch.
   */
  /**
   * The change's work reached the base branch: record it, archive its OpenSpec change, keep a copy of its documents
   * and remove its worktree (only when it has no uncommitted edits). Each step is skipped when already done, so
   * shipping again finishes whatever an earlier attempt couldn't.
   */
  async ship(id: string, how: "merged" | "committed" | "manual") {
    const { change, project, state } = this.ctx(id);
    if (change.status !== "done") throw new Error("Only finished changes can be shipped");
    if (!change.shippedAt) {
      this.store.updateChange(id, { shippedAt: Date.now() });
      if (state.autoShipOff) this.store.updateState(id, { autoShipOff: false });
      const why = { merged: "its pull request was merged", committed: `its edits were committed on ${project.baseBranch}`, manual: "marked by hand" }[how];
      this.log(id, "status", "Shipped", `The change is in ${project.baseBranch}: ${why}.`);
    }
    if (!this.store.getChange(id)!.specArchive)
      await this.archiveSpec(id).catch((e: Error) => this.log(id, "warning", "Couldn't archive the OpenSpec change on ship", `${e.message}\nArchive spec is still available.`));

    const r = await this.removeWorktree(id);
    this.store.updateChange(id, { shipNote: r.kept.length ? `Kept the worktree: it has uncommitted edits.\n${r.kept.join("\n")}` : "" });
  }

  /**
   * Removes a finished change's worktree after keeping a copy of its OpenSpec documents. A worktree with the
   * maintainer's uncommitted edits is kept; `kept` lists them. The branch always stays.
   */
  async removeWorktree(id: string): Promise<{ removed: boolean; kept: string[] }> {
    const { change, project, state } = this.ctx(id);
    if (this.active.has(id) || change.status === "running" || change.status === "queued") throw new Error("The change is running");
    const wt = change.worktreePath;
    if (!wt || !existsSync(wt)) return { removed: false, kept: [] };
    const docs = await changeDocsDir(wt, change.slug);
    if (docs) {
      const keep = join(DOCS_DIR, id);
      await rm(keep, { recursive: true, force: true });
      await mkdir(DOCS_DIR, { recursive: true });
      await cp(docs, keep, { recursive: true });
    }
    // Specloop's own leftovers (test reports, the CodeGraph index) don't count as the maintainer's edits.
    const ours = [state.junitPath || project.junitPath, ".codegraph/", ".specloop-results/"].filter(Boolean).map((p) => p.replace(/^\.\//, ""));
    const kept = (await git(wt, ["status", "--porcelain"]))
      .split("\n")
      .filter(Boolean)
      .map((l) => l.slice(3))
      .filter((f) => !ours.some((p) => f === p || f.startsWith(p.endsWith("/") ? p : `${p}/`)) && !f.startsWith("openspec/"));
    if (kept.length) {
      this.log(id, "warning", "Kept the worktree: it has uncommitted edits", `${wt}\n${kept.join("\n")}`);
      return { removed: false, kept };
    }
    await git(project.repoPath, ["worktree", "remove", "--force", wt]).catch(() => rm(wt, { recursive: true, force: true }));
    await git(project.repoPath, ["worktree", "prune"]).catch(() => {});
    this.log(id, "status", "Removed the worktree", `${wt}\nThe branch ${change.branch} is kept; documents, diff and activity stay readable here.`);
    return { removed: true, kept: [] };
  }

  /**
   * Merges the base branch into the change's branch, then proves the acceptance tests again (verify only, no new
   * review). On conflicts: `manual` leaves the merge in the worktree for the maintainer, `agent` hands it to the
   * implement agent (not when locked tests conflict), `merge` refuses and changes nothing.
   */
  async syncWithBase(id: string, mode: "merge" | "manual" | "agent") {
    const { change, project, state } = this.ctx(id);
    if (this.active.has(id) || change.status === "running" || change.status === "queued") throw new Error("Pause the change before syncing it");
    if (change.delivery === "shipped" || change.status === "cancelled") throw new Error("Shipped and cancelled changes aren't synced");
    const behind = await behindBase(change, project);
    if (!behind?.count) throw new Error(`Already up to date with ${project.baseBranch}`);
    await this.ensureWorktree(id);
    const cwd = this.ctx(id).change.worktreePath;
    if (await git(cwd, ["status", "--porcelain", "--untracked-files=no"])) throw new Error(`The change's worktree has uncommitted edits. Commit or discard them first:\n${cwd}`);
    const base = project.baseBranch;
    const n = `${behind.count} commit${behind.count === 1 ? "" : "s"}`;
    const baseHead = await git(cwd, ["rev-parse", base]);

    if (!behind.conflicts.length) {
      await git(cwd, [...COMMIT_ID, "merge", "--no-edit", "-m", `specloop(${change.slug}): sync with ${base}`, baseHead]);
      this.store.updateState(id, { syncBase: baseHead });
      this.log(id, "status", `Merged ${n} from ${base}`, "Verifying the acceptance tests again.");
      return this.verifyAfterSync(id);
    }
    if (mode === "merge") throw new Error(`Merging ${base} conflicts in:\n${behind.conflicts.join("\n")}\nResolve it yourself or let the agent do it.`);
    const locked = behind.conflicts.filter((f) => state.testFiles.includes(f));
    if (mode === "agent" && locked.length) throw new Error(`The conflicts touch locked acceptance tests, which the agent may not edit:\n${locked.join("\n")}\nResolve them yourself.`);

    // Leaves conflict markers in the worktree; exit 1 is the expected "conflicts" answer.
    await gitRun(cwd, [...COMMIT_ID, "merge", "--no-commit", "--no-ff", baseHead]);
    this.store.updateState(id, { syncBase: baseHead });
    if (mode === "manual") {
      this.store.updateChange(id, { syncConflicts: behind.conflicts, status: "awaiting_approval", phase: "verify", error: "" });
      this.log(id, "status", `Merging ${n} from ${base}: resolve the conflicts`, `In ${cwd}:\n${behind.conflicts.join("\n")}\nCommit the merge, then continue.`);
      return;
    }
    const subjects = await git(cwd, ["log", "--format=- %s", `HEAD..${base}`]).catch(() => "");
    const mine = await git(cwd, ["log", "--format=- %s", `${base}..HEAD`]).catch(() => "");
    this.store.updateState(id, {
      verifyOnly: true,
      lastSignature: "",
      stallCount: 0,
      feedback:
        `The base branch ${base} was merged into this branch and conflicts in these files (conflict markers are in the worktree):\n` +
        `${behind.conflicts.map((f) => `- ${f}`).join("\n")}\n\n` +
        `Resolve every conflict keeping both sides' intent: this change's behaviour and the base branch's new work. ` +
        `Remove all conflict markers. Don't edit the locked acceptance tests.\n\n` +
        `This change's commits:\n${mine}\n\nNew on ${base}:\n${subjects}`,
    });
    this.store.updateChange(id, { phase: "implement", status: "queued", error: "", syncConflicts: [] });
    this.log(id, "status", `Merging ${n} from ${base}: the implement agent resolves the conflicts`, behind.conflicts.join("\n"));
    this.enqueue(id);
  }

  /**
   * Sends the maintainer's pending diff comments (and an optional overall note) to the implement agent as a new
   * round: implement, verify, review, without rerunning the spec steps. The round doesn't count against the
   * automatic fix-round limit.
   */
  sendReview(id: string, note = "") {
    const { change } = this.ctx(id);
    if (this.active.has(id) || !["done", "awaiting_approval", "needs_attention"].includes(change.status))
      throw new Error("Send a review when the change is done, waiting for you, or needs attention");
    if (gateOf(change) && gateOf(change) !== "tasks") throw new Error("Finish the current checkpoint first");
    if (change.delivery === "shipped") throw new Error("This change has shipped; start a follow-up instead");
    if (!change.lockCommit) throw new Error("There's no code to review yet");
    const pending = this.store.listComments(id).filter((c) => c.round === null);
    if (!pending.length) throw new Error("Add at least one comment to the diff first");
    const round = Math.max(0, ...this.store.listComments(id).map((c) => c.round ?? 0)) + 1;
    this.store.stampComments(pending.map((c) => c.id), round);
    this.store.updateState(id, {
      feedback: reviewFeedback(note, pending),
      reviewRound: round,
      iterationBase: change.iteration,
      lastSignature: "",
      stallCount: 0,
      verifyOnly: false,
      escalated: false,
    });
    this.store.updateChange(id, { iteration: change.iteration + 1, phase: "implement", status: "queued", error: "" });
    this.log(id, "status", `Review round ${round} sent`, `${pending.length} comment${pending.length === 1 ? "" : "s"}${note.trim() ? " and a note" : ""} for the implement agent.`);
    this.enqueue(id);
  }

  /** "Resolved, continue" at the sync checkpoint: the maintainer committed the merge. */
  private async continueSync(id: string) {
    const { change } = this.ctx(id);
    const cwd = change.worktreePath;
    if ((await gitRun(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0)
      throw new Error("The merge isn't committed yet. Resolve the conflicts, then commit the merge in the worktree.");
    const markers = await gitRun(cwd, ["grep", "-l", "-E", "^(<<<<<<<|>>>>>>>) ", "--", ...change.syncConflicts]);
    if (markers.code === 0) throw new Error(`Conflict markers are still in:\n${markers.stdout.trim()}`);
    this.store.updateChange(id, { syncConflicts: [] });
    this.log(id, "status", "Merge resolved", "Verifying the acceptance tests again.");
    this.verifyAfterSync(id);
  }

  private verifyAfterSync(id: string) {
    this.store.updateState(id, { verifyOnly: true, lastSignature: "", stallCount: 0, feedback: "" });
    this.store.updateChange(id, { phase: "verify", status: "queued", error: "" });
    this.enqueue(id);
  }

  /** Undoes shipping (it was premature). The archive stays; a removed worktree comes back from the branch when needed. */
  unship(id: string) {
    const { change } = this.ctx(id);
    if (!change.shippedAt) return;
    this.store.updateChange(id, { shippedAt: null, shipNote: "" });
    // Otherwise the watcher would ship it again on its next pass.
    this.store.updateState(id, { autoShipOff: true });
    this.log(id, "status", "Marked as not shipped", "Automatic shipping is off for this change until you ship it again.");
  }

  async archiveSpec(id: string): Promise<string> {
    const { change, project } = this.ctx(id);
    if (change.status !== "done") throw new Error("Only finished changes can be archived");
    if (change.specArchive) return change.specArchive;
    if (!(change.specsLocal || (await specsIgnored(project.repoPath)))) {
      const done = await archivedName(change.worktreePath, change.slug);
      if (done && !existsSync(join(change.worktreePath, changeDir(change)))) {
        this.store.updateChange(id, { specArchive: done });
        return done;
      }
      await this.archive(id);
      const after = this.store.getChange(id)!;
      if (!after.specArchive) throw new Error("OpenSpec archive failed; see Activity for the details");
      return after.specArchive;
    }
    this.store.updateChange(id, { specsLocal: true });
    const repo = project.repoPath;
    if (!(await archivedName(repo, change.slug)) || existsSync(join(repo, changeDir(change)))) {
      if (!(await syncLocalChange(change.worktreePath, repo, change.slug))) throw new Error("The change's OpenSpec documents were not found in its worktree");
      await archiveChange(repo, change.slug);
    }
    const name = await archivedName(repo, change.slug);
    this.store.updateChange(id, { specArchive: name });
    this.log(id, "status", "Archived the OpenSpec change in your checkout", `${join(repo, "openspec/changes/archive", name)}\nSpec deltas were applied to ${join(repo, "openspec/specs")}. Nothing was committed.`);
    return name;
  }

  /** What a follow-up's agents are told about the change it follows up on. */
  private async parentContext(change: Change, project: Project): Promise<ParentContext | undefined> {
    const parent = change.parentId ? this.store.getChange(change.parentId) : null;
    if (!parent) return undefined;
    const files = parent.branch && parent.baseCommit
      ? (await git(project.repoPath, ["diff", "--name-only", parent.baseCommit, parent.branch, "--", ".", ...SPEC_DIFF_EXCLUDES]).catch(() => "")).split("\n").filter(Boolean)
      : [];
    const archived = parent.specArchive && join("openspec/changes/archive", parent.specArchive);
    const docs = archived
      ? parent.specsLocal
        ? `archived in the maintainer's checkout, \`${join(project.repoPath, archived)}/\` (read it there)`
        : `archived at \`${archived}/\` ${parent.delivery === "shipped" ? "on the base branch" : `on branch \`${parent.branch}\``}`
      : parent.specsLocal
        ? `\`${join(project.repoPath, changeDir(parent))}/\` in the maintainer's checkout (read it there)`
        : `\`${changeDir(parent)}/\` on branch \`${parent.branch}\``;
    return {
      title: parent.title,
      summary: this.store.lastSummary(parent.id),
      files,
      docs,
      onParentBranch: parent.delivery !== "shipped" && !!change.baseCommit && !!parent.branch && (await git(project.repoPath, ["merge-base", "--is-ancestor", change.baseCommit, parent.branch]).then(() => true, () => false)),
    };
  }

  private ctx(id: string) {
    const row = this.store.getChangeRow(id)!;
    const { state, ...change } = row;
    const project = this.store.getProject(change.projectId);
    if (!project) throw new Halt("failed", "Project no longer exists");
    return { change: change as Change, state, project };
  }

  private async ensureWorktree(id: string) {
    const { change, project } = this.ctx(id);
    if (change.worktreePath && existsSync(change.worktreePath)) return;
    if (!existsSync(project.repoPath)) throw new Halt("failed", `Repository not found: ${project.repoPath}`);
    await mkdir(WORKTREES_DIR, { recursive: true });
    const path = join(WORKTREES_DIR, change.id);
    const branch = change.branch || `specloop/${change.slug}-${change.id.slice(0, 4)}`;
    // A follow-up of an unshipped change builds on that change's branch; otherwise on the base branch.
    const parent = change.parentId ? this.store.getChange(change.parentId) : null;
    const fromParent = !!parent?.branch && parent.delivery !== "shipped" && (await git(project.repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${parent.branch}`]).then(() => true, () => false));
    const from = fromParent ? parent!.branch : project.baseBranch;
    const base = await git(project.repoPath, ["rev-parse", from]);
    const branchExists = await git(project.repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
    await git(project.repoPath, ["worktree", "prune"]);
    await git(project.repoPath, branchExists ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, base]);
    this.store.updateChange(id, { worktreePath: path, branch, baseCommit: change.baseCommit || base });
    this.log(id, "status", "Worktree ready", `${path}\nbranch ${branch} from ${from} @ ${base.slice(0, 8)}${fromParent ? ` (the change it follows up on; delivering this one delivers that one too)` : ""}`);
  }

  private async commit(cwd: string, message: string): Promise<string> {
    await git(cwd, ["add", "-A"]);
    await git(cwd, [...COMMIT_ID, "commit", "--allow-empty", "-q", "-m", message]);
    return git(cwd, ["rev-parse", "HEAD"]);
  }

  /**
   * Makes the worktree ready for an OpenSpec-driven run: OpenSpec initialized (when the setup PR isn't merged yet),
   * the change folder created, a rerun's archive undone, and a CodeGraph index built if CodeGraph is installed.
   */
  private async prepareWorktree(id: string) {
    const { change, state, project } = this.ctx(id);
    const cwd = change.worktreePath;
    if (state.archiveCommit && change.phase !== "review" && !state.verifyOnly) {
      await git(cwd, [...COMMIT_ID, "revert", "--no-edit", state.archiveCommit]);
      this.store.updateState(id, { archiveCommit: "" });
      this.store.updateChange(id, { specArchive: "" });
      this.log(id, "status", "Reverted the OpenSpec archive commit for the rerun");
    }
    const local = await specsIgnored(project.repoPath);
    if (local !== change.specsLocal) this.store.updateChange(id, { specsLocal: local });
    if (local) {
      // openspec/ is git-ignored, so the worktree has no specs: work from the maintainer's own.
      if (change.specArchive && !state.verifyOnly) {
        this.store.updateChange(id, { specArchive: "" });
        this.log(id, "warning", "This change's spec was already archived in your checkout", "The rerun works on a fresh copy in openspec/changes; archive it again when it's done.");
      }
      if (!isOpenSpecRepo(cwd)) {
        if (isOpenSpecRepo(project.repoPath)) {
          await seedLocalSpecs(project.repoPath, cwd);
          this.log(id, "status", "Copied your OpenSpec specs into the worktree", `openspec/ is git-ignored in ${project.repoPath}; the change's documents are kept in sync with your checkout.`);
        } else await ensureOpenSpec(cwd);
      }
    } else if (!isOpenSpecRepo(cwd)) {
      // Base branch has no OpenSpec yet. Reuse the setup branch when there is one, so this change's PR and the
      // setup PR carry the same commit instead of conflicting copies of openspec/.
      const setupBranch = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${SETUP_BRANCH}`]).catch(() => "");
      if (setupBranch) {
        await git(cwd, [...COMMIT_ID, "merge", "--no-edit", "-q", SETUP_BRANCH]);
        this.log(id, "status", `Merged ${SETUP_BRANCH} (OpenSpec setup) into this branch`, "Its PR isn't merged into the base branch yet.");
      } else if (await ensureOpenSpec(cwd)) {
        await this.commit(cwd, `specloop(${change.slug}): openspec init`);
        this.log(id, "status", "Initialized OpenSpec in this branch", "Run the project setup to add it to the base branch.");
      }
    }
    // A verify-only pass (after a sync) keeps the archived spec as it is; recreating the change folder would leave a
    // stray, uncommitted openspec/changes/<slug>/ behind.
    if (!state.verifyOnly) await ensureChange(cwd, change.slug);
    const pipeline = change.pipeline;
    const realAgents = [...Object.values(pipeline.phases), pipeline.loop.escalation].some((c) => c && c.agent !== "fake");
    const codegraph = realAgents ? (await toolStatus()).find((t) => t.id === "codegraph") : undefined;
    if (codegraph?.installed && !existsSync(join(cwd, ".codegraph"))) {
      this.log(id, "command", "Indexing the code with CodeGraph");
      await exec("codegraph", ["init", "-y", "--local-only", "."], { cwd, timeoutMs: 10 * 60_000 }).then(
        () => this.log(id, "status", "CodeGraph index ready"),
        (e: Error) => this.log(id, "warning", "CodeGraph indexing failed; agents will work without it", e.message),
      );
    }
  }

  private async loop(id: string, signal: AbortSignal, slot: { reason?: "pause" | "cancel" }) {
    for (;;) {
      if (slot.reason) throw new Interrupted(slot.reason);
      const { change, state, project } = this.ctx(id);
      const pipeline = change.pipeline;
      const cap = pipeline.loop.maxCostUsd;
      if (cap && change.costUsd - state.costCapBase >= cap)
        throw new Halt("needs_attention", `Spent $${change.costUsd.toFixed(2)}, past the $${cap.toFixed(2)} cost cap. Resume to allow another $${cap.toFixed(2)}.`);

      switch (change.phase) {
        case "explore":
          await this.agentPhase(id, "explore", pipeline.phases.explore, signal);
          await this.commit(change.worktreePath, `specloop(${change.slug}): explore`);
          this.store.updateChange(id, { phase: "propose" });
          throw new Halt("awaiting_approval", "Exploration ready: read it, answer its open questions if you like, then continue to the proposal");

        case "propose": {
          const revision = !!state.feedback;
          await this.agentPhase(id, "propose", pipeline.phases.propose, signal);
          this.store.updateState(id, { feedback: "" });
          await this.commit(change.worktreePath, `specloop(${change.slug}): ${revision ? "revise proposal" : "propose"}`);
          this.store.updateChange(id, { phase: "design" });
          if (pipeline.loop.proposalGate && !state.proposalApproved)
            throw new Halt("awaiting_approval", "Proposal ready: accept it, edit it, or ask for changes");
          break;
        }

        case "design":
          if (pipeline.loop.proposalGate && !state.proposalApproved)
            throw new Halt("awaiting_approval", "Proposal ready: accept it, edit it, or ask for changes");
          await this.agentPhase(id, "design", pipeline.phases.design, signal);
          await this.commit(change.worktreePath, `specloop(${change.slug}): design`);
          this.store.updateChange(id, { phase: "tasks" });
          break;

        case "tasks": {
          await this.agentPhase(id, "tasks", pipeline.phases.tasks, signal);
          await this.validateSpec(id, signal);
          await this.commit(change.worktreePath, `specloop(${change.slug}): tasks`);
          this.store.updateChange(id, { phase: "tests" });
          if (pipeline.loop.approvalGate && !state.tasksApproved)
            throw new Halt("awaiting_approval", "Spec ready: waiting for approval before tests and implementation");
          break;
        }

        case "tests": {
          if (pipeline.loop.approvalGate && !state.tasksApproved)
            throw new Halt("awaiting_approval", "Spec ready: waiting for approval before tests and implementation");
          const out = await this.agentPhase(id, "tests", pipeline.phases.tests, signal);
          const testCommand = out.testCommand.trim() || project.testCommand;
          if (!testCommand) throw new Halt("needs_attention", "No test command: set one on the project or let the tests agent provide it");
          const testFiles = [...new Set(out.testFiles.map((f) => f.replace(/^\.\//, "")))];
          const lockedHashes: Record<string, string> = {};
          for (const f of testFiles) {
            const p = join(change.worktreePath, f);
            if (existsSync(p)) lockedHashes[f] = sha(await readFile(p));
          }
          const lock = await this.commit(change.worktreePath, `specloop(${change.slug}): lock acceptance tests`);
          this.store.updateState(id, { testFiles: Object.keys(lockedHashes), lockedHashes, testCommand, junitPath: out.junitPath.trim() || project.junitPath, feedback: "" });
          this.store.updateChange(id, { phase: "implement", iteration: 1, lockCommit: lock });
          this.log(id, "status", `Locked ${Object.keys(lockedHashes).length} test file(s)`, Object.keys(lockedHashes).join("\n"));
          break;
        }

        case "implement": {
          const cfg = state.escalated && pipeline.loop.escalation ? pipeline.loop.escalation : pipeline.phases.implement;
          const run = await this.agentPhase(id, "implement", cfg, signal, true);
          const violations = await this.enforceLock(id);
          const commit = await this.commit(change.worktreePath, `specloop(${change.slug}): implement #${change.iteration}`);
          this.store.finishRun(run.runId, { commit });
          this.store.updateState(id, {
            feedback: violations.length
              ? `You modified LOCKED test files (${violations.join(", ")}). They were reverted. Fix the implementation instead.`
              : "",
            reviewRound: 0,
          });
          this.store.updateChange(id, { phase: "verify" });
          break;
        }

        case "verify": {
          const ok = await this.verify(id, signal);
          if (ok && state.verifyOnly) {
            // After a Sync with base: the change was already reviewed; passing again is all it needs.
            this.store.updateState(id, { verifyOnly: false });
            this.store.updateChange(id, { phase: "review" });
            throw new Halt("done", `Done: synced with ${project.baseBranch} and every acceptance test passes again`);
          }
          if (state.verifyOnly) this.store.updateState(id, { verifyOnly: false });
          if (ok) {
            this.store.updateChange(id, { phase: "review" });
            break;
          }
          await this.nextIteration(id);
          break;
        }

        case "review": {
          const out = await this.agentPhase(id, "review", pipeline.phases.review, signal, false, true);
          const blocking = out.issues.filter((i) => i.severity === "blocking");
          if (out.verdict === "approve" || blocking.length === 0) {
            this.store.updateChange(id, { phase: "review" });
            await this.archive(id);
            throw new Halt("done", `Done: all acceptance tests pass and review approved. Branch ${change.branch}`);
          }
          this.store.updateState(id, {
            feedback: `Reviewer requested changes:\n${blocking.map((i) => `- [${i.file}] ${i.description}`).join("\n")}`,
            lastSignature: "",
            stallCount: 0,
          });
          await this.nextIteration(id, true);
          break;
        }
      }
    }
  }

  /** `openspec validate --strict` gate. Invalid specs go back to the tasks agent up to twice, then to a human. */
  private async validateSpec(id: string, signal: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
      const { change } = this.ctx(id);
      const v = await validateChange(change.worktreePath, change.slug);
      if (v.valid) {
        this.store.updateState(id, { feedback: "" });
        this.log(id, "status", "OpenSpec validation passed");
        return;
      }
      this.log(id, "warning", `OpenSpec validation failed (${v.issues.length} issue${v.issues.length === 1 ? "" : "s"})`, v.issues.join("\n"));
      if (attempt >= 2) {
        this.store.updateState(id, { feedback: "" });
        throw new Halt("needs_attention", "The spec does not pass `openspec validate --strict`; see Activity for the issues");
      }
      this.store.updateState(id, {
        feedback: `\`openspec validate ${change.slug} --strict\` failed. Fix every issue in the change's artifacts (proposal, specs, design, tasks), then return the tasks again:\n${v.issues.map((i) => `- ${i}`).join("\n")}`,
      });
      await this.agentPhase(id, "tasks", change.pipeline.phases.tasks, signal);
    }
  }

  /** Archives the OpenSpec change on success so the branch carries the updated specs. Never fails the change. */
  private async archive(id: string) {
    const { change } = this.ctx(id);
    if (change.specsLocal) {
      this.log(id, "status", `The OpenSpec change is in your checkout: openspec/changes/${change.slug}`, "openspec/ is git-ignored in this repository. Archive the spec from Specloop once the code is in.");
      return;
    }
    try {
      await archiveChange(change.worktreePath, change.slug);
      const commit = await this.commit(change.worktreePath, `specloop(${change.slug}): openspec archive`);
      this.store.updateState(id, { archiveCommit: commit });
      this.store.updateChange(id, { specArchive: await archivedName(change.worktreePath, change.slug) });
      this.log(id, "status", "Archived the OpenSpec change", "Spec deltas were applied to openspec/specs.");
    } catch (e) {
      this.log(id, "warning", "OpenSpec archive failed; the change is done but not archived", e instanceof Error ? e.message : String(e));
    }
  }

  private async nextIteration(id: string, fromReview = false) {
    const { change, state } = this.ctx(id);
    if (change.iteration - state.iterationBase >= change.pipeline.loop.maxIterations) {
      throw new Halt("needs_attention", `Reached ${change.pipeline.loop.maxIterations} iterations without passing${fromReview ? " review" : " tests"}`);
    }
    this.store.updateChange(id, { iteration: change.iteration + 1, phase: "implement" });
  }

  /** Reverts any change to locked test files. Returns the files that were touched. */
  private async enforceLock(id: string): Promise<string[]> {
    const { change, state } = this.ctx(id);
    const touched: string[] = [];
    for (const [f, h] of Object.entries(state.lockedHashes)) {
      const p = join(change.worktreePath, f);
      const cur = existsSync(p) ? sha(await readFile(p)) : "";
      if (cur !== h) touched.push(f);
    }
    if (touched.length) {
      await git(change.worktreePath, ["checkout", change.lockCommit, "--", ...touched]);
      this.log(id, "warning", "Locked tests were modified and have been reverted", touched.join("\n"));
    }
    return touched;
  }

  private async verify(id: string, signal: AbortSignal): Promise<boolean> {
    const { change, state, project } = this.ctx(id);
    const cwd = change.worktreePath;
    const runs = change.pipeline.loop.consistencyRuns;
    const pr = this.store.startRun({ changeId: id, phase: "verify", iteration: change.iteration, agent: "system", model: "", effort: "" });

    if (project.setupCommand.trim()) {
      this.log(id, "command", `$ ${project.setupCommand}`, "", pr.id);
      const s = await sh(project.setupCommand, { cwd, signal, timeoutMs: TEST_TIMEOUT_MS });
      if (signal.aborted) throw new Interrupted(this.active.get(id)?.reason ?? "pause");
      if (s.code !== 0) {
        this.store.finishRun(pr.id, { status: "failed", error: "setup failed" });
        this.store.updateState(id, { feedback: `Setup command \`${project.setupCommand}\` failed:\n${tail(s.output, 3000)}` });
        this.log(id, "error", `Setup failed (exit ${s.code})`, tail(s.output, 3000), pr.id);
        return false;
      }
    }

    let allPassed = true;
    let firstFailure: { results: TestCaseResult[]; output: string } | null = null;
    const statusByTest = new Map<string, Set<string>>();

    for (let i = 1; i <= runs; i++) {
      const junit = state.junitPath ? join(cwd, state.junitPath) : "";
      if (junit) await rm(junit, { force: true, recursive: true });
      this.log(id, "test", `Test run ${i}/${runs}`, `$ ${state.testCommand}`, pr.id);
      const r = await sh(state.testCommand, { cwd, signal, timeoutMs: TEST_TIMEOUT_MS });
      if (signal.aborted) throw new Interrupted(this.active.get(id)?.reason ?? "pause");
      let results: TestCaseResult[] = [];
      if (junit && existsSync(junit)) {
        results = await readReports(junit);
        await rm(junit, { force: true, recursive: true });
      }
      if (!results.length) results = [{ name: "(suite)", status: r.code === 0 ? "passed" : "failed", message: r.code ? tail(r.output, 800) : undefined }];
      const failed = results.filter((t) => t.status === "failed");
      const passed = r.code === 0 && failed.length === 0;
      for (const t of results) {
        if (!statusByTest.has(t.name)) statusByTest.set(t.name, new Set());
        statusByTest.get(t.name)!.add(t.status);
      }
      const outputTail = tail(r.output, 6000);
      this.store.addTestRun({
        changeId: id,
        iteration: change.iteration,
        run: i,
        exitCode: r.code,
        passed,
        durationMs: r.durationMs,
        results,
        outputTail,
        signature: passed ? "" : failureSignature(results, r.output),
      });
      this.log(
        id,
        "test",
        passed ? `✓ Run ${i}: ${results.length} passed` : `✗ Run ${i}: ${failed.length || "?"} failing (exit ${r.code})`,
        passed ? "" : failed.map((f) => `✗ ${f.name}${f.message ? `\n   ${f.message.split("\n")[0]}` : ""}`).join("\n") || tail(r.output, 1500),
        pr.id,
      );
      if (!passed) {
        allPassed = false;
        firstFailure ??= { results, output: r.output };
        if (i === 1) break; // deterministic failure: no need to repeat
      }
    }

    const flaky = [...statusByTest].filter(([, s]) => s.has("passed") && s.has("failed")).map(([n]) => n);
    if (allPassed) {
      this.store.finishRun(pr.id, { status: "succeeded", output: { runs } });
      this.store.updateState(id, { lastSignature: "", stallCount: 0 });
      this.log(id, "status", `All tests passed ${runs}× consistently`, "", pr.id);
      return true;
    }

    const f = firstFailure!;
    const signature = failureSignature(f.results, f.output);
    const failing = f.results.filter((t) => t.status === "failed");
    const feedback = [
      flaky.length ? `FLAKY (passed in some runs, failed in others; find the nondeterminism):\n${flaky.map((n) => `- ${n}`).join("\n")}` : "",
      failing.length && failing[0].name !== "(suite)"
        ? `Failing tests:\n${failing.map((t) => `- ${t.name}${t.message ? `\n  ${t.message.slice(0, 600).replace(/\n/g, "\n  ")}` : ""}`).join("\n")}`
        : "",
      `Test output (tail):\n\`\`\`\n${tail(f.output, 2500)}\n\`\`\``,
      state.feedback,
    ]
      .filter(Boolean)
      .join("\n\n");

    // Stall detection: same failure fingerprint as the last iteration.
    let { stallCount, escalated } = state;
    if (signature === state.lastSignature) {
      stallCount += 1;
      const esc = change.pipeline.loop.escalation;
      if (esc && !escalated) {
        escalated = true;
        this.log(id, "warning", `Stalled: same failure twice. Escalating to ${esc.agent}${esc.model ? ` ${esc.model}` : ""} (${esc.effort})`, "", pr.id);
      } else {
        this.store.finishRun(pr.id, { status: "failed", error: "stalled" });
        this.store.updateState(id, { feedback, lastSignature: signature, stallCount, escalated });
        throw new Halt("needs_attention", "Stalled: the same tests keep failing after escalation");
      }
    } else stallCount = 0;

    this.store.finishRun(pr.id, { status: "failed", error: `${failing.length} failing`, output: { signature, flaky } });
    this.store.updateState(id, { feedback, lastSignature: signature, stallCount, escalated });
    return false;
  }

  /**
   * The spec phases (explore → propose → design → tasks) continue one agent session when consecutive phases use the
   * same agent and model, so later phases don't re-read the code the earlier ones already studied.
   */
  private specSession(id: string, phase: AgentPhase, cfg: AgentConfig): string | undefined {
    if (!SPEC_CHAIN.includes(phase) || phase === "explore" || cfg.agent === "fake") return undefined;
    const prev = this.store
      .listRuns(id)
      .filter((r) => r.status === "succeeded" && r.sessionId)
      .at(-1);
    if (!prev || !SPEC_CHAIN.includes(prev.phase as AgentPhase) || prev.agent !== cfg.agent || prev.model !== cfg.model) return undefined;
    return prev.sessionId;
  }

  private async agentPhase<P extends AgentPhase>(
    id: string,
    phase: P,
    cfg: AgentConfig,
    signal: AbortSignal,
    _returnRun = false,
    readOnly = false,
  ): Promise<PhaseOutput<P> & { runId: string }> {
    const { change, state, project } = this.ctx(id);
    const decisions = this.store.listDecisions(id);
    const adapter = adapters[cfg.agent];
    const run = this.store.startRun({ changeId: id, phase, iteration: change.iteration, agent: cfg.agent, model: cfg.model, effort: cfg.effort });
    this.log(id, "status", `${PHASE_LABEL[phase]} started`, `${cfg.agent}${cfg.model ? ` · ${cfg.model}` : ""} · effort ${cfg.effort}`, run.id);

    const guide = await openspecGuide(phase, change.worktreePath, change.slug);
    const resumeSessionId = this.specSession(id, phase, cfg);
    if (resumeSessionId) this.log(id, "status", "Continuing the previous spec session", "Keeps what the agent already read, instead of exploring the code again.", run.id);
    const parent = await this.parentContext(change, project);
    const related = phase === "explore" || phase === "propose" ? await relatedCapabilities(project, change.title, change.request) : undefined;
    const prompt = buildPrompt(phase, { project, change, state, decisions, baseCommit: change.baseCommit, guide, parent, related });
    const exec = async () => {
      let lastErr: unknown;
      // One retry for transient/parse failures; a second failure is real.
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const res = await adapter.run({
            phase,
            cwd: change.worktreePath,
            additionalDirectories: project.extraRepos,
            systemPrompt: SYSTEM_PROMPT,
            // A failed resume (e.g. the session is gone) falls back to a fresh session on the retry.
            resumeSessionId: attempt === 1 ? resumeSessionId : undefined,
            prompt: attempt === 1 ? prompt : `${prompt}\n\nYour previous attempt failed: ${String((lastErr as Error)?.message ?? lastErr)}. Make sure to finish with valid JSON.`,
            outputSchema: outputJsonSchema(phase),
            config: cfg,
            readOnly,
            signal,
            meta: { changeSlug: change.slug, iteration: change.iteration, changeDir: changeDir(change) },
            onEvent: (e) => this.log(id, e.kind, e.title, e.body ?? "", run.id),
          });
          this.store.addUsage(id, res);
          return { res, output: parseOutput(phase, res.output) };
        } catch (err) {
          if (signal.aborted) throw err;
          const partial = (err as { partial?: { costUsd: number; tokensIn: number; tokensOut: number } }).partial;
          if (partial) this.store.addUsage(id, partial);
          lastErr = err;
          this.log(id, "warning", `Attempt ${attempt} failed`, err instanceof Error ? err.message : String(err), run.id);
        }
      }
      throw lastErr instanceof Error ? lastErr : new AgentError(String(lastErr));
    };

    try {
      const { res, output } = await this.agentQueues[cfg.agent].add(exec, { signal }) as Awaited<ReturnType<typeof exec>>;
      for (const d of (output as { decisions?: Array<{ question: string; decision: string; rationale: string; confidence: number }> }).decisions ?? []) {
        this.store.addDecision({ changeId: id, phase, ...d, confidence: Math.max(0, Math.min(1, d.confidence)) });
      }
      this.store.finishRun(run.id, { status: "succeeded", output, sessionId: res.sessionId, costUsd: res.costUsd, tokensIn: res.tokensIn, tokensOut: res.tokensOut });
      this.log(id, "status", `${PHASE_LABEL[phase]} finished`, summarize(phase, output), run.id);
      return Object.assign(output as PhaseOutput<P>, { runId: run.id });
    } catch (err) {
      const reason = this.active.get(id)?.reason;
      if (signal.aborted || reason) {
        this.store.finishRun(run.id, { status: "cancelled" });
        throw new Interrupted(reason ?? "pause");
      }
      this.store.finishRun(run.id, { status: "failed", error: err instanceof Error ? err.message : String(err) });
      throw new Halt("needs_attention", `${PHASE_LABEL[phase]} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const SPEC_CHAIN: AgentPhase[] = ["explore", "propose", "design", "tasks"];

/**
 * What OpenSpec tells each phase: authoring instructions (with the project's context and rules from
 * openspec/config.yaml) for spec phases, apply instructions for implementation, and the project context otherwise.
 */
async function openspecGuide(phase: AgentPhase, cwd: string, slug: string): Promise<string> {
  switch (phase) {
    case "propose":
      return artifactInstructions(cwd, "proposal", slug);
    case "design":
      return (await Promise.all([artifactInstructions(cwd, "specs", slug), artifactInstructions(cwd, "design", slug)])).filter(Boolean).join("\n\n");
    case "tasks":
      return artifactInstructions(cwd, "tasks", slug);
    case "implement":
      return applyInstructions(cwd, slug);
    default:
      return projectContext(cwd, slug);
  }
}

/** A report file, or every .xml/.trx report in a folder (one per test project). */
async function readReports(path: string): Promise<TestCaseResult[]> {
  if (!(await stat(path)).isDirectory()) return parseTestReport(await readFile(path, "utf8"));
  const files = (await readdir(path, { recursive: true })).filter((f) => /\.(xml|trx)$/i.test(f)).sort();
  return (await Promise.all(files.map(async (f) => parseTestReport(await readFile(join(path, f), "utf8"))))).flat();
}

function summarize(phase: AgentPhase, o: unknown): string {
  const out = o as Record<string, unknown>;
  switch (phase) {
    case "tasks":
      return `${(out.tasks as unknown[]).length} tasks`;
    case "tests":
      return `${(out.testFiles as unknown[]).length} test file(s) · ${out.testCommand}`;
    case "review":
      return `verdict: ${out.verdict}`;
    default:
      return String(out.summary ?? "");
  }
}

export function newChangeRow(project: Project, title: string, request: string, pipeline: Change["pipeline"], explore = false) {
  const now = Date.now();
  return {
    id: Math.random().toString(36).slice(2, 12),
    projectId: project.id,
    slug: slugify(title),
    title,
    request,
    status: "queued" as const,
    phase: explore ? ("explore" as const) : ("propose" as const),
    explore,
    iteration: 0,
    pipeline,
    state: emptyState() as EngineState,
    createdAt: now,
    updatedAt: now,
  };
}
