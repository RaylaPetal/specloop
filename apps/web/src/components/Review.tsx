// Line comments on a change's diff, sent back to the implement agent as a review round.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { gateOf, type Change, type ReviewComment } from "@specloop/shared";
import { MessageSquare, Send } from "lucide-react";
import { api } from "../api";
import { ago, Button, cn, Textarea } from "./ui";

export function useComments(changeId: string) {
  const qc = useQueryClient();
  const key = ["comments", changeId];
  const { data = [] } = useQuery({ queryKey: key, queryFn: () => api.comments(changeId) });
  const refresh = () => void qc.invalidateQueries({ queryKey: key });
  const add = useMutation({ mutationFn: (c: { file: string; line: number; lineText: string; body: string }) => api.addComment(changeId, c), onSuccess: refresh });
  const edit = useMutation({ mutationFn: ({ id, body }: { id: string; body: string }) => api.editComment(changeId, id, body), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (id: string) => api.deleteComment(changeId, id), onSuccess: refresh });
  return { comments: data, pending: data.filter((c) => c.round === null), sent: data.filter((c) => c.round !== null), add, edit, remove };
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
  return (
    <div className="rounded-md border border-rule bg-card px-3 py-2">
      <div className="mb-1 flex items-center gap-2 text-xs text-ink-faint">
        <MessageSquare size={12} aria-hidden />
        <span>{ago(c.updatedAt)}</span>
        {c.outdated && <OutdatedTag lineText={c.lineText} />}
        <span className="ml-auto flex gap-3">
          <button className="hover:text-draft" onClick={() => setEditing(true)}>Edit</button>
          <button className="hover:text-fail" onClick={() => comments.remove.mutate(c.id)} disabled={comments.remove.isPending}>Delete</button>
        </span>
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
 * Pending count, comments whose line is gone, the overall note and Send review; then what was sent, by round.
 * `lost` are pending comments that aren't on any line of the diff shown now.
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
    },
  });
  const { pending, sent } = comments;
  if (!pending.length && !sent.length) return null;
  const blocked = reviewBlocked(change);
  const rounds = [...new Set(sent.map((c) => c.round!))].sort((a, b) => b - a);
  return (
    <div className="space-y-3">
      {pending.length > 0 && (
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
          {blocked && <p className="mt-2 text-xs text-ink-soft">{blocked}</p>}
          {send.error && <p role="alert" className="mt-2 text-xs text-fail">{send.error.message}</p>}
          {lost.length > 0 && (
            <div className="mt-3 border-t border-rule pt-2">
              <p className="mb-1 text-xs font-medium text-ink-soft">Outdated: their line isn't in this diff any more. They're still sent.</p>
              <ul className="space-y-1.5 text-sm">
                {lost.map((c) => (
                  <li key={c.id} className="flex items-start gap-2">
                    <button className="shrink-0 font-mono text-xs text-draft hover:underline" onClick={() => onJump(c.file)}>{c.file}:{c.line}</button>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-xs text-ink-faint">{c.lineText || "(empty line)"}</span>
                      <span className="whitespace-pre-wrap">{c.body}</span>
                    </span>
                    <button className="shrink-0 text-xs text-ink-faint hover:text-fail" onClick={() => comments.remove.mutate(c.id)}>Delete</button>
                  </li>
                ))}
              </ul>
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
                      <button className="font-mono text-xs text-draft hover:underline" onClick={() => onJump(c.file)}>{c.file}:{c.line}</button>
                      <span className={cn("block truncate font-mono text-xs text-ink-faint")}>{c.lineText || "(empty line)"}</span>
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
