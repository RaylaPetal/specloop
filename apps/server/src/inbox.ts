import { CHECKPOINT_LABEL, type Change, type Inbox, type InboxItem, type InboxItemBase, type Project } from "@specloop/shared";
import type { Store } from "./store.js";

/** Where inbox items come from. Each source lists its items across all projects; `buildInbox` filters and sorts. */
export type InboxSource = (store: Store, ctx: InboxContext) => InboxItem[];

interface InboxContext {
  changes: Map<string, Change>;
  projects: Map<string, Project>;
}

const WAITING: Change["status"][] = ["awaiting_approval", "needs_attention"];

/** The fields every item shares, or null when the change or its project is gone. */
function base(ctx: InboxContext, changeId: string, id: string, title: string, detail: string, since: number): InboxItemBase | null {
  const change = ctx.changes.get(changeId);
  const project = change && ctx.projects.get(change.projectId);
  if (!change || !project) return null;
  return { id, changeId, changeTitle: change.title, projectId: project.id, projectName: project.name, title, detail, since };
}

const firstLine = (s: string) => s.trim().split("\n")[0].trim();

/** One item per open checkpoint of a change that is actually waiting. */
const checkpointItems: InboxSource = (store, ctx) =>
  store.openCheckpoints().flatMap((checkpoint) => {
    const change = ctx.changes.get(checkpoint.changeId);
    if (!change || !WAITING.includes(change.status)) return [];
    const detail =
      checkpoint.kind === "needs_you" ? change.error : checkpoint.kind === "sync" ? change.syncConflicts.join(", ") : firstLine(change.request);
    const b = base(ctx, change.id, `checkpoint:${checkpoint.id}`, CHECKPOINT_LABEL[checkpoint.kind], detail, checkpoint.openedAt);
    return b ? [{ ...b, kind: "checkpoint" as const, checkpoint }] : [];
  });

/** One item per low-confidence decision nobody has reviewed. */
const decisionItems: InboxSource = (store, ctx) =>
  store.decisionsToReview().flatMap((decision) => {
    const detail = `${decision.decision} (confidence ${Math.round(decision.confidence * 100)}%)`;
    const b = base(ctx, decision.changeId, `decision:${decision.id}`, decision.question, detail, decision.createdAt);
    return b ? [{ ...b, kind: "decision" as const, decision }] : [];
  });

/** One item per change with new comments from its pull request that nobody selected, dismissed or sent yet. */
const prCommentItems: InboxSource = (store, ctx) =>
  store.newPrComments().flatMap(({ changeId, count, since }) => {
    const title = `${count} new PR comment${count === 1 ? "" : "s"}`;
    const b = base(ctx, changeId, `pr_comment:${changeId}`, title, "Include them in the next review or dismiss them on Code changes.", since);
    return b ? [{ ...b, kind: "pr_comment" as const, count }] : [];
  });

export const INBOX_SOURCES: InboxSource[] = [checkpointItems, decisionItems, prCommentItems];

/**
 * Everything waiting on the maintainer, oldest first. Items of cancelled, shipped or deleted changes, or of removed
 * projects, are dropped. `count` covers every project; `projectId` only filters the items.
 */
export function buildInbox(store: Store, projectId?: string): Inbox {
  const ctx: InboxContext = {
    changes: new Map(store.listChanges().map((c) => [c.id, c])),
    projects: new Map(store.listProjects().map((p) => [p.id, p])),
  };
  const all = INBOX_SOURCES.flatMap((source) => source(store, ctx)).filter((item) => {
    const change = ctx.changes.get(item.changeId);
    return change && change.status !== "cancelled" && change.delivery !== "shipped" && ctx.projects.has(change.projectId);
  });
  const items = all
    .filter((item) => !projectId || item.projectId === projectId)
    .sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { items, count: all.length };
}
