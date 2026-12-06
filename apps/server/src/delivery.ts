// Watches finished changes until their work is in the base branch, then ships them (see Engine.ship):
//   PR open   → `gh pr view` says MERGED (CLOSED is recorded, not shipped)
//   applied   → the base branch has a new commit and the change's files there match the change's branch
// Everything reads the main repository, so it keeps working after a worktree is removed. Nothing here fails a change.
import { existsSync } from "node:fs";
import type { Change, Project } from "@specloop/shared";
import type { Engine } from "./engine.js";
import { SPEC_DIFF_EXCLUDES } from "./openspec.js";
import { exec, git, gitRun } from "./shell.js";
import type { Store } from "./store.js";

const EVERY_MS = 2 * 60_000;
const PR_EVERY_MS = 10 * 60_000;
const ON_DEMAND_MS = 60_000;

export class DeliveryWatcher {
  private timer: NodeJS.Timeout | null = null;
  private prCheckedAt = new Map<string, number>();
  private checkedAt = new Map<string, number>();
  private inFlight = new Set<string>();
  /** Last thing logged per change, so a repeating condition is logged once. */
  private told = new Map<string, string>();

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
    for (const c of this.store.listChanges()) if (this.watching(c)) await this.check(c.id);
  }

  /** A change page was opened: check it now, at most once a minute. */
  checkSoon(id: string) {
    const last = this.checkedAt.get(id) ?? 0;
    if (Date.now() - last < ON_DEMAND_MS) return;
    void this.check(id);
  }

  private watching(c: Change) {
    return c.status === "done" && !c.shippedAt && (!!c.appliedCommit || (!!c.prUrl && c.prState !== "closed"));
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

  private tell(id: string, key: string, kind: "status" | "warning", title: string, body: string) {
    if (this.told.get(id) === key) return;
    this.told.set(id, key);
    this.store.addEvent(id, null, kind, title, body);
  }
}
