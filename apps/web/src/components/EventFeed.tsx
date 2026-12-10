import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { phaseLabel, type AgentEvent, type Change, type EventKind, type Phase, type PhaseRun } from "@specloop/shared";
import { AlertTriangle, ArrowDownUp, Brain, ChevronRight, CircleDot, FileCode2, FlaskConical, Layers, MessageSquareText, TerminalSquare, Wrench, XOctagon } from "lucide-react";
import { actionText, count, groupEvents, type FeedGroup, type FeedItem, type Order } from "../flow";
import { AGENT_LABEL } from "./status";
import { cn, duration, money, tokenHint, tokenText } from "./ui";

const ICON: Record<EventKind, { Icon: typeof Brain; cls: string }> = {
  status: { Icon: CircleDot, cls: "text-draft" },
  text: { Icon: MessageSquareText, cls: "text-ink" },
  thinking: { Icon: Brain, cls: "text-think" },
  tool: { Icon: Wrench, cls: "text-ink-soft" },
  command: { Icon: TerminalSquare, cls: "text-ink-soft" },
  file: { Icon: FileCode2, cls: "text-draft" },
  test: { Icon: FlaskConical, cls: "text-pass" },
  warning: { Icon: AlertTriangle, cls: "text-wait" },
  error: { Icon: XOctagon, cls: "text-fail" },
};

export function ActionIcon({ kind }: { kind: EventKind }) {
  const { Icon } = ICON[kind];
  return <Icon size={13} className="shrink-0 text-ink-faint" aria-hidden />;
}

const FILTERS = [
  { id: "all", label: "Everything", kinds: null },
  { id: "agent", label: "Agent messages", kinds: ["text", "thinking", "status"] },
  { id: "work", label: "Files and commands", kinds: ["file", "command", "tool"] },
  { id: "tests", label: "Tests", kinds: ["test"] },
  { id: "problems", label: "Problems", kinds: ["warning", "error"] },
] as const;

function EventRow({ e }: { e: AgentEvent }) {
  const [open, setOpen] = useState(e.kind === "text" || e.kind === "warning" || e.kind === "error" || (e.kind === "test" && e.title.startsWith("✗")));
  const { Icon, cls } = ICON[e.kind];
  const long = e.body.length > 0;
  const mono = e.kind === "command" || e.kind === "test" || e.kind === "file" || e.kind === "tool";
  const titleCls =
    e.kind === "test" && e.title.startsWith("✗") ? "text-fail" : e.kind === "test" && e.title.startsWith("✓") ? "text-pass" : e.kind === "error" ? "text-fail" : e.kind === "warning" ? "text-wait" : "text-ink";
  return (
    <li className="group grid grid-cols-[3.6rem_1.25rem_1fr] gap-x-2 py-1.5">
      <time className="pt-px text-right font-mono text-[11px] text-ink-faint tabular-nums">
        {new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}
      </time>
      <Icon size={15} className={cn("mt-0.5", cls)} aria-hidden />
      <div className="min-w-0">
        <button
          className={cn("text-left text-sm", long && "hover:underline decoration-rule-strong underline-offset-2", titleCls, e.kind === "status" && "font-medium")}
          onClick={() => long && setOpen(!open)}
          disabled={!long}
        >
          {e.kind === "command" ? actionText(e) : e.title}
          {!open && long && mono && e.title !== "Bash" && <span className="ml-2 font-mono text-xs text-ink-faint">{e.body.split("\n")[0].slice(0, 90)}</span>}
        </button>
        {open && long && (
          <pre
            className={cn(
              "mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed",
              mono || e.kind === "error" ? "rounded-md bg-console px-3 py-2 font-mono text-console-ink" : "font-sans text-ink-soft",
              e.kind === "thinking" && "italic",
            )}
          >
            {e.body}
          </pre>
        )}
      </div>
    </li>
  );
}

/** "12 commands, 3 files" in a row, opening to each of them. */
function FoldRow({ item }: { item: Extract<FeedItem, { type: "fold" }> }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="grid w-full grid-cols-[3.6rem_1.25rem_1fr] gap-x-2 rounded py-1.5 text-left hover:bg-rule/30">
        <span />
        <Layers size={15} className="mt-0.5 text-ink-faint" aria-hidden />
        <span className="flex min-w-0 items-baseline gap-2 text-sm text-ink-soft">
          <ChevronRight size={13} className={cn("shrink-0 self-center text-ink-faint transition-transform motion-reduce:transition-none", open && "rotate-90")} />
          {item.text}
        </span>
      </button>
      {open && (
        <ul className="ml-[4.6rem] border-l border-rule">
          {item.events.map((e) => (
            <EventRow key={e.id} e={e} />
          ))}
        </ul>
      )}
    </li>
  );
}

/** One run of a step: a line with its time and cost, opening to what happened. */
function RunGroup({ change, group, open, onToggle }: { change: Change; group: FeedGroup; open: boolean; onToggle: () => void }) {
  const { run, items, actions } = group;
  const finished = !!run && run.status !== "running";
  const summary = finished ? items.find((i) => i.type === "event" && i.event.kind === "status" && i.event.title.endsWith("finished")) : undefined;
  return (
    <section className="mb-1">
      {run && (
        <h4 className="sticky top-0 z-10 -mx-3 mb-0.5 border-b border-rule/70 bg-sheet/95 backdrop-blur">
          <button onClick={onToggle} className="flex w-full items-baseline gap-2 px-4 py-1.5 text-left text-sm hover:bg-rule/30" aria-expanded={open}>
            <ChevronRight size={14} className={cn("shrink-0 self-center text-ink-faint transition-transform motion-reduce:transition-none", open && "rotate-90")} />
            <span className="shrink-0 font-semibold">{run.phase === "tests" && run.agent === "system" ? "Red-before-green check" : phaseLabel(change, run.phase as Phase)}</span>
            {run.iteration > 0 && (run.phase === "implement" || run.phase === "verify" || run.phase === "review") && <span className="shrink-0 text-ink-soft">round {run.iteration}</span>}
            {run.status === "running" && <span className="text-xs text-draft">running</span>}
            {run.status === "failed" && <span className="text-xs text-fail">failed</span>}
            {!open && summary?.type === "event" && <span className="min-w-0 truncate text-xs text-ink-soft">{summary.event.body}</span>}
            <span className="ml-auto flex shrink-0 items-baseline gap-3 text-xs text-ink-faint tabular-nums">
              {finished && run.endedAt && <span>{duration(run.endedAt - run.startedAt)}</span>}
              {actions > 0 && <span>{count(actions, "action")}</span>}
              {run.tokensIn > 0 && <span className="hidden lg:inline" title={tokenHint(run)}>{tokenText(run)}</span>}
              {run.costUsd > 0 && <span className={cn("font-medium", run.costUsd >= 2 ? "text-wait" : "text-ink-soft")}>{money(run.costUsd)}</span>}
              <span className="hidden sm:inline">{`${AGENT_LABEL[run.agent]}${run.model ? ` ${run.model}` : ""}${run.effort ? `, ${run.effort}` : ""}`}</span>
            </span>
          </button>
        </h4>
      )}
      {(open || !run) && (
        <ul>
          {items.map((i) => (i.type === "fold" ? <FoldRow key={i.key} item={i} /> : <EventRow key={i.key} e={i.event} />))}
        </ul>
      )}
    </section>
  );
}

const ORDER_KEY = "specloop.activity.order";

/** Everything the change's runs did, one group per run. `phase` shows only that step's. */
export function EventFeed({ change, events, runs, phase, onShowAll }: { change: Change; events: AgentEvent[]; runs: PhaseRun[]; phase: Phase | null; onShowAll: () => void }) {
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["id"]>("all");
  const [order, setOrder] = useState<Order>(() => (localStorage.getItem(ORDER_KEY) === "oldest" ? "oldest" : "newest"));
  // Groups opened or closed by hand; the others follow the run going on.
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Scrolled away from the newest: what is being read stays where it is.
  const reading = useRef(false);
  const openGroups = useRef(new Set<string>());
  const heightBefore = box.current?.scrollHeight ?? 0;

  const groups = useMemo(() => {
    const kinds = FILTERS.find((x) => x.id === filter)!.kinds;
    return groupEvents(events, runs, { order, kinds, phase, folds: filter !== "work" });
  }, [events, runs, filter, order, phase]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (order === "oldest") {
      if (stick.current) el.scrollTop = el.scrollHeight;
    } else if (reading.current) el.scrollTop += el.scrollHeight - heightBefore; // New rows come in above.
  }, [events, runs]);
  // Another order, filter or step starts at its beginning.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.scrollTop = order === "oldest" ? el.scrollHeight : 0;
    stick.current = true;
    reading.current = false;
  }, [order, filter, phase]);

  const swap = () => {
    const next = order === "newest" ? "oldest" : "newest";
    localStorage.setItem(ORDER_KEY, next);
    setOrder(next);
  };

  // The run being read doesn't fold away when the next one starts.
  const isOpen = (g: FeedGroup) => chosen[g.key] ?? (g.latest || g.run?.status === "running" || filter !== "all" || (reading.current && openGroups.current.has(g.key)));
  const open = new Set(groups.filter(isOpen).map((g) => g.key));
  useEffect(() => void (openGroups.current = open));

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-1 border-b border-rule px-4 py-2">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            onClick={() => setFilter(f.id)}
            aria-pressed={filter === f.id}
            className={cn("rounded-full px-2.5 py-0.5 text-xs", filter === f.id ? "bg-ink text-sheet" : "text-ink-soft hover:bg-rule/60")}
          >
            {f.label}
          </button>
        ))}
        <button onClick={swap} className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-ink-soft hover:bg-rule/60" title="Change the order">
          <ArrowDownUp size={12} aria-hidden /> {order === "newest" ? "Newest first" : "Oldest first"}
        </button>
      </div>
      {phase && (
        <p className="flex items-center gap-2 border-b border-rule bg-draft-soft/60 px-4 py-1.5 text-xs">
          <span>Only <b className="font-semibold">{phaseLabel(change, phase)}</b></span>
          <button onClick={onShowAll} className="text-draft hover:underline">Show all</button>
        </p>
      )}
      <div
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          reading.current = order === "newest" && el.scrollTop > 0;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-2 [overflow-anchor:none]"
      >
        {!groups.length && <p className="px-2 py-8 text-center text-sm text-ink-faint">{events.length ? "Nothing of this kind." : "Nothing here yet. Agent activity streams in as it happens."}</p>}
        {groups.map((g) => (
          <RunGroup key={g.key} change={change} group={g} open={open.has(g.key)} onToggle={() => setChosen((c) => ({ ...c, [g.key]: !open.has(g.key) }))} />
        ))}
      </div>
    </div>
  );
}
