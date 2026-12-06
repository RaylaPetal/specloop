// Line comments on a change's diff, sent back to the implement agent as a review round. Comments left on the change's
// pull request are imported too (unselected); the maintainer picks which ones go with the round.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { gateOf, sendable, type Change, type ReviewComment } from "@specloop/shared";
import { ExternalLink, Github, MessageSquare, RefreshCw, Send } from "lucide-react";
import { api } from "../api";
import { ago, Button, cn, Textarea } from "./ui";

export function useComments(changeId: string, prUrl = "") {
  const qc = useQueryClient();
  const key = ["comments", changeId];
  const statusKey = ["github-status", changeId];
  const { data = [] } = useQuery({ queryKey: key, queryFn: () => api.comments(changeId) });
  const { data: githubStatus } = useQuery({ queryKey: statusKey, queryFn: () => api.githubStatus(changeId), enabled: !!prUrl });
  const reload = () => void qc.invalidateQueries({ queryKey: key });
  const add = useMutation({ mutationFn: (c: { file: string; line: number; lineText: string; body: string }) => api.addComment(changeId, c), onSuccess: reload });
  const edit = useMutation({ mutationFn: ({ id, body }: { id: string; body: string }) => api.editComment(changeId, id, body), onSuccess: reload });
  const remove = useMutation({ mutationFn: (id: string) => api.deleteComment(changeId, id), onSuccess: reload });
  const onFlag = () => {
    reload();
    void qc.invalidateQueries({ queryKey: ["inbox"] });
  };
  const select = useMutation({ mutationFn: ({ id, selected }: { id: string; selected: boolean }) => api.selectComment(changeId, id, selected), onSuccess: onFlag });
  const dismiss = useMutation({ mutationFn: (id: string) => api.dismissComment(changeId, id), onSuccess: onFlag });
  /** "Check now": reads the pull request's comments right away. */
  const refresh = useMutation({
    mutationFn: () => api.refreshGithubComments(changeId),
    onSuccess: (r) => {
      qc.setQueryData(key, r.comments);
      qc.setQueryData(statusKey, { checkedAt: r.checkedAt, problem: r.problem });
      void qc.invalidateQueries({ queryKey: ["inbox"] });
    },
  });
  return {
    comments: data,
    prUrl,
    /** What Send review sends: Specloop's pending comments and the selected GitHub ones. */
    pending: data.filter(sendable),
    /** Every unsent comment still shown (selected or not), for placing in the diff. */
    open: data.filter((c) => c.round === null && !c.dismissed),
    /** Imported from the pull request, not sent or dismissed yet. */
    github: data.filter((c) => c.source === "github" && c.round === null && !c.dismissed),
    sent: data.filter((c) => c.round !== null),
    githubStatus,
    add,
    edit,
    remove,
    select,
    dismiss,
    refresh,
  };
}
export type Comments = ReturnType<typeof useComments>;

/** Where a comment sits in the diff shown now, or null when its line isn't there any more. */
export interface Anchor {
  line: number;
  outdated: boolean;
}

/**
 * The comment's line if it still reads the same; otherwise the nearest line within 20 that does (outdated: the code
 * moved); otherwise nothing.
 */
export function anchorOf(c: Pick<ReviewComment, "line" | "lineText">, lines: Map<number, string> | undefined): Anchor | null {
  if (!lines) return null;
  const same = (n: number) => lines.has(n) && lines.get(n)!.trim() === c.lineText.trim();
  if (same(c.line)) return { line: c.line, outdated: false };
  for (let d = 1; d <= 20; d++) {
    if (same(c.line - d)) return { line: c.line - d, outdated: true };
    if (same(c.line + d)) return { line: c.line + d, outdated: true };
  }
  return null;
}

/** Why Send review can't run now, or "" when it can. Mirrors the server's checks. */
export function reviewBlocked(change: Change): string {
  if (change.delivery === "shipped") return "This change has shipped. Start a follow-up instead.";
  if (change.status === "running" || change.status === "queued") return "Wait for the current run to finish.";
  if (!["done", "awaiting_approval", "needs_attention"].includes(change.status)) return "Send a review when the change is done, waiting for you, or needs attention.";
  const gate = gateOf(change);
  if (gate && gate !== "tasks") return "Finish the current checkpoint first.";
  if (!change.lockCommit) return "There's no code to review yet.";
  return "";
}

/** The comments on one line of the diff, plus the editor when the maintainer is writing one there. */
export function CommentThread({
  comments,
  items,
  draft,
  onCloseDraft,
}: {
  comments: Comments;
  items: (ReviewComment & { outdated: boolean })[];
  draft?: { file: string; line: number; lineText: string };
  onCloseDraft: () => void;
}) {
  return (
    <div className="space-y-2 border-y border-rule bg-sheet px-3 py-2.5 font-sans text-sm">
      {items.map((c) => (
        <CommentItem key={c.id} c={c} comments={comments} />
      ))}
      {draft && (
        <CommentEditor
          initial=""
          saveLabel="Add comment"
          busy={comments.add.isPending}
          error={comments.add.error?.message}
          onCancel={onCloseDraft}
          onSave={(body) => comments.add.mutate({ ...draft, body }, { onSuccess: onCloseDraft })}
        />
      )}
    </div>
  );
}

/** Where a GitHub comment is on GitHub: its review thread, or the PR for a review summary. */
function githubLink(c: ReviewComment, prUrl: string) {
  if (!prUrl) return "";
  const id = c.githubId.startsWith("comment:") ? c.githubId.slice("comment:".length) : "";
  return id ? `${prUrl}#discussion_r${id}` : prUrl;
}

/** GitHub marker, author and link of an imported comment. */
function GithubControlsHead({ c, comments }: { c: ReviewComment; comments: Comments }) {
  const link = githubLink(c, comments.prUrl);
  return (
    <>
      <span className="flex items-center gap-1 text-ink-soft" title="From the pull request on GitHub">
        <Github size={12} aria-label="GitHub" />
        <span className="font-medium">@{c.author || "ghost"}</span>
      </span>
      {link && (
        <a href={link} target="_blank" rel="noreferrer" className="hover:text-draft" title="Open on GitHub" aria-label="Open on GitHub">
          <ExternalLink size={11} />
        </a>
      )}
    </>
  );
}

/** "Include in review" and Dismiss, in place of Edit and Delete: GitHub's text isn't edited here. */
function GithubControlsTail({ c, comments }: { c: ReviewComment; comments: Comments }) {
  return (
    <span className="ml-auto flex items-center gap-3">
      <label className="flex items-center gap-1 text-ink-soft">
        <input
          type="checkbox"
          className="accent-draft"
          checked={c.selected}
          disabled={comments.select.isPending}
          onChange={(e) => comments.select.mutate({ id: c.id, selected: e.target.checked })}
        />
        Include in review
      </label>
      <button className="hover:text-fail" onClick={() => comments.dismiss.mutate(c.id)} disabled={comments.dismiss.isPending} title="Hide it; it won't be imported again">
        Dismiss
      </button>
    </span>
  );
}

function CommentItem({ c, comments }: { c: ReviewComment & { outdated: boolean }; comments: Comments }) {
  const [editing, setEditing] = useState(false);
  if (editing)
    return (
      <CommentEditor
        initial={c.body}
        saveLabel="Save"
        busy={comments.edit.isPending}
        error={comments.edit.error?.message}
        onCancel={() => setEditing(false)}
        onSave={(body) => comments.edit.mutate({ id: c.id, body }, { onSuccess: () => setEditing(false) })}
      />
    );
  const fromGithub = c.source === "github";
  return (
    <div className={cn("rounded-md border border-rule bg-card px-3 py-2", fromGithub && !c.selected && "opacity-60")}>
      <div className="mb-1 flex items-center gap-2 text-xs text-ink-faint">
        {fromGithub ? null : <MessageSquare size={12} aria-hidden />}
        {fromGithub && <GithubControlsHead c={c} comments={comments} />}
        <span>{ago(c.updatedAt)}</span>
        {c.outdated && <OutdatedTag lineText={c.lineText} />}
        {fromGithub ? (
          <GithubControlsTail c={c} comments={comments} />
        ) : (
          <span className="ml-auto flex gap-3">
            <button className="hover:text-draft" onClick={() => setEditing(true)}>Edit</button>
            <button className="hover:text-fail" onClick={() => comments.remove.mutate(c.id)} disabled={comments.remove.isPending}>Delete</button>
          </span>
        )}
      </div>
      <p className="whitespace-pre-wrap text-ink">{c.body}</p>
    </div>
  );
}

function OutdatedTag({ lineText }: { lineText: string }) {
  return (
    <span className="rounded bg-wait-soft px-1.5 py-px text-[11px] font-medium text-wait-ink" title={`Written on: ${lineText}`}>
      Outdated
    </span>
  );
}

function CommentEditor({ initial, saveLabel, busy, error, onSave, onCancel }: { initial: string; saveLabel: string; busy: boolean; error?: string; onSave: (body: string) => void; onCancel: () => void }) {
  const [body, setBody] = useState(initial);
  const save = () => body.trim() && onSave(body);
  return (
    <div className="space-y-2">
      <Textarea
        rows={3}
        autoFocus
        onFocus={(e) => e.currentTarget.setSelectionRange(body.length, body.length)}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder="What should change on this line?"
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
          if (e.key === "Escape") onCancel();
        }}
      />
      {error && <p role="alert" className="text-xs text-fail">{error}</p>}
      <div className="flex items-center gap-2">
        <Button variant="primary" onClick={save} disabled={busy || !body.trim()}>{saveLabel}</Button>
        <Button variant="quiet" onClick={onCancel}>Cancel</Button>
        <span className="ml-auto text-xs text-ink-faint">Ctrl+Enter to save</span>
      </div>
    </div>
  );
}

/**
 * Pending count, comments not on a line of the diff, the overall note and Send review; the comments read from the
 * pull request; then what was sent, by round. `lost` are unsent comments that aren't on any line of the diff shown
 * now: their line is gone (Outdated), or they are on a whole file or a removed line (File comment).
 */
export function ReviewBar({ change, comments, lost, onJump }: { change: Change; comments: Comments; lost: ReviewComment[]; onJump: (file: string) => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);
  const send = useMutation({
    mutationFn: () => api.sendReview(change.id, note),
    onSuccess: () => {
      setNote("");
      setNoteOpen(false);
      void qc.invalidateQueries({ queryKey: ["comments", change.id] });
      void qc.invalidateQueries({ queryKey: ["change", change.id] });
      void qc.invalidateQueries({ queryKey: ["inbox"] });
    },
  });
  const { pending, github, sent } = comments;
  const prOpen = !!change.prUrl && change.prState === "open" && change.delivery !== "shipped";
  if (!pending.length && !github.length && !sent.length && !prOpen) return null;
  const blocked = reviewBlocked(change) || (pending.length ? "" : "Add a comment to the diff or select a GitHub comment first.");
  const rounds = [...new Set(sent.map((c) => c.round!))].sort((a, b) => b - a);
  const notes = github.filter((c) => !c.file);
  const notIncluded = github.filter((c) => !c.selected).length;
  const status = comments.githubStatus;
  const problem = comments.refresh.error?.message || status?.problem || "";
  return (
    <div className="space-y-3">
      {(pending.length > 0 || github.length > 0 || lost.length > 0 || prOpen) && (
        <div className="sticky bottom-0 z-10 rounded-lg border border-draft/40 bg-card px-4 py-3 shadow-sm">
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm">
              <span className="font-medium">{pending.length} comment{pending.length === 1 ? "" : "s"}</span>{" "}
              <span className="text-ink-soft">waiting to be sent</span>
            </p>
            {!noteOpen && (
              <button className="text-sm text-draft hover:underline" onClick={() => setNoteOpen(true)}>
                Add an overall note
              </button>
            )}
            <Button variant="primary" className="ml-auto" onClick={() => send.mutate()} disabled={!!blocked || send.isPending} title={blocked || "Runs implement with these comments, then verify and review"}>
              <Send size={14} /> Send review
            </Button>
          </div>
          {noteOpen && (
            <Textarea className="mt-2" rows={2} autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder="Anything that isn't about one line. The agent reads it before the line comments." />
          )}
          {blocked && pending.length > 0 && <p className="mt-2 text-xs text-ink-soft">{blocked}</p>}
          {send.error && <p role="alert" className="mt-2 text-xs text-fail">{send.error.message}</p>}
          {lost.length > 0 && (
            <div className="mt-3 border-t border-rule pt-2">
              <p className="mb-1 text-xs font-medium text-ink-soft">Not on a line of this diff. Included ones are still sent.</p>
              <ul className="space-y-1.5 text-sm">
                {lost.map((c) => (
                  <li key={c.id} className={cn("flex items-start gap-2", c.source === "github" && !c.selected && "opacity-60")}>
                    <button className="shrink-0 font-mono text-xs text-draft hover:underline" onClick={() => onJump(c.file)}>
                      {c.line > 0 ? `${c.file}:${c.line}` : c.file}
                    </button>
                    <span className="min-w-0 flex-1">
                      <span className="mb-0.5 flex flex-wrap items-center gap-2 text-xs text-ink-faint">
                        {c.line > 0 ? <OutdatedTag lineText={c.lineText} /> : <FileCommentTag />}
                        {c.source === "github" && <GithubControlsHead c={c} comments={comments} />}
                        {c.line > 0 && <span className="truncate font-mono">{c.lineText || "(empty line)"}</span>}
                      </span>
                      <span className="whitespace-pre-wrap">{c.body}</span>
                    </span>
                    {c.source === "github" ? (
                      <span className="shrink-0 text-xs text-ink-faint">
                        <GithubControlsTail c={c} comments={comments} />
                      </span>
                    ) : (
                      <button className="shrink-0 text-xs text-ink-faint hover:text-fail" onClick={() => comments.remove.mutate(c.id)}>Delete</button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {(prOpen || github.length > 0) && (
            <div className="mt-3 border-t border-rule pt-2">
              <div className="mb-1 flex flex-wrap items-center gap-3 text-xs">
                <p className="flex items-center gap-1 font-medium text-ink-soft">
                  <Github size={12} aria-hidden /> From the pull request
                </p>
                {notIncluded > 0 && (
                  <span className="text-ink-faint">
                    {notIncluded} GitHub comment{notIncluded === 1 ? "" : "s"} not included
                  </span>
                )}
                <span className="ml-auto text-ink-faint">{status?.checkedAt ? `Checked ${ago(status.checkedAt)}` : "Not checked yet"}</span>
                {prOpen && (
                  <button className="flex items-center gap-1 text-draft hover:underline disabled:opacity-50" onClick={() => comments.refresh.mutate()} disabled={comments.refresh.isPending}>
                    <RefreshCw size={11} className={cn(comments.refresh.isPending && "animate-spin")} aria-hidden /> Check now
                  </button>
                )}
              </div>
              {problem && <p role="alert" className="mb-1 text-xs text-fail">{problem}</p>}
              {notes.length > 0 && (
                <ul className="space-y-1.5 text-sm">
                  {notes.map((c) => (
                    <li key={c.id} className={cn("rounded-md border border-rule px-3 py-2", !c.selected && "opacity-60")}>
                      <div className="mb-1 flex items-center gap-2 text-xs text-ink-faint">
                        <span>Overall note</span>
                        <GithubControlsHead c={c} comments={comments} />
                        <span>{ago(c.createdAt)}</span>
                        <GithubControlsTail c={c} comments={comments} />
                      </div>
                      <p className="whitespace-pre-wrap">{c.body}</p>
                    </li>
                  ))}
                </ul>
              )}
              {(comments.select.error || comments.dismiss.error) && (
                <p role="alert" className="mt-1 text-xs text-fail">{(comments.select.error ?? comments.dismiss.error)!.message}</p>
              )}
            </div>
          )}
        </div>
      )}
      {rounds.length > 0 && (
        <details className="rounded-lg border border-rule bg-card px-4 py-2 text-sm">
          <summary className="cursor-pointer text-ink-soft">Sent reviews ({sent.length} comment{sent.length === 1 ? "" : "s"} in {rounds.length} round{rounds.length === 1 ? "" : "s"})</summary>
          {rounds.map((r) => (
            <div key={r} className="mt-3">
              <p className="mb-1 text-xs font-medium uppercase tracking-wide text-ink-faint">Round {r}</p>
              <ul className="space-y-2">
                {sent
                  .filter((c) => c.round === r)
                  .map((c) => (
                    <li key={c.id}>
                      {c.file ? (
                        <button className="font-mono text-xs text-draft hover:underline" onClick={() => onJump(c.file)}>
                          {c.line > 0 ? `${c.file}:${c.line}` : c.file}
                        </button>
                      ) : (
                        <span className="text-xs text-ink-faint">Overall note</span>
                      )}
                      {c.source === "github" && <span className="ml-2 text-xs text-ink-faint">from @{c.author || "ghost"} on GitHub</span>}
                      {c.line > 0 && <span className={cn("block truncate font-mono text-xs text-ink-faint")}>{c.lineText || "(empty line)"}</span>}
                      <p className="whitespace-pre-wrap">{c.body}</p>
                    </li>
                  ))}
              </ul>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

function FileCommentTag() {
  return <span className="rounded bg-rule px-1.5 py-px text-[11px] font-medium text-ink-soft">File comment</span>;
}
