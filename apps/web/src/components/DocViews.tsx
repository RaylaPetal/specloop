import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { marked } from "marked";
import { html as diffHtml } from "diff2html";
import "diff2html/bundles/css/diff2html.min.css";
import { LOW_CONFIDENCE, needsReview, PHASE_LABEL, type Change, type Decision, type Phase, type PhaseRun, type ReviewComment } from "@specloop/shared";
import { ExternalLink, MessageSquare } from "lucide-react";
import { api } from "../api";
import { useOpenInEditor } from "./OpenButton";
import { anchorOf, CommentThread, ReviewBar, useComments } from "./Review";
import { useHotkeys } from "./Keys";
import { Button, cn, Empty, Textarea } from "./ui";

/** Tab label for an OpenSpec change file: proposal.md → Proposal, specs/user-auth/spec.md → Spec: user-auth. */
const docLabel = (f: string) => {
  const spec = f.match(/^specs\/(.+)\/spec\.md$/);
  if (spec) return `Spec: ${spec[1]}`;
  return f.replace(/\.md$/, "").replace(/^./, (c) => c.toUpperCase());
};

/** `initial` is the document to open first, e.g. `tasks.md`. */
export function SpecDocs({ changeId, initial }: { changeId: string; initial?: string }) {
  const { data } = useQuery({ queryKey: ["docs", changeId], queryFn: () => api.docs(changeId) });
  return <DocTabs docs={data ?? {}} initial={initial} empty="The OpenSpec proposal, specs, design and tasks appear here as each phase finishes." />;
}

/** A change's documents as tabs. */
export function DocTabs({ docs: data, empty, initial }: { docs: Record<string, string>; empty: string; initial?: string }) {
  // The server already orders them the way OpenSpec builds them: proposal, specs, design, tasks.
  const files = Object.keys(data);
  const [tab, setTab] = useState<string | null>(initial ?? null);
  const active = tab && files.includes(tab) ? tab : files[0];
  const rendered = useMemo(() => (active ? (marked.parse(data[active], { async: false }) as string) : ""), [active, data]);

  if (!files.length) return <Empty title="No spec documents yet">{empty}</Empty>;
  return (
    <div>
      <div className="mb-5 flex flex-wrap items-center gap-1 border-b border-rule">
        {files.map((f) => (
          <button key={f} onClick={() => setTab(f)} className={cn("-mb-px border-b-2 px-3 py-2 text-sm", f === active ? "border-draft font-medium text-ink" : "border-transparent text-ink-soft hover:text-ink")}>
            {docLabel(f)}
          </button>
        ))}
      </div>
      {/* Content comes from files in a local repository the user owns. */}
      <article className="doc" dangerouslySetInnerHTML={{ __html: rendered }} />
    </div>
  );
}

interface FileDiff {
  path: string;
  text: string;
  added: number;
  removed: number;
}

/** A path from a diff header: git quotes names with special characters C-style ("a/\\303\\251.txt") and adds a tab after names with spaces. */
function diffPath(raw: string): string {
  const p = raw.replace(/[\t\r]+$/, "");
  if (!p.startsWith('"')) return p;
  const bytes: number[] = [];
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 1; i < p.length - 1; i++) {
    const c = p[i];
    if (c !== "\\") {
      bytes.push(...new TextEncoder().encode(c));
      continue;
    }
    const n = p[++i];
    if (/[0-7]/.test(n)) {
      bytes.push(parseInt(p.slice(i, i + 3), 8));
      i += 2;
    } else bytes.push(esc[n] ?? n.charCodeAt(0));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Splits a unified diff into one entry per file, with line counts. */
function splitDiff(diff: string): FileDiff[] {
  return diff
    .replace(/^\uFEFF/, "")
    .split(/^(?=diff --git )/m)
    .filter((t) => t.startsWith("diff --git "))
    .map((text) => {
      // The new name (+++), else the old one (a deleted file's +++ is /dev/null), else the header line.
      const header = (re: RegExp) => {
        const m = text.match(re)?.[1];
        return m ? diffPath(m).replace(/^[ab]\//, "") : "";
      };
      const path =
        header(/^\+\+\+ ((?:"b\/|b\/).+)$/m) ||
        header(/^--- ((?:"a\/|a\/).+)$/m) ||
        header(/^rename to (.+)$/m) ||
        (text.match(/^diff --git a\/(.+?) b\//)?.[1] ?? "?");
      let added = 0;
      let removed = 0;
      let inHunk = false;
      // Count only inside hunks: a removed line reading "-- x" starts with "---" but is still a removed line.
      for (const l of text.split("\n")) {
        if (l.startsWith("@@")) inHunk = true;
        else if (!inHunk) continue;
        else if (l.startsWith("+")) added++;
        else if (l.startsWith("-")) removed++;
      }
      return { path, text, added, removed };
    });
}

/** Files the user ticked as reviewed, per change, kept in the browser. */
function useReviewed(changeId: string) {
  const key = `specloop.reviewed.${changeId}`;
  const [set, setSet] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]));
  const toggle = (f: string) =>
    setSet((old) => {
      const next = new Set(old);
      if (next.has(f)) next.delete(f);
      else next.add(f);
      localStorage.setItem(key, JSON.stringify([...next]));
      return next;
    });
  return { reviewed: set, toggle };
}

/** New-side line number → text, per file, read from the rendered diff; and the row of each line. */
interface DiffIndex {
  lines: Map<string, Map<number, string>>;
  rows: Map<string, HTMLTableRowElement>;
}
const rowKey = (file: string, line: number) => `${file}\u0000${line}`;

/**
 * Reads diff2html's unified output: tags each added or context row with its file and new line number (removed rows
 * have none, so they can't be commented on).
 */
function indexDiff(root: HTMLElement, files: string[]): DiffIndex {
  const lines = new Map<string, Map<number, string>>();
  const rows = new Map<string, HTMLTableRowElement>();
  root.querySelectorAll<HTMLElement>(".d2h-file-wrapper").forEach((wrapper, i) => {
    const file = files[i] ?? wrapper.querySelector(".d2h-file-name")?.textContent?.trim() ?? "";
    const map = new Map<number, string>();
    lines.set(file, map);
    wrapper.querySelectorAll<HTMLTableRowElement>("tbody.d2h-diff-tbody > tr").forEach((tr) => {
      const n = Number(tr.querySelector(".line-num2")?.textContent?.trim() || NaN);
      if (!Number.isInteger(n) || tr.querySelector(".d2h-del")) return;
      const text = tr.querySelector(".d2h-code-line-ctn")?.textContent ?? "";
      map.set(n, text);
      rows.set(rowKey(file, n), tr);
      tr.classList.add("sl-commentable");
      tr.dataset.file = file;
      tr.dataset.line = String(n);
    });
  });
  return { lines, rows };
}

export function DiffView({ changeId, runs, change }: { changeId: string; runs: PhaseRun[]; change?: Change }) {
  const impl = runs.filter((r) => r.phase === "implement" && r.commit);
  const [run, setRun] = useState<string>("");
  const [split, setSplit] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const openFile = useOpenInEditor();
  const { reviewed, toggle } = useReviewed(changeId);
  const { data, isLoading } = useQuery({ queryKey: ["diff", changeId, run, impl.length], queryFn: () => api.diff(changeId, { run: run || undefined }) });
  const files = useMemo(() => splitDiff(data ?? ""), [data]);
  const current = files.find((f) => f.path === selected) ?? null;
  const shown = current ? current.text : (data ?? "");
  const html = useMemo(
    () => (shown ? diffHtml(shown, { drawFileList: false, matching: "lines", outputFormat: split ? "side-by-side" : "line-by-line" }) : ""),
    [shown, split],
  );
  const done = files.filter((f) => reviewed.has(f.path)).length;

  // ---- line comments: only on the whole change in the unified view, where line numbers are the current code's.
  const comments = useComments(changeId, change?.prUrl ?? "");
  const canComment = !!change && !run && !split && change.delivery !== "shipped";
  const diffRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState<DiffIndex | null>(null);
  const [draft, setDraft] = useState<{ file: string; line: number; lineText: string } | null>(null);
  const shownFiles = useMemo(() => (current ? [current.path] : files.map((f) => f.path)), [current, files]);
  useLayoutEffect(() => {
    setDraft(null);
    setIndex(diffRef.current && canComment ? indexDiff(diffRef.current, shownFiles) : null);
  }, [html, canComment, shownFiles]);

  // Unsent comments (GitHub ones too, selected or not) placed on their line (or the nearest one that reads the same),
  // and those whose line is gone. Comments on a whole file or a removed line (line 0) are listed under the review bar;
  // review summaries (no file) are shown there too, never in the diff.
  const { threads, lost } = useMemo(() => {
    const threads = new Map<string, { file: string; line: number; items: (ReviewComment & { outdated: boolean })[] }>();
    const lost: ReviewComment[] = [];
    for (const c of comments.open) {
      if (!c.file) continue;
      if (c.line === 0) {
        lost.push(c);
        continue;
      }
      const at = anchorOf(c, index?.lines.get(c.file));
      if (!at) {
        // Comments on files not shown right now aren't lost, just elsewhere.
        if (!index || index.lines.has(c.file) || !files.some((f) => f.path === c.file)) lost.push(c);
        continue;
      }
      const k = rowKey(c.file, at.line);
      if (!threads.has(k)) threads.set(k, { file: c.file, line: at.line, items: [] });
      threads.get(k)!.items.push({ ...c, outdated: at.outdated });
    }
    if (draft) {
      const k = rowKey(draft.file, draft.line);
      if (!threads.has(k)) threads.set(k, { file: draft.file, line: draft.line, items: [] });
    }
    return { threads, lost };
  }, [comments.open, index, draft, files]);
  const perFile = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of comments.open) if (c.file) m.set(c.file, (m.get(c.file) ?? 0) + 1);
    return m;
  }, [comments.open]);

  // One table row under each commented line, for its thread to render into.
  const slots = useRef(new Map<string, HTMLElement>());
  // Bumped when slots are added or removed, so the portals below render into the new set.
  const [, setSlotVersion] = useState(0);
  useLayoutEffect(() => {
    let changed = false;
    for (const [k, el] of slots.current) {
      if (!threads.has(k) || !el.isConnected) {
        el.closest("tr")?.remove();
        slots.current.delete(k);
        changed = true;
      }
    }
    for (const k of threads.keys()) {
      const row = index?.rows.get(k);
      if (!row || slots.current.has(k)) continue;
      const tr = document.createElement("tr");
      tr.className = "sl-thread";
      const td = document.createElement("td");
      td.colSpan = 2;
      tr.append(td);
      row.after(tr);
      slots.current.set(k, td);
      changed = true;
    }
    if (changed) setSlotVersion((v) => v + 1);
  }, [threads, index]);

  // J / K: next and previous file; R: mark the current file reviewed (or not).
  useHotkeys({
    j: () => {
      const i = current ? files.indexOf(current) : -1;
      if (files[i + 1]) setSelected(files[i + 1].path);
    },
    k: () => {
      const i = current ? files.indexOf(current) : files.length;
      if (i > 0) setSelected(files[i - 1].path);
    },
    r: () => current && toggle(current.path),
  });

  const onDiffClick = (e: React.MouseEvent) => {
    if (!canComment) return;
    const cell = (e.target as HTMLElement).closest("td.d2h-code-linenumber");
    const tr = cell?.closest<HTMLTableRowElement>("tr.sl-commentable");
    if (!tr) return;
    const line = Number(tr.dataset.line);
    setDraft({ file: tr.dataset.file!, line, lineText: index?.lines.get(tr.dataset.file!)?.get(line) ?? "" });
  };

  if (isLoading) return null;
  if (!data) return <Empty title="No code changes yet">Spec documents are excluded here; see the Spec tab.</Empty>;
  return (
    <div className="grid gap-5 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <aside className="min-w-0 lg:sticky lg:top-14 lg:max-h-[calc(100vh-8rem)] lg:self-start lg:overflow-y-auto">
        <div className="mb-2 flex rounded-md border border-rule-strong bg-sheet p-0.5 text-sm">
          <button onClick={() => setRun("")} className={cn("flex-1 rounded px-2 py-1", !run ? "bg-ink text-sheet" : "text-ink-soft")}>Whole change</button>
          {impl.map((r) => (
            <button key={r.id} onClick={() => setRun(r.id)} className={cn("rounded px-2 py-1", run === r.id ? "bg-ink text-sheet" : "text-ink-soft")} title={`What implement round ${r.iteration} changed`}>
              R{r.iteration}
            </button>
          ))}
        </div>
        <div className="mb-1 flex items-center justify-between px-1 text-xs text-ink-faint">
          <span>{files.length} file{files.length === 1 ? "" : "s"}</span>
          <span className={cn(done === files.length && "text-pass")}>{done}/{files.length} reviewed</span>
        </div>
        {openFile.error && <p role="alert" className="mb-1 text-xs text-fail">{openFile.error}</p>}
        <ul className="space-y-px text-[13px]">
          <li>
            <button onClick={() => setSelected(null)} className={cn("w-full rounded px-2 py-1 text-left", !current ? "bg-draft-soft font-medium text-ink" : "text-ink-soft hover:bg-rule/50")}>
              All files
            </button>
          </li>
          {files.map((f) => {
            const name = f.path.split("/").pop()!;
            const dir = f.path.slice(0, -name.length);
            return (
              <li key={f.path} className={cn("group flex items-center gap-1.5 rounded px-1.5", current?.path === f.path ? "bg-draft-soft" : "hover:bg-rule/50")}>
                <input type="checkbox" className="accent-pass" checked={reviewed.has(f.path)} onChange={() => toggle(f.path)} aria-label={`Reviewed ${f.path}`} title="Mark as reviewed" />
                <button onClick={() => setSelected(f.path)} className="min-w-0 flex-1 py-1 text-left" title={f.path}>
                  <span className={cn("block truncate", reviewed.has(f.path) ? "text-ink-faint line-through decoration-rule-strong" : "text-ink")}>{name}</span>
                  {dir && <span className="block truncate text-[11px] text-ink-faint">{dir}</span>}
                </button>
                {perFile.get(f.path) ? (
                  <span className="flex shrink-0 items-center gap-0.5 text-[11px] text-draft" title={`${perFile.get(f.path)} unsent comment(s), GitHub ones included`}>
                    <MessageSquare size={11} aria-hidden />
                    {perFile.get(f.path)}
                  </span>
                ) : null}
                <span className="shrink-0 font-mono text-[11px] tabular-nums">
                  <span className="text-pass">+{f.added}</span> <span className="text-fail">−{f.removed}</span>
                </span>
                <button onClick={() => openFile.open({ changeId, file: f.path })} className="shrink-0 p-0.5 text-ink-faint opacity-0 group-hover:opacity-100 hover:text-draft focus:opacity-100" title="Open in your editor" aria-label={`Open ${f.path} in your editor`}>
                  <ExternalLink size={13} />
                </button>
              </li>
            );
          })}
        </ul>
      </aside>
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <p className="min-w-0 truncate font-mono text-sm">{current ? current.path : "All files"}</p>
          {current && (
            <>
              <Button variant="quiet" onClick={() => openFile.open({ changeId, file: current.path })}>
                <ExternalLink size={14} /> Open in editor
              </Button>
              <label className="flex items-center gap-1.5 text-sm text-ink-soft">
                <input type="checkbox" className="accent-pass" checked={reviewed.has(current.path)} onChange={() => toggle(current.path)} /> Reviewed
              </label>
            </>
          )}
          <label className="ml-auto flex items-center gap-1.5 text-sm text-ink-soft">
            <input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} className="accent-draft" /> Side by side
          </label>
        </div>
        {change && change.delivery !== "shipped" && (
          <p className="mb-2 text-xs text-ink-faint">
            {canComment ? "Click a line number to comment on that line." : run ? "Switch to Whole change to comment on lines." : split ? "Turn off Side by side to comment on lines." : ""}
          </p>
        )}
        <div ref={diffRef} onClick={onDiffClick} className={cn(canComment && "sl-commenting")} dangerouslySetInnerHTML={{ __html: html }} />
        {canComment &&
          [...threads].map(([k, t]) => {
            const slot = slots.current.get(k);
            if (!slot) return null;
            const isDraft = draft && rowKey(draft.file, draft.line) === k;
            return createPortal(
              <CommentThread comments={comments} items={t.items} draft={isDraft ? draft! : undefined} onCloseDraft={() => setDraft(null)} />,
              slot,
              k,
            );
          })}
        {change && (
          <div className="mt-4">
            <ReviewBar change={change} comments={comments} lost={lost} onJump={(f) => (setRun(""), setSplit(false), setSelected(f))} />
          </div>
        )}
        {current && (
          <div className="mt-3 flex justify-end">
            {(() => {
              const i = files.indexOf(current);
              const next = files[i + 1];
              return next ? (
                <Button
                  onClick={() => {
                    if (!reviewed.has(current.path)) toggle(current.path);
                    setSelected(next.path);
                  }}
                >
                  Mark reviewed, next file
                </Button>
              ) : null;
            })()}
          </div>
        )}
      </div>
    </div>
  );
}

export function Decisions({ decisions, changeId }: { decisions: Decision[]; changeId: string }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState("");
  const save = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) => api.override(id, text),
    onSuccess: () => {
      setEditing(null);
      void qc.invalidateQueries({ queryKey: ["change", changeId] });
      void qc.invalidateQueries({ queryKey: ["inbox"] });
    },
  });
  const review = useMutation({
    mutationFn: (id: string) => api.markReviewed(id),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["change", changeId] });
      void qc.invalidateQueries({ queryKey: ["inbox"] });
    },
  });
  if (!decisions.length) return <Empty title="No judgement calls recorded">When an agent resolves an ambiguity on its own, it lands here with its evidence.</Empty>;
  const sorted = [...decisions].sort((a, b) => a.confidence - b.confidence);
  return (
    <ol className="space-y-3">
      {sorted.map((d) => {
        const low = d.confidence < LOW_CONFIDENCE;
        return (
          <li key={d.id} className={cn("rounded-lg border bg-card px-4 py-3", d.override ? "border-draft/40" : needsReview(d) ? "border-wait/50" : "border-rule")}>
            <div className="flex items-start gap-3">
              <Confidence value={d.confidence} />
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {d.question}
                  {low && d.reviewedAt !== null && (
                    <span className="ml-2 rounded-full bg-pass-soft px-1.5 py-px align-middle text-[11px] font-medium text-pass-ink" title={`Reviewed ${new Date(d.reviewedAt).toLocaleString()}`}>
                      Reviewed
                    </span>
                  )}
                </p>
                <p className={cn("mt-1", d.override && "text-ink-faint line-through")}>{d.decision}</p>
                <p className="mt-1 text-sm text-ink-soft">{d.rationale}</p>
                {d.override && <p className="mt-2 text-sm"><span className="font-medium text-draft">Your call:</span> {d.override}</p>}
                {editing === d.id ? (
                  <div className="mt-3 space-y-2">
                    <Textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="What should agents do instead?" autoFocus />
                    <div className="flex gap-2">
                      <Button variant="primary" onClick={() => save.mutate({ id: d.id, text })} disabled={save.isPending}>Save override</Button>
                      <Button variant="quiet" onClick={() => setEditing(null)}>Cancel</Button>
                    </div>
                    <p className="text-xs text-ink-faint">Overrides apply to every phase that runs after this. Use "Rerun from" to apply them to work already done.</p>
                  </div>
                ) : (
                  <div className="mt-2 flex gap-4">
                    <button className="text-sm text-draft hover:underline" onClick={() => (setEditing(d.id), setText(d.override))}>
                      {d.override ? "Edit override" : "Override"}
                    </button>
                    {needsReview(d) && (
                      <button className="text-sm text-draft hover:underline disabled:opacity-50" onClick={() => review.mutate(d.id)} disabled={review.isPending} title="Keep the agent's call and take it out of the inbox">
                        Mark reviewed
                      </button>
                    )}
                  </div>
                )}
              </div>
              <span className="shrink-0 text-xs text-ink-faint">{PHASE_LABEL[d.phase as Phase]}</span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function Confidence({ value }: { value: number }) {
  const pct = Math.round(value * 100);
  const color = value < LOW_CONFIDENCE ? "var(--color-wait)" : "var(--color-pass)";
  const c = 2 * Math.PI * 14;
  return (
    <svg width="38" height="38" viewBox="0 0 38 38" className="shrink-0" role="img" aria-label={`Confidence ${pct}%`}>
      <circle cx="19" cy="19" r="14" fill="none" stroke="var(--color-rule)" strokeWidth="3.5" />
      <circle cx="19" cy="19" r="14" fill="none" stroke={color} strokeWidth="3.5" strokeDasharray={`${c * value} ${c}`} transform="rotate(-90 19 19)" strokeLinecap="round" />
      <text x="19" y="23" textAnchor="middle" style={{ font: "600 10.5px var(--font-sans)" }} className="fill-ink">{pct}</text>
    </svg>
  );
}
