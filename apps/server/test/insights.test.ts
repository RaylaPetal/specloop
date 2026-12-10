import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SPECLOOP_DATA = mkdtempSync(join(tmpdir(), "specloop-insights-test-"));

const { openDb, phaseRuns, testRuns, checkpoints, events } = await import("../src/db.js");
const { Store } = await import("../src/store.js");
const { Engine, newChangeRow, ESCALATION_TITLE } = await import("../src/engine.js");
const { api } = await import("../src/api.js");
const { computeInsights, weekStart } = await import("../src/insights.js");
const { DEFAULT_PIPELINE } = await import("@specloop/shared");
import type { ChangeType, CheckpointKind, CostEstimate, Insights, InsightsFilters, TestCaseResult } from "@specloop/shared";

const DAY = 86_400_000;
const MIN = 60_000;
/** A fixed "now" (a Wednesday noon, local time): records are placed relative to it. */
const NOW = new Date(2026, 5, 17, 12).getTime();
const ago = (days: number) => NOW - days * DAY;

interface RunSeed {
  phase: string;
  agent?: string;
  model?: string;
  status?: string;
  cost?: number;
  tokensIn?: number;
  tokensOut?: number;
  startedAt: number;
  endedAt?: number | null;
  iteration?: number;
}

function setup() {
  const store = new Store(openDb(":memory:"));
  let seq = 0;
  const project = (name: string) =>
    store.createProject({ name, repoPath: `/tmp/${name}`, baseBranch: "main", testCommand: "", setupCommand: "", junitPath: "", extraRepos: [], notes: "", pipeline: null });
  const defaultProject = project("app");
  /** A change with its timestamps set directly on the row. */
  const change = (
    o: { projectId?: string; status?: string; type?: ChangeType; createdAt?: number; updatedAt?: number; shippedAt?: number | null; estimate?: CostEstimate | null; title?: string } = {},
  ) => {
    const p = store.getProject(o.projectId ?? defaultProject.id)!;
    const row = newChangeRow(p, o.title ?? `change ${++seq}`, "r", DEFAULT_PIPELINE, false, o.type ?? "feature");
    store.insertChange({
      ...row,
      id: `c${++seq}`,
      status: o.status ?? "done",
      createdAt: o.createdAt ?? ago(20),
      updatedAt: o.updatedAt ?? ago(20),
      shippedAt: o.shippedAt ?? null,
      estimate: o.estimate ?? null,
    });
    return `c${seq}`;
  };
  /** A phase run; ends a minute after it starts unless told otherwise. */
  const run = (changeId: string, r: RunSeed) => {
    const id = `r${++seq}`;
    store.db
      .insert(phaseRuns)
      .values({
        id,
        changeId,
        phase: r.phase,
        iteration: r.iteration ?? 0,
        agent: r.agent ?? (r.phase === "verify" ? "system" : "claude"),
        model: r.model ?? "",
        status: r.status ?? "succeeded",
        costUsd: r.cost ?? 0,
        tokensIn: r.tokensIn ?? 0,
        tokensOut: r.tokensOut ?? 0,
        startedAt: r.startedAt,
        endedAt: r.endedAt === undefined ? r.startedAt + MIN : r.endedAt,
      })
      .run();
    return id;
  };
  const testRun = (changeId: string, createdAt: number, run: number, results: TestCaseResult[], iteration = 0) =>
    store.db
      .insert(testRuns)
      .values({ id: `t${++seq}`, changeId, iteration, run, exitCode: 0, passed: true, durationMs: 1, results, outputTail: "", signature: "", createdAt })
      .run();
  const checkpoint = (changeId: string, kind: CheckpointKind, openedAt: number, answeredAt: number | null = null) =>
    store.db.insert(checkpoints).values({ id: `k${++seq}`, changeId, kind, openedAt, answeredAt, answer: answeredAt ? "approved" : "" }).run();
  const escalation = (changeId: string, ts: number) =>
    store.db.insert(events).values({ changeId, phaseRunId: null, ts, kind: "warning", title: `${ESCALATION_TITLE} to codex (xhigh)` }).run();
  const insights = (f: Partial<InsightsFilters> = {}): Insights => computeInsights(store, { projectId: "all", type: "all", period: "30", ...f }, NOW);
  return { store, project, defaultProject, change, run, testRun, checkpoint, escalation, insights };
}

const row = (i: Insights, phase: string, agent: string, model = "") => i.agents.find((a) => a.phase === phase && a.agent === agent && a.model === model);
const bucket = (i: Insights, label: string) => i.roundsToGreen.buckets.find((b) => b.label === label)!.changes;
const kind = (i: Insights, k: string) => i.checkpoints.kinds.find((x) => x.kind === k)!;

describe("insights: scope and helpers", () => {
  it("says there is nothing to show on an empty database", () => {
    const { insights } = setup();
    const i = insights();
    expect(i.empty).toBe(true);
    expect(i.totals).toEqual({
      finished: 0,
      shipped: 0,
      cancelled: 0,
      costUsd: 0,
      tokensIn: 0,
      tokensCached: 0,
      tokensOut: 0,
      medianCostUsd: null,
      medianDurationMs: null,
      unpricedRuns: 0,
      partlyPricedChanges: 0,
    });
    expect(i.agents).toEqual([]);
    expect(i.flakyTests).toEqual([]);
    expect(i.from).toBe(NOW - 30 * DAY);
  });
});

describe("insights: totals", () => {
  it("counts outcomes by finish, shipping and cancel time at the period edges", () => {
    const { change, run, insights } = setup();
    // Finished 6 days ago (its last run ended then): in. Finished 8 days ago with a run inside the window? No: 8 days.
    const inside = change({ shippedAt: ago(6) });
    run(inside, { phase: "implement", startedAt: ago(6) - MIN });
    const outside = change({ shippedAt: ago(8) });
    run(outside, { phase: "implement", startedAt: ago(8) - MIN });
    // Shipped in the window but finished before it.
    const old = change({ shippedAt: ago(2) });
    run(old, { phase: "implement", startedAt: ago(10) });
    change({ status: "cancelled", updatedAt: ago(1) });
    change({ status: "cancelled", updatedAt: ago(9) });
    const i = insights({ period: "7" });
    expect(i.totals.finished).toBe(1);
    expect(i.totals.shipped).toBe(2);
    expect(i.totals.cancelled).toBe(1);
    // A change still running with runs in the window: its spend counts.
    const running = change({ status: "running" });
    run(running, { phase: "implement", startedAt: ago(1), cost: 1.2, endedAt: null, status: "running" });
    const j = insights({ period: "7" });
    expect(j.totals.costUsd).toBeCloseTo(1.2);
    expect(j.totals.finished).toBe(1);
  });

  it("takes medians over finished changes, their whole cost and created → finished time", () => {
    const { change, run, insights } = setup();
    for (const [cost, hours] of [
      [1, 1],
      [2, 2],
      [4, 4],
      [10, 10],
    ]) {
      const id = change({ createdAt: ago(3) });
      // One run outside the period: still part of the change's cost.
      run(id, { phase: "propose", startedAt: ago(40), cost: cost / 2 });
      run(id, { phase: "implement", startedAt: ago(3) + hours * 3_600_000 - MIN, cost: cost / 2 });
    }
    const i = insights();
    expect(i.totals.medianCostUsd).toBeCloseTo(3);
    expect(i.totals.medianDurationMs).toBe(3 * 3_600_000);
    expect(i.totals.costUsd).toBeCloseTo((1 + 2 + 4 + 10) / 2);
  });

  it("shows empty medians when nothing finished", () => {
    const { change, run, insights } = setup();
    run(change({ status: "running" }), { phase: "implement", startedAt: ago(1), cost: 1 });
    const i = insights();
    expect(i.empty).toBe(false);
    expect(i.totals.medianCostUsd).toBeNull();
    expect(i.totals.medianDurationMs).toBeNull();
  });

  it("counts a Codex run with tokens and no cost as unpriced", () => {
    const { change, run, insights } = setup();
    const id = change();
    run(id, { phase: "implement", startedAt: ago(2), cost: 2, tokensIn: 100, tokensOut: 10 });
    run(id, { phase: "review", agent: "codex", startedAt: ago(1), tokensIn: 30_000, tokensOut: 10_000 });
    const i = insights();
    expect(i.totals.unpricedRuns).toBe(1);
    expect(i.totals.partlyPricedChanges).toBe(1);
    expect(i.totals.tokensIn).toBe(30_100);
    expect(row(i, "review", "codex")!.runs).toBe(1);
    expect(row(i, "review", "codex")!.medianTokens).toBe(40_000);
    expect(i.estimates.points).toEqual([]);
  });
});

describe("insights: cost over time and per step", () => {
  it("fills a week with no runs with zero, from local Mondays", () => {
    const { change, run, insights } = setup();
    const id = change({ status: "running" });
    run(id, { phase: "implement", startedAt: ago(1), cost: 1 });
    run(id, { phase: "implement", startedAt: ago(15), cost: 2 });
    const i = insights();
    expect(i.costByWeek[0].weekStart).toBe(weekStart(ago(30)));
    expect(i.costByWeek.at(-1)!.weekStart).toBe(weekStart(NOW));
    for (const w of i.costByWeek) expect(new Date(w.weekStart).getDay()).toBe(1);
    expect(i.costByWeek.map((w) => w.costUsd)).toEqual([0, 0, 2, 0, 1]);
    // All time starts with the week of the earliest run.
    const all = insights({ period: "all" });
    expect(all.from).toBeNull();
    expect(all.costByWeek[0]).toEqual({ weekStart: weekStart(ago(15)), costUsd: 2 });
    expect(all.costByWeek.map((w) => w.costUsd)).toEqual([2, 0, 1]);
  });

  it("leaves verify out of cost per step; shares sum to 1", () => {
    const { change, run, insights } = setup();
    const id = change();
    run(id, { phase: "implement", startedAt: ago(2), cost: 6 });
    run(id, { phase: "propose", startedAt: ago(3), cost: 3 });
    run(id, { phase: "review", startedAt: ago(1), cost: 1 });
    run(id, { phase: "verify", startedAt: ago(1) });
    run(id, { phase: "tests", agent: "system", startedAt: ago(2) });
    const i = insights();
    expect(i.costByStep.map((s) => s.phase)).toEqual(["propose", "implement", "review"]);
    expect(i.costByStep.find((s) => s.phase === "implement")!.share).toBeCloseTo(0.6);
    expect(i.costByStep.reduce((a, s) => a + s.share, 0)).toBeCloseTo(1);
    expect(i.agents.some((a) => (a.agent as string) === "system")).toBe(false);
  });
});

describe("insights: agents and models", () => {
  it("counts finished runs; success rate ignores paused ones", () => {
    const { change, run, insights } = setup();
    const id = change({ status: "running" });
    for (const status of ["succeeded", "succeeded", "succeeded", "failed", "cancelled"]) run(id, { phase: "implement", startedAt: ago(1), status });
    run(id, { phase: "implement", startedAt: ago(1), status: "running", endedAt: null });
    const r = row(insights(), "implement", "claude")!;
    expect(r.runs).toBe(5);
    expect(r.successRate).toBeCloseTo(0.75);
  });

  it("takes the median of each change's summed priced cost; Codex-only rows report none", () => {
    const { change, run, insights } = setup();
    const a = change();
    for (let k = 0; k < 3; k++) run(a, { phase: "implement", startedAt: ago(2), cost: 1, tokensIn: 10 });
    const b = change();
    run(b, { phase: "implement", startedAt: ago(2), cost: 2, tokensIn: 10 });
    run(b, { phase: "tests", agent: "codex", startedAt: ago(2), tokensIn: 500 });
    const i = insights();
    expect(row(i, "implement", "claude")!.medianCostUsd).toBeCloseTo(2.5);
    expect(row(i, "implement", "claude")!.medianTokens).toBe(20);
    expect(row(i, "tests", "codex")!.medianCostUsd).toBeNull();
  });

  it("keeps a row per model", () => {
    const { change, run, insights } = setup();
    const id = change();
    run(id, { phase: "implement", model: "sonnet", startedAt: ago(2) });
    run(id, { phase: "implement", model: "opus", startedAt: ago(1) });
    const i = insights();
    expect(row(i, "implement", "claude", "sonnet")).toBeTruthy();
    expect(row(i, "implement", "claude", "opus")).toBeTruthy();
  });

  it("attributes an escalation to the latest implement run before it", () => {
    const { change, run, escalation, insights } = setup();
    const ids = [change(), change(), change(), change()];
    for (const id of ids) {
      run(id, { phase: "implement", model: "sonnet", startedAt: ago(5) });
      run(id, { phase: "review", agent: "codex", startedAt: ago(4), cost: 0.1 });
    }
    // The first change stalled after Sonnet's run, then Codex took over implement.
    run(ids[0], { phase: "implement", model: "sonnet", startedAt: ago(4.5) });
    escalation(ids[0], ago(4.4));
    run(ids[0], { phase: "implement", agent: "codex", startedAt: ago(4.3) });
    const i = insights();
    expect(row(i, "implement", "claude", "sonnet")!.escalationRate).toBeCloseTo(0.25);
    expect(row(i, "implement", "codex")!.escalationRate).toBe(0);
    expect(row(i, "implement", "codex")!.changes).toBe(1);
    expect(row(i, "review", "codex")!.escalationRate).toBeNull();
  });
});

describe("insights: rounds to green", () => {
  it("counts verifications until the first green one", () => {
    const { change, run, insights } = setup();
    const third = change();
    for (const [d, status] of [
      [5, "failed"],
      [4, "cancelled"],
      [3, "failed"],
      [2, "succeeded"],
      [1, "succeeded"],
    ] as const)
      run(third, { phase: "verify", startedAt: ago(d), status });
    const never = change({ status: "needs_attention" });
    for (let k = 5; k > 0; k--) run(never, { phase: "verify", startedAt: ago(k), status: "failed" });
    const pending = change({ status: "running" });
    run(pending, { phase: "verify", startedAt: ago(2), status: "failed" });
    run(pending, { phase: "verify", startedAt: ago(1), status: "failed" });
    const first = change();
    run(first, { phase: "verify", startedAt: ago(1) });
    // First verification before the window: not counted.
    const older = change();
    run(older, { phase: "verify", startedAt: ago(40) });
    const i = insights();
    expect(i.roundsToGreen.buckets.map((b) => b.label)).toEqual(["1", "2", "3", "4", "5+", "not green"]);
    expect(bucket(i, "1")).toBe(1);
    expect(bucket(i, "3")).toBe(1);
    expect(bucket(i, "not green")).toBe(1);
    expect(i.roundsToGreen.buckets.reduce((a, b) => a + b.changes, 0)).toBe(3);
  });
});

describe("insights: stops for the user", () => {
  it("counts stops per kind against active changes", () => {
    const { change, run, checkpoint, insights } = setup();
    for (let k = 0; k < 10; k++) {
      const id = change({ status: "running" });
      run(id, { phase: "propose", startedAt: ago(3) });
      if (k < 8) checkpoint(id, "proposal", ago(2), ago(2) + 10 * MIN);
      else checkpoint(id, "needs_you", ago(2), ago(1));
    }
    const i = insights();
    expect(i.checkpoints.activeChanges).toBe(10);
    expect(kind(i, "proposal")).toMatchObject({ stops: 8, changesShare: 0.8 });
    expect(kind(i, "needs_you")).toMatchObject({ stops: 2, changesShare: 0.2 });
    expect(kind(i, "total").perChange).toBeCloseTo(1);
    expect(kind(i, "sync")).toMatchObject({ stops: 0, medianWaitMs: null, open: 0, longestOpenMs: null });
  });

  it("takes the median wait of answered checkpoints and shows open ones apart", () => {
    const { change, checkpoint, insights } = setup();
    const id = change({ status: "awaiting_approval" });
    checkpoint(id, "proposal", ago(5), ago(5) + 10 * MIN);
    checkpoint(id, "proposal", ago(4), ago(4) + 30 * MIN);
    checkpoint(id, "proposal", ago(2));
    // Opened before the window: left out.
    checkpoint(id, "proposal", ago(40), ago(39));
    const p = kind(insights(), "proposal");
    expect(p.stops).toBe(3);
    expect(p.medianWaitMs).toBe(20 * MIN);
    expect(p.open).toBe(1);
    expect(p.longestOpenMs).toBe(2 * DAY);
  });
});

describe("insights: estimate against actual", () => {
  it("places finished changes below, within or above their range", () => {
    const { change, run, insights } = setup();
    const above = change({ estimate: { low: 2, high: 4, unknownPhases: [], scope: "project" } });
    run(above, { phase: "implement", startedAt: ago(1), cost: 5 });
    const edge = change({ estimate: { low: 2, high: 4, unknownPhases: [], scope: "project" } });
    run(edge, { phase: "implement", startedAt: ago(2), cost: 4 });
    const none = change({ estimate: null });
    run(none, { phase: "implement", startedAt: ago(1), cost: 1 });
    const e = insights().estimates;
    expect(e).toMatchObject({ below: 0, within: 1, above: 1, withoutEstimate: 1 });
    expect(e.points.map((p) => p.changeId)).toEqual([above, edge]);
    expect(e.points[0].actual / 3).toBeCloseTo(1.67, 2);
    expect(e.medianRatio).toBeCloseTo((5 / 3 + 4 / 3) / 2);
  });
});

describe("insights: flaky tests", () => {
  it("finds tests that passed and failed within one verification", () => {
    const { change, run, testRun, insights } = setup();
    const p = (name: string): TestCaseResult => ({ name, status: "passed" });
    const f = (name: string): TestCaseResult => ({ name, status: "failed" });
    const id = change();
    // Verification 1: "a" passes, passes, fails → flaky. "b" fails throughout.
    run(id, { phase: "verify", startedAt: ago(3), endedAt: ago(3) + 10 * MIN, status: "failed" });
    testRun(id, ago(3) + MIN, 1, [p("a"), f("b")]);
    testRun(id, ago(3) + 2 * MIN, 2, [p("a"), f("b")]);
    testRun(id, ago(3) + 3 * MIN, 3, [f("a"), f("b")]);
    // Verification 2: "b" passes throughout → not flaky across verifications.
    run(id, { phase: "verify", startedAt: ago(2), endedAt: ago(2) + 10 * MIN });
    testRun(id, ago(2) + MIN, 1, [p("a"), p("b")]);
    testRun(id, ago(2) + 2 * MIN, 2, [p("a"), p("b")]);
    // A project without per-test reports, matched by the fallback (no verify run recorded around it).
    const other = change();
    testRun(other, ago(1), 1, [{ name: "(suite)", status: "passed" }], 2);
    testRun(other, ago(1) + MIN, 2, [{ name: "(suite)", status: "failed" }], 2);
    testRun(other, ago(1) + 2 * MIN, 1, [{ name: "(suite)", status: "failed" }], 2);
    const list = insights().flakyTests;
    expect(list.map((t) => t.name)).toEqual(["(suite)", "a"]);
    expect(list.find((t) => t.name === "a")).toMatchObject({ flaky: 1, verifications: 2, changes: 1, lastAt: ago(3) + 3 * MIN, projectName: "app" });
    expect(list.find((t) => t.name === "(suite)")).toMatchObject({ flaky: 1, verifications: 2 });
  });
});

describe("insights: filters", () => {
  it("counts only the chosen project and type in every section", () => {
    const { project, defaultProject, change, run, testRun, checkpoint, escalation, insights } = setup();
    const api2 = project("api").id;
    const seed = (projectId: string, type: ChangeType) => {
      const id = change({ projectId, type, estimate: { low: 1, high: 2, unknownPhases: [], scope: "project" } });
      run(id, { phase: "implement", startedAt: ago(5), cost: 1 });
      escalation(id, ago(4.9));
      run(id, { phase: "verify", startedAt: ago(4), endedAt: ago(4) + 10 * MIN });
      testRun(id, ago(4) + MIN, 1, [{ name: "t", status: "passed" }]);
      testRun(id, ago(4) + 2 * MIN, 2, [{ name: "t", status: "failed" }]);
      checkpoint(id, "proposal", ago(3), ago(3) + MIN);
      return id;
    };
    for (const pid of [defaultProject.id, api2]) for (const t of ["feature", "bugfix"] as const) seed(pid, t);
    const all = insights();
    expect(all.totals.finished).toBe(4);
    const i = insights({ projectId: api2, type: "bugfix" });
    expect(i.totals.finished).toBe(1);
    expect(i.totals.costUsd).toBe(1);
    expect(i.costByStep[0].runs).toBe(1);
    expect(row(i, "implement", "claude")).toMatchObject({ runs: 1, changes: 1, escalationRate: 1 });
    expect(bucket(i, "1")).toBe(1);
    expect(i.checkpoints.activeChanges).toBe(1);
    expect(kind(i, "total").stops).toBe(1);
    expect(i.estimates.points).toHaveLength(1);
    expect(i.flakyTests).toEqual([expect.objectContaining({ projectId: api2, flaky: 1, verifications: 1 })]);
    expect(all.flakyTests.map((t) => [t.projectId, t.flaky]).sort()).toEqual([[api2, 2], [defaultProject.id, 2]].sort());
  });
});

describe("GET /api/insights", () => {
  it("applies defaults, rejects unknown filters and matches nothing for an unknown project", async () => {
    const { store, change, run } = setup();
    run(change({ status: "running" }), { phase: "implement", startedAt: Date.now() - DAY, cost: 1 });
    const app = api(store, new Engine(store));
    const res = await app.request("/api/insights");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Insights;
    expect(body.filters).toEqual({ projectId: "all", type: "all", period: "30" });
    expect(body.empty).toBe(false);
    expect(body.totals.costUsd).toBe(1);
    const bad = await app.request("/api/insights?period=12");
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/period/i);
    const badType = await app.request("/api/insights?type=hotfix");
    expect(badType.status).toBe(400);
    expect((await badType.json()).error).toMatch(/type/i);
    const unknown = (await (await app.request("/api/insights?project=nope&period=all")).json()) as Insights;
    expect(unknown.empty).toBe(true);
    expect(unknown.filters.projectId).toBe("nope");
  });
});
