import { useEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PHASE_LABEL, PIPELINE, type Phase } from "@specloop/shared";
import { ArrowLeft, Check, Code2, Pause, Play, RotateCcw, Trash2, X } from "lucide-react";
import { api, useChangeStream } from "../api";
import { Decisions, DiffView, SpecDocs } from "../components/DocViews";
import { EventFeed } from "../components/EventFeed";
import { PipelineStrip } from "../components/PipelineStrip";
import { StatusPill } from "../components/status";
import { TestMatrix } from "../components/TestMatrix";
import { Button, cn, Dialog, duration, money, Select, tokens } from "../components/ui";

const TABS = ["Activity", "Spec", "Tests", "Code changes", "Decisions"] as const;
type Tab = (typeof TABS)[number];

export function ChangePage({ id }: { id: string }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const events = useChangeStream(id);
  const { data, error } = useQuery({ queryKey: ["change", id], queryFn: () => api.change(id) });
  const [tab, setTab] = useState<Tab>("Activity");
  const [retryOpen, setRetryOpen] = useState(false);
  const [delOpen, setDelOpen] = useState(false);
  const [now, setNow] = useState(Date.now());

  const running = data?.change.status === "running" || data?.change.status === "queued";
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);

  const act = useMutation({
    mutationFn: (a: "pause" | "resume" | "cancel" | "approve") => api.action(id, a),
    onSettled: () => qc.invalidateQueries({ queryKey: ["change", id] }),
  });

  if (error) return <p className="p-8 text-fail">{error.message}</p>;
  if (!data) return null;
  const { change, project, runs, testRuns, decisions } = data;
  const lowConf = decisions.filter((d) => d.confidence < 0.6 && !d.override).length;
  const end = running ? now : change.updatedAt;
  const s = change.status;

  return (
    <div className="flex min-h-full flex-col px-4 py-6 sm:px-8">
      <Link to="/" className="mb-3 inline-flex items-center gap-1 text-sm text-ink-soft hover:text-ink">
        <ArrowLeft size={15} /> Changes
      </Link>

      <header className="mb-4 flex flex-wrap items-start gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight">{change.title}</h1>
            <StatusPill status={s} />
          </div>
          <p className="mt-1 text-sm text-ink-soft">
            {project.name}, branch <code className="font-mono text-[13px]">{change.branch || "…"}</code>
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {s === "awaiting_approval" && (
            <Button variant="primary" onClick={() => act.mutate("approve")}>
              <Check size={15} /> Approve spec
            </Button>
          )}
          {running && (
            <Button onClick={() => act.mutate("pause")}>
              <Pause size={15} /> Pause
            </Button>
          )}
          {["paused", "needs_attention", "failed", "cancelled"].includes(s) && (
            <Button variant={s === "paused" ? "primary" : "outline"} onClick={() => act.mutate("resume")}>
              <Play size={15} /> Resume
            </Button>
          )}
          <Button onClick={() => setRetryOpen(true)} disabled={running}>
            <RotateCcw size={15} /> Rerun from…
          </Button>
          <Button onClick={() => api.open({ changeId: id })} disabled={!change.worktreePath} title={change.worktreePath}>
            <Code2 size={15} /> Open in editor
          </Button>
          {running ? (
            <Button variant="danger" onClick={() => act.mutate("cancel")}>
              <X size={15} /> Stop
            </Button>
          ) : (
            <Button variant="quiet" onClick={() => setDelOpen(true)} aria-label="Delete change">
              <Trash2 size={15} />
            </Button>
          )}
        </div>
      </header>

      {(s === "needs_attention" || s === "failed" || s === "awaiting_approval") && change.error && (
        <div className={cn("mb-4 rounded-lg border px-4 py-3 text-sm", s === "failed" ? "border-fail/40 bg-fail-soft text-fail" : "border-wait/40 bg-wait-soft text-[#7a5508]")}>
          <p className="font-medium">{change.error}</p>
          {s === "needs_attention" && (
            <p className="mt-1 opacity-80">Check the Tests and Activity tabs, add an override or project note if the agents are missing context, then resume or rerun.</p>
          )}
          {s === "awaiting_approval" && <p className="mt-1 opacity-80">Read the Spec tab, override any decision you disagree with, then approve.</p>}
        </div>
      )}
      {s === "done" && (
        <div className="mb-4 rounded-lg border border-pass/40 bg-pass-soft px-4 py-3 text-sm text-[#1d5e3a]">
          <p className="font-medium">Ready to merge. Every acceptance test passed {change.pipeline.loop.consistencyRuns} times in a row and review approved.</p>
          <p className="mt-1">
            Merge it from your repo with <code className="font-mono">git merge {change.branch}</code>, or push the branch and open a PR.
          </p>
        </div>
      )}

      <section className="mb-4 rounded-xl border border-rule bg-sheet px-4 pt-2">
        <div className="overflow-x-auto"><PipelineStrip change={change} /></div>
        <dl className="flex flex-wrap gap-x-8 gap-y-1 border-t border-rule px-2 py-2.5 text-sm">
          <Stat label="Cost" value={change.costUsd ? money(change.costUsd) : "n/a"} />
          <Stat label="Tokens in / out" value={`${tokens(change.tokensIn)} / ${tokens(change.tokensOut)}`} />
          <Stat label="Elapsed" value={duration(end - change.createdAt)} />
          <Stat label="Test runs" value={String(testRuns.length)} />
          <Stat label="Worktree" value={change.worktreePath || "not created"} mono />
        </dl>
      </section>

      <div className="flex min-h-[32rem] flex-1 flex-col rounded-xl border border-rule bg-sheet">
        <nav className="flex gap-1 border-b border-rule px-3">
          {TABS.map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={cn("-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm", t === tab ? "border-draft font-medium text-ink" : "border-transparent text-ink-soft hover:text-ink")}
            >
              {t}
              {t === "Decisions" && decisions.length > 0 && (
                <span className={cn("rounded-full px-1.5 text-xs", lowConf ? "bg-wait-soft text-wait" : "bg-rule/70 text-ink-soft")}>{lowConf || decisions.length}</span>
              )}
              {t === "Tests" && testRuns.length > 0 && (
                <span className={cn("h-2 w-2 rounded-full", testRuns[testRuns.length - 1].passed ? "bg-pass" : "bg-fail")} />
              )}
            </button>
          ))}
        </nav>
        <div className={cn("min-h-0 flex-1", tab === "Activity" ? "flex flex-col" : "overflow-y-auto p-5")}>
          {tab === "Activity" && <div className="h-[60vh] min-h-0 flex-1"><EventFeed events={events} runs={runs} /></div>}
          {tab === "Spec" && <SpecDocs changeId={id} />}
          {tab === "Tests" && <TestMatrix runs={testRuns} lockedFiles={data.lockedFiles} />}
          {tab === "Code changes" && <DiffView changeId={id} runs={runs} />}
          {tab === "Decisions" && <Decisions decisions={decisions} changeId={id} />}
        </div>
      </div>

      <RetryDialog open={retryOpen} onClose={() => setRetryOpen(false)} id={id} current={change.phase} />
      <Dialog open={delOpen} onClose={() => setDelOpen(false)} title="Delete this change?">
        <p className="text-sm text-ink-soft">This removes its worktree and history from Specloop.</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button
            onClick={async () => {
              await api.deleteChange(id, false);
              void nav({ to: "/" });
            }}
          >
            Delete, keep branch
          </Button>
          <Button
            variant="danger"
            onClick={async () => {
              await api.deleteChange(id, true);
              void nav({ to: "/" });
            }}
          >
            Delete with branch
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

function Stat({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-faint">{label}</dt>
      <dd className={cn("truncate tabular-nums", mono && "max-w-[28rem] font-mono text-[12.5px]")} title={value}>{value}</dd>
    </div>
  );
}

function RetryDialog({ open, onClose, id, current }: { open: boolean; onClose: () => void; id: string; current: Phase }) {
  const qc = useQueryClient();
  const [phase, setPhase] = useState<Phase>(current);
  useEffect(() => setPhase(current), [current, open]);
  const resetsLock = PIPELINE.indexOf(phase) <= PIPELINE.indexOf("tests");
  return (
    <Dialog open={open} onClose={onClose} title="Rerun from a step">
      <Select value={phase} onChange={(e) => setPhase(e.target.value as Phase)}>
        {PIPELINE.map((p) => (
          <option key={p} value={p}>{PHASE_LABEL[p]}</option>
        ))}
      </Select>
      <p className="mt-3 text-sm text-ink-soft">
        {resetsLock
          ? "Later steps run again, and the acceptance tests are rewritten and locked again. Existing commits stay on the branch."
          : "Keeps the locked tests and continues the fix loop from this step."}
      </p>
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="quiet" onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          onClick={async () => {
            await api.retry(id, phase);
            void qc.invalidateQueries({ queryKey: ["change", id] });
            onClose();
          }}
        >
          Rerun from {PHASE_LABEL[phase]}
        </Button>
      </div>
    </Dialog>
  );
}
