import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { AGENT_PHASES, EFFORTS, PHASE_LABEL, type AgentAvailability, type AgentConfig, type AgentModels, type ModelCatalog, type PipelineConfig } from "@specloop/shared";
import { api } from "../api";
import { AGENT_LABEL } from "./status";
import { Input, Select, cn } from "./ui";

const CUSTOM = "__custom__";

/** `into` with the agents of `from`: what the Agents page saves, so it leaves the loop settings alone. */
export const withAgents = (into: PipelineConfig, from: PipelineConfig): PipelineConfig => ({ phases: from.phases, loop: { ...into.loop, escalation: from.loop.escalation } });
/** `into` with the loop settings of `from`: what Settings saves, so it leaves the agents alone. */
export const withLoop = (into: PipelineConfig, from: PipelineConfig): PipelineConfig => ({ phases: into.phases, loop: { ...from.loop, escalation: into.loop.escalation } });

/**
 * Model choice for one step: the agent's default, the models this account can use (listed by the agent's own
 * CLI/SDK), or a custom id typed by hand.
 */
function ModelPicker({ cfg, catalog, onChange, label }: { cfg: AgentConfig; catalog?: AgentModels; onChange: (model: string) => void; label: string }) {
  const models = catalog?.models ?? [];
  const known = models.find((m) => m.value === cfg.model);
  const [custom, setCustom] = useState(!!cfg.model && !!catalog && !known);
  if (cfg.agent === "fake") return <Select disabled aria-label={`${label} model`}><option>Scripted, no model</option></Select>;

  const showCustom = custom || (!!cfg.model && !!catalog && !known);
  // Claude lists aliases that follow the newest release (opus, sonnet…) and pinned versions (claude-…).
  const latest = models.filter((m) => !m.value.startsWith("claude-"));
  const pinned = models.filter((m) => m.value.startsWith("claude-"));
  const groups = cfg.agent === "claude" && pinned.length ? [["Latest of each family", latest], ["Pinned versions", pinned]] as const : [["Models", models]] as const;
  const opt = (m: AgentModels["models"][number]) => (
    <option key={m.value} value={m.value} title={m.description}>
      {m.label}{m.label.toLowerCase() !== m.value ? ` · ${m.value}` : ""}
    </option>
  );

  return (
    <div className="space-y-1">
      <Select
        value={showCustom ? CUSTOM : cfg.model}
        onChange={(e) => {
          const v = e.target.value;
          setCustom(v === CUSTOM);
          if (v !== CUSTOM) onChange(v);
        }}
        aria-label={`${label} model`}
      >
        <option value="">Default{catalog?.defaultLabel ? ` (${catalog.defaultLabel})` : ""}</option>
        {groups.map(([g, list]) => list.length > 0 && <optgroup key={g} label={g}>{list.map(opt)}</optgroup>)}
        <option value={CUSTOM}>Custom…</option>
      </Select>
      {showCustom ? (
        <Input value={cfg.model} onChange={(e) => onChange(e.target.value)} placeholder="model id" className="font-mono text-xs" aria-label={`${label} custom model`} autoFocus={custom && !cfg.model} />
      ) : (
        known?.description && <p className="line-clamp-2 text-[11px] leading-snug text-ink-faint" title={known.description}>{known.description}</p>
      )}
      {!catalog && <p className="text-[11px] text-ink-faint">Loading models…</p>}
    </div>
  );
}

export const PHASE_HELP: Record<string, string> = {
  explore: "Features started with Explore, and spikes: investigates and suggests approaches, then waits for you",
  propose: "Writes the OpenSpec proposal",
  design: "Writes delta specs and design against the real code",
  tasks: "Breaks the work into testable tasks, validated by OpenSpec",
  tests: "Writes acceptance tests, which get locked",
  implement: "Writes code until the locked tests pass",
  review: "Read-only review of the full diff",
};

/** One step's agent, model, effort and budget: a row of AgentTable. */
export function AgentRow({ label, help, cfg, onChange, agents, catalog }: { label: string; help: string; cfg: AgentConfig; onChange: (c: AgentConfig) => void; agents: AgentAvailability[]; catalog?: AgentModels }) {
  const supported = catalog?.models.find((m) => m.value === cfg.model)?.efforts ?? [];
  return (
    <tr className="border-b border-rule/70 last:border-0">
      <td className="py-2.5 pr-4 align-top">
        <div className="font-medium">{label}</div>
        <div className="text-xs text-ink-faint">{help}</div>
      </td>
      <td className="py-2.5 pr-2 align-top">
        {/* Switching agent resets the model: ids are agent-specific. */}
        <Select value={cfg.agent} onChange={(e) => onChange({ ...cfg, agent: e.target.value as AgentConfig["agent"], model: "" })} aria-label={`${label} agent`}>
          {agents.map((a) => (
            <option key={a.agent} value={a.agent}>
              {AGENT_LABEL[a.agent]}
              {a.available ? "" : " (offline)"}
            </option>
          ))}
        </Select>
      </td>
      <td className="py-2.5 pr-2 align-top">
        <ModelPicker key={cfg.agent} cfg={cfg} catalog={catalog} label={label} onChange={(model) => onChange({ ...cfg, model })} />
      </td>
      <td className="py-2.5 pr-2 align-top">
        <Select value={cfg.effort} onChange={(e) => onChange({ ...cfg, effort: e.target.value as AgentConfig["effort"] })} aria-label={`${label} effort`}>
          {EFFORTS.map((e) => {
            const off = supported.length > 0 && !supported.includes(e);
            return <option key={e} value={e} disabled={off}>{e}{off ? " (not on this model)" : ""}</option>;
          })}
        </Select>
      </td>
      <td className="py-2.5 align-top">
        <Input
          type="number"
          min={0}
          step={0.5}
          value={cfg.budgetUsd ?? ""}
          placeholder="none"
          onChange={(e) => onChange({ ...cfg, budgetUsd: e.target.value ? Number(e.target.value) : null })}
          aria-label={`${label} budget`}
          className="w-24"
        />
      </td>
    </tr>
  );
}

type Phase = (typeof AGENT_PHASES)[number];
type Preset = { id: string; label: string; hint: string; claude: (p: Phase) => { model: string; effort: AgentConfig["effort"] } };

/**
 * One-click cost profiles for the Claude steps (other agents keep their model). Most of a change's cost is the
 * acceptance tests and implementation, so those get the strongest model only in "Max".
 */
const PRESETS: Preset[] = [
  {
    id: "economy",
    label: "Economy",
    hint: "Sonnet everywhere: the one for Pro and other usage plans",
    claude: (p) => ({ model: "sonnet", effort: p === "tasks" || p === "review" ? "low" : "medium" }),
  },
  {
    id: "balanced",
    label: "Balanced",
    hint: "Opus designs, Sonnet does the rest",
    claude: (p) => (p === "design" ? { model: "opus", effort: "high" } : { model: "sonnet", effort: p === "implement" ? "high" : "medium" }),
  },
  {
    id: "max",
    label: "Max",
    hint: "Opus everywhere, high effort",
    claude: () => ({ model: "opus", effort: "high" }),
  },
];

export function CostProfile({ value, onChange }: { value: PipelineConfig; onChange: (p: PipelineConfig) => void }) {
  const applyPreset = (preset: Preset) => {
    const phases = { ...value.phases };
    for (const p of AGENT_PHASES) if (phases[p].agent === "claude") phases[p] = { ...phases[p], ...preset.claude(p) };
    onChange({ ...value, phases });
  };
  const active = PRESETS.find((pr) => AGENT_PHASES.every((p) => value.phases[p].agent !== "claude" || (value.phases[p].model === pr.claude(p).model && value.phases[p].effort === pr.claude(p).effort)));
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="mr-1 text-sm font-medium">Cost profile</span>
      {PRESETS.map((pr) => (
        <button
          key={pr.id}
          type="button"
          onClick={() => applyPreset(pr)}
          title={pr.hint}
          className={cn("rounded-full border px-3 py-1 text-sm", active?.id === pr.id ? "border-draft bg-draft-soft font-medium text-draft" : "border-rule-strong text-ink-soft hover:border-ink-soft hover:text-ink")}
        >
          {pr.label}
        </button>
      ))}
      <span className="text-xs text-ink-faint">{active ? active.hint : "Custom"}. Sets the Claude steps; tune each step below.</span>
    </div>
  );
}

/** Columns of AgentRow and EscalationRow. */
export function AgentTable({ children }: { children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] text-sm">
        <thead>
          <tr className="border-b border-rule text-left text-xs text-ink-faint">
            <th className="pb-2 font-medium">Step</th>
            <th className="w-40 pb-2 font-medium">Agent</th>
            <th className="w-56 pb-2 font-medium">Model</th>
            <th className="w-32 pb-2 font-medium">Effort</th>
            <th className="w-24 pb-2 font-medium">Budget $</th>
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/** Who takes over implementation when it is stuck. */
export function EscalationRow({ value, onChange, agents, catalog }: { value: PipelineConfig; onChange: (p: PipelineConfig) => void; agents: AgentAvailability[]; catalog?: ModelCatalog }) {
  const { loop } = value;
  const setLoop = (patch: Partial<PipelineConfig["loop"]>) => onChange({ ...value, loop: { ...loop, ...patch } });
  const esc = loop.escalation;
  const escEfforts = esc ? (catalog?.[esc.agent].models.find((m) => m.value === esc.model)?.efforts ?? []) : [];
  return (
    <tr>
      <td className="py-2.5 pr-4 align-top">
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" className="accent-draft" checked={!!loop.escalation} onChange={(e) => setLoop({ escalation: e.target.checked ? { ...value.phases.implement, effort: "xhigh" } : null })} />
          When stuck, escalate to
        </label>
        <div className="text-xs text-ink-faint">Takes over implementation after the same failure repeats</div>
      </td>
      {loop.escalation ? (
        <>
          <td className="py-2.5 pr-2 align-top">
            <Select value={loop.escalation.agent} onChange={(e) => setLoop({ escalation: { ...loop.escalation!, agent: e.target.value as AgentConfig["agent"], model: "" } })} aria-label="Escalation agent">
              {agents.map((a) => <option key={a.agent} value={a.agent}>{AGENT_LABEL[a.agent]}</option>)}
            </Select>
          </td>
          <td className="py-2.5 pr-2 align-top">
            <ModelPicker key={loop.escalation.agent} cfg={loop.escalation} catalog={catalog?.[loop.escalation.agent]} label="Escalation" onChange={(model) => setLoop({ escalation: { ...loop.escalation!, model } })} />
          </td>
          <td className="py-2.5 pr-2 align-top">
            <Select value={loop.escalation.effort} onChange={(e) => setLoop({ escalation: { ...loop.escalation!, effort: e.target.value as AgentConfig["effort"] } })} aria-label="Escalation effort">
              {EFFORTS.map((e) => {
                const off = escEfforts.length > 0 && !escEfforts.includes(e);
                return <option key={e} value={e} disabled={off}>{e}{off ? " (not on this model)" : ""}</option>;
              })}
            </Select>
          </td>
          <td />
        </>
      ) : (
        <td colSpan={4} className="py-2.5 text-xs text-ink-faint align-top">Off: a repeated failure hands the change to you.</td>
      )}
    </tr>
  );
}

/** Who works on each step (`loop` leaves that out: the Agents page sets it), how the fix loop runs, and where it stops. */
export function PipelineEditor({ value, onChange, agents, show = "all" }: { value: PipelineConfig; onChange: (p: PipelineConfig) => void; agents: AgentAvailability[]; show?: "all" | "loop" }) {
  const loop = value.loop;
  const setLoop = (patch: Partial<PipelineConfig["loop"]>) => onChange({ ...value, loop: { ...loop, ...patch } });
  const { data: catalog } = useQuery({ queryKey: ["models"], queryFn: api.models, staleTime: 10 * 60_000 });
  return (
    <div className="space-y-6">
      {show === "all" && (
        <>
          <CostProfile value={value} onChange={onChange} />
          <AgentTable>
            {AGENT_PHASES.map((p) => (
              <AgentRow key={p} label={PHASE_LABEL[p]} help={PHASE_HELP[p]} cfg={value.phases[p]} onChange={(c) => onChange({ ...value, phases: { ...value.phases, [p]: c } })} agents={agents} catalog={catalog?.[value.phases[p].agent]} />
            ))}
            <EscalationRow value={value} onChange={onChange} agents={agents} catalog={catalog} />
          </AgentTable>
        </>
      )}

      <LoopProfile value={value} onChange={onChange} />

      <div className="grid gap-x-4 gap-y-3 sm:grid-cols-3">
        <NumberField label="Fix rounds" value={loop.maxIterations} min={1} max={20} onChange={(n) => setLoop({ maxIterations: n })} hint="Implement → verify → review rounds before it asks you" />
        <NumberField label="Review rounds" value={loop.maxReviewRounds} min={0} max={10} onChange={(n) => setLoop({ maxReviewRounds: n })} hint="Times the reviewer can send code back. Then it finishes with the open issues left as diff comments" />
        <NumberField label="Passing runs" value={loop.consistencyRuns} min={1} max={10} onChange={(n) => setLoop({ consistencyRuns: n })} hint="The full suite must pass this many times in a row" />
        <label className="block">
          <span className="mb-1 block text-sm font-medium">Cost cap per change</span>
          <span className="relative block">
            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-ink-faint">$</span>
            <Input
              type="number"
              min={1}
              step={1}
              value={loop.maxCostUsd ?? ""}
              placeholder="No cap"
              onChange={(e) => setLoop({ maxCostUsd: e.target.value ? Number(e.target.value) : null })}
              className="pl-7"
            />
          </span>
          <span className="mt-1 block text-xs text-ink-faint">Stops and asks you once a change spends this much</span>
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">Task limit</span>
          <Input
            type="number"
            min={1}
            step={1}
            value={loop.maxTasks ?? ""}
            placeholder="No limit"
            onChange={(e) => setLoop({ maxTasks: e.target.value ? Math.max(1, Math.round(Number(e.target.value))) : null })}
          />
          <span className="mt-1 block text-xs text-ink-faint">Stops after planning when the task list is longer, so you can split the change</span>
        </label>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-medium">Stop for you</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <Toggle checked={loop.proposalGate} onChange={(v) => setLoop({ proposalGate: v })} title="Review the proposal" hint="Accept, edit or send it back before specs and code" />
          <Toggle checked={loop.approvalGate} onChange={(v) => setLoop({ approvalGate: v })} title="Approve the spec" hint="Pause after the task list, before tests and code" />
        </div>
      </div>
    </div>
  );
}

type LoopPreset = { id: string; label: string; hint: string; loop: Pick<PipelineConfig["loop"], "maxIterations" | "maxReviewRounds" | "maxTasks" | "maxCostUsd"> };

/**
 * One-click loop profiles. The fix and review rounds, and how big a change gets, are what decide what it spends;
 * passing runs are Specloop's own test runs and cost no tokens.
 */
const LOOP_PRESETS: LoopPreset[] = [
  {
    id: "lean",
    label: "Lean",
    hint: "For Pro and other usage plans: fewer rounds, one review follow-up, stops on big plans and at $8. Pair it with the Economy profile on the Agents page",
    loop: { maxIterations: 3, maxReviewRounds: 1, maxTasks: 12, maxCostUsd: 8 },
  },
  {
    id: "thorough",
    label: "Thorough",
    hint: "More fix and review rounds, no limits",
    loop: { maxIterations: 5, maxReviewRounds: 2, maxTasks: null, maxCostUsd: null },
  },
];

function LoopProfile({ value, onChange }: { value: PipelineConfig; onChange: (p: PipelineConfig) => void }) {
  const active = LOOP_PRESETS.find((pr) => (Object.keys(pr.loop) as (keyof LoopPreset["loop"])[]).every((k) => value.loop[k] === pr.loop[k]));
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="mr-1 text-sm font-medium">Usage</span>
      {LOOP_PRESETS.map((pr) => (
        <button
          key={pr.id}
          type="button"
          onClick={() => onChange({ ...value, loop: { ...value.loop, ...pr.loop } })}
          title={pr.hint}
          className={cn("rounded-full border px-3 py-1 text-sm", active?.id === pr.id ? "border-draft bg-draft-soft font-medium text-draft" : "border-rule-strong text-ink-soft hover:border-ink-soft hover:text-ink")}
        >
          {pr.label}
        </button>
      ))}
      <span className="text-xs text-ink-faint">{active ? active.hint : "Custom"}.</span>
    </div>
  );
}

function Toggle({ checked, onChange, title, hint }: { checked: boolean; onChange: (v: boolean) => void; title: string; hint: string }) {
  return (
    <label className={cn("flex h-full cursor-pointer items-start gap-2.5 rounded-lg border px-3.5 py-3", checked ? "border-draft/50 bg-draft-soft/50" : "border-rule hover:border-rule-strong")}>
      <input type="checkbox" className="mt-0.5 accent-draft" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs text-ink-faint">{hint}</span>
      </span>
    </label>
  );
}

function NumberField({ label, value, onChange, min, max, hint }: { label: string; value: number; onChange: (n: number) => void; min: number; max: number; hint?: string }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium">{label}</span>
      <Input type="number" min={min} max={max} value={value} onChange={(e) => onChange(Math.max(min, Math.min(max, Number(e.target.value) || min)))} />
      {hint && <span className="mt-1 block text-xs text-ink-faint">{hint}</span>}
    </label>
  );
}
