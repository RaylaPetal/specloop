// What the change page shows of a run: its steps as a flow, the agent's actions, and Activity in groups. Pure functions
// of data the page already has.
import {
  CHANGE_TYPE_PRESETS,
  changePhases,
  gateOf,
  phaseLabel,
  stopsAtProposal,
  type AgentEvent,
  type AgentPhase,
  type Change,
  type ChangeDetail,
  type EventKind,
  type Gate,
  type LastStep,
  type Phase,
  type PhaseRun,
} from "@specloop/shared";
import { AGENT_LABEL } from "./components/status";

export type NodeState = "done" | "running" | "waiting" | "failed" | "todo";

export interface FlowStep {
  kind: "step";
  phase: Phase;
  label: string;
  /** Who does it. */
  by: string;
  state: NodeState;
  /** The state in words. */
  word: string;
  /** Where the change is, also while it doesn't run (queued, paused, stopped). */
  current: boolean;
  /** Over all its runs; null when it hasn't run. */
  ms: number | null;
  /** Null when no cost was reported. */
  cost: number | null;
  runs: number;
}
export interface FlowGate {
  kind: "gate";
  gate: Gate;
  label: string;
  state: "done" | "waiting" | "todo";
  word: string;
}
export interface Flow {
  nodes: (FlowStep | FlowGate)[];
  /** The way back from Verify and Review to Implement, once a round has started. */
  loop: { round: number; text: string } | null;
}

const GATE_AFTER: Record<Exclude<Gate, "sync">, Phase> = { exploration: "explore", proposal: "propose", tasks: "tasks" };

const CURRENT: Record<Change["status"], [NodeState, string]> = {
  queued: ["todo", "Queued"],
  running: ["running", "Running"],
  awaiting_approval: ["waiting", "Waiting for you"],
  needs_attention: ["waiting", "Needs you"],
  paused: ["todo", "Paused"],
  cancelled: ["todo", "Stopped"],
  failed: ["failed", "Failed"],
  done: ["done", "Done"],
};

function performer(change: Change, p: Phase): string {
  if (p === "verify") return `Runs the full suite ${change.pipeline.loop.consistencyRuns}× in a row`;
  const cfg = change.pipeline.phases[p as AgentPhase];
  return `${AGENT_LABEL[cfg.agent]}${cfg.model ? ` ${cfg.model}` : ""}, ${cfg.effort} effort`;
}

export function flowOf({ change, runs, checkpoints }: Pick<ChangeDetail, "change" | "runs" | "checkpoints">, now: number): Flow {
  const phases = changePhases(change);
  const open = gateOf(change);
  // At a checkpoint the change is already at the step after it, which hasn't started. A sync stops in Verify itself.
  const atGate = !!open && open !== "sync";
  const at = phases.indexOf(change.phase);
  const { loop } = change.pipeline;

  const hasGate = (g: Exclude<Gate, "sync">) =>
    open === g ||
    checkpoints.some((c) => c.kind === g) ||
    (g === "exploration" ? CHANGE_TYPE_PRESETS[change.type].delivers : g === "proposal" ? stopsAtProposal(change) : loop.approvalGate);

  const nodes: Flow["nodes"] = [];
  phases.forEach((phase, i) => {
    const mine = runs.filter((r) => r.phase === phase);
    const current = change.status !== "done" && i === at && !atGate;
    const [state, word]: [NodeState, string] = change.status === "done" || i < at ? ["done", "Done"] : current ? CURRENT[change.status] : ["todo", mine.length ? "Runs again" : "To come"];
    const cost = mine.reduce((sum, r) => sum + r.costUsd, 0);
    nodes.push({
      kind: "step",
      phase,
      label: phaseLabel(change, phase),
      by: performer(change, phase),
      state,
      word,
      current,
      ms: mine.length ? mine.reduce((sum, r) => sum + Math.max(0, (r.endedAt ?? now) - r.startedAt), 0) : null,
      cost: cost > 0 ? cost : null,
      runs: mine.length,
    });
    for (const g of ["exploration", "proposal", "tasks"] as const) {
      if (GATE_AFTER[g] !== phase || !hasGate(g)) continue;
      const passed = change.status === "done" || i < at;
      nodes.push({
        kind: "gate",
        gate: g,
        label: g === "exploration" ? "Choose direction" : g === "proposal" ? (change.depth === "quick" ? "Accept spec" : "Accept proposal") : "Approve spec",
        state: open === g ? "waiting" : passed ? "done" : "todo",
        word: open === g ? "Waiting for you" : passed ? "Passed" : "Stops for you",
      });
    }
  });
  const round = change.iteration;
  const max = loop.maxIterations;
  return { nodes, loop: round >= 1 && phases.includes("implement") ? { round, text: round > max ? `Round ${round}` : `Round ${round} of ${max}` } : null };
}

// ---- actions

const ACTIONS: readonly EventKind[] = ["command", "file", "tool"];
export const isAction = (e: Pick<AgentEvent, "kind">) => ACTIONS.includes(e.kind);

/** An action in one line: a command by its title, a file or tool with what it was used on. */
export function actionText(e: Pick<AgentEvent, "kind" | "title" | "body">): string {
  const first = e.body.trim().split("\n")[0];
  // Activity from before commands had titles.
  if (e.kind === "command") return e.title === "Bash" && first ? first : e.title;
  return first ? `${e.title} ${first}` : e.title;
}

/** The latest actions, newest first, without the one shown as the current one. */
export const recentActions = (events: AgentEvent[], step: LastStep | null, n = 5) =>
  events.filter((e) => isAction(e) && e.id !== step?.eventId).slice(-n).reverse();

// ---- Activity

export type Order = "newest" | "oldest";
export type FeedItem = { type: "event"; key: string; event: AgentEvent } | { type: "fold"; key: string; text: string; events: AgentEvent[] };
export interface FeedGroup {
  key: string;
  /** Undefined for events outside any run (and for a run the page hasn't loaded yet). */
  run: PhaseRun | undefined;
  /** Newest of all groups: open at first. */
  latest: boolean;
  /** Commands, files and tool calls in it. */
  actions: number;
  items: FeedItem[];
}

export const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
export function foldText(events: AgentEvent[]): string {
  const n = (k: EventKind) => events.filter((e) => e.kind === k).length;
  return [n("command") && count(n("command"), "command"), n("file") && count(n("file"), "file"), n("tool") && count(n("tool"), "tool call")].filter(Boolean).join(", ");
}

/** Three or more actions in a row become one line. `events` are oldest first. */
function fold(events: AgentEvent[]): FeedItem[] {
  const items: FeedItem[] = [];
  let row: AgentEvent[] = [];
  const flush = () => {
    if (row.length >= 3) items.push({ type: "fold", key: `f${row[0].id}`, text: foldText(row), events: row });
    else for (const event of row) items.push({ type: "event", key: `e${event.id}`, event });
    row = [];
  };
  for (const event of events) {
    if (isAction(event)) row.push(event);
    else {
      flush();
      items.push({ type: "event", key: `e${event.id}`, event });
    }
  }
  flush();
  return items;
}

export interface FeedOptions {
  order: Order;
  /** Only these kinds of events. */
  kinds?: readonly EventKind[] | null;
  /** Only this step's runs. */
  phase?: Phase | null;
  /** Off to show every action by itself. */
  folds?: boolean;
}

/** Activity by step run. An event without a run belongs to the run going on at the time, if there is one. */
export function groupEvents(events: AgentEvent[], runs: PhaseRun[], { order, kinds = null, phase = null, folds = true }: FeedOptions): FeedGroup[] {
  const byId = new Map(runs.map((r) => [r.id, r]));
  const groups: { key: string; runId: string | null; events: AgentEvent[] }[] = [];
  const ofRun = new Map<string, (typeof groups)[number]>();
  let current: (typeof groups)[number] | null = null;
  for (const e of events) {
    if (e.phaseRunId) {
      current = ofRun.get(e.phaseRunId) ?? null;
      if (!current) {
        current = { key: e.phaseRunId, runId: e.phaseRunId, events: [] };
        ofRun.set(e.phaseRunId, current);
        groups.push(current);
      }
    } else {
      const ended = current?.runId ? byId.get(current.runId)?.endedAt : null;
      if (!current || (ended && e.ts > ended)) {
        current = { key: `g${e.id}`, runId: null, events: [] };
        groups.push(current);
      }
    }
    current.events.push(e);
  }

  const out: FeedGroup[] = [];
  for (const g of groups) {
    const run = g.runId ? byId.get(g.runId) : undefined;
    if (phase && run?.phase !== phase) continue;
    const shown = kinds ? g.events.filter((e) => kinds.includes(e.kind)) : g.events;
    if (!shown.length) continue;
    const items: FeedItem[] = folds ? fold(shown) : shown.map((event) => ({ type: "event", key: `e${event.id}`, event }));
    out.push({ key: g.key, run, latest: false, actions: shown.filter(isAction).length, items });
  }
  // The latest run stays open when only general events follow it.
  const latest = [...out].reverse().find((g) => g.run) ?? out.at(-1);
  if (latest) latest.latest = true;
  if (order === "newest") {
    out.reverse();
    for (const g of out) g.items = g.items.reverse().map((i) => (i.type === "fold" ? { ...i, events: [...i.events].reverse() } : i));
  }
  return out;
}
