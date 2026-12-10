// The cost range a change is expected to land in, from earlier changes' phase costs.
import { useQuery } from "@tanstack/react-query";
import { phaseLabel, type ChangeType, type CostEstimate, type Depth, type PipelineConfig } from "@specloop/shared";
import { CircleDollarSign } from "lucide-react";
import { api } from "../api";
import { money } from "./ui";

export const range = (e: CostEstimate) => (money(e.low) === money(e.high) ? `about ${money(e.high)}` : `${money(e.low)} to ${money(e.high)}`);

/** Shown in the new-change form; follows the pipeline, the type, the depth and the explore choice. */
export function EstimateLine({ projectId, pipeline, type, depth, explore }: { projectId: string; pipeline?: PipelineConfig; type: ChangeType; depth: Depth; explore: boolean }) {
  const { data, isLoading } = useQuery({
    queryKey: ["estimate", projectId, pipeline, type, depth, explore],
    queryFn: () => api.estimate(projectId, pipeline, type, depth, explore),
    enabled: !!pipeline,
    placeholderData: (prev) => prev,
  });
  if (!pipeline || isLoading) return null;
  const e = data?.estimate ?? null;
  const cap = pipeline.loop.maxCostUsd;
  return (
    <div className="flex items-start gap-2 rounded-lg border border-rule bg-card px-3 py-2 text-sm">
      <CircleDollarSign size={15} className="mt-0.5 shrink-0 text-ink-faint" aria-hidden />
      <div className="min-w-0 flex-1">
        {!e ? (
          <p className="text-ink-soft">No cost history yet. Estimates appear once changes have finished with these agents and models.</p>
        ) : (
          <>
            <p>
              <span className="text-ink-soft">Estimated </span>
              <span className="font-medium tabular-nums">{range(e)}</span>
              {e.scope !== "project" && (
                <span className="text-ink-faint"> · {e.scope === "all" ? "from all projects" : "some steps from all projects"}</span>
              )}
              {cap && <span className="text-ink-faint"> · cost cap {money(cap)}</span>}
            </p>
            {e.unknownPhases.length > 0 && (
              <p className="text-xs text-ink-faint">
                Not included, no runs with this agent and model yet: {e.unknownPhases.map((p) => phaseLabel({ depth }, p)).join(", ")}.
              </p>
            )}
            {cap && e.high > cap && <p className="text-xs text-wait-ink">The upper end is above the cap, so the change may stop at {money(cap)} and wait for you.</p>}
          </>
        )}
      </div>
    </div>
  );
}
