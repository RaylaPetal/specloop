// Figures across changes for the Insights page: cost, agent performance, stops for the maintainer, estimates and
// flaky tests, computed from the recorded changes, phase runs, test runs, checkpoints and escalation events.
import { and, eq, gte, inArray, like } from "drizzle-orm";
import {
  AGENT_PHASES,
  CHANGE_TYPES,
  CHECKPOINT_KINDS,
  type AgentKind,
  type AgentPhase,
  type ChangeType,
  type Checkpoint,
  type CostEstimate,
  type Insights,
  type InsightsFilters,
  type TestCaseResult,
} from "@specloop/shared";
import { changes, checkpoints, events, phaseRuns, projects, testRuns } from "./db.js";
import { ESCALATION_TITLE } from "./engine.js";
import { percentile } from "./estimate.js";
import type { Store } from "./store.js";

const DAY_MS = 86_400_000;
/** Ids per `IN (...)` query, well under SQLite's parameter limit. */
const CHUNK = 500;
const MAX_ESTIMATE_POINTS = 100;
const MAX_FLAKY = 50;

interface ChangeRow {
  id: string;
  projectId: string;
  title: string;
  status: string;
  type: ChangeType;
  estimate: CostEstimate | null;
  shippedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface RunRow {
  id: string;
  changeId: string;
  phase: string;
  iteration: number;
  agent: string;
  model: string;
  status: string;
  costUsd: number;
  tokensIn: number;
  tokensCached: number | null;
  tokensOut: number;
  startedAt: number;
  endedAt: number | null;
}

interface TestRunRow {
  changeId: string;
  iteration: number;
  run: number;
  results: TestCaseResult[];
  createdAt: number;
}

/** Whether a timestamp falls in the period window (`from` = -Infinity for all time). */
export const inPeriod = (ts: number | null | undefined, from: number): boolean => ts != null && ts >= from;

/** Median of the values (linear interpolation for an even count), null when there are none. */
export function median(values: number[]): number | null {
  if (!values.length) return null;
  return percentile([...values].sort((a, b) => a - b), 0.5);
}

/** A run that reported tokens but no cost (Codex reports none): its cost is unknown, not zero. */
export const isUnpriced = (r: Pick<RunRow, "costUsd" | "tokensIn" | "tokensOut">): boolean => r.costUsd === 0 && r.tokensIn + r.tokensOut > 0;

/** When a `done` change finished: the end of its most recent phase run. Null for any other change. */
export function finishedAt(change: Pick<ChangeRow, "status">, runs: Pick<RunRow, "endedAt">[]): number | null {
  if (change.status !== "done") return null;
  let max: number | null = null;
  for (const r of runs) if (r.endedAt != null && (max === null || r.endedAt > max)) max = r.endedAt;
  return max;
}

/** Monday 00:00 local time of the week containing `ts`. */
export function weekStart(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

const chunks = <T>(xs: T[]): T[][] => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));

const groupBy = <T>(xs: T[], key: (x: T) => string): Map<string, T[]> => {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    const list = m.get(k);
    if (list) list.push(x);
    else m.set(k, [x]);
  }
  return m;
};

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const isAgentPhase = (p: string): p is AgentPhase => (AGENT_PHASES as readonly string[]).includes(p);

export function computeInsights(store: Store, filters: InsightsFilters, now = Date.now()): Insights {
  const db = store.db;
  const from = filters.period === "all" ? -Infinity : now - Number(filters.period) * DAY_MS;

  // ---- scope: the changes matching project and type, and their records
  const scope = new Map<string, ChangeRow>();
  const rows = db
    .select({
      id: changes.id,
      projectId: changes.projectId,
      title: changes.title,
      status: changes.status,
      type: changes.type,
      estimate: changes.estimate,
      shippedAt: changes.shippedAt,
      createdAt: changes.createdAt,
      updatedAt: changes.updatedAt,
    })
    .from(changes)
    .where(filters.projectId === "all" ? undefined : eq(changes.projectId, filters.projectId))
    .all();
  for (const r of rows) {
    // A type this version doesn't know reads as a Feature, as everywhere else.
    const type: ChangeType = (CHANGE_TYPES as readonly string[]).includes(r.type) ? r.type : "feature";
    if (filters.type !== "all" && type !== filters.type) continue;
    scope.set(r.id, { ...r, type });
  }
  const ids = [...scope.keys()];
  const runs: RunRow[] = [];
  const tests: TestRunRow[] = [];
  const stops: Checkpoint[] = [];
  const escalations: { changeId: string; ts: number }[] = [];
  for (const part of chunks(ids)) {
    runs.push(
      ...db
        .select({
          id: phaseRuns.id,
          changeId: phaseRuns.changeId,
          phase: phaseRuns.phase,
          iteration: phaseRuns.iteration,
          agent: phaseRuns.agent,
          model: phaseRuns.model,
          status: phaseRuns.status,
          costUsd: phaseRuns.costUsd,
          tokensIn: phaseRuns.tokensIn,
          tokensCached: phaseRuns.tokensCached,
          tokensOut: phaseRuns.tokensOut,
          startedAt: phaseRuns.startedAt,
          endedAt: phaseRuns.endedAt,
        })
        .from(phaseRuns)
        .where(inArray(phaseRuns.changeId, part))
        .all(),
    );
    tests.push(
      ...db
        .select({ changeId: testRuns.changeId, iteration: testRuns.iteration, run: testRuns.run, results: testRuns.results, createdAt: testRuns.createdAt })
        .from(testRuns)
        .where(and(inArray(testRuns.changeId, part), Number.isFinite(from) ? gte(testRuns.createdAt, from) : undefined))
        .all(),
    );
    stops.push(...(db.select().from(checkpoints).where(inArray(checkpoints.changeId, part)).all() as Checkpoint[]));
    escalations.push(
      ...db
        .select({ changeId: events.changeId, ts: events.ts })
        .from(events)
        .where(and(inArray(events.changeId, part), eq(events.kind, "warning"), like(events.title, `${ESCALATION_TITLE}%`)))
        .all(),
    );
  }
  runs.sort((a, b) => a.startedAt - b.startedAt);
  const runsByChange = groupBy(runs, (r) => r.changeId);
  const periodRuns = runs.filter((r) => inPeriod(r.startedAt, from));

  // ---- per change: whole cost, finish time, unpriced runs
  const costOf = new Map<string, number>();
  const finish = new Map<string, number>();
  const partlyPriced = new Set<string>();
  for (const c of scope.values()) {
    const own = runsByChange.get(c.id) ?? [];
    costOf.set(c.id, sum(own.map((r) => r.costUsd)));
    const f = finishedAt(c, own);
    if (f !== null) finish.set(c.id, f);
    if (own.some(isUnpriced)) partlyPriced.add(c.id);
  }
  const finished = [...scope.values()].filter((c) => inPeriod(finish.get(c.id), from));

  // ---- totals
  const totals: Insights["totals"] = {
    finished: finished.length,
    shipped: [...scope.values()].filter((c) => inPeriod(c.shippedAt, from)).length,
    cancelled: [...scope.values()].filter((c) => c.status === "cancelled" && inPeriod(c.updatedAt, from)).length,
    costUsd: sum(periodRuns.map((r) => r.costUsd)),
    tokensIn: sum(periodRuns.map((r) => r.tokensIn)),
    tokensCached: periodRuns.some((r) => r.tokensCached === null && r.tokensIn > 0) ? null : sum(periodRuns.map((r) => r.tokensCached ?? 0)),
    tokensOut: sum(periodRuns.map((r) => r.tokensOut)),
    medianCostUsd: median(finished.map((c) => costOf.get(c.id)!)),
    medianDurationMs: median(finished.map((c) => finish.get(c.id)! - c.createdAt)),
    unpricedRuns: periodRuns.filter(isUnpriced).length,
    partlyPricedChanges: finished.filter((c) => partlyPriced.has(c.id)).length,
  };

  // ---- cost per week (local Monday weeks, empty weeks included)
  const costByWeek: Insights["costByWeek"] = [];
  const firstTs = Number.isFinite(from) ? from : periodRuns[0]?.startedAt;
  if (firstTs !== undefined) {
    const byWeek = new Map<number, number>();
    for (const r of periodRuns) byWeek.set(weekStart(r.startedAt), (byWeek.get(weekStart(r.startedAt)) ?? 0) + r.costUsd);
    const last = weekStart(now);
    // Local date arithmetic, not 7 × 24 h, so DST weeks keep their Monday.
    for (const d = new Date(weekStart(firstTs)); d.getTime() <= last; d.setDate(d.getDate() + 7))
      costByWeek.push({ weekStart: d.getTime(), costUsd: byWeek.get(d.getTime()) ?? 0 });
  }

  // ---- cost per step (agent runs only: Verify and the red-before-green check run no agent)
  const agentRuns = periodRuns.filter((r) => r.agent !== "system" && isAgentPhase(r.phase));
  const agentCost = sum(agentRuns.map((r) => r.costUsd));
  const costByStep: Insights["costByStep"] = AGENT_PHASES.flatMap((phase) => {
    const own = agentRuns.filter((r) => r.phase === phase);
    if (!own.length) return [];
    const costUsd = sum(own.map((r) => r.costUsd));
    return [{ phase, costUsd, runs: own.length, share: agentCost > 0 ? costUsd / agentCost : 0 }];
  });

  // ---- agents: one row per step, agent and model
  const rowKey = (r: Pick<RunRow, "phase" | "agent" | "model">) => `${r.phase}|${r.agent}|${r.model}`;
  // Each escalation counts against the change's latest implement run before it.
  const escalatedIn = new Map<string, Set<string>>();
  for (const e of escalations) {
    const impl = (runsByChange.get(e.changeId) ?? []).filter((r) => r.phase === "implement" && r.agent !== "system" && r.startedAt <= e.ts).pop();
    if (!impl) continue;
    const k = rowKey(impl);
    if (!escalatedIn.has(k)) escalatedIn.set(k, new Set());
    escalatedIn.get(k)!.add(e.changeId);
  }
  const agents: Insights["agents"] = [...groupBy(agentRuns, rowKey)].map(([key, own]) => {
    const { phase, agent, model } = own[0];
    const done = own.filter((r) => r.status !== "running");
    const succeeded = done.filter((r) => r.status === "succeeded").length;
    const failed = done.filter((r) => r.status === "failed").length;
    const perChange = groupBy(done, (r) => r.changeId);
    const costs = [...perChange.values()].map((rs) => rs.filter((r) => !isUnpriced(r))).filter((rs) => rs.length).map((rs) => sum(rs.map((r) => r.costUsd)));
    const tokens = [...perChange.values()].map((rs) => sum(rs.map((r) => r.tokensIn + r.tokensOut)));
    const changeIds = new Set(own.map((r) => r.changeId));
    const escalated = escalatedIn.get(key);
    return {
      phase: phase as AgentPhase,
      agent: agent as AgentKind,
      model,
      runs: done.length,
      successRate: succeeded + failed ? succeeded / (succeeded + failed) : null,
      medianCostUsd: median(costs),
      medianTokens: median(tokens),
      escalationRate: phase === "implement" ? [...changeIds].filter((id) => escalated?.has(id)).length / changeIds.size : null,
      changes: changeIds.size,
    };
  });
  agents.sort((a, b) => AGENT_PHASES.indexOf(a.phase) - AGENT_PHASES.indexOf(b.phase) || b.runs - a.runs || rowKey(a).localeCompare(rowKey(b)));

  // ---- rounds to green
  const LABELS = ["1", "2", "3", "4", "5+", "not green"] as const;
  const rounds = new Map<(typeof LABELS)[number], number>(LABELS.map((l) => [l, 0]));
  for (const c of scope.values()) {
    const verifications = (runsByChange.get(c.id) ?? []).filter((r) => r.phase === "verify" && (r.status === "succeeded" || r.status === "failed"));
    if (!verifications.length || !inPeriod(verifications[0].startedAt, from)) continue;
    const green = verifications.findIndex((r) => r.status === "succeeded");
    if (green < 0 && (c.status === "queued" || c.status === "running")) continue;
    const label = green < 0 ? "not green" : green >= 4 ? "5+" : (String(green + 1) as "1" | "2" | "3" | "4");
    rounds.set(label, rounds.get(label)! + 1);
  }
  const roundsToGreen: Insights["roundsToGreen"] = { buckets: LABELS.map((label) => ({ label, changes: rounds.get(label)! })) };

  // ---- stops for the maintainer and time waiting
  const opened = stops.filter((s) => inPeriod(s.openedAt, from));
  const active = new Set([...periodRuns.map((r) => r.changeId), ...opened.map((s) => s.changeId)]);
  const stopFigures = (kind: Insights["checkpoints"]["kinds"][number]["kind"], list: Checkpoint[]) => {
    const open = list.filter((s) => s.answeredAt === null);
    return {
      kind,
      stops: list.length,
      changesShare: active.size ? new Set(list.map((s) => s.changeId)).size / active.size : null,
      perChange: active.size ? list.length / active.size : null,
      medianWaitMs: median(list.filter((s) => s.answeredAt !== null).map((s) => s.answeredAt! - s.openedAt)),
      open: open.length,
      longestOpenMs: open.length ? Math.max(...open.map((s) => now - s.openedAt)) : null,
    };
  };
  const checkpointFigures: Insights["checkpoints"] = {
    activeChanges: active.size,
    kinds: [...CHECKPOINT_KINDS.map((k) => stopFigures(k, opened.filter((s) => s.kind === k))), stopFigures("total", opened)],
  };

  // ---- estimate against actual
  const estimated = finished.filter((c) => c.estimate);
  const ratios: number[] = [];
  const estimates: Insights["estimates"] = { below: 0, within: 0, above: 0, withoutEstimate: finished.length - estimated.length, medianRatio: null, points: [] };
  for (const c of estimated) {
    const { low, high } = c.estimate!;
    const actual = costOf.get(c.id)!;
    if (actual < low) estimates.below++;
    else if (actual > high) estimates.above++;
    else estimates.within++;
    const mid = (low + high) / 2;
    if (mid > 0) ratios.push(actual / mid);
  }
  estimates.medianRatio = median(ratios);
  estimates.points = [...estimated]
    .sort((a, b) => finish.get(b.id)! - finish.get(a.id)!)
    .slice(0, MAX_ESTIMATE_POINTS)
    .map((c) => ({ changeId: c.id, title: c.title, low: c.estimate!.low, high: c.estimate!.high, actual: costOf.get(c.id)!, partlyPriced: partlyPriced.has(c.id) }));

  // ---- flaky tests: passed and failed within one verification
  const verifyRuns = groupBy(
    runs.filter((r) => r.phase === "verify"),
    (r) => r.changeId,
  );
  const groups = new Map<string, TestRunRow[]>();
  const fallbackGroup = new Map<string, number>();
  for (const t of [...tests].sort((a, b) => a.createdAt - b.createdAt)) {
    // Test runs are recorded inside the verify run, between its start and its end.
    const v = (verifyRuns.get(t.changeId) ?? []).filter((r) => r.startedAt <= t.createdAt && t.createdAt <= (r.endedAt ?? now)).pop();
    let key: string;
    if (v) key = `run:${v.id}`;
    else {
      // Matched to no verify run: same change and iteration, a new verification at each run 1.
      const k = `${t.changeId}|${t.iteration}`;
      const n = (fallbackGroup.get(k) ?? 0) + (t.run === 1 || !fallbackGroup.has(k) ? 1 : 0);
      fallbackGroup.set(k, n);
      key = `iter:${k}|${n}`;
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(t);
  }
  const projectNames = new Map(db.select({ id: projects.id, name: projects.name }).from(projects).all().map((p) => [p.id, p.name]));
  const flaky = new Map<string, Insights["flakyTests"][number] & { changeIds: Set<string> }>();
  for (const list of groups.values()) {
    const changeId = list[0].changeId;
    const projectId = scope.get(changeId)!.projectId;
    const lastAt = Math.max(...list.map((t) => t.createdAt));
    const statuses = new Map<string, Set<string>>();
    for (const t of list)
      for (const res of t.results) {
        if (!statuses.has(res.name)) statuses.set(res.name, new Set());
        statuses.get(res.name)!.add(res.status);
      }
    for (const [name, s] of statuses) {
      const k = `${projectId}|${name}`;
      let e = flaky.get(k);
      if (!e) {
        e = { projectId, projectName: projectNames.get(projectId) ?? "", name, flaky: 0, verifications: 0, changes: 0, lastAt: 0, changeIds: new Set() };
        flaky.set(k, e);
      }
      e.verifications++;
      if (s.has("passed") && s.has("failed")) {
        e.flaky++;
        e.lastAt = Math.max(e.lastAt, lastAt);
        e.changeIds.add(changeId);
      }
    }
  }
  const flakyTests: Insights["flakyTests"] = [...flaky.values()]
    .filter((e) => e.flaky > 0)
    .sort((a, b) => b.flaky - a.flaky || b.lastAt - a.lastAt)
    .slice(0, MAX_FLAKY)
    .map(({ changeIds, ...e }) => ({ ...e, changes: changeIds.size }));

  return {
    filters,
    from: Number.isFinite(from) ? from : null,
    now,
    empty: periodRuns.length === 0,
    totals,
    costByWeek,
    costByStep,
    agents,
    roundsToGreen,
    checkpoints: checkpointFigures,
    estimates,
    flakyTests,
  };
}
