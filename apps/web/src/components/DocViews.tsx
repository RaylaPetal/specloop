import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { marked } from "marked";
import { html as diffHtml } from "diff2html";
import "diff2html/bundles/css/diff2html.min.css";
import { PHASE_LABEL, type Decision, type Phase, type PhaseRun } from "@specloop/shared";
import { ExternalLink } from "lucide-react";
import { api } from "../api";
import { useOpenInEditor } from "./OpenButton";
import { Button, cn, Empty, Textarea } from "./ui";

/** Tab label for an OpenSpec change file: proposal.md → Proposal, specs/user-auth/spec.md → Spec: user-auth. */
const docLabel = (f: string) => {
  const spec = f.match(/^specs\/(.+)\/spec\.md$/);
  if (spec) return `Spec: ${spec[1]}`;
  return f.replace(/\.md$/, "").replace(/^./, (c) => c.toUpperCase());
};

export function SpecDocs({ changeId }: { changeId: string }) {
  const { data } = useQuery({ queryKey: ["docs", changeId], queryFn: () => api.docs(changeId) });
  // The server already orders them the way OpenSpec builds them: proposal, specs, design, tasks.
  const files = Object.keys(data ?? {});
  const [tab, setTab] = useState<string | null>(null);
  const active = tab && files.includes(tab) ? tab : files[0];
  const rendered = useMemo(() => (active && data ? (marked.parse(data[active], { async: false }) as string) : ""), [active, data]);

  if (!files.length) return <Empty title="No spec documents yet">The OpenSpec proposal, specs, design and tasks appear here as each phase finishes.</Empty>;
  return (
    <div>
      <div className="mb-5 flex flex-wrap items-center gap-1 border-b border-rule">
        {files.map((f) => (
          <button key={f} onClick={() => setTab(f)} className={cn("-mb-px border-b-2 px-3 py-2 text-sm", f === active ? "border-draft font-medium text-ink" : "border-transparent text-ink-soft hover:text-ink")}>
            {docLabel(f)}
          </button>
        ))}
      </div>
      {/* Content comes from files the agents wrote in a local worktree the user owns. */}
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

/** Splits a unified diff into one entry per file, with line counts. */
function splitDiff(diff: string): FileDiff[] {
  return diff
    .split(/^(?=diff --git )/m)
    .filter((t) => t.startsWith("diff --git "))
    .map((text) => {
      const path = text.match(/^\+\+\+ b\/(.+)$/m)?.[1] ?? text.match(/^diff --git a\/(.+?) b\//)?.[1] ?? "?";
      let added = 0;
      let removed = 0;
      for (const l of text.split("\n")) {
        if (l.startsWith("+") && !l.startsWith("+++")) added++;
        else if (l.startsWith("-") && !l.startsWith("---")) removed++;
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

export function DiffView({ changeId, runs }: { changeId: string; runs: PhaseRun[] }) {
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

  if (isLoading) return null;
  if (!data) return <Empty title="No code changes yet">Spec documents are excluded here; see the Spec tab.</Empty>;
  return (
    <div className="grid gap-5 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <aside className="min-w-0 lg:sticky lg:top-14 lg:max-h-[calc(100vh-8rem)] lg:self-start lg:overflow-y-auto">
        <div className="mb-2 flex rounded-md border border-rule-strong bg-sheet p-0.5 text-sm">
          <button onClick={() => setRun("")} className={cn("flex-1 rounded px-2 py-1", !run ? "bg-ink text-white" : "text-ink-soft")}>Whole change</button>
          {impl.map((r) => (
            <button key={r.id} onClick={() => setRun(r.id)} className={cn("rounded px-2 py-1", run === r.id ? "bg-ink text-white" : "text-ink-soft")} title={`What implement round ${r.iteration} changed`}>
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
        <div dangerouslySetInnerHTML={{ __html: html }} />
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
    },
  });
  if (!decisions.length) return <Empty title="No judgement calls recorded">When an agent resolves an ambiguity on its own, it lands here with its evidence.</Empty>;
  const sorted = [...decisions].sort((a, b) => a.confidence - b.confidence);
  return (
    <ol className="space-y-3">
      {sorted.map((d) => {
        const low = d.confidence < 0.6;
        return (
          <li key={d.id} className={cn("rounded-lg border bg-white px-4 py-3", d.override ? "border-draft/40" : low ? "border-wait/50" : "border-rule")}>
            <div className="flex items-start gap-3">
              <Confidence value={d.confidence} />
              <div className="min-w-0 flex-1">
                <p className="font-medium">{d.question}</p>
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
                  <button className="mt-2 text-sm text-draft hover:underline" onClick={() => (setEditing(d.id), setText(d.override))}>
                    {d.override ? "Edit override" : "Override"}
                  </button>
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
  const color = value < 0.6 ? "var(--color-wait)" : "var(--color-pass)";
  const c = 2 * Math.PI * 14;
  return (
    <svg width="38" height="38" viewBox="0 0 38 38" className="shrink-0" role="img" aria-label={`Confidence ${pct}%`}>
      <circle cx="19" cy="19" r="14" fill="none" stroke="var(--color-rule)" strokeWidth="3.5" />
      <circle cx="19" cy="19" r="14" fill="none" stroke={color} strokeWidth="3.5" strokeDasharray={`${c * value} ${c}`} transform="rotate(-90 19 19)" strokeLinecap="round" />
      <text x="19" y="23" textAnchor="middle" style={{ font: "600 10.5px var(--font-sans)" }} className="fill-ink">{pct}</text>
    </svg>
  );
}
