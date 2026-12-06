import { useEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CHANGE_TYPE_PRESETS, changePhases, gateOf, needsReview, PHASE_LABEL, PIPELINE, type Change, type ChangeLink, type Phase } from "@specloop/shared";
import { ArrowLeft, Check, CornerDownRight, GitBranchPlus, Github, Pause, Play, RotateCcw, Trash2, X } from "lucide-react";
import { api, useChangeStream } from "../api";
import { Checkpoint } from "../components/Checkpoint";
import { DeliveryBanner } from "../components/Delivery";
import { SyncBanner } from "../components/Sync";
import { ChangeSummary } from "../components/Summary";
import { Decisions, DiffView, SpecDocs } from "../components/DocViews";
import { EventFeed } from "../components/EventFeed";
import { OpenButton } from "../components/OpenButton";
import { PipelineStrip } from "../components/PipelineStrip";
import { StatusPill } from "../components/status";
import { TypeBadge } from "../components/ChangeType";
import { DeliveryPill } from "../components/Delivery";
import { NewChangeDialog } from "./Board";
import { usePaletteActions } from "../components/Keys";
import { TestMatrix } from "../components/TestMatrix";
import { Button, cn, Dialog, duration, money, Select, Textarea, tokens } from "../components/ui";

const TABS = ["Activity", "Spec", "Tests", "Code changes", "Decisions"] as const;
export type Tab = (typeof TABS)[number];

/** `?tab=` opens the change page on a given tab (the inbox opens decisions on Decisions). */
export function changeSearch(s: Record<string, unknown>): { tab?: Tab } {
  return { tab: (TABS as readonly unknown[]).includes(s.tab) ? (s.tab as Tab) : undefined };
}

export function ChangePage({ id, initialTab }: { id: string; initialTab?: Tab }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const events = useChangeStream(id);
  const { data, error } = useQuery({ queryKey: ["change", id], queryFn: () => api.change(id) });
  const [tab, setTab] = useState<Tab>(initialTab ?? "Activity");
  const [retryOpen, setRetryOpen] = useState(false);
  const [delOpen, setDelOpen] = useState(false);
  const [followOpen, setFollowOpen] = useState(false);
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
  const continueAsFeature = useMutation({
    mutationFn: () => api.continueAsFeature(id, ""),
    onSettled: () => qc.invalidateQueries({ queryKey: ["change", id] }),
  });

  // What the command palette offers for this change right now.
  const st = data?.change.status;
  const g = data ? gateOf(data.change) : null;
  // A spike has nothing to deliver: no follow-ups, PR, apply or sync. Done, it can go on as a feature.
  const delivers = data ? CHANGE_TYPE_PRESETS[data.change.type].delivers : true;
  usePaletteActions(
    !data
      ? []
      : [
          ...(g === "proposal" ? [{ id: "approve", label: "Accept the proposal", run: () => act.mutate("approve") }] : []),
          ...(g === "tasks" ? [{ id: "approve", label: "Approve spec", run: () => act.mutate("approve") }] : []),
          ...(g === "sync" ? [{ id: "approve", label: "Resolved, continue the sync", run: () => act.mutate("approve") }] : []),
          ...(running ? [{ id: "pause", label: "Pause", run: () => act.mutate("pause") }, { id: "cancel", label: "Stop", run: () => act.mutate("cancel") }] : []),
          ...(st && ["paused", "needs_attention", "failed", "cancelled"].includes(st) ? [{ id: "resume", label: "Resume", run: () => act.mutate("resume") }] : []),
          ...(st === "done" && delivers ? [{ id: "follow", label: "Follow up on this change", run: () => setFollowOpen(true) }] : []),
          ...(st === "done" && !delivers ? [{ id: "continue", label: "Continue as feature", run: () => continueAsFeature.mutate() }] : []),
          ...(!running ? [{ id: "rerun", label: "Rerun from…", run: () => setRetryOpen(true) }] : []),
          ...(["Activity", "Spec", "Tests", "Code changes", "Decisions"] as const).map((t) => ({ id: `tab:${t}`, label: `Show ${t}`, run: () => setTab(t) })),
        ],
  );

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
  const lowConf = decisions.filter(needsReview).length;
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
            <TypeBadge type={change.type} />
          </div>
          <p className="mt-1 text-sm text-ink-soft">
            {project.name}, branch <code className="font-mono text-[13px]">{change.branch || "…"}</code>
            {change.issueNumber != null && (
              <>
                {", "}
                <a href={change.issueUrl || undefined} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-draft hover:underline" title="The GitHub issue this change started from">
                  <Github size={13} aria-hidden /> Issue #{change.issueNumber}
                </a>
              </>
            )}
          </p>
          <ChangeLinks parent={data.parent} followUps={data.followUps} />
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
          {s === "done" && delivers && (
            <Button onClick={() => setFollowOpen(true)} title="Start a new change that builds on this one">
              <GitBranchPlus size={15} /> Follow up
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
        <div className={cn("mb-4 rounded-lg border px-4 py-3 text-sm", s === "failed" ? "border-fail/40 bg-fail-soft text-fail" : "border-wait/40 bg-wait-soft text-wait-ink")}>
          <p className="font-medium">{change.error}</p>
          {s === "needs_attention" && (
            <p className="mt-1 opacity-80">Check the Tests and Activity tabs, add an override or project note if the agents are missing context, then resume or rerun.</p>
          )}
          {gate === "tasks" && <p className="mt-1 opacity-80">Read the Spec tab, override any decision you disagree with, then approve.</p>}
        </div>
      )}
      {s === "done" && delivers && <DeliveryBanner change={change} base={project.baseBranch} unpushed={data.unpushed} />}
      {delivers && <SyncBanner detail={data} />}
      {s === "done" && delivers && <ChangeSummary detail={data} onOpenTab={setTab} />}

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
          {tab === "Tests" && <TestMatrix runs={testRuns} lockedFiles={data.lockedFiles} testLabels={data.testLabels} phaseRuns={runs} change={change} />}
          {tab === "Code changes" && <DiffView changeId={id} runs={runs} change={data.change} />}
          {tab === "Decisions" && <Decisions decisions={decisions} changeId={id} />}
        </div>
      </div>

      {followOpen && <NewChangeDialog open onClose={() => setFollowOpen(false)} project={project} parent={change} />}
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

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-1.5 whitespace-nowrap">
      <dt className="text-ink-faint">{label}</dt>
      <dd className="tabular-nums text-ink">{value}</dd>
    </div>
  );
}

/** "Follows up on …" and the change's own follow-ups, linked. */
function ChangeLinks({ parent, followUps }: { parent: ChangeLink | null; followUps: ChangeLink[] }) {
  if (!parent && !followUps.length) return null;
  return (
    <div className="mt-1.5 space-y-1 text-sm">
      {parent && (
        <p className="flex flex-wrap items-center gap-x-1.5 text-ink-soft">
          <CornerDownRight size={14} className="text-ink-faint" aria-hidden />
          Follows up on
          <Link to="/changes/$id" params={{ id: parent.id }} className="font-medium text-draft hover:underline">{parent.title}</Link>
          {parent.delivery !== "shipped" && <span className="text-ink-faint">· includes its commits, so delivering this change delivers it too</span>}
        </p>
      )}
      {followUps.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-soft">
          <span>Follow-ups:</span>
          {followUps.map((f) => (
            <span key={f.id} className="inline-flex items-center gap-1.5">
              <Link to="/changes/$id" params={{ id: f.id }} className="font-medium text-draft hover:underline">{f.title}</Link>
              <StatusPill status={f.status} />
              <DeliveryPill change={f} />
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** The steps a rerun can start from: the ones the change runs, plus Explore for a type that offers it as an option. */
function rerunPhases(change: Change): Phase[] {
  const phases = changePhases(change);
  return CHANGE_TYPE_PRESETS[change.type].explore === "option" && !phases.includes("explore") ? ["explore", ...phases] : phases;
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
        {rerunPhases(change).map((p) => (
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
