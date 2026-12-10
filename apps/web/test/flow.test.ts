import { describe, expect, it } from "vitest";
import { DEFAULT_PIPELINE, quickPipeline, stepsDone, type AgentEvent, type Change, type Checkpoint, type EventKind, type Phase, type PhaseRun } from "@specloop/shared";
import { actionText, flowOf, groupEvents, recentActions, type FlowGate, type FlowStep } from "../src/flow";

const MIN = 60_000;
const pipeline = { ...DEFAULT_PIPELINE, loop: { ...DEFAULT_PIPELINE.loop, maxIterations: 5, proposalGate: true, approvalGate: true } };
const change = (over: Partial<Change> = {}) => ({ type: "feature", explore: false, depth: "full", phase: "implement", status: "running", iteration: 1, checkpoint: null, pipeline, ...over }) as Change;
const run = (id: string, phase: Phase, startedAt: number, endedAt: number | null, costUsd = 0) =>
  ({ id, phase, startedAt, endedAt, costUsd, iteration: 1, status: endedAt ? "succeeded" : "running" }) as PhaseRun;
const at = (kind: Checkpoint["kind"]) => ({ id: "c", changeId: "x", kind, openedAt: 1, answeredAt: null, answer: "" }) as Checkpoint;
const flow = (c: Change, runs: PhaseRun[] = [], checkpoints: Checkpoint[] = []) => flowOf({ change: c, runs, checkpoints }, 10 * MIN);
const steps = (c: Change, runs?: PhaseRun[]) => flow(c, runs).nodes.filter((n): n is FlowStep => n.kind === "step");
const gates = (c: Change, cps?: Checkpoint[]) => flow(c, [], cps).nodes.filter((n): n is FlowGate => n.kind === "gate");
const order = (c: Change) => flow(c).nodes.map((n) => (n.kind === "step" ? n.phase : `[${n.gate}]`));

describe("the flow", () => {
  it("has the steps the change runs with its checkpoints between them", () => {
    expect(order(change())).toEqual(["propose", "[proposal]", "design", "tasks", "[tasks]", "tests", "implement", "verify", "review"]);
    expect(order(change({ explore: true }))[1]).toBe("[exploration]");
    expect(order(change({ type: "spike" }))).toEqual(["explore"]);
    const none = { ...pipeline, loop: { ...pipeline.loop, proposalGate: false, approvalGate: false } };
    expect(gates(change({ pipeline: none }))).toEqual([]);
    const quick = change({ depth: "quick", pipeline: quickPipeline(none) });
    expect(steps(quick).map((s) => s.label)).toEqual(["Spec", "Acceptance tests", "Implement", "Verify", "Review"]);
    expect(gates(change({ depth: "quick", pipeline: { ...none, loop: { ...none.loop, approvalGate: true } } })).map((g) => g.label)).toEqual(["Accept spec"]);
    // A checkpoint it stopped at once stays, also when the setting is off.
    expect(gates(change({ pipeline: none }), [at("tasks")]).map((g) => [g.gate, g.state])).toEqual([["tasks", "done"]]);
  });

  it("marks done, running and coming steps in words too", () => {
    expect(steps(change()).map((s) => s.word)).toEqual(["Done", "Done", "Done", "Done", "Running", "To come", "To come"]);
    expect(steps(change({ status: "done", phase: "review" })).every((s) => s.state === "done")).toBe(true);
    const now = (status: Change["status"]) => steps(change({ status })).find((s) => s.current);
    expect(now("failed")).toMatchObject({ phase: "implement", state: "failed", word: "Failed" });
    expect(now("needs_attention")).toMatchObject({ state: "waiting", word: "Needs you" });
    expect(now("queued")).toMatchObject({ state: "todo", word: "Queued" });
    expect(now("paused")!.word).toBe("Paused");
    expect(now("cancelled")!.word).toBe("Stopped");
    expect(now("done")).toBeUndefined();
  });

  it("marks the checkpoint the change waits at", () => {
    const waiting = (kind: Checkpoint["kind"], phase: Phase, over: Partial<Change> = {}) => change({ status: "awaiting_approval", checkpoint: at(kind), phase, iteration: 0, ...over });
    const proposal = waiting("proposal", "design");
    expect(steps(proposal).map((s) => s.state)).toEqual(["done", "todo", "todo", "todo", "todo", "todo", "todo"]);
    expect(steps(proposal).some((s) => s.current)).toBe(false);
    expect(gates(proposal).map((g) => g.state)).toEqual(["waiting", "todo"]);
    expect(gates(waiting("tasks", "tests")).map((g) => g.state)).toEqual(["done", "waiting"]);
    expect(gates(waiting("exploration", "propose", { explore: true })).map((g) => g.state)).toEqual(["waiting", "todo", "todo"]);
    expect(steps(waiting("sync", "verify")).find((s) => s.phase === "verify")).toMatchObject({ state: "waiting", current: true });
  });

  it("shows the round on the way back", () => {
    expect(flow(change({ iteration: 0 })).loop).toBeNull();
    expect(flow(change({ iteration: 2 })).loop).toEqual({ round: 2, text: "Round 2 of 5" });
    expect(flow(change({ iteration: 7 })).loop!.text).toBe("Round 7");
  });

  it("adds up time and cost over a step's runs", () => {
    const runs = [run("a", "implement", 0, 4 * MIN, 0.5), run("v", "verify", 4 * MIN, 5 * MIN), run("b", "implement", 8 * MIN, null, 0.25)];
    const of = (p: Phase) => steps(change(), runs).find((s) => s.phase === p)!;
    expect(of("implement")).toMatchObject({ ms: 6 * MIN, cost: 0.75, runs: 2 });
    expect(of("verify")).toMatchObject({ ms: MIN, cost: null, runs: 1 });
    expect(of("review")).toMatchObject({ ms: null, cost: null, runs: 0, word: "To come" });
    expect(of("verify").word).toBe("Runs again");
  });

  it("counts the steps behind a change", () => {
    expect(stepsDone(change())).toEqual({ done: 4, total: 7 });
    expect(stepsDone(change({ status: "done", phase: "review" }))).toEqual({ done: 7, total: 7 });
  });
});

let id = 0;
const ev = (kind: EventKind, phaseRunId: string | null = "r1", over: Partial<AgentEvent> = {}): AgentEvent => ({ id: ++id, changeId: "x", phaseRunId, ts: id, kind, title: kind, body: "", ...over });
const many = (n: number, kind: EventKind, r?: string) => Array.from({ length: n }, () => ev(kind, r));

describe("activity", () => {
  const runs = [run("r1", "implement", 0, 1000), run("r2", "verify", 1000, null)];

  it("folds three or more actions in a row", () => {
    const list = [ev("text"), ...many(12, "command"), ...many(3, "file"), ev("text"), ...many(2, "command"), ev("error"), ...many(3, "tool")];
    const [g] = groupEvents(list, runs, { order: "oldest" });
    expect(g.items.map((i) => (i.type === "fold" ? i.text : i.event.kind))).toEqual(["text", "12 commands, 3 files", "text", "command", "command", "error", "3 tool calls"]);
    expect(g.actions).toBe(20);
    expect(groupEvents(list, runs, { order: "oldest", kinds: ["command", "file", "tool"], folds: false })[0].items).toHaveLength(20);
  });

  it("puts the newest first, or the oldest, and keeps keys as a fold grows", () => {
    const list = [ev("text", "r1"), ...many(3, "command", "r2")];
    const newest = groupEvents(list, runs, { order: "newest" });
    expect(newest.map((g) => [g.key, g.latest])).toEqual([["r2", true], ["r1", false]]);
    const key = newest[0].items[0].key;
    const fold = groupEvents([...list, ev("command", "r2")], runs, { order: "newest" })[0].items[0];
    expect(fold.key).toBe(key);
    expect(fold.type === "fold" && fold.events[0].id > fold.events[3].id).toBe(true);
    expect(groupEvents(list, runs, { order: "oldest" }).map((g) => [g.key, g.latest])).toEqual([["r1", false], ["r2", true]]);
  });

  it("gives events without a run to the run going on, and has one group per run", () => {
    const done = [run("r1", "implement", 0, 500)];
    const list = [ev("status", null, { ts: 1 }), ev("text", "r1", { ts: 10 }), ev("warning", null, { ts: 20 }), ev("text", "r1", { ts: 30 }), ev("status", null, { ts: 600 })];
    const g = groupEvents(list, done, { order: "oldest" });
    expect(g.map((x) => [x.run?.id, x.items.length, x.latest])).toEqual([[undefined, 1, false], ["r1", 3, true], [undefined, 1, false]]);
  });

  it("shows one step's runs only", () => {
    expect(groupEvents([ev("text", "r1"), ev("text", "r2")], runs, { order: "newest", phase: "verify" }).map((g) => g.key)).toEqual(["r2"]);
  });

  it("says what an action did, never just the tool", () => {
    expect(actionText({ kind: "command", title: "Run the tests", body: "pnpm test" })).toBe("Run the tests");
    expect(actionText({ kind: "command", title: "Bash", body: "pnpm test\nmore" })).toBe("pnpm test");
    expect(actionText({ kind: "file", title: "Edit", body: "src/a.ts" })).toBe("Edit src/a.ts");
  });

  it("lists the five latest actions without the current one", () => {
    const list = [...many(7, "command"), ev("text")];
    const last = list[6];
    const recent = recentActions(list, { kind: "command", title: "x", at: 1, eventId: last.id });
    expect(recent.map((e) => e.id)).toEqual([list[5], list[4], list[3], list[2], list[1]].map((e) => e.id));
  });
});
