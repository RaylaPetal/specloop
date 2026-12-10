import { useState } from "react";
import { phaseLabel, type AgentEvent, type Change, type LastStep, type PhaseRun, type TaskProgress } from "@specloop/shared";
import { ChevronDown } from "lucide-react";
import { actionText, recentActions } from "../flow";
import { ActionIcon } from "./EventFeed";
import { cn, duration } from "./ui";

const KEY = "specloop.now.recent";

/** What the agent of a running change is doing, and its latest actions. Stays in view while the page scrolls. */
export function NowPanel({ change, runs, events, step, tasks, now }: { change: Change; runs: PhaseRun[]; events: AgentEvent[]; step: LastStep | null; tasks: TaskProgress | null; now: number }) {
  const [open, setOpen] = useState(() => localStorage.getItem(KEY) !== "hidden");
  const run = runs.filter((r) => r.status === "running").at(-1);
  const recent = open ? recentActions(events, step) : [];
  const toggle = () => {
    localStorage.setItem(KEY, open ? "hidden" : "shown");
    setOpen(!open);
  };
  return (
    <section aria-label="What is happening now" className="sticky top-0 z-20 -mx-4 mb-4 border-y border-rule bg-sheet/95 px-4 py-2 backdrop-blur sm:-mx-8 sm:px-8">
      <div className="flex items-center gap-x-3 text-sm">
        <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-draft motion-reduce:animate-none" aria-hidden />
        <span className="shrink-0 font-semibold">{phaseLabel(change, change.phase)}</span>
        <span className="flex min-w-0 flex-1 items-center gap-1.5" title={step?.title}>
          {step && <ActionIcon kind={step.kind} />}
          <span className={cn("truncate", step ? "text-ink" : "text-ink-faint")}>{step?.title ?? (change.phase === "verify" ? "Running the test suite" : "Working…")}</span>
        </span>
        <span className="flex shrink-0 items-center gap-3 text-xs tabular-nums text-ink-soft">
          {tasks && <span className="hidden sm:inline">{tasks.done} of {tasks.total} tasks</span>}
          {run && <span title="How long this step has been running">{duration(Math.max(0, now - run.startedAt))}</span>}
          <button onClick={toggle} aria-expanded={open} className="inline-flex items-center gap-0.5 rounded px-1 hover:text-ink" title={open ? "Hide the latest actions" : "Show the latest actions"}>
            Latest <ChevronDown size={13} className={cn("transition-transform motion-reduce:transition-none", open && "rotate-180")} />
          </button>
        </span>
      </div>
      {recent.length > 0 && (
        <ol aria-label="Latest actions" className="mt-1.5 space-y-0.5 border-l-2 border-rule pl-3 text-xs text-ink-soft">
          {recent.map((e) => (
            <li key={e.id} className="flex items-center gap-1.5">
              <ActionIcon kind={e.kind} />
              <span className="min-w-0 flex-1 truncate" title={e.kind === "command" ? e.body || e.title : actionText(e)}>{actionText(e)}</span>
              <span className="shrink-0 tabular-nums text-ink-faint">{duration(Math.max(0, now - e.ts))} ago</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
