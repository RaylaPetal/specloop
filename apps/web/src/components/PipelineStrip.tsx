import { PHASE_LABEL, PIPELINE, type Change, type Phase } from "@specloop/shared";
import { AGENT_LABEL } from "./status";

const W = 1000;
const Y = 76;
const X0 = 70;
const X1 = 930;
const xOf = (i: number) => X0 + ((X1 - X0) / (PIPELINE.length - 1)) * i;

type State = "done" | "active" | "stuck" | "failed" | "todo";

function stationState(change: Change, i: number): State {
  const cur = PIPELINE.indexOf(change.phase);
  if (change.status === "done") return "done";
  if (i < cur) return "done";
  if (i > cur) return "todo";
  if (change.status === "running" || change.status === "queued") return "active";
  if (change.status === "failed") return "failed";
  if (change.status === "needs_attention" || change.status === "awaiting_approval") return "stuck";
  return "todo";
}

const COLOR: Record<State, string> = {
  done: "var(--color-pass)",
  active: "var(--color-draft)",
  stuck: "var(--color-wait)",
  failed: "var(--color-fail)",
  todo: "var(--color-rule-strong)",
};

function subtitle(change: Change, p: Phase) {
  if (p === "verify") return `${change.pipeline.loop.consistencyRuns}× runs`;
  const cfg = change.pipeline.phases[p as Exclude<Phase, "verify">];
  if (!cfg) return "";
  return `${AGENT_LABEL[cfg.agent]}${cfg.model ? ` ${cfg.model}` : ""}, ${cfg.effort}`;
}

export function PipelineStrip({ change, onSelect }: { change: Change; onSelect?: (p: Phase) => void }) {
  const iImpl = PIPELINE.indexOf("implement");
  const iVer = PIPELINE.indexOf("verify");
  const iRev = PIPELINE.indexOf("review");
  const inLoop = change.iteration > 0;
  const max = change.pipeline.loop.maxIterations;

  return (
    <svg viewBox={`0 0 ${W} 160`} className="h-auto w-full min-w-[760px] select-none" role="img" aria-label={`Pipeline, currently at ${PHASE_LABEL[change.phase]}`}>
      {/* rails */}
      {PIPELINE.slice(0, -1).map((_, i) => {
        const a = stationState(change, i);
        const b = stationState(change, i + 1);
        const solid = a === "done" && b !== "todo";
        const flowing = a === "done" && b === "active";
        return (
          <line
            key={i}
            x1={xOf(i) + 12}
            x2={xOf(i + 1) - 12}
            y1={Y}
            y2={Y}
            stroke={solid ? "var(--color-ink)" : "var(--color-rule-strong)"}
            strokeWidth={solid ? 2 : 1.5}
            strokeDasharray={solid && !flowing ? undefined : "6 6"}
            className={flowing ? "dash-flow" : undefined}
          />
        );
      })}

      {/* fix loop: verify / review back to implement */}
      <path
        d={`M ${xOf(iRev)} ${Y - 14} C ${xOf(iRev)} ${Y - 56}, ${xOf(iImpl)} ${Y - 56}, ${xOf(iImpl)} ${Y - 14}`}
        fill="none"
        stroke={inLoop ? "var(--color-draft)" : "var(--color-rule-strong)"}
        strokeWidth={1.5}
        strokeDasharray="3 5"
        markerEnd="url(#arrow)"
      />
      <text x={(xOf(iImpl) + xOf(iRev)) / 2} y={Y - 56} textAnchor="middle" className="fill-ink-soft" style={{ font: "500 13px var(--font-sans)" }}>
        {inLoop ? `Round ${change.iteration} of ${max}` : `Up to ${max} rounds`}
      </text>
      <defs>
        <marker id="arrow" viewBox="0 0 10 10" refX="6" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" fill={inLoop ? "var(--color-draft)" : "var(--color-rule-strong)"} />
        </marker>
      </defs>

      {/* stations */}
      {PIPELINE.map((p, i) => {
        const s = stationState(change, i);
        const x = xOf(i);
        const filled = s !== "todo";
        return (
          <g key={p} onClick={() => onSelect?.(p)} style={{ cursor: onSelect ? "pointer" : undefined }}>
            {s === "active" && <circle cx={x} cy={Y} r={9} fill="var(--color-draft)" className="station-pulse" />}
            <circle cx={x} cy={Y} r={11} fill={filled ? COLOR[s] : "var(--color-sheet)"} stroke={COLOR[s]} strokeWidth={2} />
            {s === "done" && <path d={`M ${x - 4.5} ${Y} l 3 3.2 l 6 -6.4`} stroke="white" strokeWidth={2.2} fill="none" strokeLinecap="round" strokeLinejoin="round" />}
            {s === "active" && <circle cx={x} cy={Y} r={3.5} fill="white" />}
            {(s === "stuck" || s === "failed") && (
              <text x={x} y={Y + 4.5} textAnchor="middle" fill="white" style={{ font: "700 13px var(--font-sans)" }}>!</text>
            )}
            {p === "verify" && <title>Runs the locked acceptance tests and the full suite</title>}
            <text x={x} y={Y + 38} textAnchor="middle" className={s === "todo" ? "fill-ink-faint" : "fill-ink"} style={{ font: `${s === "active" || s === "stuck" ? 600 : 500} 14.5px var(--font-sans)` }}>
              {PHASE_LABEL[p]}
            </text>
            <text x={x} y={Y + 57} textAnchor="middle" className="fill-ink-faint" style={{ font: "400 12px var(--font-sans)" }}>
              {subtitle(change, p)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
