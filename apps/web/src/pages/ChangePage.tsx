import { useEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { changePhases, gateOf, PHASE_LABEL, PIPELINE, type Change, type Phase } from "@specloop/shared";
import { ArrowLeft, Check, ExternalLink, GitMerge, GitPullRequestArrow, Loader2, Pause, Play, RotateCcw, Trash2, Upload, X } from "lucide-react";
import { api, useChangeStream } from "../api";
import { Checkpoint } from "../components/Checkpoint";
import { ChangeSummary } from "../components/Summary";
import { Decisions, DiffView, SpecDocs } from "../components/DocViews";
import { EventFeed } from "../components/EventFeed";
import { OpenButton } from "../components/OpenButton";
import { PipelineStrip } from "../components/PipelineStrip";
import { StatusPill } from "../components/status";
import { TestMatrix } from "../components/TestMatrix";
import { Button, cn, Dialog, duration, money, Select, Textarea, tokens } from "../components/ui";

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

  if (error)
    return (
      <div className="px-8 py-7">
        <Link to="/" className="mb-3 inline-flex items-center gap-1 text-sm text-ink-soft hover:text-ink">
          <ArrowLeft size={15} /> Changes
        </Link>
        <p className="text-fail">{error.message}</p>
      </div>
    );
  if (!data) return null;
  const { change, project, runs, testRuns, decisions } = data;
  const lowConf = decisions.filter((d) => d.confidence < 0.6 && !d.override).length;
  const end = running ? now : change.updatedAt;
  const s = change.status;
  const gate = gateOf(change);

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
          {gate === "tasks" && (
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
          <OpenButton target={{ changeId: id }} disabled={!change.worktreePath} title={change.worktreePath} />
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

      {(s === "needs_attention" || s === "failed" || gate === "tasks") && change.error && (
        <div className={cn("mb-4 rounded-lg border px-4 py-3 text-sm", s === "failed" ? "border-fail/40 bg-fail-soft text-fail" : "border-wait/40 bg-wait-soft text-[#7a5508]")}>
          <p className="font-medium">{change.error}</p>
          {s === "needs_attention" && (
            <p className="mt-1 opacity-80">Check the Tests and Activity tabs, add an override or project note if the agents are missing context, then resume or rerun.</p>
          )}
          {gate === "tasks" && <p className="mt-1 opacity-80">Read the Spec tab, override any decision you disagree with, then approve.</p>}
        </div>
      )}
      {s === "done" && <ReadyBanner change={change} base={project.baseBranch} />}
      {s === "done" && <ChangeSummary detail={data} onOpenTab={setTab} />}

      {/* Stays in view while the page scrolls. */}
      <section className="sticky top-0 z-20 -mx-4 mb-4 flex items-center gap-6 border-y border-rule bg-sheet/95 px-4 backdrop-blur sm:-mx-8 sm:px-8">
        <div className="min-w-0 flex-1 overflow-x-auto"><PipelineStrip change={change} /></div>
        <dl className="hidden shrink-0 items-center gap-4 text-xs text-ink-soft 2xl:flex">
          <Stat label="Cost" value={change.costUsd ? money(change.costUsd) : "n/a"} />
          <Stat label="Tokens" value={`${tokens(change.tokensIn)} / ${tokens(change.tokensOut)}`} />
          <Stat label="Elapsed" value={duration(end - change.createdAt)} />
          <Stat label="Test runs" value={String(testRuns.length)} />
        </dl>
      </section>

      <Checkpoint detail={data} onOpenTab={setTab} />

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

      <RetryDialog open={retryOpen} onClose={() => setRetryOpen(false)} id={id} current={change.phase} change={change} />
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

function ReadyBanner({ change, base }: { change: Change; base: string }) {
  const qc = useQueryClient();
  const put = (c: Change) => qc.setQueryData(["change", change.id], (old: Awaited<ReturnType<typeof api.change>> | undefined) => (old ? { ...old, change: c } : old));
  const pr = useMutation({
    mutationFn: () => api.openPr(change.id),
    onSuccess: (res) => put(res.change),
    onSettled: () => qc.invalidateQueries({ queryKey: ["change", change.id] }),
  });
  const apply = useMutation({
    mutationFn: () => api.applyToBase(change.id),
    onSuccess: (res) => put(res.change),
    onSettled: () => qc.invalidateQueries({ queryKey: ["change", change.id] }),
  });
  const prNumber = change.prUrl.match(/\/pull\/(\d+)/)?.[1];
  const busy = pr.isPending || apply.isPending;
  const error = pr.error ?? apply.error;

  if (change.appliedCommit)
    return (
      <div className="mb-4 rounded-lg border border-pass/40 bg-pass-soft px-4 py-3 text-sm text-[#1d5e3a]">
        <p className="flex items-center gap-2 font-medium">
          <GitMerge size={15} /> Applied to <code className="font-mono">{base}</code> as uncommitted changes
        </p>
        <p className="mt-1.5 opacity-80">
          They're staged in your checkout of <code className="font-mono">{base}</code>; nothing was committed or pushed. Review them in your editor or with{" "}
          <code className="font-mono">git diff --cached</code>, then commit. To drop them: <code className="font-mono">git reset --hard</code>.
        </p>
      </div>
    );

  return (
    <div className="mb-4 rounded-lg border border-pass/40 bg-pass-soft px-4 py-3 text-sm text-[#1d5e3a]">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 font-medium">
          {change.prUrl ? "Pull request open." : "Ready to merge."} Every acceptance test passed {change.pipeline.loop.consistencyRuns} times in a row and review approved.
        </p>
        <div className="flex flex-wrap gap-2">
          {change.prUrl && (
            <a href={change.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-md border border-pass/50 bg-sheet px-3 py-1.5 text-sm font-medium text-ink hover:border-ink-soft">
              <GitPullRequestArrow size={15} /> {prNumber ? `PR #${prNumber}` : "View PR"} <ExternalLink size={12} />
            </a>
          )}
          <Button variant={change.prUrl ? "outline" : "primary"} onClick={() => pr.mutate()} disabled={busy}>
            {pr.isPending ? <Loader2 size={15} className="animate-spin" /> : change.prUrl ? <Upload size={15} /> : <GitPullRequestArrow size={15} />}
            {pr.isPending ? "Pushing…" : change.prUrl ? "Push updates" : "Push & open PR"}
          </Button>
          <Button onClick={() => apply.mutate()} disabled={busy} title={`Put this change's edits into your ${base} checkout, uncommitted, to review and commit yourself`}>
            {apply.isPending ? <Loader2 size={15} className="animate-spin" /> : <GitMerge size={15} />} Apply to {base} (uncommitted)
          </Button>
        </div>
      </div>
      {error && <p className="mt-2 whitespace-pre-wrap rounded border border-fail/40 bg-sheet px-3 py-2 text-fail">{error.message}</p>}
      {!change.prUrl && (
        <p className="mt-1.5 opacity-80">
          <b className="font-medium">Push & open PR</b> pushes <code className="font-mono">{change.branch}</code> and opens a PR with <code className="font-mono">gh</code>.{" "}
          <b className="font-medium">Apply to {base}</b> puts the edits in your <code className="font-mono">{base}</code> checkout without committing, for you to review and commit.
        </p>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-1.5 whitespace-nowrap">
      <dt className="text-ink-faint">{label}</dt>
      <dd className="tabular-nums text-ink">{value}</dd>
    </div>
  );
}

function RetryDialog({ open, onClose, id, current, change }: { open: boolean; onClose: () => void; id: string; current: Phase; change: Change }) {
  const qc = useQueryClient();
  const [phase, setPhase] = useState<Phase>(current);
  const [instruction, setInstruction] = useState("");
  useEffect(() => {
    setPhase(current);
    setInstruction("");
  }, [current, open]);
  const resetsLock = PIPELINE.indexOf(phase) <= PIPELINE.indexOf("tests");
  return (
    <Dialog open={open} onClose={onClose} title="Rerun from a step">
      <Select value={phase} onChange={(e) => setPhase(e.target.value as Phase)}>
        {changePhases(change).map((p) => (
          <option key={p} value={p}>{PHASE_LABEL[p]}</option>
        ))}
      </Select>
      <p className="mt-3 text-sm text-ink-soft">
        {resetsLock
          ? "Later steps run again, and the acceptance tests are rewritten and locked again. Existing commits stay on the branch."
          : "Keeps the locked tests and continues the fix loop from this step."}
      </p>
      <label className="mt-4 block">
        <span className="mb-1 block text-sm font-medium">What should change? <span className="font-normal text-ink-faint">(optional)</span></span>
        <Textarea
          rows={4}
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder="Keep the old command name as an alias; the panic button must also clear outfit locks…"
        />
        <span className="mt-1 block text-xs text-ink-faint">Every step of this rerun sees it, and it overrides what was decided before.</span>
      </label>
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="quiet" onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          onClick={async () => {
            await api.retry(id, phase, instruction);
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
