import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { marked } from "marked";
import { html as diffHtml } from "diff2html";
import "diff2html/bundles/css/diff2html.min.css";
import { PHASE_LABEL, type Decision, type Phase, type PhaseRun } from "@specloop/shared";
import { ExternalLink } from "lucide-react";
import { api } from "../api";
import { Button, cn, Empty, Textarea } from "./ui";

const DOC_ORDER = ["proposal.md", "design.md", "tasks.md"];

export function SpecDocs({ changeId }: { changeId: string }) {
  const { data } = useQuery({ queryKey: ["docs", changeId], queryFn: () => api.docs(changeId) });
  const files = Object.keys(data ?? {}).sort((a, b) => (DOC_ORDER.indexOf(a) + 99) % 100 - (DOC_ORDER.indexOf(b) + 99) % 100 || a.localeCompare(b));
  const [tab, setTab] = useState<string | null>(null);
  const active = tab && files.includes(tab) ? tab : files[0];
  const rendered = useMemo(() => (active && data ? (marked.parse(data[active], { async: false }) as string) : ""), [active, data]);

  if (!files.length) return <Empty title="No spec documents yet">The proposal, design and task list appear here as each phase finishes.</Empty>;
  return (
    <div>
      <div className="mb-5 flex items-center gap-1 border-b border-rule">
        {files.map((f) => (
          <button key={f} onClick={() => setTab(f)} className={cn("-mb-px border-b-2 px-3 py-2 text-sm", f === active ? "border-draft font-medium text-ink" : "border-transparent text-ink-soft hover:text-ink")}>
            {f.replace(/\.md$/, "").replace(/^./, (c) => c.toUpperCase())}
          </button>
        ))}
      </div>
      {/* Content comes from files the agents wrote in a local worktree the user owns. */}
      <article className="doc" dangerouslySetInnerHTML={{ __html: rendered }} />
    </div>
  );
}

export function DiffView({ changeId, runs }: { changeId: string; runs: PhaseRun[] }) {
  const impl = runs.filter((r) => r.phase === "implement" && r.commit);
  const [run, setRun] = useState<string>("");
  const [split, setSplit] = useState(false);
  const { data, isLoading } = useQuery({ queryKey: ["diff", changeId, run, impl.length], queryFn: () => api.diff(changeId, run || undefined) });
  const html = useMemo(() => (data ? diffHtml(data, { drawFileList: true, matching: "lines", outputFormat: split ? "side-by-side" : "line-by-line" }) : ""), [data, split]);
  const files = useMemo(() => [...(data ?? "").matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]), [data]);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex rounded-md border border-rule-strong bg-sheet p-0.5 text-sm">
          <button onClick={() => setRun("")} className={cn("rounded px-2.5 py-1", !run ? "bg-ink text-white" : "text-ink-soft")}>Whole change</button>
          {impl.map((r) => (
            <button key={r.id} onClick={() => setRun(r.id)} className={cn("rounded px-2.5 py-1", run === r.id ? "bg-ink text-white" : "text-ink-soft")}>
              Round {r.iteration}
            </button>
          ))}
        </div>
        <label className="ml-auto flex items-center gap-1.5 text-sm text-ink-soft">
          <input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} className="accent-draft" /> Side by side
        </label>
      </div>
      {files.length > 0 && (
        <div className="mb-3 flex flex-wrap gap-1.5">
          {files.map((f) => (
            <button key={f} onClick={() => api.open({ changeId, file: f })} className="inline-flex items-center gap-1 rounded border border-rule bg-sheet px-2 py-0.5 font-mono text-xs text-ink-soft hover:border-draft hover:text-draft" title="Open in your editor">
              {f} <ExternalLink size={11} />
            </button>
          ))}
        </div>
      )}
      {isLoading ? null : data ? <div dangerouslySetInnerHTML={{ __html: html }} /> : <Empty title="No code changes yet">Spec documents are excluded here; see the Spec tab.</Empty>}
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
