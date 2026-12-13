import PQueue from "p-queue";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  AGENT_KINDS,
  changePhases,
  deliveryRefusal,
  effectiveExpectation,
  depthFor,
  exploreFor,
  GATES,
  HANDOFF_MAX,
  isPlanning,
  roleOf,
  stopsAtProposal,
  nextPhase,
  parseTasks,
  phaseLabel,
  quickPipeline,
  PIPELINE,
  presetOf,
  disputeKey,
  gateOf,
  type AgentConfig,
  type CheckpointKind,
  sendable,
  type AgentKind,
  type AgentPhase,
  type Change,
  type ChangeType,
  type Depth,
  type Phase,
  type PhaseOutput,
  type RoundLimit,
  type SpecTask,
  type Project,
  type LastStep,
  type GateResult,
  type TestCaseResult,
  type TestCheck,
  type TestLabel,
} from "@specloop/shared";
import { adapters, AgentError, tail } from "./agents/index.js";
import { addUsage, NO_USAGE, type Usage } from "./agents/types.js";
import { changeDocs, changeDocsBlock, diffBlock, followUpDiffBlock } from "./context.js";
import { isInside, removeDir, toPosix } from "./fsutil.js";
import { emptyState, type EngineState } from "./db.js";
import { failureSignature, readReports } from "./junit.js";
import { GATE_LABEL, gateCommand, gateMode, runGate } from "./gates.js";
import { DOCS_DIR, WORKTREES_DIR } from "./paths.js";
import { runRedGreen, withTypeRules } from "./redgreen.js";
import {
  applyInstructions,
  archiveChange,
  archivedName,
  artifactInstructions,
  changeDocsDir,
  changesIgnored,
  ensureChange,
  ensureOpenSpec,
  isOpenSpecRepo,
  projectContext,
  seedLocalSpecs,
  setSkipSpecs,
  specsIgnored,
  syncLocalChange,
  validateChange,
  SPEC_DIFF_EXCLUDES,
} from "./openspec.js";
import { SETUP_BRANCH } from "./setup.js";
import { behindBase } from "./sync.js";
import { branchBusy, folderTree, publishFolder } from "./publish.js";
import { leftovers, worktreeEdits } from "./worktree.js";
import { relatedCapabilities } from "./specs.js";
import { readLimits } from "./limits.js";
import { profileFor } from "./profiles.js";
import { buildPrompt, changeDir, reviewFeedback, systemPromptFor, type ParentContext } from "./prompts.js";
import { outputJsonSchema, parseOutput } from "./schema.js";
import { checkoutOf, COMMIT_ID, exec, git, gitRun, sh, TEST_TIMEOUT_MS } from "./shell.js";
import { toolStatus, wantsDocs } from "./tools.js";
import type { Store } from "./store.js";


class Interrupted extends Error {
  constructor(readonly reason: "pause" | "cancel") {
    super(reason);
  }
}

/**
 * Halts the run loop and moves the change to a terminal or waiting status. A stop at `awaiting_approval` names the
 * checkpoint it opens; `needs_attention` always opens `needs_you`.
 */
class Halt extends Error {
  constructor(
    readonly status: Change["status"],
    message: string,
    readonly checkpoint?: CheckpointKind,
  ) {
    super(message);
  }
}

/** Title prefix of the warning logged when a stall switches implement to the escalation agent (Insights counts it). */
export const ESCALATION_TITLE = "Stalled: same failure twice. Escalating";

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
/**
 * Hash of a locked test file that ignores line endings: an agent or editor on Windows rewriting LF as CRLF
 * (or git's autocrlf doing so on checkout) has not changed the test.
 */
export const lockHash = (b: Buffer) => sha(b.toString("latin1").replace(/\r\n/g, "\n"));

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

  private stopping = false;

  /**
   * Specloop is quitting: stop every agent and command now (an agent left running would keep working in the
   * worktree, and a second one would start there on the next launch) and leave the changes queued, so the next
   * start resumes them. Waits up to `timeoutMs` for the runs to wind down.
   */
  async shutdown(timeoutMs = 5000) {
    this.stopping = true;
    this.changeQueue.clear();
    for (const a of this.active.values()) {
      a.reason = "pause";
      a.abort.abort();
    }
    const until = Date.now() + timeoutMs;
    while (this.active.size && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  }

  enqueue(id: string) {
    if (this.stopping || this.queued.has(id) || this.active.has(id)) return;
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
    } else {
      this.store.closeCheckpoint(id, "paused");
      this.store.updateChange(id, { status: "paused" });
    }
  }

  /** Stops the change for good. `removeSpec` also takes its published documents off the base branch. */
  async cancel(id: string, removeSpec = false) {
    const a = this.active.get(id);
    if (removeSpec) {
      await this.refuseIfBusy(id);
      this.store.updateState(id, { removeSpec: true });
    }
    if (a) {
      a.reason = "cancel";
      a.abort.abort();
    } else {
      this.store.closeCheckpoint(id, "cancelled");
      this.store.updateChange(id, { status: "cancelled" });
      if (removeSpec) await this.removeSpec(id);
    }
  }

  /** Waits for a stopped change's run to wind down, up to `ms`. */
  async settled(id: string, ms = 10_000) {
    const until = Date.now() + ms;
    while (this.active.has(id) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  }

  async refuseIfBusy(id: string) {
    const { change, project } = this.ctx(id);
    if (change.specsOnBase && (await branchBusy(project.repoPath, project.baseBranch)))
      throw new Error(`${project.baseBranch} is in the middle of a merge or rebase. Finish it first, or keep the spec.`);
  }

  /** Takes the change's published documents off the base branch, with a commit that deletes only their folder. */
  async removeSpec(id: string) {
    const { change, project } = this.ctx(id);
    this.store.updateState(id, { removeSpec: false });
    if (!change.specsOnBase) return;
    const r = await publishFolder({ repo: project.repoPath, branch: project.baseBranch, from: null, folder: changeDir(change), message: `specloop(${change.slug}): remove the spec` });
    if (r.skipped === "busy") throw new Error(`${project.baseBranch} is in the middle of a merge or rebase, so the spec is still there.`);
    this.store.updateState(id, { specTree: "", specPending: "" });
    if (r.commit) this.log(id, "status", `Removed the spec from ${project.baseBranch}`, `${changeDir(change)}${r.kept.length ? `\nKept, with your own edits:\n${r.kept.join("\n")}` : ""}`);
  }

  resume(id: string) {
    const row = this.store.getChangeRow(id);
    const cap = row?.pipeline.loop.maxCostUsd;
    // Resuming after hitting the cost cap allows another cap's worth of spend.
    if (row && cap && row.costUsd - row.state.costCapBase >= cap) this.store.updateState(id, { costCapBase: row.costUsd });
    this.store.updateState(id, { limitHit: "" });
    this.store.closeCheckpoint(id, "resumed");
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
      // Quick stops here for the whole spec, so accepting it approves the tasks too.
      const quick = change.depth === "quick";
      this.store.updateState(id, { proposalApproved: true, ...(quick ? { tasksApproved: true } : {}) });
      this.log(id, "status", quick ? "Spec accepted" : "Proposal accepted");
    } else this.store.updateState(id, { tasksApproved: true });
    this.store.closeCheckpoint(id, "approved");
    this.resume(id);
  }

  /**
   * Turns a finished spike into a Feature that explored: it goes on to the proposal, which starts from the exploration
   * and the maintainer's answers, exactly like answering a Feature's Explore pause.
   */
  continueAsFeature(id: string, notes = "") {
    const { change } = this.ctx(id);
    if (change.type !== "spike") throw new Error("Only a spike can be continued as a feature");
    if (this.active.has(id) || change.status !== "done") throw new Error("Continue a spike once its exploration is done");
    this.store.updateState(id, { exploreNotes: notes.trim() });
    // From now on its documents are a plan to build: they go to the base branch like any other change's.
    this.store.updateChange(id, { type: "feature", explore: true, phase: "propose", specsOnBase: this.ctx(id).project.specsOnBase });
    this.log(id, "status", "Continued as a feature", notes.trim());
    this.resume(id);
  }

  /**
   * The maintainer's answer to disputed locked tests. `rewrite` reruns from the acceptance tests, telling the tests
   * agent to rewrite only the disputed ones (the others stay as they are); `keep` sends implementation back with the
   * tests as written, and later disputes of those tests are ignored.
   */
  resolveDisputes(id: string, decision: "rewrite" | "keep", note = "") {
    const { change, state } = this.ctx(id);
    if (this.active.has(id) || change.status !== "needs_attention" || !state.disputes.length) throw new Error("This change has no disputed tests waiting");
    const list = state.disputes.map((d) => `- \`${d.file}\` › ${d.test}: ${d.reason}`).join("\n");
    const extra = note.trim() ? `\n\nThe maintainer adds: ${note.trim()}` : "";
    if (decision === "rewrite") {
      this.log(id, "status", "Disputed tests sent back to be rewritten", list);
      return this.retryFrom(
        id,
        "tests",
        `The implement agent reported these locked acceptance tests as impossible to pass with any correct implementation:\n${list}\n\n` +
          `Rewrite only these tests so they check the specified behaviour correctly. Keep every other test exactly as it is.${extra}`,
      );
    }
    this.store.updateState(id, {
      disputes: [],
      keptTests: [...new Set([...state.keptTests, ...state.disputes.map(disputeKey)])],
      feedback: `The maintainer reviewed your dispute and KEEPS these tests as written. They are correct: make the implementation pass them, and don't dispute them again.\n${list}${extra}`,
      stallCount: 0,
      lastSignature: "",
    });
    this.store.updateChange(id, { phase: "implement", error: "" });
    this.log(id, "status", "Disputed tests kept as written", list);
    this.store.closeCheckpoint(id, "resolved");
    this.resume(id);
  }

  /** Saves the maintainer's edit to one of the change's OpenSpec documents and commits it. */
  async saveDoc(id: string, file: string, content: string) {
    const { change } = this.ctx(id);
    if (this.active.has(id) || change.status === "running" || change.status === "queued") throw new Error("Pause the change before editing its documents");
    const dir = join(change.worktreePath, changeDir(change));
    const path = resolve(dir, file);
    if (!file.endsWith(".md") || !isInside(dir, path) || !existsSync(path)) throw new Error(`Not a document of this change: ${file}`);
    // First bring in what the base branch has, so that saving one document doesn't undo an edit of another there.
    await this.adoptEdits(id);
    await writeFile(path, content.endsWith("\n") ? content : content + "\n");
    if (!(await git(change.worktreePath, ["status", "--porcelain", "--", path]))) return;
    await this.commitSpec(id, `specloop(${change.slug}): ${file} edited by the maintainer`);
    await this.syncSpecs(id);
    this.log(id, "file", `You edited ${file}`);
  }

  /** Sends the proposal (Quick: the whole spec) back to its agent with the maintainer's feedback. */
  requestProposalChanges(id: string, feedback: string) {
    const quick = this.ctx(id).change.depth === "quick";
    this.store.updateState(id, { feedback: feedback.trim(), feedbackFrom: "maintainer", proposalApproved: false, ...(quick ? { tasksApproved: false } : {}) });
    this.store.updateChange(id, { phase: "propose" });
    this.log(id, "status", `Changes requested on the ${quick ? "spec" : "proposal"}`, feedback.trim());
    this.store.closeCheckpoint(id, "changes_requested");
    this.resume(id);
  }

  /**
   * Restart from a given phase. Restarting at or before `tests` drops the test lock. `asFull` turns a Quick change
   * into a Full one, with the settings it would have had; its documents stay as the starting point.
   */
  retryFrom(id: string, phase: Phase, instruction = "", asFull = false) {
    const idx = PIPELINE.indexOf(phase);
    if (asFull) {
      const { change, state } = this.ctx(id);
      this.store.updateChange(id, { depth: "full", pipeline: state.fullPipeline ?? change.pipeline });
      this.store.updateState(id, { fullPipeline: null });
      this.log(id, "status", "Running as Full", "Proposal, Specs & design and Tasks run as separate steps, starting from the documents already written.");
    }
    if (idx <= PIPELINE.indexOf("tests")) {
      const row = this.store.getChangeRow(id)!;
      this.store.updateState(id, {
        ...emptyState(),
        tasksApproved: row.state.tasksApproved && idx > PIPELINE.indexOf("tasks"),
        exploreNotes: idx > PIPELINE.indexOf("explore") ? row.state.exploreNotes : "",
        proposalApproved: row.state.proposalApproved && idx > PIPELINE.indexOf("propose"),
        costCapBase: row.state.costCapBase,
        // The branch isn't reset, so a new baseline would see the change's own code.
        gateBaseline: row.state.gateBaseline,
        fullPipeline: row.state.fullPipeline,
        specTree: row.state.specTree,
        specPending: row.state.specPending,
        onParent: row.state.onParent,
        startedOutside: row.state.startedOutside,
        session: row.state.session,
        sessionKey: row.state.sessionKey,
        // Notes of the steps that run again are dropped.
        handoff: Object.fromEntries(Object.entries(row.state.handoff).filter(([p]) => PIPELINE.indexOf(p as Phase) < idx)),
      });
      this.store.updateChange(id, { phase, iteration: 0, lockCommit: "", ...(phase === "explore" ? { explore: true } : {}) });
    } else {
      this.store.updateState(id, { stallCount: 0, lastSignature: "", reviewIssues: [], reviewedCommit: "", autoReviewRounds: 0 });
      this.store.updateChange(id, { phase });
    }
    this.store.updateState(id, { instruction: instruction.trim() });
    if (instruction.trim()) this.log(id, "status", `Rerun from ${phaseLabel(this.ctx(id).change, phase)} with your instruction`, instruction.trim());
    this.store.closeCheckpoint(id, "rerun");
    this.resume(id);
  }

  // ------------------------------------------------------------------

  private log(changeId: string, kind: Parameters<Store["addEvent"]>[2], title: string, body = "", runId: string | null = null) {
    const event = this.store.addEvent(changeId, runId, kind, title, body);
    if (kind === "tool" || kind === "command" || kind === "file") {
      const detail = kind === "command" ? "" : body.split("\n")[0].trim();
      this.setStep(changeId, { kind, title: `${title}${detail ? ` ${detail}` : ""}`.slice(0, 200), at: Date.now(), eventId: event.id });
    }
  }

  private setStep(changeId: string, step: LastStep | null) {
    if (step) this.steps.set(changeId, step);
    else this.steps.delete(changeId);
    this.store.bus.emit("message", { type: "step", changeId, step });
  }

  /** What the change's agent is doing or did last (a tool call, command or file edit), kept in memory. */
  lastStep(changeId: string): LastStep | null {
    return this.steps.get(changeId) ?? null;
  }

  private async run(id: string) {
    const abort = new AbortController();
    const slot: { abort: AbortController; reason?: "pause" | "cancel" } = { abort };
    this.active.set(id, slot);
    let finish: (() => void) | undefined;
    try {
      const change = this.store.getChange(id);
      if (!change || change.status !== "queued") return;
      // Whatever path re-queued it, a running change waits at no checkpoint.
      this.store.closeCheckpoint(id, "resumed");
      this.store.updateChange(id, { status: "running", error: "" });
      await this.ensureWorktree(id);
      await this.prepareWorktree(id);
      if (this.ctx(id).state.takeover) await this.pickStart(id);
      await this.loop(id, abort.signal, slot);
    } catch (err) {
      // The final status is applied after the specs are mirrored (below), so whoever sees the change stop
      // (the board, Archive spec, a test) finds the documents already in the maintainer's checkout.
      if (err instanceof Interrupted || slot.reason) {
        const reason = err instanceof Interrupted ? err.reason : slot.reason!;
        finish = () => {
          if (this.stopping && reason === "pause") {
            this.store.updateChange(id, { status: "queued" });
            this.log(id, "status", "Stopped because Specloop quit", "It resumes from this step the next time Specloop starts.");
            return;
          }
          this.store.updateChange(id, { status: reason === "pause" ? "paused" : "cancelled" });
          this.log(id, "status", reason === "pause" ? "Paused" : "Cancelled");
        };
      } else if (err instanceof Halt) {
        finish = () => {
          // Opened before the status changes, so the emitted change already carries its checkpoint.
          if (err.status === "needs_attention") this.store.openCheckpoint(id, "needs_you");
          else if (err.status === "awaiting_approval" && err.checkpoint) this.store.openCheckpoint(id, err.checkpoint);
          this.store.updateChange(id, { status: err.status, error: err.status === "done" ? "" : err.message });
          this.log(id, err.status === "done" ? "status" : err.status === "awaiting_approval" ? "status" : "error", err.message);
        };
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        finish = () => {
          this.store.updateChange(id, { status: "failed", error: msg });
          this.log(id, "error", "Run failed", msg);
        };
      }
    } finally {
      await this.syncSpecs(id);
      finish?.();
      this.active.delete(id);
      this.setStep(id, null);
      if (this.store.getChangeRow(id)?.state.removeSpec)
        await this.removeSpec(id).catch((e: Error) => this.log(id, "warning", "Couldn't remove the spec from the base branch", e.message));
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
    if (deliveryRefusal(change)) throw new Error(deliveryRefusal(change));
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
    await this.tidyBase(id);
  }

  /**
   * After shipping: when the base branch has the change's archived documents and still its active folder, removes the
   * folder. A squash merge does that: the commit that added the folder isn't an ancestor of the squashed one, so the
   * merge keeps both copies. The watcher calls it again, since a merged pull request only reaches the local base
   * branch when the maintainer pulls.
   */
  async tidyBase(id: string) {
    const { change, project, state } = this.ctx(id);
    if (!change.specsOnBase || !change.shippedAt || state.baseTidied || !existsSync(project.repoPath)) return;
    try {
      const listed = (await git(project.repoPath, ["ls-tree", "-d", "--name-only", project.baseBranch, "--", "openspec/changes/archive/"])).split("\n");
      const archived = (d: string) => (change.specArchive ? d === change.specArchive : archiveOf(d, change.slug));
      if (!listed.some((d) => archived(d.split("/").pop()!))) return;
      if (await folderTree(project.repoPath, project.baseBranch, changeDir(change))) {
        const r = await publishFolder({ repo: project.repoPath, branch: project.baseBranch, from: null, folder: changeDir(change), message: `specloop(${change.slug}): remove the shipped change's open spec` });
        if (r.skipped === "busy") return;
        this.log(id, "status", `Removed the open spec from ${project.baseBranch}`, `Its archived copy is already there.${r.kept.length ? `\nKept, with your own edits:\n${r.kept.join("\n")}` : ""}`);
      }
      this.store.updateState(id, { baseTidied: true });
    } catch (e) {
      this.log(id, "warning", `Couldn't tidy the change's spec on ${project.baseBranch}`, e instanceof Error ? e.message : String(e));
    }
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
    // Specloop's own leftovers (test reports, the CodeGraph index, files its commands made) aren't the maintainer's edits.
    const kept = await worktreeEdits(wt, leftovers(state, project));
    if (kept.length) {
      this.log(id, "warning", "Kept the worktree: it has uncommitted edits", `${wt}\n${kept.join("\n")}`);
      return { removed: false, kept };
    }
    await git(project.repoPath, ["worktree", "remove", "--force", wt]).catch(async (e: Error) => {
      // A file held open on Windows (an editor, an indexer, a test process) stops git; retry the delete, then say so.
      const left = await removeDir(wt);
      if (left) this.log(id, "warning", "Could not delete the whole worktree folder", `${left}\n${e.message}`);
    });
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
    if (deliveryRefusal(change)) throw new Error(deliveryRefusal(change));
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

    // Syncing answers whatever checkpoint the change waited at; a manual merge opens a sync checkpoint below.
    if (!behind.conflicts.length) {
      this.store.closeCheckpoint(id, "synced");
      await git(cwd, [...COMMIT_ID, "merge", "--no-verify", "--no-edit", "-m", `specloop(${change.slug}): sync with ${base}`, baseHead]);
      this.store.updateState(id, { syncBase: baseHead });
      this.log(id, "status", `Merged ${n} from ${base}`, "Verifying the acceptance tests again.");
      return this.verifyAfterSync(id);
    }
    if (mode === "merge") throw new Error(`Merging ${base} conflicts in:\n${behind.conflicts.join("\n")}\nResolve it yourself or let the agent do it.`);
    const locked = behind.conflicts.filter((f) => state.testFiles.includes(f));
    if (mode === "agent" && locked.length) throw new Error(`The conflicts touch locked acceptance tests, which the agent may not edit:\n${locked.join("\n")}\nResolve them yourself.`);
    this.store.closeCheckpoint(id, "synced");

    // Leaves conflict markers in the worktree; exit 1 is the expected "conflicts" answer.
    await gitRun(cwd, [...COMMIT_ID, "merge", "--no-verify", "--no-commit", "--no-ff", baseHead]);
    this.store.updateState(id, { syncBase: baseHead });
    if (mode === "manual") {
      this.store.openCheckpoint(id, "sync");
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
   * Sends the maintainer's pending diff comments and the selected GitHub comments (and an optional overall note) to the implement agent as a new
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
    // Specloop's own pending comments and the GitHub comments the maintainer selected; the rest stay pending.
    const pending = this.store.listComments(id).filter(sendable);
    if (!pending.length) throw new Error("Add a comment to the diff or select a GitHub comment first");
    const round = Math.max(0, ...this.store.listComments(id).map((c) => c.round ?? 0)) + 1;
    this.store.stampComments(pending.map((c) => c.id), round);
    this.store.closeCheckpoint(id, "review_sent");
    this.store.updateState(id, {
      feedback: reviewFeedback(note, pending),
      reviewRound: round,
      iterationBase: change.iteration,
      limitHit: "",
      // The maintainer's round starts the reviewer afresh.
      reviewIssues: [],
      reviewedCommit: "",
      autoReviewRounds: 0,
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
    this.store.closeCheckpoint(id, "resolved");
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
    if (deliveryRefusal(change)) throw new Error(deliveryRefusal(change));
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
    // A follow-up still being planned has no base commit, but already sits on its parent's code.
    const from = change.baseCommit || (this.ctx(change.id).state.onParent ? parent.baseCommit : "");
    return {
      title: parent.title,
      summary: this.store.lastSummary(parent.id),
      files,
      docs,
      onParentBranch: parent.delivery !== "shipped" && !!parent.branch && !!from && (await git(project.repoPath, ["merge-base", "--is-ancestor", from, parent.branch]).then(() => true, () => false)),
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
    // A worktree folder without its `.git` file (half deleted, or emptied by a cleanup) is not a worktree: git run there
    // would fail, so build it again.
    if (change.worktreePath && existsSync(join(change.worktreePath, ".git"))) return;
    if (!existsSync(project.repoPath)) throw new Halt("failed", `Repository not found: ${project.repoPath}`);
    await mkdir(WORKTREES_DIR, { recursive: true });
    const path = join(WORKTREES_DIR, change.id);
    const branch = branchOf(change);
    const planning = isPlanning(change) && (await this.canPlanOnBase(id));
    // A follow-up of an unshipped change builds on that change's branch; otherwise on the base branch.
    const parent = change.parentId ? this.store.getChange(change.parentId) : null;
    const fromParent = !!parent?.branch && parent.delivery !== "shipped" && (await git(project.repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${parent.branch}`]).then(() => true, () => false));
    const from = fromParent ? parent!.branch : project.baseBranch;
    const base = await git(project.repoPath, ["rev-parse", from]);
    const branchExists = !planning && await git(project.repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
    await git(project.repoPath, ["worktree", "prune"]);
    if (existsSync(path)) {
      const left = await removeDir(path);
      if (left) throw new Halt("needs_attention", `The old worktree folder is in use and can't be replaced: ${left}`);
      await git(project.repoPath, ["worktree", "prune"]);
    }
    if (planning) {
      await git(project.repoPath, ["worktree", "add", "--detach", path, base]);
      this.store.updateState(id, { onParent: fromParent });
      // The parent's branch doesn't have the documents already written for this change.
      if (fromParent && (await folderTree(project.repoPath, project.baseBranch, changeDir(change)))) {
        await git(path, ["restore", `--source=${project.baseBranch}`, "--staged", "--worktree", "--", changeDir(change)]);
        await git(path, [...COMMIT_ID, "commit", "--no-verify", "-q", "-m", `specloop(${change.slug}): spec`]);
      }
      this.store.updateChange(id, { worktreePath: path });
      this.log(id, "status", "Worktree ready", `${path}\nThe spec is written on ${project.baseBranch}; the change gets its own branch when the acceptance tests start.${fromParent ? `\nIt starts from ${from}, the change it follows up on.` : ""}`);
      return;
    }
    await git(project.repoPath, branchExists ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, base]);
    this.store.updateChange(id, { worktreePath: path, branch, baseCommit: change.baseCommit || base });
    this.log(id, "status", "Worktree ready", `${path}\nbranch ${branch} from ${from} @ ${base.slice(0, 8)}${fromParent ? ` (the change it follows up on; delivering this one delivers that one too)` : ""}`);
  }

  /** Whether the change's documents can go to the base branch; when they can't, they stay on its branch. Says why. */
  private async canPlanOnBase(id: string): Promise<boolean> {
    const { change, project } = this.ctx(id);
    const no = (why = "") => {
      this.store.updateChange(id, { specsOnBase: false });
      if (why) this.log(id, "status", "This change's spec stays on its own branch", why);
      return false;
    };
    // Ignored specs are already kept in the checkout, outside git.
    if (!presetOf(change.type).delivers || (await changesIgnored(project.repoPath))) return no();
    if ((await gitRun(project.repoPath, ["cat-file", "-e", `${project.baseBranch}:openspec/config.yaml`])).code !== 0)
      return no(`${project.baseBranch} has no OpenSpec configuration yet. Merge the project setup, and the specs of later changes go to ${project.baseBranch}.`);
    return true;
  }

  /**
   * Commits what a spec step wrote. On the base branch when the change is planned there (and on its own branch too once
   * it has one, so both hold the same files); otherwise on its branch.
   */
  private async commitSpec(id: string, message: string) {
    const { change, state } = this.ctx(id);
    if (!change.specsOnBase) return void (await this.commit(id, message));
    if (change.branch || state.onParent) await this.commit(id, message);
    await this.publishSpec(id, message);
    if (isPlanning(this.ctx(id).change) && !state.onParent) await this.moveToBase(id);
  }

  /** Publishes the worktree's documents to the base branch. A busy base branch leaves them for the next step. */
  private async publishSpec(id: string, message: string) {
    const { change, project, state } = this.ctx(id);
    const folder = changeDir(change);
    const from = join(change.worktreePath, folder);
    if (!existsSync(from)) return;
    const before = await folderTree(project.repoPath, project.baseBranch, folder);
    if (state.specTree && before && before !== state.specTree)
      this.log(id, "warning", `The spec was also committed to ${project.baseBranch} while the step ran`, `The step's version replaces it. Yours is in the history: git log ${project.baseBranch} -- ${folder}`);
    const r = await publishFolder({ repo: project.repoPath, branch: project.baseBranch, from, folder, message });
    if (r.skipped === "busy") {
      if (!state.specPending)
        this.log(id, "warning", `${project.baseBranch} is busy: the spec will be published later`, `Its checkout is in the middle of a merge, rebase, cherry-pick or revert. Nothing was committed to ${project.baseBranch}; the next step tries again.`);
      this.store.updateState(id, { specPending: message });
      return;
    }
    this.store.updateState(id, { specPending: "", specTree: await folderTree(project.repoPath, project.baseBranch, folder) });
    if (r.commit) this.log(id, "status", `Committed the spec to ${project.baseBranch}`, `${folder} @ ${r.commit.slice(0, 8)}. Not pushed.`);
    if (r.kept.length)
      this.log(id, "warning", "You edited the spec while the step ran", `Your versions are still in your checkout, uncommitted:\n${r.kept.join("\n")}\nThe next step commits and uses them.`);
  }

  /** Moves a planning worktree to the base branch's latest commit, with the documents as they are there. */
  private async moveToBase(id: string) {
    const { change, project, state } = this.ctx(id);
    if (state.specPending) return;
    const cwd = change.worktreePath;
    const folder = changeDir(change);
    const to = await git(project.repoPath, ["rev-parse", project.baseBranch]);
    const move = () => git(cwd, ["checkout", "-q", "--detach", to]);
    // Staged first: git then sees the same files on both sides instead of untracked ones in the way.
    if (existsSync(join(cwd, folder))) await git(cwd, ["add", "--", folder]);
    await move().catch(async () => {
      // Half-written documents of a step that didn't finish: the base branch has the version to go on from.
      if (await folderTree(project.repoPath, to, folder)) await git(cwd, ["restore", `--source=${to}`, "--staged", "--worktree", "--", folder]);
      await move().catch((e: Error) => this.log(id, "warning", `The worktree couldn't move to the latest ${project.baseBranch}`, `The change goes on from the commit it has.\n${e.message}`));
    });
  }

  /**
   * Before a spec step: publishes documents that were waiting, commits the maintainer's uncommitted edits of them in
   * the base checkout, and brings what the base branch has into the worktree.
   */
  private async adoptEdits(id: string) {
    const { change, project } = this.ctx(id);
    if (!change.specsOnBase) return;
    const repo = project.repoPath;
    const base = project.baseBranch;
    const folder = changeDir(change);
    const pending = this.ctx(id).state.specPending;
    if (pending) await this.publishSpec(id, pending);
    let { state } = this.ctx(id);
    if (state.specPending) return;
    const checkout = await checkoutOf(repo, base);
    if (state.specTree && checkout && existsSync(join(checkout, folder)) && (await git(checkout, ["status", "--porcelain", "--", folder]))) {
      const r = await publishFolder({ repo, branch: base, from: join(checkout, folder), folder, message: `specloop(${change.slug}): spec edited by the maintainer` });
      if (r.skipped === "busy") this.log(id, "warning", "Your edits of the spec aren't used yet", `${base} is in the middle of a merge or rebase.`);
    }
    const tree = await folderTree(repo, base, folder);
    // Deleted or reverted on the base branch: the change still needs its documents.
    if (!tree && state.specTree) return this.publishSpec(id, `specloop(${change.slug}): restore the spec`);
    const edited = !!state.specTree && tree !== state.specTree;
    if (edited) {
      this.store.updateState(id, { specTree: tree });
      this.log(id, "status", "Using your edits of the spec", `From ${folder} on ${base}.`);
    }
    state = this.ctx(id).state;
    if (isPlanning(change) && !state.onParent) return this.moveToBase(id);
    if (!edited) return;
    await git(change.worktreePath, ["restore", `--source=${base}`, "--staged", "--worktree", "--", folder]);
    await this.commit(id, `specloop(${change.slug}): spec edited by the maintainer`);
  }

  /**
   * The implementation starts: gives a change planned on the base branch its own branch, from the commit that has its
   * documents. Once it has one, a spec that was rewritten since is merged in from the base branch, so that both sides
   * have the same history of it and a later merge doesn't conflict there. Returns true when the change was updated.
   */
  private async startBranch(id: string): Promise<boolean> {
    await this.adoptEdits(id);
    const { change, project, state } = this.ctx(id);
    if (!change.specsOnBase) return false;
    const cwd = change.worktreePath;
    const base = project.baseBranch;
    if (change.branch) {
      if (!Number(await git(cwd, ["rev-list", "--count", `HEAD..${base}`, "--", changeDir(change)]))) return false;
      if ((await gitRun(cwd, ["merge-tree", "--write-tree", "--no-messages", "HEAD", base])).code !== 0) return false;
      if (await git(cwd, ["status", "--porcelain", "--untracked-files=no"])) await this.commit(id, `specloop(${change.slug}): before merging ${base}`);
      const baseHead = await git(cwd, ["rev-parse", base]);
      await git(cwd, [...COMMIT_ID, "merge", "--no-verify", "--no-edit", "-q", "-m", `specloop(${change.slug}): merge ${base} with the new spec`, baseHead]);
      this.store.updateState(id, { syncBase: baseHead });
      this.log(id, "status", `Merged ${base} into the branch`, "It has the spec written in this rerun.");
      return true;
    }
    const branch = branchOf(change);
    const parent = change.parentId ? this.store.getChange(change.parentId) : null;
    const start = state.onParent && parent?.branch ? await git(cwd, ["merge-base", "HEAD", parent.branch]) : await git(cwd, ["rev-parse", "HEAD"]);
    await git(cwd, ["switch", "-q", "-c", branch]);
    this.store.updateChange(id, { branch, baseCommit: start });
    // Documents the busy base branch couldn't take yet start on the branch.
    if (state.specPending && !state.onParent) await this.commit(id, state.specPending);
    this.log(id, "status", "Branch created", `${branch} from ${state.onParent && parent ? parent.branch : base} @ ${start.slice(0, 8)}`);
    return true;
  }

  /**
   * A change taken over from the repository: starts at the first step whose documents are missing. A complete spec that
   * passes validation goes straight to the acceptance tests; one that doesn't goes back to the spec agent.
   */
  private async pickStart(id: string) {
    const { change } = this.ctx(id);
    const dir = join(change.worktreePath, changeDir(change));
    const docs = await changeDocs(dir);
    const has = (p: string) => docs.some((f) => f.startsWith(p));
    const quick = change.depth === "quick";
    const specs = presetOf(change.type).deltaSpecs === "none" || has("specs/");
    const complete = has("proposal.md") && specs && has("tasks.md");
    const state: Partial<EngineState> = { takeover: false };
    let phase: Phase = "propose";
    if (complete) {
      const v = await validateChange(change.worktreePath, change.slug);
      // Taking over a complete spec is approving it.
      if (v.valid) Object.assign(state, { proposalApproved: true, tasksApproved: true });
      else {
        Object.assign(state, {
          proposalApproved: !quick,
          feedbackFrom: "validation",
          feedback: `\`openspec validate ${change.slug} --strict\` failed. Fix every issue in the change's artifacts (proposal, specs, design, tasks) and change nothing else:\n${v.issues.map((i) => `- ${i}`).join("\n")}`,
        });
        this.log(id, "warning", "The spec doesn't pass OpenSpec's validation", v.issues.join("\n"));
      }
      phase = v.valid ? "tests" : quick ? "propose" : "tasks";
    } else if (!quick && has("proposal.md")) {
      phase = has("specs/") ? "tasks" : nextPhase(change, "propose")!;
      if (has("specs/")) state.proposalApproved = true;
    }
    if (has("tasks.md") && parseTasks(await readFile(join(dir, "tasks.md"), "utf8")).some((t) => t.done)) state.startedOutside = true;
    this.store.updateState(id, state);
    this.store.updateChange(id, { phase });
    this.log(id, "status", `Taken over from the repository: starting at ${phaseLabel(change, phase)}`, docs.join("\n"));
  }

  /**
   * Runs Specloop's own commands (setup, tests, gates) and remembers the untracked files they created. A restore or
   * build writes lock files and outputs (`packages.lock.json` with NuGet lock files on, `.terraform.lock.hcl`…)
   * the repository doesn't track; committed, they would make the change carry files the maintainer's checkout
   * already has as untracked, and applying it there would fail ("untracked working tree files would be overwritten").
   */
  private async noteGenerated<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const cwd = this.ctx(id).change.worktreePath;
    const before = new Set(await untracked(cwd));
    try {
      return await fn();
    } finally {
      const made = (await untracked(cwd)).filter((f) => !before.has(f));
      if (made.length) {
        const known = this.ctx(id).state.generated;
        this.store.updateState(id, { generated: [...new Set([...known, ...made])] });
      }
    }
  }

  /**
   * Commits everything in the worktree except the files Specloop's own commands created (see noteGenerated), unless
   * the branch already tracks them: those stay on disk, untracked.
   */
  private async commit(id: string, message: string): Promise<string> {
    const { change, state } = this.ctx(id);
    const cwd = change.worktreePath;
    await git(cwd, ["add", "-A"]);
    const generated = state.generated;
    if (generated.length) {
      const added = new Set((await git(cwd, ["diff", "--cached", "--name-only", "--diff-filter=A", "-z"])).split("\0").filter(Boolean));
      const skip = generated.filter((f) => added.has(f));
      if (skip.length) {
        await git(cwd, ["reset", "-q", "--", ...skip]);
        this.log(id, "status", "Left files made by setup and test commands out of the commit", `They stay in the worktree, untracked:\n${skip.join("\n")}`);
      }
    }
    await git(cwd, [...COMMIT_ID, "commit", "--no-verify", "--allow-empty", "-q", "-m", message]);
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
    if (change.specsOnBase && change.branch && !state.specTree) await this.canPlanOnBase(id);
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
        await git(cwd, [...COMMIT_ID, "merge", "--no-verify", "--no-edit", "-q", SETUP_BRANCH]);
        this.log(id, "status", `Merged ${SETUP_BRANCH} (OpenSpec setup) into this branch`, "Its PR isn't merged into the base branch yet.");
      } else if (await ensureOpenSpec(cwd)) {
        await this.commit(id, `specloop(${change.slug}): openspec init`);
        this.log(id, "status", "Initialized OpenSpec in this branch", "Run the project setup to add it to the base branch.");
      }
    }
    // A verify-only pass (after a sync) keeps the archived spec as it is; recreating the change folder would leave a
    // stray, uncommitted openspec/changes/<slug>/ behind.
    if (!state.verifyOnly) {
      if (state.seedFrom) {
        // Taken over, with documents the base branch doesn't have.
        if (existsSync(state.seedFrom)) await cp(state.seedFrom, join(cwd, changeDir(change)), { recursive: true, force: true });
        this.store.updateState(id, { seedFrom: "" });
      }
      await ensureChange(cwd, change.slug);
      // Refactors and upgrades write no delta specs: OpenSpec must know, or strict validation fails. A spike never
      // validates, so it isn't marked.
      if (presetOf(change.type).deltaSpecs === "none" && changePhases(change).includes("tests")) await setSkipSpecs(cwd, change.slug, true);
    }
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

      // The proposal checkpoint stands before whichever step the type runs after the proposal.
      if (change.phase === nextPhase(change, "propose") && stopsAtProposal(change) && !state.proposalApproved) throw proposalReady(change);

      const at = PIPELINE.indexOf(change.phase);
      if (at >= PIPELINE.indexOf("tests") && !(change.phase === "tests" && pipeline.loop.approvalGate && !state.tasksApproved)) {
        // At the acceptance tests the plan is final: the change gets its branch, or the branch gets the new plan.
        if ((change.phase === "tests" || isPlanning(change)) && (await this.startBranch(id))) continue;
        if (state.specPending && !change.specArchive) await this.publishSpec(id, state.specPending);
      } else if (at < PIPELINE.indexOf("tests")) await this.adoptEdits(id);

      switch (change.phase) {
        case "explore": {
          await this.agentPhase(id, "explore", pipeline.phases.explore, signal);
          await this.commitSpec(id, `specloop(${change.slug}): explore`);
          const next = nextPhase(change, "explore");
          // A spike ends here: the exploration is what it delivers (nothing to archive, no branch to ship).
          if (!next) throw new Halt("done", "Spike finished: the exploration is ready. Read it, then continue it as a feature if it's worth building");
          this.store.updateChange(id, { phase: next });
          throw new Halt("awaiting_approval", "Exploration ready: read it, answer its open questions if you like, then continue to the proposal", "exploration");
        }

        case "propose": {
          const revision = !!state.feedback;
          const quick = change.depth === "quick";
          await this.agentPhase(id, "propose", pipeline.phases.propose, signal);
          this.store.updateState(id, { feedback: "" });
          // A Quick change's whole spec is written now.
          if (quick) await this.validateSpec(id, "propose", signal);
          const what = quick ? "spec" : "proposal";
          await this.commitSpec(id, `specloop(${change.slug}): ${revision ? `revise ${what}` : quick ? "spec" : "propose"}`);
          this.store.updateChange(id, { phase: nextPhase(change, "propose")! });
          if (quick) await this.checkSize(id, stopsAtProposal(change) && !state.proposalApproved);
          if (stopsAtProposal(change) && !state.proposalApproved) throw proposalReady(change);
          break;
        }

        case "design":
          await this.agentPhase(id, "design", pipeline.phases.design, signal);
          await this.commitSpec(id, `specloop(${change.slug}): design`);
          this.store.updateChange(id, { phase: nextPhase(change, "design")! });
          break;

        case "tasks": {
          await this.agentPhase(id, "tasks", pipeline.phases.tasks, signal);
          await this.validateSpec(id, "tasks", signal);
          await this.commitSpec(id, `specloop(${change.slug}): tasks`);
          this.store.updateChange(id, { phase: nextPhase(change, "tasks")! });
          await this.checkSize(id, pipeline.loop.approvalGate && !state.tasksApproved);
          if (pipeline.loop.approvalGate && !state.tasksApproved)
            throw new Halt("awaiting_approval", "Spec ready: waiting for approval before tests and implementation", "tasks");
          break;
        }

        case "tests": {
          if (pipeline.loop.approvalGate && !state.tasksApproved)
            throw new Halt("awaiting_approval", "Spec ready: waiting for approval before tests and implementation", "tasks");
          await this.noteGenerated(id, () => this.takeGateBaseline(id, signal));
          // After "Rerun from", the feature code from earlier rounds is still on the branch: new tests would pass.
          const implemented = state.startedOutside || this.store.listRuns(id).some((r) => r.phase === "implement" && r.status === "succeeded");
          let out: PhaseOutput<"tests">;
          let testCommand: string;
          let testFiles: string[];
          let labels: TestLabel[];
          for (let attempt = 0; ; attempt++) {
            out = await this.agentPhase(id, "tests", pipeline.phases.tests, signal);
            testCommand = out.testCommand.trim() || project.testCommand;
            if (!testCommand) throw new Halt("needs_attention", "No test command: set one on the project or let the tests agent provide it");
            // Repo-relative with forward slashes, as git reports them (an agent on Windows may use backslashes).
            const rel = (f: string) => toPosix(f).replace(/^\.\//, "");
            labels = out.tests.map((l) => ({ ...l, file: rel(l.file) }));
            testFiles = [...new Set([...out.testFiles.map(rel), ...labels.map((l) => l.file)])];
            if (implemented) {
              this.log(id, "warning", "Red-before-green check skipped", `${state.startedOutside ? "The change was taken over with ticked tasks, so code for it may already exist and" : "This change's branch already holds an implementation from an earlier run, so"} new tests could pass without proving anything. The tests are locked without the check.`);
              break;
            }
            const mismatches = (await this.noteGenerated(id, () => this.redGreen(id, out, labels, testCommand, testFiles, signal))).filter((c) => c.result === "mismatch");
            if (!mismatches.length) break;
            if (attempt >= 2) {
              this.store.updateState(id, { feedback: "" });
              throw new Halt("needs_attention", "The acceptance tests did not pass the red-before-green check; see Activity");
            }
            this.store.updateState(id, {
              feedback:
                `The red-before-green check ran your tests before any feature code exists, and these did not behave as labelled. ` +
                `Fix the tests (or their labels), then return them again:\n` +
                mismatches.map((m) => `- ${m.file ? `\`${m.file}\` › ` : ""}${m.name} (${m.expectation}: must ${m.expectation === "new" ? "fail" : "pass"} before implementation): ${m.reason}`).join("\n"),
            });
          }
          const lockedHashes: Record<string, string> = {};
          for (const f of testFiles) {
            const p = join(change.worktreePath, f);
            if (existsSync(p)) lockedHashes[f] = lockHash(await readFile(p));
          }
          const lock = await this.commit(id, `specloop(${change.slug}): lock acceptance tests`);
          this.store.updateState(id, { testFiles: Object.keys(lockedHashes), lockedHashes, testCommand, junitPath: out.junitPath.trim() || project.junitPath, testLabels: labels, feedback: "" });
          this.store.updateChange(id, { phase: nextPhase(change, "tests")!, iteration: 1, lockCommit: lock });
          this.log(id, "status", `Locked ${Object.keys(lockedHashes).length} test file(s)`, Object.keys(lockedHashes).join("\n"));
          break;
        }

        case "implement": {
          const cfg = state.escalated && pipeline.loop.escalation ? pipeline.loop.escalation : pipeline.phases.implement;
          const run = await this.agentPhase(id, "implement", cfg, signal, true);
          const violations = await this.enforceLock(id);
          const commit = await this.commit(id, `specloop(${change.slug}): implement #${change.iteration}`);
          this.store.finishRun(run.runId, { commit });
          // Only locked tests can be disputed, and not again once the maintainer kept them.
          const kept = new Set(state.keptTests);
          const disputes = (run.testDisputes ?? []).filter((d) => state.testFiles.includes(d.file) && !kept.has(disputeKey(d)));
          if (disputes.length) {
            this.log(id, "warning", `The agent says ${disputes.length} locked test(s) can't pass as written`, disputes.map((d) => `${d.file} › ${d.test}: ${d.reason}`).join("\n"));
          }
          this.store.updateState(id, {
            feedback: violations.length
              ? `You modified LOCKED test files (${violations.join(", ")}). They were reverted. Fix the implementation instead.`
              : "",
            reviewRound: 0,
            disputes,
          });
          this.store.updateChange(id, { phase: nextPhase(change, "implement")! });
          break;
        }

        case "verify": {
          const ok = await this.noteGenerated(id, () => this.verify(id, signal));
          const disputed = this.ctx(id).state.disputes;
          if (disputed.length) {
            if (ok) {
              this.store.updateState(id, { disputes: [] });
              this.log(id, "status", "The disputed tests pass after all");
            } else {
              // Another round can't fix a test that is wrong: stop for the maintainer to decide.
              throw new Halt(
                "needs_attention",
                `The implement agent says ${disputed.length} locked test(s) can't pass as written: ${disputed.map((d) => d.test).join(", ")}. Rewrite the test or keep it.`,
              );
            }
          }
          if (ok && state.verifyOnly) {
            // After a Sync with base: the change was already reviewed; passing again is all it needs.
            this.store.updateState(id, { verifyOnly: false });
            this.store.updateChange(id, { phase: "review" });
            throw new Halt("done", `Done: synced with ${project.baseBranch} and every acceptance test passes again`);
          }
          if (state.verifyOnly) this.store.updateState(id, { verifyOnly: false });
          if (ok) {
            this.store.updateChange(id, { phase: nextPhase(change, "verify")! });
            break;
          }
          await this.nextIteration(id);
          break;
        }

        case "review": {
          if (state.finishAsIs) {
            // The maintainer finished it at the fix-round limit: no more review, the last one's issues become comments.
            const open = lastReviewIssues(this.store.listRuns(id));
            this.log(id, "status", "Finished as is", open.length ? `The reviewer's ${open.length} open issue(s) are on the diff as comments.` : "");
            await this.finishWithOpenIssues(id, open, `Done: finished as is. All acceptance tests pass${open.length ? `; the reviewer's ${open.length} open issue(s) are on the diff as comments` : ""}. Branch ${change.branch}`);
          }
          const out = await this.agentPhase(id, "review", pipeline.phases.review, signal, false, true);
          const blocking = out.issues.filter((i) => i.severity === "blocking");
          // A follow-up may only block on its earlier issues and on what the fixes broke. Anything new it notices in
          // code it already accepted is minor by its instructions, but goes to the maintainer as a diff comment.
          if (state.reviewIssues.length)
            for (const i of out.issues.filter((i) => i.severity === "minor"))
              this.store.addComment({ changeId: id, file: i.file, line: 0, lineText: "", body: `Reviewer (noticed in a follow-up, not blocking): ${i.description}` });
          if (out.verdict === "approve" || blocking.length === 0) {
            await this.finishWithOpenIssues(id, [], `Done: all acceptance tests pass and review approved. Branch ${change.branch}`);
          }
          const rounds = state.autoReviewRounds;
          if (rounds >= pipeline.loop.maxReviewRounds) {
            // The tests pass and the reviewer has had its rounds: another one costs as much as the last and may find
            // yet another thing. The maintainer decides whether the open issues are worth a review round.
            this.log(id, "warning", `Review still asks for ${blocking.length} change(s) after ${rounds} fix round(s)`, blocking.map((i) => `- [${i.file}] ${i.description}`).join("\n"));
            await this.finishWithOpenIssues(
              id,
              blocking,
              `Done: all acceptance tests pass. The reviewer still has ${blocking.length} open issue(s) after ${rounds} fix round(s); they are on the diff as comments. Send them as a review round, or ship as is. Branch ${change.branch}`,
            );
          }
          this.store.updateState(id, {
            feedback: `Reviewer requested changes:\n${blocking.map((i) => `- [${i.file}] ${i.description}`).join("\n")}`,
            lastSignature: "",
            stallCount: 0,
            reviewIssues: blocking.map((i) => ({ file: i.file, description: i.description })),
            reviewedCommit: (await git(change.worktreePath, ["rev-parse", "HEAD"])).trim(),
            autoReviewRounds: rounds + 1,
          });
          await this.nextIteration(id, true);
          break;
        }
      }
    }
  }

  /**
   * Runs each configured quality gate once on the worktree as it is before the change (after the setup command), and
   * records whether it passed. Only gates without a baseline yet: retries and resumes don't take it again.
   */
  private async takeGateBaseline(id: string, signal: AbortSignal) {
    const { change, state, project } = this.ctx(id);
    const missing = GATES.filter((g) => gateCommand(project, g) && state.gateBaseline[g] === undefined);
    if (!missing.length) return;
    const cwd = change.worktreePath;
    const interrupted = () => new Interrupted(this.active.get(id)?.reason ?? "pause");
    this.log(id, "status", "Taking the quality gate baseline", missing.map((g) => `${GATE_LABEL[g]}: ${gateCommand(project, g)}`).join("\n"));
    if (project.setupCommand.trim()) {
      this.log(id, "command", `$ ${project.setupCommand}`);
      const s = await sh(project.setupCommand, { cwd, signal, timeoutMs: TEST_TIMEOUT_MS });
      if (signal.aborted) throw interrupted();
      if (s.code !== 0) this.log(id, "warning", `Setup failed before the gate baseline (exit ${s.code})`, tail(s.output, 3000));
    }
    const baseline = { ...state.gateBaseline };
    for (const g of missing) {
      const cmd = gateCommand(project, g);
      this.log(id, "command", `$ ${cmd}`);
      const r = await runGate(cmd, cwd, signal);
      if (signal.aborted) throw interrupted();
      baseline[g] = r.code === 0;
      this.store.updateState(id, { gateBaseline: baseline });
      this.log(
        id,
        "test",
        r.code === 0 ? `✓ ${GATE_LABEL[g]} passes before the change` : `✗ ${GATE_LABEL[g]} fails before the change (exit ${r.code})`,
        r.code === 0 ? "" : `It runs as advisory for this change.\n${tail(r.output, 1500)}`,
      );
    }
  }

  /**
   * Red-before-green: runs the new tests before any feature code exists and compares each with its expectation.
   * Recorded as a system run of the tests phase; mismatches are logged as warnings.
   */
  private async redGreen(id: string, out: PhaseOutput<"tests">, labels: TestLabel[], testCommand: string, testFiles: string[], signal: AbortSignal): Promise<TestCheck[]> {
    const { change, project } = this.ctx(id);
    const pr = this.store.startRun({ changeId: id, phase: "tests", iteration: change.iteration, agent: "system", model: "", effort: "" });
    this.log(id, "test", "Red-before-green check", "Running the new tests before any feature code exists.", pr.id);
    const { checks: own } = await runRedGreen({
      cwd: change.worktreePath,
      labels,
      expectationOf: (l) => effectiveExpectation(l, change),
      testFiles,
      testCommand,
      fileCommand: out.fileCommand,
      junitPath: out.junitPath.trim() || project.junitPath,
      signal,
      onCommand: (c) => this.log(id, "command", `$ ${c}`, "", pr.id),
    });
    if (signal.aborted) {
      this.store.finishRun(pr.id, { status: "cancelled" });
      throw new Interrupted(this.active.get(id)?.reason ?? "pause");
    }
    const checks = withTypeRules(change.type, labels, own);
    const mismatches = checks.filter((c) => c.result === "mismatch");
    const unchecked = checks.filter((c) => c.result === "unchecked");
    for (const m of mismatches)
      this.log(id, "warning", `Red-before-green mismatch: ${m.name}`, `${m.file ? `${m.file}\n` : ""}Labelled ${m.expectation}, so it must ${m.expectation === "new" ? "fail" : "pass"} before implementation: ${m.reason}`, pr.id);
    if (unchecked.length)
      this.log(id, "warning", `${unchecked.length} test(s) not checked before the lock`, `No report entry and no command to run their file alone:\n${unchecked.map((c) => `- ${c.file} › ${c.name}`).join("\n")}`, pr.id);
    this.store.finishRun(pr.id, { status: mismatches.length ? "failed" : "succeeded", output: { checks }, error: mismatches.length ? `${mismatches.length} mismatch(es)` : "" });
    if (!mismatches.length) {
      const met = checks.filter((c) => c.result === "met");
      const byFile = met.filter((c) => c.by === "file").length;
      this.log(id, "status", "Red-before-green check passed", `${met.length} met${byFile ? ` (${byFile} by file)` : ""}`, pr.id);
    }
    return checks;
  }

  /** `openspec validate --strict` gate. Invalid specs go back to the agent of the step that wrote them up to twice, then to a human. */
  private async validateSpec(id: string, phase: "propose" | "tasks", signal: AbortSignal) {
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
        feedbackFrom: "validation",
        feedback: `\`openspec validate ${change.slug} --strict\` failed. Fix every issue in the change's artifacts (proposal, specs, design, tasks):\n${v.issues.map((i) => `- ${i}`).join("\n")}`,
      });
      await this.agentPhase(id, phase, change.pipeline.phases[phase], signal);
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
      const commit = await this.commit(id, `specloop(${change.slug}): openspec archive`);
      this.store.updateState(id, { archiveCommit: commit });
      this.store.updateChange(id, { specArchive: await archivedName(change.worktreePath, change.slug) });
      this.log(id, "status", "Archived the OpenSpec change", "Spec deltas were applied to openspec/specs.");
    } catch (e) {
      this.log(id, "warning", "OpenSpec archive failed; the change is done but not archived", e instanceof Error ? e.message : String(e));
    }
  }

  /** Finishes a change whose tests pass, leaving `open` review issues on the diff as comments for the maintainer. */
  private async finishWithOpenIssues(id: string, open: ReviewIssue[], message: string): Promise<never> {
    for (const i of open) this.store.addComment({ changeId: id, file: i.file, line: 0, lineText: "", body: `Reviewer: ${i.description}` });
    this.store.updateState(id, { reviewIssues: [], reviewedCommit: "", autoReviewRounds: 0, finishAsIs: false, feedback: "" });
    this.store.updateChange(id, { phase: "review" });
    await this.archive(id);
    throw new Halt("done", message);
  }

  /** What the change ran out of fix rounds on, while it waits for the maintainer; null otherwise. */
  roundLimit(id: string): RoundLimit | null {
    const row = this.store.getChangeRow(id);
    if (!row || row.status !== "needs_attention") return null;
    if (row.state.limitHit) return row.state.limitHit;
    // Stopped by a version that didn't record it.
    const m = /^Reached \d+ iterations without passing (review|tests)/.exec(row.error);
    return m ? (m[1] as RoundLimit) : null;
  }

  /**
   * At the fix-round limit with passing tests: finish without another review. The last review's blocking issues are
   * left on the diff as comments, so the maintainer can still send them as a review round.
   */
  finishAsIs(id: string) {
    if (this.active.has(id) || this.roundLimit(id) !== "review") throw new Error("Only a change whose tests pass and that used all its fix rounds on review can be finished as is");
    this.store.updateState(id, { finishAsIs: true });
    this.store.updateChange(id, { phase: "review" });
    this.resume(id);
  }

  /** At the fix-round limit: allow one more implement → verify → review round, with an optional instruction. */
  async oneMoreRound(id: string, instruction = "") {
    const limit = this.roundLimit(id);
    if (this.active.has(id) || !limit) throw new Error("This change hasn't used all its fix rounds");
    const { change, state } = this.ctx(id);
    const patch: Partial<EngineState> = { iterationBase: state.iterationBase + 1, stallCount: 0, lastSignature: "", escalated: false };
    if (instruction.trim()) patch.instruction = instruction.trim();
    // Changes stopped before reviews were followed up: the next review checks the last one's issues, not everything again.
    if (limit === "review" && !state.reviewIssues.length) {
      const open = lastReviewIssues(this.store.listRuns(id));
      if (open.length) Object.assign(patch, { reviewIssues: open, reviewedCommit: (await git(change.worktreePath, ["rev-parse", "HEAD"])).trim() });
    }
    this.store.updateState(id, patch);
    this.store.updateChange(id, { iteration: change.iteration + 1, phase: "implement" });
    this.log(id, "status", "One more fix round", instruction.trim());
    this.resume(id);
  }

  /**
   * Stops for the maintainer when the task list is longer than the pipeline's `maxTasks`: a change that big costs a
   * lot to test and build in one run, and reviews of it rarely settle. Resuming builds it as it is. When the change
   * stops for the maintainer anyway (`stopping`), it only warns.
   */
  private async checkSize(id: string, stopping: boolean) {
    const { change } = this.ctx(id);
    const max = change.pipeline.loop.maxTasks;
    if (!max) return;
    const file = join(change.worktreePath, changeDir(change), "tasks.md");
    const count = existsSync(file) ? countTasks(await readFile(file, "utf8")) : 0;
    if (count <= max) return;
    const why = `The task list has ${count} tasks, more than the ${max} set for one change.`;
    const what = "Split it into smaller changes (cancel this one and start them, or follow it up), or let it go on as one.";
    if (stopping) return this.log(id, "warning", why, what);
    throw new Halt("needs_attention", `${why} ${what} Resume builds it as it is.`);
  }

  private async nextIteration(id: string, fromReview = false) {
    const { change, state } = this.ctx(id);
    if (change.iteration - state.iterationBase >= change.pipeline.loop.maxIterations) {
      this.store.updateState(id, { limitHit: fromReview ? "review" : "tests" });
      const n = change.pipeline.loop.maxIterations;
      throw new Halt(
        "needs_attention",
        fromReview
          ? `Used all ${n} fix rounds: the acceptance tests pass, but the reviewer still asks for changes`
          : `Used all ${n} fix rounds and the acceptance tests still fail`,
      );
    }
    this.store.updateChange(id, { iteration: change.iteration + 1, phase: "implement" });
  }

  /** Reverts any change to locked test files. Returns the files that were touched. */
  private async enforceLock(id: string): Promise<string[]> {
    const { change, state } = this.ctx(id);
    const touched: string[] = [];
    for (const [f, h] of Object.entries(state.lockedHashes)) {
      const p = join(change.worktreePath, f);
      const bytes = existsSync(p) ? await readFile(p) : null;
      // Changes locked before line endings were ignored stored the plain hash: accept it too.
      if (!bytes || (lockHash(bytes) !== h && sha(bytes) !== h)) touched.push(f);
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

    // Quality gates: once per round, after the tests whether they passed or not.
    const gates: GateResult[] = [];
    for (const g of GATES) {
      const cmd = gateCommand(project, g);
      if (!cmd) continue;
      const { mode, reason } = gateMode(project, state.gateBaseline, g);
      const r = await runGate(cmd, cwd, signal);
      if (signal.aborted) throw new Interrupted(this.active.get(id)?.reason ?? "pause");
      const res: GateResult = { gate: g, command: cmd, exitCode: r.code, passed: r.code === 0, durationMs: r.durationMs, mode, reason, outputTail: tail(r.output, 6000) };
      gates.push(res);
      this.log(
        id,
        "test",
        res.passed ? `✓ ${GATE_LABEL[g]}` : `✗ ${GATE_LABEL[g]} (exit ${r.code})${mode === "advisory" ? `, advisory: ${reason}` : ""}`,
        `$ ${cmd}${res.passed ? "" : `\n${tail(r.output, 1500)}`}`,
        pr.id,
      );
    }
    const blockingFails = gates.filter((g) => !g.passed && g.mode === "blocking");

    const flaky = [...statusByTest].filter(([, s]) => s.has("passed") && s.has("failed")).map(([n]) => n);
    if (allPassed && !blockingFails.length) {
      this.store.finishRun(pr.id, { status: "succeeded", output: { runs, gates } });
      this.store.updateState(id, { lastSignature: "", stallCount: 0 });
      this.log(id, "status", `All tests passed ${runs}× consistently`, "", pr.id);
      return true;
    }

    const f = firstFailure;
    // Failing blocking gates count in the stall fingerprint like failing tests (not stored with the test results).
    const gateEntries: TestCaseResult[] = blockingFails.map((g) => ({ name: `gate:${g.gate}`, status: "failed" }));
    const signature = failureSignature([...(f?.results ?? []), ...gateEntries], f?.output ?? "");
    const failing = f?.results.filter((t) => t.status === "failed") ?? [];
    const feedback = [
      flaky.length ? `FLAKY (passed in some runs, failed in others; find the nondeterminism):\n${flaky.map((n) => `- ${n}`).join("\n")}` : "",
      failing.length && failing[0].name !== "(suite)"
        ? `Failing tests:\n${failing.map((t) => `- ${t.name}${t.message ? `\n  ${t.message.slice(0, 600).replace(/\n/g, "\n  ")}` : ""}`).join("\n")}`
        : "",
      f ? `Test output (tail):\n\`\`\`\n${tail(f.output, 2500)}\n\`\`\`` : "",
      ...blockingFails.map((g) => `${GATE_LABEL[g.gate]} failed (\`${g.command}\`, exit ${g.exitCode}):\n\`\`\`\n${tail(g.outputTail, 2500)}\n\`\`\``),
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
        this.log(id, "warning", `${ESCALATION_TITLE} to ${esc.agent}${esc.model ? ` ${esc.model}` : ""} (${esc.effort})`, "", pr.id);
      } else {
        this.store.finishRun(pr.id, { status: "failed", error: "stalled", output: { signature, flaky, gates } });
        this.store.updateState(id, { feedback, lastSignature: signature, stallCount, escalated });
        throw new Halt("needs_attention", "Stalled: the same tests keep failing after escalation");
      }
    } else stallCount = 0;

    const why = [failing.length ? `${failing.length} failing` : f ? "tests failed" : "", ...blockingFails.map((g) => `${GATE_LABEL[g.gate]} failed`)].filter(Boolean).join(", ");
    this.store.finishRun(pr.id, { status: "failed", error: why, output: { signature, flaky, gates } });
    this.store.updateState(id, { feedback, lastSignature: signature, stallCount, escalated });
    return false;
  }

  /**
   * The spec phases (propose → design → tasks) continue one agent session, so later phases don't re-read the code the
   * earlier ones already studied. Only while the session's cache can still be read: same agent, model and effort, and
   * the previous run ended less than 50 minutes ago (the cache lives an hour). Otherwise the whole session would be
   * written to the cache again, which costs more than a fresh start from the documents. Explore has another answer
   * format and ends at a checkpoint, so nothing continues it.
   */
  private specSession(id: string, phase: AgentPhase, cfg: AgentConfig, key: string): string | undefined {
    if (!SPEC_CHAIN.includes(phase) || phase === "explore" || cfg.agent === "fake") return undefined;
    const prev = this.store
      .listRuns(id)
      .filter((r) => r.status === "succeeded" && r.sessionId)
      .at(-1);
    if (!prev || !SPEC_CHAIN.includes(prev.phase as AgentPhase) || prev.phase === "explore") return undefined;
    if (this.ctx(id).state.sessionKey !== key) return undefined;
    if (prev.agent !== cfg.agent || prev.model !== cfg.model || prev.effort !== cfg.effort) return undefined;
    if (!prev.endedAt || Date.now() - prev.endedAt > SESSION_MAX_AGE_MS) return undefined;
    return prev.sessionId;
  }

  /** What the session to continue was charged so far. A session from before this was kept has it in its runs' last total. */
  private sessionUsage(id: string, sessionId: string): Usage {
    const { state } = this.ctx(id);
    if (state.session?.id === sessionId) {
      const { costUsd, tokensIn, tokensCached, tokensOut } = state.session;
      return { costUsd, tokensIn, tokensCached, tokensOut };
    }
    const last = this.store.listRuns(id).filter((r) => r.sessionId === sessionId).at(-1);
    return last ? { costUsd: last.costUsd, tokensIn: last.tokensIn, tokensCached: last.tokensCached ?? 0, tokensOut: last.tokensOut } : NO_USAGE;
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
    this.log(id, "status", `${phaseLabel(change, phase)} started`, `${cfg.agent}${cfg.model ? ` · ${cfg.model}` : ""} · effort ${cfg.effort}`, run.id);

    this.setStep(id, null);

    const given = profileFor(this.store, project, roleOf(phase), change.worktreePath);
    const systemPrompt = systemPromptFor(roleOf(phase), given);
    const sessionKey = sha(systemPrompt);
    if (given.global || given.project || given.skills.length)
      this.log(id, "status", given.global || given.project ? "Using your instructions" : "Skills offered", given.skills.length ? `Skills: ${given.skills.map((s) => s.name).join(", ")}` : "", run.id);
    for (const name of given.missing) this.log(id, "warning", `The skill "${name}" wasn't found`, "The step runs without it. Change the agent's skills on the Agents page.", run.id);
    const guide = await openspecGuide(phase, change);
    const resumeSessionId = this.specSession(id, phase, cfg, sessionKey);
    if (resumeSessionId) this.log(id, "status", "Continuing the previous spec session", "Keeps what the agent already read, instead of exploring the code again.", run.id);
    const parent = await this.parentContext(change, project);
    const related = phase === "explore" || phase === "propose" ? await relatedCapabilities(project, change.title, change.request) : undefined;
    const gates = phase === "review" ? latestGates(this.store.listRuns(id)) : undefined;
    const dir = join(change.worktreePath, changeDir(change));
    // A follow-up review reads only what changed since the reviewer asked for changes, and checks those requests.
    const followUp = phase === "review" && state.reviewIssues.length && state.reviewedCommit
      ? await followUpDiffBlock(change.worktreePath, change.baseCommit, state.reviewedCommit).catch(() => undefined)
      : undefined;
    const previousReview = followUp ? { issues: state.reviewIssues, round: state.autoReviewRounds } : undefined;
    const docs = phase === "tests" || phase === "implement" || (phase === "review" && !followUp) ? await changeDocsBlock(dir, changeDir(change)) : undefined;
    const diff = phase === "review" ? (followUp ?? (await diffBlock(change.worktreePath, change.baseCommit))) : undefined;
    const writes = documentsOf(phase, change);
    const existing = writes.length ? (await changeDocs(dir)).filter((f) => writes.some((w) => f.startsWith(w))) : [];
    const ctx = { project, change, state, decisions, baseCommit: change.baseCommit, guide, parent, related, gates, docs, diff, existing, previousReview };
    // What both attempts used together, so the run's figures add up to the change's.
    let spent = NO_USAGE;
    let sessionId = "";
    const charge = (u: Usage & { sessionId?: string }, before: Usage) => {
      spent = addUsage(spent, u);
      if (u.sessionId) {
        sessionId = u.sessionId;
        this.store.updateState(id, { session: { id: u.sessionId, ...addUsage(before, u) }, sessionKey });
      }
      this.store.addUsage(id, u);
    };
    const exec = async () => {
      let lastErr: unknown;
      // One retry for transient/parse failures; a second failure is real.
      for (let attempt = 1; attempt <= 2; attempt++) {
        // A failed resume (e.g. the session is gone) falls back to a fresh session on the retry.
        const resume = attempt === 1 ? resumeSessionId : undefined;
        const prompt = buildPrompt(phase, { ...ctx, continued: !!resume });
        const before = resume ? this.sessionUsage(id, resume) : NO_USAGE;
        try {
          const res = await adapter.run({
            phase,
            cwd: change.worktreePath,
            additionalDirectories: project.extraRepos,
            systemPrompt,
            resumeSessionId: resume,
            sessionUsage: resume ? before : undefined,
            prompt: attempt === 1 ? prompt : `${prompt}\n\nYour previous attempt failed: ${String((lastErr as Error)?.message ?? lastErr)}. Make sure to finish with valid JSON.`,
            outputSchema: outputJsonSchema(phase),
            config: cfg,
            readOnly,
            docs: wantsDocs(change.type, phase),
            signal,
            meta: { changeSlug: change.slug, iteration: change.iteration, changeDir: changeDir(change), changeType: change.type, depth: change.depth },
            onEvent: (e) => this.log(id, e.kind, e.title, e.body ?? "", run.id),
            onStep: (s) => this.setStep(id, { ...s, at: Date.now(), eventId: null }),
          });
          charge(res, before);
          return parseOutput(phase, res.output);
        } catch (err) {
          if (signal.aborted) throw err;
          const partial = (err as { partial?: Usage & { sessionId?: string } }).partial;
          if (partial) charge(partial, before);
          lastErr = err;
          this.log(id, "warning", `Attempt ${attempt} failed`, err instanceof Error ? err.message : String(err), run.id);
        }
      }
      throw lastErr instanceof Error ? lastErr : new AgentError(String(lastErr));
    };

    try {
      const output = (await this.agentQueues[cfg.agent].add(exec, { signal })) as Awaited<ReturnType<typeof exec>> & { tasks?: SpecTask[] };
      // The tasks shown in Specloop and the pull request come from the document, not from the agent's answer.
      if (writes.includes("tasks.md")) output.tasks = parseTasks(await readFile(join(dir, "tasks.md"), "utf8").catch(() => ""));
      const notes = (output as { handoff?: string }).handoff?.trim().slice(0, HANDOFF_MAX);
      if (notes) this.store.updateState(id, { handoff: { ...this.ctx(id).state.handoff, [phase]: notes } });
      for (const d of (output as { decisions?: Array<{ question: string; decision: string; rationale: string; confidence: number }> }).decisions ?? []) {
        this.store.addDecision({ changeId: id, phase, ...d, confidence: Math.max(0, Math.min(1, d.confidence)) });
      }
      this.store.finishRun(run.id, { status: "succeeded", output, sessionId, ...spent });
      this.log(id, "status", `${phaseLabel(change, phase)} finished`, summarize(phase, output), run.id);
      return Object.assign(output as PhaseOutput<P>, { runId: run.id });
    } catch (err) {
      const reason = this.active.get(id)?.reason;
      if (signal.aborted || reason) {
        this.store.finishRun(run.id, { status: "cancelled", sessionId, ...spent });
        throw new Interrupted(reason ?? "pause");
      }
      this.store.finishRun(run.id, { status: "failed", sessionId, ...spent, error: err instanceof Error ? err.message : String(err) });
      throw new Halt("needs_attention", `${phaseLabel(change, phase)} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Untracked, not ignored files in a worktree, repo-relative with forward slashes. */
async function untracked(cwd: string): Promise<string[]> {
  if (!cwd || !existsSync(cwd)) return [];
  return (await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).catch(() => "")).split("\0").filter(Boolean);
}

const SPEC_CHAIN: AgentPhase[] = ["explore", "propose", "design", "tasks"];
const SESSION_MAX_AGE_MS = 50 * 60_000;

const proposalReady = (change: Change) =>
  new Halt("awaiting_approval", `${change.depth === "quick" ? "Spec" : "Proposal"} ready: accept it, edit it, or ask for changes`, "proposal");

/** The documents (or folders of them) a step writes in the change's folder. */
function documentsOf(phase: AgentPhase, change: Pick<Change, "type" | "depth">): string[] {
  const deltas = presetOf(change.type).deltaSpecs;
  switch (phase) {
    case "propose":
      return change.depth === "quick" ? ["proposal.md", "specs/", "design.md", "tasks.md"] : ["proposal.md"];
    case "design":
      return deltas === "design" ? ["specs/", "design.md"] : ["design.md"];
    case "tasks":
      return deltas === "tasks" ? ["specs/", "tasks.md"] : ["tasks.md"];
    default:
      return [];
  }
}

/**
 * What OpenSpec tells each phase: authoring instructions (with the project's context and rules from
 * openspec/config.yaml) for spec phases, apply instructions for implementation, and the project context otherwise.
 */
async function openspecGuide(phase: AgentPhase, { type, depth, worktreePath: cwd, slug }: Change): Promise<string> {
  const all = async (...artifacts: ("proposal" | "specs" | "design" | "tasks")[]) =>
    (await Promise.all(artifacts.map((a) => artifactInstructions(cwd, a, slug)))).filter(Boolean).join("\n\n");
  // The step that writes the delta specs gets OpenSpec's specs instructions too.
  const specs = presetOf(type).deltaSpecs;
  switch (phase) {
    case "propose":
      if (depth !== "quick") return artifactInstructions(cwd, "proposal", slug);
      return all("proposal", ...(specs === "none" ? [] : ["specs" as const]), ...(presetOf(type).skip.includes("design") ? [] : ["design" as const]), "tasks");
    case "design":
      return specs === "design" ? all("specs", "design") : artifactInstructions(cwd, "design", slug);
    case "tasks":
      return specs === "tasks" ? all("specs", "tasks") : artifactInstructions(cwd, "tasks", slug);
    case "implement":
      return applyInstructions(cwd, slug);
    default:
      return projectContext(cwd, slug);
  }
}

/** Gate results of the change's latest verify run. */
function latestGates(runs: { phase: string; output: unknown }[]): GateResult[] {
  const verify = runs.filter((r) => r.phase === "verify").at(-1);
  return (verify?.output as { gates?: GateResult[] } | null)?.gates ?? [];
}

function summarize(phase: AgentPhase, o: unknown): string {
  const out = o as Record<string, unknown>;
  switch (phase) {
    case "tasks":
      return `${(out.tasks as unknown[]).length} tasks`;
    case "propose":
      return `${out.summary ?? ""}${out.tasks ? `\n${(out.tasks as unknown[]).length} tasks` : ""}`;
    case "tests":
      return `${(out.testFiles as unknown[]).length} test file(s) · ${out.testCommand}`;
    case "review":
      return `verdict: ${out.verdict}`;
    default:
      return String(out.summary ?? "");
  }
}

/** Whether a folder under openspec/changes/archive (`<date>-<slug>`) is the archived copy of a change. */
const archiveOf = (folder: string, slug: string) => folder.replace(/^\d{4}-\d{2}-\d{2}-/, "") === slug;

/** Names taken by change folders on the base branch or in the project's checkout. */
export async function takenNames(project: Pick<Project, "repoPath" | "baseBranch">): Promise<Set<string>> {
  const dir = join(project.repoPath, "openspec", "changes");
  const here = existsSync(dir) ? (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name) : [];
  const base = await git(project.repoPath, ["ls-tree", "-d", "--name-only", project.baseBranch, "--", "openspec/changes/"]).catch(() => "");
  return new Set([...here, ...base.split("\n").map((d) => d.split("/").pop()!)]);
}

/** A name for a new change that no open change of the project has; a taken one gets a number. Call right before inserting. */
export function freeSlug(store: Store, projectId: string, title: string, taken: Set<string>): string {
  const open = new Set(store.listChanges(projectId).filter((c) => c.delivery !== "shipped" && c.status !== "cancelled").map((c) => c.slug));
  const slug = slugify(title);
  for (let n = 1; ; n++) {
    const name = n === 1 ? slug : `${slug}-${n}`;
    if (!taken.has(name) && !open.has(name)) return name;
  }
}

/** The branch a change works on: the one it has, or the one it will get when it first runs. */
export const branchOf = (c: { branch?: string; slug: string; id: string }) => c.branch || `specloop/${c.slug}-${c.id.slice(0, 4)}`;

/**
 * A new change's row. Whether it explores follows its type and depth (only a Full Feature takes `explore` as asked).
 * A Quick change gets the pipeline with Quick's caps, unless `ownPipeline` says it was chosen for this change.
 */
export function newChangeRow(
  project: Project,
  title: string,
  request: string,
  pipeline: Change["pipeline"],
  explore = false,
  type: ChangeType = "feature",
  issue?: { number: number; url: string },
  asked: Depth = "full",
  ownPipeline = false,
) {
  const now = Date.now();
  const depth = depthFor(type, asked);
  const explores = exploreFor(type, explore, depth);
  const capped = depth === "quick" && !ownPipeline;
  return {
    id: Math.random().toString(36).slice(2, 12),
    projectId: project.id,
    slug: slugify(title),
    title,
    request,
    status: "queued" as const,
    phase: changePhases({ type, explore: explores, depth })[0],
    explore: explores,
    type,
    depth,
    specsOnBase: project.specsOnBase && presetOf(type).delivers,
    iteration: 0,
    issueNumber: issue?.number ?? null,
    issueUrl: issue?.url ?? "",
    pipeline: capped ? quickPipeline(pipeline) : pipeline,
    state: { ...emptyState(), fullPipeline: capped ? pipeline : null } as EngineState,
    createdAt: now,
    updatedAt: now,
  };
}

/** Checkbox tasks (`- [ ]` or `- [x]`) in a tasks.md. */
export const countTasks = (md: string) => md.split("\n").filter((l) => /^\s*[-*] \[[ xX]\]/.test(l)).length;

type ReviewIssue = { file: string; description: string };

/** The blocking issues of the change's last finished review. */
function lastReviewIssues(runs: { phase: string; status: string; output: unknown }[]): ReviewIssue[] {
  const last = runs.filter((r) => r.phase === "review" && r.status === "succeeded").at(-1);
  const issues = (last?.output as { issues?: { severity: string; file: string; description: string }[] } | null)?.issues ?? [];
  return issues.filter((i) => i.severity === "blocking").map((i) => ({ file: i.file, description: i.description }));
}
