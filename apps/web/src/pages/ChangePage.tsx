import { useEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CHANGE_TYPE_PRESETS, changePhases, gateOf, isPlanning, needsReview, phaseLabel, PIPELINE, type Change, type ChangeLink, type Phase, type RoundLimit } from "@specloop/shared";
import { ArrowLeft, Check, CornerDownRight, GitBranchPlus, Github, Pause, Play, RotateCcw, Trash2, X } from "lucide-react";
import { api, useChangeStream } from "../api";
import { Checkpoint } from "../components/Checkpoint";
import { DeliveryBanner } from "../components/Delivery";
import { SyncBanner } from "../components/Sync";
import { ChangeSummary } from "../components/Summary";
import { Decisions, DiffView, SpecDocs } from "../components/DocViews";
import { EventFeed } from "../components/EventFeed";
import { OpenButton } from "../components/OpenButton";
import { FlowChart } from "../components/FlowChart";
import { NowPanel } from "../components/NowPanel";
import { flowOf } from "../flow";
import { StatusPill } from "../components/status";
import { DepthBadge, TypeBadge } from "../components/ChangeType";
import { DeliveryPill } from "../components/Delivery";
import { NewChangeDialog } from "./Board";
import { usePaletteActions } from "../components/Keys";
import { TestMatrix } from "../components/TestMatrix";
import { Button, cn, Dialog, duration, money, Select, Textarea, tokenHint, tokenText } from "../components/ui";

const TABS = ["Activity", "Spec", "Tests", "Code changes", "Decisions"] as const;
export type Tab = (typeof TABS)[number];

/** `?tab=` opens the change page on a given tab (the inbox opens decisions on Decisions). */
export function changeSearch(s: Record<string, unknown>): { tab?: Tab } {
  return { tab: (TABS as readonly unknown[]).includes(s.tab) ? (s.tab as Tab) : undefined };
}

export function ChangePage({ id, initialTab }: { id: string; initialTab?: Tab }) {
  const qc = useQueryClient();
  const { events, step: liveStep } = useChangeStream(id);
  const { data, error } = useQuery({ queryKey: ["change", id], queryFn: () => api.change(id) });
  const [tab, setTab] = useState<Tab>(initialTab ?? "Activity");
  // Chosen in the flow: Activity shows only this step.
  const [only, setOnly] = useState<Phase | null>(null);
  const [doc, setDoc] = useState<string | undefined>();
  const [retryOpen, setRetryOpen] = useState(false);
  const [delOpen, setDelOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [followOpen, setFollowOpen] = useState(false);
  const [now, setNow] = useState(Date.now());

  const running = data?.change.status === "running" || data?.change.status === "queued";
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);

  // Tasks get ticked in a file, which sends no event of its own.
  useEffect(() => {
    if (data?.change.status !== "running") return;
    const t = setInterval(() => void qc.invalidateQueries({ queryKey: ["change", id] }), 10_000);
    return () => clearInterval(t);
  }, [data?.change.status, id, qc]);

  const act = useMutation({
    mutationFn: (a: "pause" | "resume" | "cancel" | "approve") => api.action(id, a),
    onSettled: () => qc.invalidateQueries({ queryKey: ["change", id] }),
  });
  const continueAsFeature = useMutation({
    mutationFn: () => api.continueAsFeature(id, ""),
    onSettled: () => qc.invalidateQueries({ queryKey: ["change", id] }),
  });

  // A change with documents on the base branch asks what to do with them.
  const published = !!data && data.change.specsOnBase && !!data.change.worktreePath && data.change.delivery !== "shipped";
  const stop = () => (published ? setStopOpen(true) : act.mutate("cancel"));

  // What the command palette offers for this change right now.
  const st = data?.change.status;
  const g = data ? gateOf(data.change) : null;
  // A spike has nothing to deliver: no follow-ups, PR, apply or sync. Done, it can go on as a feature.
  const delivers = data ? CHANGE_TYPE_PRESETS[data.change.type].delivers : true;
  usePaletteActions(
    !data
      ? []
      : [
          ...(g === "proposal" ? [{ id: "approve", label: data.change.depth === "quick" ? "Accept the spec" : "Accept the proposal", run: () => act.mutate("approve") }] : []),
          ...(g === "tasks" ? [{ id: "approve", label: "Approve spec", run: () => act.mutate("approve") }] : []),
          ...(g === "sync" ? [{ id: "approve", label: "Resolved, continue the sync", run: () => act.mutate("approve") }] : []),
          ...(running ? [{ id: "pause", label: "Pause", run: () => act.mutate("pause") }, { id: "cancel", label: "Stop", run: stop }] : []),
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
  // The stream is ahead of the page's data, except after it was interrupted.
  const step = liveStep === undefined || (liveStep && data.lastStep && data.lastStep.at > liveStep.at) ? data.lastStep : liveStep;
  const openTab = (t: Tab, file?: string) => {
    setDoc(file);
    setTab(t);
  };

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
            <DepthBadge depth={change.depth} />
          </div>
          <p className="mt-1 text-sm text-ink-soft">
            {project.name},{" "}
            {isPlanning(change) ? (
              <span title={`The spec is committed to ${project.baseBranch}. The change gets its own branch when the acceptance tests start.`}>
                planning on <code className="font-mono text-[13px]">{project.baseBranch}</code>
              </span>
            ) : (
              <>branch <code className="font-mono text-[13px]">{change.branch || "…"}</code></>
            )}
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
          {["paused", "needs_attention", "failed", "cancelled"].includes(s) && !data.roundLimit && (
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
            <Button variant="danger" onClick={stop}>
              <X size={15} /> Stop
            </Button>
          ) : (
            <Button variant="quiet" onClick={() => setDelOpen(true)} aria-label="Delete change">
              <Trash2 size={15} />
            </Button>
          )}
        </div>
      </header>

      {data.roundLimit && <RoundLimitBanner change={change} limit={data.roundLimit} onCancel={stop} />}
      {(s === "needs_attention" || s === "failed" || gate === "tasks") && change.error && !data.roundLimit && (
        <div className={cn("mb-4 rounded-lg border px-4 py-3 text-sm", s === "failed" ? "border-fail/40 bg-fail-soft text-fail" : "border-wait/40 bg-wait-soft text-wait-ink")}>
          <p className="font-medium">{change.error}</p>
          {s === "needs_attention" && (
            <p className="mt-1 opacity-80">Check the Tests and Activity tabs, add an override or project note if the agents are missing context, then resume or rerun.</p>
          )}
          {gate === "tasks" && <p className="mt-1 opacity-80">Read the Spec tab, override any decision you disagree with, then approve.</p>}
        </div>
      )}
      {s === "done" && delivers && <DeliveryBanner change={change} base={project.baseBranch} unpushed={data.unpushed} baseSpecCommits={data.baseSpecCommits} />}
      {delivers && <SyncBanner detail={data} />}
      {s === "done" && delivers && <ChangeSummary detail={data} onOpenTab={setTab} />}

      <section aria-label="Progress" className="mb-4 rounded-xl border border-rule bg-sheet px-4 py-3">
        <FlowChart
          flow={flowOf(data, now)}
          selected={only}
          onSelect={(p) => {
            setOnly(p);
            if (p) openTab("Activity");
          }}
        />
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-soft">
          {data.taskProgress && (
            <button onClick={() => openTab("Spec", "tasks.md")} className="flex items-center gap-2 text-draft hover:underline" title="Open the task list">
              <span className="h-1.5 w-20 overflow-hidden rounded-full bg-rule" aria-hidden>
                <span className="block h-full rounded-full bg-draft" style={{ width: `${(100 * data.taskProgress.done) / data.taskProgress.total}%` }} />
              </span>
              <span className="tabular-nums">{data.taskProgress.done} of {data.taskProgress.total} tasks</span>
            </button>
          )}
          <dl className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <Stat label="Cost" value={change.costUsd ? money(change.costUsd) : "n/a"} />
            <Stat label="Tokens" value={tokenText(change)} title={tokenHint(change)} />
            <Stat label="Elapsed" value={duration(end - change.createdAt)} />
            <Stat label="Test runs" value={String(testRuns.length)} />
          </dl>
        </div>
      </section>

      {s === "running" && <NowPanel change={change} runs={runs} events={events} step={step} tasks={data.taskProgress} now={now} />}

      <Checkpoint detail={data} onOpenTab={setTab} />

      <div className="flex min-h-[32rem] flex-1 flex-col rounded-xl border border-rule bg-sheet">
        <nav className="flex flex-wrap gap-x-1 border-b border-rule px-3">
          {TABS.map((t) => (
            <button
              key={t}
              onClick={() => openTab(t)}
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
          {tab === "Activity" && <div className="h-[max(28rem,70vh)]"><EventFeed change={change} events={events} runs={runs} phase={only} onShowAll={() => setOnly(null)} /></div>}
          {tab === "Spec" && <SpecDocs key={doc} changeId={id} initial={doc} />}
          {tab === "Tests" && <TestMatrix runs={testRuns} lockedFiles={data.lockedFiles} testLabels={data.testLabels} phaseRuns={runs} change={change} />}
          {tab === "Code changes" && <DiffView changeId={id} runs={runs} change={data.change} />}
          {tab === "Decisions" && <Decisions decisions={decisions} changeId={id} />}
        </div>
      </div>

      {followOpen && <NewChangeDialog open onClose={() => setFollowOpen(false)} project={project} parent={change} />}
      <RetryDialog open={retryOpen} onClose={() => setRetryOpen(false)} id={id} current={change.phase} change={change} />
      {delOpen && <DeleteDialog onClose={() => setDelOpen(false)} change={change} base={project.baseBranch} published={published} />}
      {stopOpen && <StopDialog onClose={() => setStopOpen(false)} change={change} base={project.baseBranch} />}
    </div>
  );
}

function RemoveSpec({ change, base, checked, onChange }: { change: Change; base: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="mt-4 flex cursor-pointer items-start gap-2 text-sm">
      <input type="checkbox" className="mt-1 accent-draft" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="block font-medium">Also remove its spec from {base}</span>
        <span className="block text-xs text-ink-faint">
          A commit on your local {base} that deletes only <code className="font-mono">openspec/changes/{change.slug}</code>
        </span>
      </span>
    </label>
  );
}

function DeleteDialog({ onClose, change, base, published }: { onClose: () => void; change: Change; base: string; published: boolean }) {
  const nav = useNavigate();
  const [removeSpec, setRemoveSpec] = useState(false);
  const del = useMutation({ mutationFn: (deleteBranch: boolean) => api.deleteChange(change.id, { deleteBranch, removeSpec }), onSuccess: () => void nav({ to: "/" }) });
  return (
    <Dialog open onClose={onClose} title="Delete this change?">
      <p className="text-sm text-ink-soft">This removes its worktree and history from Specloop.</p>
      {published && <RemoveSpec change={change} base={base} checked={removeSpec} onChange={setRemoveSpec} />}
      {del.error && <p role="alert" className="mt-3 text-sm text-fail">{del.error.message}</p>}
      <div className="mt-5 flex justify-end gap-2">
        {change.branch ? (
          <>
            <Button onClick={() => del.mutate(false)} disabled={del.isPending}>Delete, keep branch</Button>
            <Button variant="danger" onClick={() => del.mutate(true)} disabled={del.isPending}>Delete with branch</Button>
          </>
        ) : (
          <Button variant="danger" onClick={() => del.mutate(false)} disabled={del.isPending}>Delete</Button>
        )}
      </div>
    </Dialog>
  );
}

function StopDialog({ onClose, change, base }: { onClose: () => void; change: Change; base: string }) {
  const qc = useQueryClient();
  const [removeSpec, setRemoveSpec] = useState(false);
  const stop = useMutation({
    mutationFn: () => api.action(change.id, "cancel", { removeSpec }),
    onSuccess: onClose,
    onSettled: () => qc.invalidateQueries({ queryKey: ["change", change.id] }),
  });
  return (
    <Dialog open onClose={onClose} title="Stop this change?">
      <p className="text-sm text-ink-soft">The agents stop now. You can resume it later from where it was.</p>
      <RemoveSpec change={change} base={base} checked={removeSpec} onChange={setRemoveSpec} />
      {stop.error && <p role="alert" className="mt-3 text-sm text-fail">{stop.error.message}</p>}
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="quiet" onClick={onClose}>Keep running</Button>
        <Button variant="danger" onClick={() => stop.mutate()} disabled={stop.isPending}>Stop</Button>
      </div>
    </Dialog>
  );
}

function Stat({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div title={title} className="flex items-baseline gap-1.5 whitespace-nowrap">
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
  return CHANGE_TYPE_PRESETS[change.type].explore === "option" && change.depth === "full" && !phases.includes("explore") ? ["explore", ...phases] : phases;
}

/**
 * The change used all its fix rounds. Resume would only run the same step into the same limit, so the banner offers
 * what can actually move it on: finish it (when the tests pass), allow one more round, or cancel it.
 */
function RoundLimitBanner({ change, limit, onCancel }: { change: Change; limit: RoundLimit; onCancel: () => void }) {
  const qc = useQueryClient();
  const [moreOpen, setMoreOpen] = useState(false);
  const finish = useMutation({
    mutationFn: () => api.action(change.id, "finish"),
    onSettled: () => qc.invalidateQueries({ queryKey: ["change", change.id] }),
  });
  const review = limit === "review";
  return (
    <div className="mb-4 rounded-lg border border-wait/40 bg-wait-soft px-4 py-3 text-sm text-wait-ink">
      <p className="font-medium">{change.error}</p>
      <p className="mt-1 opacity-80">
        {review
          ? "The code works as tested. Finish it as is: the reviewer's open issues stay on the Code changes tab as comments, to fix later or send as a review round. Or let it try one more round."
          : "Look at the Tests tab for what still fails. Give it one more round (tell it what it's missing, if you can), rerun from an earlier step, or cancel it."}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {review && (
          <Button variant="primary" onClick={() => finish.mutate()} disabled={finish.isPending}>
            <Check size={15} /> Finish as is
          </Button>
        )}
        <Button variant={review ? "outline" : "primary"} onClick={() => setMoreOpen(true)}>
          <Play size={15} /> One more round
        </Button>
        <Button variant="outline" onClick={onCancel}>
          <X size={15} /> Cancel change
        </Button>
      </div>
      {finish.error && <p className="mt-2 text-fail">{(finish.error as Error).message}</p>}
      <OneMoreRoundDialog open={moreOpen} onClose={() => setMoreOpen(false)} change={change} limit={limit} />
    </div>
  );
}

function OneMoreRoundDialog({ open, onClose, change, limit }: { open: boolean; onClose: () => void; change: Change; limit: RoundLimit }) {
  const qc = useQueryClient();
  const [instruction, setInstruction] = useState("");
  useEffect(() => setInstruction(""), [open]);
  return (
    <Dialog open={open} onClose={onClose} title="One more fix round">
      <p className="text-sm text-ink-soft">
        {limit === "review"
          ? "The implement agent fixes what the last review asked for, then the tests run and the reviewer checks those fixes. If it still asks for changes, the change stops here again."
          : "The implement agent gets the failing tests again, then they run again. If they still fail, the change stops here again."}
      </p>
      <label className="mt-4 block">
        <span className="mb-1 block text-sm font-medium">Anything it should know? <span className="font-normal text-ink-faint">(optional)</span></span>
        <Textarea rows={4} value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder="Only fix the restraint lookup; leave the config sync as it is…" />
        <span className="mt-1 block text-xs text-ink-faint">Every later step of this change sees it, and it overrides what was decided before.</span>
      </label>
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="quiet" onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          onClick={async () => {
            await api.action(change.id, "one-more-round", { instruction });
            await qc.invalidateQueries({ queryKey: ["change", change.id] });
            onClose();
          }}
        >
          Run one more round
        </Button>
      </div>
    </Dialog>
  );
}

function RetryDialog({ open, onClose, id, current, change }: { open: boolean; onClose: () => void; id: string; current: Phase; change: Change }) {
  const qc = useQueryClient();
  const [phase, setPhase] = useState<Phase>(current);
  const [instruction, setInstruction] = useState("");
  const [asFull, setAsFull] = useState(false);
  useEffect(() => {
    setPhase(current);
    setInstruction("");
    setAsFull(false);
  }, [current, open]);
  // Only a whole new run can take the separate steps.
  const canBeFull = change.depth === "quick" && phase === changePhases(change)[0];
  const resetsLock = PIPELINE.indexOf(phase) <= PIPELINE.indexOf("tests");
  return (
    <Dialog open={open} onClose={onClose} title="Rerun from a step">
      <Select value={phase} onChange={(e) => setPhase(e.target.value as Phase)}>
        {rerunPhases(change).map((p) => (
          <option key={p} value={p}>{phaseLabel(change, p)}</option>
        ))}
      </Select>
      <p className="mt-3 text-sm text-ink-soft">
        {resetsLock
          ? "Later steps run again, and the acceptance tests are rewritten and locked again. Existing commits stay on the branch."
          : "Keeps the locked tests and continues the fix loop from this step."}
      </p>
      {canBeFull && (
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1 accent-draft" checked={asFull} onChange={(e) => setAsFull(e.target.checked)} />
          <span>
            <span className="block font-medium">Run as Full</span>
            <span className="block text-xs text-ink-faint">
              Proposal, specs, design and tasks as separate steps, with your usual effort settings. Starts from the documents already written.
            </span>
          </span>
        </label>
      )}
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
            await api.retry(id, phase, instruction, canBeFull && asFull ? "full" : undefined);
            void qc.invalidateQueries({ queryKey: ["change", id] });
            onClose();
          }}
        >
          {canBeFull && asFull ? "Run as Full" : `Rerun from ${phaseLabel(change, phase)}`}
        </Button>
      </div>
    </Dialog>
  );
}
