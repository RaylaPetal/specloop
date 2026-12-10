import type { Phase } from "@specloop/shared";
import { Check, CornerLeftUp, Hand, UserCheck } from "lucide-react";
import type { Flow, FlowGate, FlowStep, NodeState } from "../flow";
import { cn, duration, money } from "./ui";

const DOT: Record<NodeState, string> = {
  done: "border-pass bg-pass text-white",
  running: "border-draft bg-draft",
  waiting: "border-wait bg-wait text-white",
  failed: "border-fail bg-fail text-white",
  todo: "border-rule-strong bg-sheet",
};
const BOX: Record<NodeState, string> = {
  done: "border-rule bg-card",
  running: "border-draft bg-draft-soft",
  waiting: "border-wait bg-wait-soft",
  failed: "border-fail bg-fail-soft",
  todo: "border-dashed border-rule-strong",
};
const WORD: Record<NodeState, string> = { done: "text-pass-ink", running: "text-draft", waiting: "text-wait-ink", failed: "text-fail", todo: "text-ink-faint" };

function StepBox({ step, selected, onSelect }: { step: FlowStep; selected: boolean; onSelect: () => void }) {
  const facts = [step.ms !== null && duration(step.ms), step.cost !== null && money(step.cost)].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={!step.runs}
      aria-pressed={selected}
      aria-current={step.current ? "step" : undefined}
      title={`${step.by}${step.runs > 1 ? `. ${step.runs} runs` : ""}${step.runs ? ". Choose to show only its activity" : ""}`}
      className={cn(
        "min-w-[7.5rem] flex-1 rounded-lg border px-2.5 py-1.5 text-left enabled:hover:border-ink-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-draft",
        BOX[step.state],
        step.current && step.state === "todo" && "border-solid border-ink-faint bg-card",
        selected && "ring-2 ring-draft",
      )}
    >
      <span className="flex items-center gap-1.5">
        <span className={cn("relative grid size-4 shrink-0 place-items-center rounded-full border-2", DOT[step.state])} aria-hidden>
          {step.state === "running" && <span className="absolute inset-0 animate-ping rounded-full bg-draft/60 motion-reduce:hidden" />}
          {step.state === "done" && <Check size={10} strokeWidth={3.5} />}
          {(step.state === "waiting" || step.state === "failed") && <span className="text-[10px] font-bold leading-none">!</span>}
        </span>
        <span className={cn("whitespace-nowrap text-[13px]", step.state === "todo" && !step.current ? "text-ink-soft" : "font-medium text-ink")}>{step.label}</span>
      </span>
      <span className="mt-0.5 flex justify-between gap-2 whitespace-nowrap pl-[1.375rem] text-[11px] tabular-nums">
        <span className={WORD[step.state]}>{step.word}</span>
        {facts && <span className="text-ink-soft">{facts}</span>}
      </span>
    </button>
  );
}

function GateMark({ gate }: { gate: FlowGate }) {
  const Icon = gate.state === "done" ? UserCheck : Hand;
  return (
    <span
      title={`${gate.label}: ${gate.word.toLowerCase()}`}
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px]",
        gate.state === "waiting" ? "border-wait bg-wait-soft font-medium text-wait-ink" : gate.state === "done" ? "border-rule bg-card text-ink-soft" : "border-dashed border-rule-strong text-ink-faint",
      )}
    >
      <Icon size={11} aria-hidden /> {gate.label}
      <span className={cn(gate.state !== "waiting" && "sr-only")}>· {gate.word}</span>
    </span>
  );
}

/** The change's steps and checkpoints in order, in rows as wide as the page, with the fix loop's way back under its steps. */
export function FlowChart({ flow, selected, onSelect }: { flow: Flow; selected: Phase | null; onSelect: (p: Phase | null) => void }) {
  const from = flow.nodes.findIndex((n) => n.kind === "step" && n.phase === "implement");
  const node = (n: FlowStep | FlowGate, first: boolean) => (
    <li key={n.kind === "step" ? n.phase : n.gate} className={cn("flex min-h-[3.25rem] items-center", n.kind === "step" && "grow")}>
      {!first && <span aria-hidden className={cn("mx-1 w-3 shrink-0 border-t sm:w-4", n.state === "todo" ? "border-dashed border-rule-strong" : "border-ink-soft")} />}
      {n.kind === "step" ? <StepBox step={n} selected={selected === n.phase} onSelect={() => onSelect(selected === n.phase ? null : n.phase)} /> : <GateMark gate={n} />}
    </li>
  );
  const before = from < 0 ? flow.nodes : flow.nodes.slice(0, from);
  return (
    <ol className="flex flex-wrap items-start gap-y-2.5" aria-label="Steps of this change">
      {before.map((n, i) => node(n, i === 0))}
      {from >= 0 && (
        <li className="grow">
          <ol className="flex flex-wrap gap-y-2.5">{flow.nodes.slice(from).map((n, i) => node(n, from + i === 0))}</ol>
          {flow.loop && (
            <div className="relative mx-[16%] mb-1 mt-1 flex h-4 justify-center rounded-b-md border-x border-b border-dashed border-draft/60">
              <CornerLeftUp size={12} className="absolute -left-[7px] -top-1.5 text-draft" aria-hidden />
              <span className="translate-y-1.5 self-end rounded-full bg-draft-soft px-2 text-[11px] font-medium leading-4 tabular-nums text-draft" title="When Verify or Review finds a problem, the change goes back to Implement">
                {flow.loop.text}
              </span>
            </div>
          )}
        </li>
      )}
    </ol>
  );
}
