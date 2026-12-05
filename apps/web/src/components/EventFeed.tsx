import { useEffect, useMemo, useRef, useState } from "react";
import { PHASE_LABEL, type AgentEvent, type EventKind, type Phase, type PhaseRun } from "@specloop/shared";
import { AlertTriangle, Brain, CircleDot, FileCode2, FlaskConical, MessageSquareText, TerminalSquare, Wrench, XOctagon } from "lucide-react";
import { AGENT_LABEL } from "./status";
import { cn } from "./ui";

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
          {e.title}
          {!open && long && mono && <span className="ml-2 font-mono text-xs text-ink-faint">{e.body.split("\n")[0].slice(0, 90)}</span>}
        </button>
        {open && long && (
          <pre
            className={cn(
              "mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed",
              mono || e.kind === "error" ? "rounded-md bg-ink px-3 py-2 font-mono text-[#dfe7f0]" : "font-sans text-ink-soft",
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

export function EventFeed({ events, runs }: { events: AgentEvent[]; runs: PhaseRun[] }) {
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["id"]>("all");
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const runById = useMemo(() => new Map(runs.map((r) => [r.id, r])), [runs]);

  const shown = useMemo(() => {
    const f = FILTERS.find((x) => x.id === filter)!;
    return f.kinds ? events.filter((e) => (f.kinds as readonly string[]).includes(e.kind)) : events;
  }, [events, filter]);

  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

  const groups: { run: PhaseRun | undefined; items: AgentEvent[] }[] = [];
  for (const e of shown) {
    const last = groups[groups.length - 1];
    if (last && last.run?.id === (e.phaseRunId ?? undefined)) last.items.push(e);
    else groups.push({ run: e.phaseRunId ? runById.get(e.phaseRunId) : undefined, items: [e] });
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap gap-1 border-b border-rule px-4 py-2">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            onClick={() => setFilter(f.id)}
            className={cn("rounded-full px-2.5 py-0.5 text-xs", filter === f.id ? "bg-ink text-white" : "text-ink-soft hover:bg-rule/60")}
          >
            {f.label}
          </button>
        ))}
      </div>
      <div
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-2"
      >
        {!shown.length && <p className="px-2 py-8 text-center text-sm text-ink-faint">Nothing here yet. Agent activity streams in as it happens.</p>}
        {groups.map((g, i) => (
          <section key={i} className="mb-1">
            {g.run && (
              <h4 className="sticky top-0 z-10 -mx-3 mb-0.5 flex items-baseline gap-2 border-b border-rule/70 bg-sheet/95 px-4 py-1.5 text-sm backdrop-blur">
                <span className="font-semibold">{PHASE_LABEL[g.run.phase as Phase]}</span>
                {g.run.iteration > 0 && (g.run.phase === "implement" || g.run.phase === "verify" || g.run.phase === "review") && (
                  <span className="text-ink-soft">round {g.run.iteration}</span>
                )}
                <span className="ml-auto text-xs text-ink-faint">
                  {AGENT_LABEL[g.run.agent]}
                  {g.run.model ? ` ${g.run.model}` : ""}
                  {g.run.effort ? `, ${g.run.effort} effort` : ""}
                </span>
              </h4>
            )}
            <ul>
              {g.items.map((e) => (
                <EventRow key={e.id} e={e} />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
