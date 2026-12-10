// Watches finished changes until their work is in the base branch, then ships them (see Engine.ship):
//   PR open   → `gh pr view` says MERGED (CLOSED is recorded, not shipped)
//   applied   → the base branch has a new commit and the change's files there match the change's branch
// Everything reads the main repository, so it keeps working after a worktree is removed. Nothing here fails a change.
// On the same schedule it reads the review comments of open pull requests (see checkComments).
import { existsSync } from "node:fs";
import { deliveryRefusal, type Change, type Project } from "@specloop/shared";
import type { Engine } from "./engine.js";
import { fetchPrFeedback } from "./github.js";
import { SPEC_DIFF_EXCLUDES } from "./openspec.js";
import { exec, git, gitRun } from "./shell.js";
import type { Store } from "./store.js";

const EVERY_MS = 2 * 60_000;
const PR_EVERY_MS = 10 * 60_000;
const ON_DEMAND_MS = 60_000;
const TIDY_FOR_MS = 30 * 24 * 3_600_000;

export class DeliveryWatcher {
  private timer: NodeJS.Timeout | null = null;
  private prCheckedAt = new Map<string, number>();
  private checkedAt = new Map<string, number>();
  private inFlight = new Set<string>();
  /** Last thing logged per change (and per comment check), so a repeating condition is logged once. */
  private told = new Map<string, string>();
  private commentsCheckedAt = new Map<string, number>();
  private commentsInFlight = new Set<string>();
  /** Why the last comment check of a change failed; "" or absent when it worked. */
  private commentsProblem = new Map<string, string>();

  constructor(
    private store: Store,
    private engine: Engine,
  ) {}

  start() {
    this.timer ??= setInterval(() => void this.checkAll(), EVERY_MS);
    this.timer.unref();
    void this.checkAll();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async checkAll() {
    for (const c of this.store.listChanges()) {
      if (this.watching(c)) await this.check(c.id);
      // Read again: the merge check may have shipped it or seen the PR closed.
      const now = this.store.getChange(c.id);
      if (now && this.watchingComments(now)) await this.checkComments(c.id);
      // A merged pull request reaches the local base branch when the maintainer pulls, up to weeks later.
      if (now?.specsOnBase && now.shippedAt && Date.now() - now.shippedAt < TIDY_FOR_MS) await this.engine.tidyBase(c.id);
    }
  }

  /** A change page was opened: check it now, at most once a minute (its PR comments too). */
  checkSoon(id: string) {
    if (Date.now() - (this.checkedAt.get(id) ?? 0) >= ON_DEMAND_MS) void this.check(id);
    if (Date.now() - (this.commentsCheckedAt.get(id) ?? 0) >= ON_DEMAND_MS) void this.checkComments(id, true);
  }

  private watching(c: Change) {
    return c.status === "done" && !c.shippedAt && (!!c.appliedCommit || (!!c.prUrl && c.prState !== "closed"));
  }

  /** PR comments are read while the PR is open and the change hasn't shipped, whatever its status. */
  watchingComments(c: Change) {
    return !!c.prUrl && c.prState === "open" && !c.shippedAt && !deliveryRefusal(c);
  }

  commentsStatus(id: string): { checkedAt: number | null; problem: string } {
    return { checkedAt: this.commentsCheckedAt.get(id) ?? null, problem: this.commentsProblem.get(id) ?? "" };
  }

  /**
   * Imports the review comments of the change's open PR (see Store.syncGithubComments); `force` skips the per-PR rate
   * limit. A failure (no gh, logged out, offline) is logged once and kept for the page; the change is left as it is.
   * Returns how many comments were added.
   */
  async checkComments(id: string, force = false): Promise<number> {
    const change = this.store.getChange(id);
    const project = change && this.store.getProject(change.projectId);
    if (!change || !project || !this.watchingComments(change) || this.commentsInFlight.has(id)) return 0;
    if (!force && Date.now() - (this.commentsCheckedAt.get(id) ?? 0) < PR_EVERY_MS) return 0;
    if (!existsSync(project.repoPath)) return 0;
    this.commentsInFlight.add(id);
    this.commentsCheckedAt.set(id, Date.now());
    try {
      const { comments } = await fetchPrFeedback(project.repoPath, change.prUrl);
      const added = this.store.syncGithubComments(id, comments);
      this.commentsProblem.delete(id);
      this.told.delete(`${id}:comments`);
      if (added) this.store.addEvent(id, null, "status", `${added} new comment${added === 1 ? "" : "s"} from the pull request`, change.prUrl);
      return added;
    } catch (e) {
      const msg = (e as Error).message;
      this.commentsProblem.set(id, msg);
      this.tell(id, msg, "warning", "Couldn't read the pull request's comments", msg, `${id}:comments`);
      return 0;
    } finally {
      this.commentsInFlight.delete(id);
    }
  }

  /** Checks one change now; `force` skips the per-PR rate limit. Returns what it found. */
  async check(id: string, force = false): Promise<"shipped" | "closed" | "waiting" | "skipped"> {
    const change = this.store.getChange(id);
    const row = this.store.getChangeRow(id);
    const project = change && this.store.getProject(change.projectId);
    if (!change || !project || !row || !this.watching(change) || row.state.autoShipOff || this.inFlight.has(id)) return "skipped";
    if (!existsSync(project.repoPath)) return "skipped";
    this.inFlight.add(id);
    this.checkedAt.set(id, Date.now());
    try {
      if (change.appliedCommit && (await this.appliedLanded(change, project))) {
        await this.engine.ship(id, "committed");
        return "shipped";
      }
      if (change.prUrl && change.prState !== "closed") {
        if (!force && Date.now() - (this.prCheckedAt.get(id) ?? 0) < PR_EVERY_MS) return "waiting";
        this.prCheckedAt.set(id, Date.now());
        const state = await this.prState(change.prUrl, project.repoPath);
        if (state === "MERGED") {
          this.store.updateChange(id, { prState: "merged" });
          await this.engine.ship(id, "merged");
          return "shipped";
        }
        if (state === "CLOSED") {
          this.store.updateChange(id, { prState: "closed" });
          this.tell(id, "closed", "warning", "The pull request was closed without merging", change.prUrl);
          return "closed";
        }
      }
      return "waiting";
    } catch (e) {
      this.tell(id, `error:${(e as Error).message}`, "warning", "Couldn't check whether this change shipped", (e as Error).message);
      return "waiting";
    } finally {
      this.inFlight.delete(id);
    }
  }

  /**
   * The applied edits are committed: the base branch moved since they were applied, and every file the change
   * touched is the same on the base branch as on the change's branch at the time it was applied.
   */
  private async appliedLanded(change: Change, project: Project) {
    const repo = project.repoPath;
    const head = await git(repo, ["rev-parse", project.baseBranch]);
    if (!change.appliedBase || head === change.appliedBase) return false;
    const from = this.store.getChangeRow(change.id)?.state.syncBase || change.baseCommit;
    const files = (await git(repo, ["diff", "--name-only", from, change.appliedCommit, "--", ".", ...SPEC_DIFF_EXCLUDES]))
      .split("\n")
      .filter(Boolean);
    if (!files.length) return true;
    return (await gitRun(repo, ["diff", "--quiet", head, change.appliedCommit, "--", ...files])).code === 0;
  }

  /** `gh pr view` state (OPEN, CLOSED, MERGED), or "" when gh can't tell (missing, logged out, offline). */
  private async prState(url: string, cwd: string): Promise<string> {
    const out = await exec("gh", ["pr", "view", url, "--json", "state", "--jq", ".state"], { cwd, timeoutMs: 30_000 }).catch(() => "");
    return out.trim().toUpperCase();
  }

  private tell(id: string, key: string, kind: "status" | "warning", title: string, body: string, slot = id) {
    if (this.told.get(slot) === key) return;
    this.told.set(slot, key);
    this.store.addEvent(id, null, kind, title, body);
  }
}
