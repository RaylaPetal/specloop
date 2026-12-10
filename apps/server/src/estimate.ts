// What a change will likely cost, from what the same phases cost earlier changes (same agent and model).
import { AGENT_PHASES, changePhases, type AgentPhase, type CostEstimate, type PipelineConfig, type StepsOf } from "@specloop/shared";
import type { Store } from "./store.js";

/** Fewer finished changes than this in the project → use all projects' history for that phase. */
const MIN_SAMPLES = 3;

/** Linear-interpolated percentile of sorted values (p in 0..1). */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/**
 * The range a change would cost: per agent step its type runs, the 25th to 90th percentile of what that step cost
 * finished changes (this project first, all projects below 3 samples), summed. History is shared by all types.
 * Steps with no history at all are left out and named. Null when no step has any history.
 */
export function estimateCost(store: Store, projectId: string, pipeline: PipelineConfig, change: StepsOf): CostEstimate | null {
  const phases = changePhases(change).filter((p): p is AgentPhase => (AGENT_PHASES as readonly string[]).includes(p));
  let low = 0;
  let high = 0;
  const unknownPhases: AgentPhase[] = [];
  const scopes = new Set<"project" | "all">();
  for (const phase of phases) {
    const cfg = pipeline.phases[phase];
    let totals = store.phaseTotals(phase, cfg.agent, cfg.model, projectId, change.depth);
    let scope: "project" | "all" = "project";
    if (totals.length < MIN_SAMPLES) {
      const all = store.phaseTotals(phase, cfg.agent, cfg.model, undefined, change.depth);
      if (all.length > totals.length) {
        totals = all;
        scope = "all";
      }
    }
    if (!totals.length) {
      unknownPhases.push(phase);
      continue;
    }
    totals.sort((a, b) => a - b);
    low += percentile(totals, 0.25);
    high += percentile(totals, 0.9);
    scopes.add(scope);
  }
  if (!scopes.size) return null;
  return {
    low: round(low),
    high: round(high),
    unknownPhases,
    scope: scopes.size > 1 ? "mixed" : [...scopes][0],
  };
}

const round = (n: number) => Math.round(n * 10000) / 10000;
