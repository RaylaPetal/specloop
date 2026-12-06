import { Fragment } from "react";
import { changePhases, gateOf, PHASE_LABEL, skippedPhases, type Change, type Gate, type Phase } from "@specloop/shared";
import { Check, RotateCcw } from "lucide-react";
import { TypeBadge } from "./ChangeType";
import { AGENT_LABEL } from "./status";
import { cn } from "./ui";

type State = "done" | "active" | "stuck" | "failed" | "todo";

/** At a checkpoint the phase waiting on the human is the one just finished, not the next one. */
const GATE_PHASE: Record<Gate, Phase> = { exploration: "explore", proposal: "propose", tasks: "tasks", sync: "verify" };

function stationState(change: Change, phases: Phase[], i: number): State {
  const gate = gateOf(change);
  const cur = phases.indexOf(gate ? GATE_PHASE[gate] : change.phase);
  if (change.status === "done") return "done";
  if (i < cur) return "done";
  if (i > cur) return "todo";
  if (change.status === "running" || change.status === "queued") return "active";
  if (change.status === "failed") return "failed";
  if (change.status === "needs_attention" || change.status === "awaiting_approval") return "stuck";
  return "todo";
}

const DOT: Record<State, string> = {
  done: "border-pass bg-pass text-white",
  active: "border-draft bg-draft",
  stuck: "border-wait bg-wait text-white",
  failed: "border-fail bg-fail text-white",
  todo: "border-rule-strong bg-sheet",
};

function subtitle(change: Change, p: Phase) {
  if (p === "verify") return `Runs the full suite ${change.pipeline.loop.consistencyRuns}× in a row`;
  const cfg = change.pipeline.phases[p as Exclude<Phase, "verify">];
  if (!cfg) return "";
  return `${AGENT_LABEL[cfg.agent]}${cfg.model ? ` ${cfg.model}` : ""}, ${cfg.effort} effort`;
}

/**
 * Compact one-line pipeline: the change's type, a dot per step it runs, the current one highlighted, the fix-loop round
 * beside Implement, and the steps its type skips.
 */
export function PipelineStrip({ change, onSelect }: { change: Change; onSelect?: (p: Phase) => void }) {
  const phases = changePhases(change);
  const skipped = skippedPhases(change);
  const max = change.pipeline.loop.maxIterations;

  return (
    <ol className="flex min-w-max items-center gap-1.5 py-2.5" aria-label={`Pipeline, currently at ${PHASE_LABEL[change.phase]}`}>
      <li className="mr-1 shrink-0">
        <TypeBadge type={change.type} />
      </li>
      {phases.map((p, i) => {
        const s = stationState(change, phases, i);
        const prev = i > 0 ? stationState(change, phases, i - 1) : null;
        return (
          <Fragment key={p}>
            {prev && <li aria-hidden className={cn("h-px min-w-3 flex-1", prev === "done" && s !== "todo" ? "bg-ink" : "border-t border-dashed border-rule-strong")} />}
            <li title={subtitle(change, p)} onClick={() => onSelect?.(p)} className={cn("flex shrink-0 items-center gap-1.5", onSelect && "cursor-pointer")}>
              <span className={cn("relative grid size-4 place-items-center rounded-full border-2", DOT[s])}>
                {s === "active" && <span className="absolute inset-0 animate-ping rounded-full bg-draft/60 motion-reduce:hidden" />}
                {s === "done" && <Check size={10} strokeWidth={3.5} />}
                {(s === "stuck" || s === "failed") && <span className="text-[10px] font-bold leading-none">!</span>}
              </span>
              <span className={cn("text-[13px]", s === "todo" ? "text-ink-faint" : "text-ink", (s === "active" || s === "stuck") && "font-semibold")}>
                {PHASE_LABEL[p]}
              </span>
              {p === "implement" && change.iteration > 0 && (
                <span className="inline-flex items-center gap-0.5 rounded-full bg-draft-soft px-1.5 py-px text-[11px] font-medium tabular-nums text-draft" title={`Fix loop: implement → verify → review, up to ${max} rounds`}>
                  <RotateCcw size={10} /> {change.iteration}/{max}
                </span>
              )}
            </li>
          </Fragment>
        );
      })}
      {skipped.length > 0 && (
        <li className="ml-2 shrink-0 text-[12px] text-ink-faint" title="Steps this change type doesn't run">
          skips {skipped.map((p) => PHASE_LABEL[p]).join(", ")}
        </li>
      )}
    </ol>
  );
}
