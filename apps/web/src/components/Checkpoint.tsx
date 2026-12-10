import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { marked } from "marked";
import { CHANGE_TYPE_PRESETS, gateOf, needsReview, type ChangeDetail, type PhaseOutput } from "@specloop/shared";
import { ArrowRight, Check, Compass, FileText, Loader2, MessageSquareText, Pencil, Scale } from "lucide-react";
import { api } from "../api";
import { SyncCheckpoint } from "./Sync";
import { Button, cn, Textarea } from "./ui";

/** Latest successful output of a phase. */
function lastOutput<P extends "explore" | "propose">(detail: ChangeDetail, phase: P) {
  const run = [...detail.runs].reverse().find((r) => r.phase === phase && r.status === "succeeded");
  return (run?.output as PhaseOutput<P> | undefined) ?? null;
}

/** Body of a `## Heading` section of a markdown document. */
function section(md: string, heading: RegExp) {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => /^##\s/.test(l) && heading.test(l));
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && /^##?\s/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

const md = (s: string) => marked.parse(s, { async: false }) as string;

/**
 * The human checkpoints after the exploration and the proposal, shown above the pipeline. A finished spike shows its
 * exploration too, to be continued as a feature.
 */
export function Checkpoint({ detail, onOpenTab }: { detail: ChangeDetail; onOpenTab: (tab: "Spec" | "Decisions") => void }) {
  const gate = gateOf(detail.change);
  const spikeDone = detail.change.status === "done" && !CHANGE_TYPE_PRESETS[detail.change.type].delivers;
  if (gate === "exploration" || spikeDone) return <ExplorationReview detail={detail} onOpenTab={onOpenTab} spike={spikeDone} />;
  if (gate === "proposal") return <ProposalReview detail={detail} onOpenTab={onOpenTab} />;
  if (gate === "sync") return <SyncCheckpoint detail={detail} card={(o) => <Card {...o} />} />;
  if (detail.change.status === "needs_attention" && detail.disputes.length) return <DisputeReview detail={detail} />;
  return null;
}

/** Locked tests the implement agent says can't pass: rewrite them, or keep them and send implementation back. */
function DisputeReview({ detail }: { detail: ChangeDetail }) {
  const id = detail.change.id;
  const refresh = useRefresh(id);
  const [note, setNote] = useState("");
  const decide = useMutation({
    mutationFn: (decision: "rewrite" | "keep") => api.resolveDisputes(id, decision, note),
    onSuccess: refresh,
  });
  const n = detail.disputes.length;
  return (
    <Card icon={<Scale size={16} />} kicker="Disputed tests" title={`The agent says ${n === 1 ? "a locked test can't" : `${n} locked tests can't`} pass as written`}>
      <p className="mb-3 text-sm text-ink-soft">
        Locked tests can't be changed by the implement agent, so it stopped instead of spending more rounds. Read its reasons (and the test in the Tests
        tab), then decide.
      </p>
      <ul className="mb-4 space-y-2.5">
        {detail.disputes.map((d) => (
          <li key={`${d.file}::${d.test}`} className="rounded-lg border border-rule bg-card px-3.5 py-2.5 text-sm">
            <p className="font-medium">{d.test}</p>
            <p className="mb-1 break-all font-mono text-[12px] text-ink-faint">{d.file}</p>
            <p className="whitespace-pre-wrap text-ink-soft">{d.reason}</p>
          </li>
        ))}
      </ul>
      <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="Optional: anything the agent should know (how the test should work, or why it's right)" />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={() => decide.mutate("rewrite")} disabled={decide.isPending}>
          {decide.isPending && decide.variables === "rewrite" ? <Loader2 size={14} className="animate-spin" /> : null} Rewrite the {n === 1 ? "test" : "tests"}
        </Button>
        <Button onClick={() => decide.mutate("keep")} disabled={decide.isPending}>
          {decide.isPending && decide.variables === "keep" ? <Loader2 size={14} className="animate-spin" /> : null} Keep {n === 1 ? "it" : "them"}, fix the code
        </Button>
        <p className="text-xs text-ink-faint">Rewrite reruns from Acceptance tests, telling the agent to change only these tests and keep the others as they are.</p>
      </div>
      {decide.isError && <p className="mt-2 text-sm text-fail">{decide.error.message}</p>}
    </Card>
  );
}

function Card({ icon, kicker, title, children }: { icon: ReactNode; kicker: string; title: string; children: ReactNode }) {
  return (
    <section className="mb-4 overflow-hidden rounded-xl border border-draft/40 bg-sheet shadow-[0_1px_0_rgba(0,0,0,0.03)]">
      <header className="flex items-center gap-3 border-b border-rule bg-draft-soft/50 px-5 py-3">
        <span className="grid size-8 place-items-center rounded-full bg-draft text-white">{icon}</span>
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-draft">{kicker}</p>
          <h2 className="text-[15px] font-semibold">{title}</h2>
        </div>
      </header>
      <div className="px-5 py-4">{children}</div>
    </section>
  );
}

function useRefresh(id: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ["change", id] });
    void qc.invalidateQueries({ queryKey: ["docs", id] });
    void qc.invalidateQueries({ queryKey: ["changes"] });
    void qc.invalidateQueries({ queryKey: ["inbox"] });
  };
}

function JudgementCalls({ detail, onOpenTab }: { detail: ChangeDetail; onOpenTab: (tab: "Decisions") => void }) {
  const open = detail.decisions.filter((d) => !d.override.trim());
  const shaky = open.filter(needsReview).length;
  if (!open.length) return null;
  return (
    <button onClick={() => onOpenTab("Decisions")} className="text-sm text-ink-soft underline-offset-2 hover:text-ink hover:underline">
      {open.length} judgement call{open.length === 1 ? "" : "s"}
      {shaky ? <span className="text-wait"> ({shaky} unsure)</span> : null}
    </button>
  );
}

// ---------------------------------------------------------------- proposal

function ProposalReview({ detail, onOpenTab }: { detail: ChangeDetail; onOpenTab: (tab: "Spec" | "Decisions") => void }) {
  const id = detail.change.id;
  const refresh = useRefresh(id);
  const { data: docs } = useQuery({ queryKey: ["docs", id], queryFn: () => api.docs(id) });
  const proposal = docs?.["proposal.md"] ?? "";
  const out = lastOutput(detail, "propose");
  // Quick stops once, for the whole spec.
  const quick = detail.change.depth === "quick";
  const name = quick ? "Spec" : "Proposal";
  const revision = detail.runs.filter((r) => r.phase === "propose" && r.status === "succeeded").length;
  const [mode, setMode] = useState<"view" | "edit" | "request">("view");
  const [draft, setDraft] = useState("");
  const [feedback, setFeedback] = useState("");

  const why = useMemo(() => section(proposal, /why/i), [proposal]);
  const changes = useMemo(() => section(proposal, /what changes/i), [proposal]);

  const accept = useMutation({ mutationFn: () => api.action(id, "approve"), onSuccess: refresh });
  const save = useMutation({
    mutationFn: () => api.saveDoc(id, "proposal.md", draft),
    onSuccess: () => {
      setMode("view");
      refresh();
    },
  });
  const request = useMutation({
    mutationFn: () => api.requestChanges(id, feedback),
    onSuccess: () => {
      setFeedback("");
      setMode("view");
      refresh();
    },
  });
  const busy = accept.isPending || save.isPending || request.isPending;
  const error = accept.error ?? save.error ?? request.error;

  return (
    <Card icon={<FileText size={16} />} kicker={revision > 1 ? `${name}, revision ${revision}` : name} title="Does this look right? Nothing gets built until you accept it.">
      {mode === "edit" ? (
        <div>
          <Textarea aria-label="Proposal" rows={18} className="font-mono text-[13px]" value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus />
          <p className="mt-1.5 text-xs text-ink-faint">Saved to proposal.md and committed on the change's branch. Accept afterwards, or ask the agent to rework it around your edit.</p>
        </div>
      ) : (
        <div className="space-y-4">
          {out?.summary && <p className="max-w-[72ch] text-[17px] leading-relaxed text-ink">{out.summary}</p>}
          {(why || changes) && (
            <div className="grid gap-4 md:grid-cols-2">
              {why && <Brief title="Why" html={md(why)} />}
              {changes && <Brief title="What changes" html={md(changes)} />}
            </div>
          )}
          {!!out?.affectedAreas.length && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-xs text-ink-faint">Touches</span>
              {out.affectedAreas.slice(0, 8).map((a) => (
                <code key={a} className="rounded-md border border-rule bg-paper px-1.5 py-0.5 font-mono text-[12px] text-ink-soft">{a}</code>
              ))}
              {out.affectedAreas.length > 8 && <span className="text-xs text-ink-faint">+{out.affectedAreas.length - 8} more</span>}
            </div>
          )}
          {quick && <p className="text-sm text-ink-soft">The delta specs and tasks are written too. Accepting approves all of it, and the acceptance tests come next.</p>}
          {!!out?.risks.length && (
            <p className="text-sm text-ink-soft">
              <span className="font-medium text-wait">Risks: </span>
              {out.risks.join(" · ")}
            </p>
          )}
        </div>
      )}

      {mode === "request" && (
        <div className="mt-4">
          <Textarea
            aria-label="Requested changes"
            rows={4}
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder="Keep the public API as is; also cover the CLI; drop the config option…"
            autoFocus
          />
        </div>
      )}

      {error && <p className="mt-3 text-sm text-fail">{error.message}</p>}

      <footer className="mt-4 flex flex-wrap items-center gap-2 border-t border-rule pt-4">
        {mode === "view" && (
          <>
            <Button variant="primary" onClick={() => accept.mutate()} disabled={busy}>
              {accept.isPending ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />} Accept and build
            </Button>
            <Button onClick={() => setMode("request")} disabled={busy}>
              <MessageSquareText size={15} /> Request changes
            </Button>
            <Button
              variant="quiet"
              onClick={() => {
                setDraft(proposal);
                setMode("edit");
              }}
              disabled={busy || !proposal}
            >
              <Pencil size={15} /> Edit
            </Button>
          </>
        )}
        {mode === "edit" && (
          <>
            <Button variant="primary" onClick={() => save.mutate()} disabled={busy || draft === proposal}>
              {save.isPending ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />} Save edit
            </Button>
            <Button variant="quiet" onClick={() => setMode("view")} disabled={busy}>Cancel</Button>
          </>
        )}
        {mode === "request" && (
          <>
            <Button variant="primary" onClick={() => request.mutate()} disabled={busy || !feedback.trim()}>
              {request.isPending ? <Loader2 size={15} className="animate-spin" /> : <ArrowRight size={15} />} Send to the agent
            </Button>
            <Button variant="quiet" onClick={() => setMode("view")} disabled={busy}>Cancel</Button>
          </>
        )}
        <span className="ml-auto flex items-center gap-4">
          <JudgementCalls detail={detail} onOpenTab={onOpenTab} />
          <button onClick={() => onOpenTab("Spec")} className="text-sm text-ink-soft underline-offset-2 hover:text-ink hover:underline">{quick ? "Specs and tasks" : "Full proposal"}</button>
        </span>
      </footer>
    </Card>
  );
}

function Brief({ title, html }: { title: string; html: string }) {
  const [all, setAll] = useState(false);
  const [clipped, setClipped] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => setClipped(!!box.current && box.current.scrollHeight > box.current.clientHeight + 1), [html]);
  const cut = clipped && !all;
  return (
    <div className="min-w-0 rounded-lg border border-rule bg-card px-4 py-3">
      <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-ink-faint">{title}</h3>
      <div ref={box} className={cn("relative text-sm", !all && "max-h-40 overflow-hidden")}>
        {/* Content comes from files the agents wrote in a local worktree the user owns. */}
        <div className="doc doc-compact" dangerouslySetInnerHTML={{ __html: html }} />
        {cut && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-white" />}
      </div>
      {cut && (
        <button onClick={() => setAll(true)} className="mt-1 text-xs text-draft hover:underline">Show all</button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- exploration

function ExplorationReview({ detail, onOpenTab, spike = false }: { detail: ChangeDetail; onOpenTab: (tab: "Spec" | "Decisions") => void; spike?: boolean }) {
  const id = detail.change.id;
  const refresh = useRefresh(id);
  const out = lastOutput(detail, "explore");
  const [notes, setNotes] = useState("");
  const go = useMutation({ mutationFn: () => (spike ? api.continueAsFeature(id, notes) : api.action(id, "approve", { notes })), onSuccess: refresh });

  return (
    <Card
      icon={<Compass size={16} />}
      kicker={spike ? "Spike finished" : "Exploration"}
      title={spike ? "Here is what the spike found. Continue it as a feature to build it." : "Here is what the agent found. Steer it before it writes the proposal."}
    >
      <div className="space-y-4">
        {out?.summary && <p className="max-w-[72ch] text-[17px] leading-relaxed">{out.summary}</p>}
        {!!out?.approaches.length && (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {out.approaches.map((a) => (
              <div key={a.name} className="rounded-lg border border-rule bg-card px-4 py-3">
                <h3 className="font-medium">{a.name}</h3>
                <p className="mt-1 text-sm text-ink-soft">{a.summary}</p>
                <p className="mt-1.5 text-xs text-ink-faint">{a.tradeoffs}</p>
              </div>
            ))}
          </div>
        )}
        {out?.recommendation && (
          <p className="rounded-lg border border-pass/30 bg-pass-soft px-4 py-2.5 text-sm">
            <span className="font-semibold text-pass">Recommends: </span>
            {out.recommendation}
          </p>
        )}
        {!!out?.openQuestions.length && (
          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-faint">Open questions</h3>
            <ul className="list-disc space-y-0.5 pl-5 text-sm">
              {out.openQuestions.map((q) => <li key={q}>{q}</li>)}
            </ul>
          </div>
        )}
        <Textarea
          aria-label="Answers for the proposal"
          rows={3}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Optional: answer the questions, pick an approach, or add constraints. Leave empty to go with the recommendation."
        />
      </div>
      {go.error && <p className="mt-3 text-sm text-fail">{go.error.message}</p>}
      <footer className="mt-4 flex flex-wrap items-center gap-2 border-t border-rule pt-4">
        <Button variant="primary" onClick={() => go.mutate()} disabled={go.isPending}>
          {go.isPending ? <Loader2 size={15} className="animate-spin" /> : <ArrowRight size={15} />} {spike ? "Continue as feature" : "Continue to proposal"}
        </Button>
        <span className="ml-auto flex items-center gap-4">
          <JudgementCalls detail={detail} onOpenTab={onOpenTab} />
          <button onClick={() => onOpenTab("Spec")} className="text-sm text-ink-soft underline-offset-2 hover:text-ink hover:underline">Full exploration</button>
        </span>
      </footer>
    </Card>
  );
}
