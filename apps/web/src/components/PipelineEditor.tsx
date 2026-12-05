import { AGENT_PHASES, EFFORTS, PHASE_LABEL, type AgentAvailability, type AgentConfig, type PipelineConfig } from "@specloop/shared";
import { AGENT_LABEL } from "./status";
import { Input, Select, cn } from "./ui";

const MODEL_HINTS: Record<string, string> = {
  claude: "default, or e.g. claude-opus-5-5",
  codex: "default, or e.g. gpt-5.4",
  fake: "n/a",
};

const PHASE_HELP: Record<string, string> = {
  propose: "Explores the repo and writes proposal.md",
  design: "Writes design.md against the real code",
  tasks: "Breaks the work into testable tasks",
  tests: "Writes acceptance tests, which get locked",
  implement: "Writes code until the locked tests pass",
  review: "Read-only review of the full diff",
};

function AgentRow({ label, help, cfg, onChange, agents }: { label: string; help: string; cfg: AgentConfig; onChange: (c: AgentConfig) => void; agents: AgentAvailability[] }) {
  return (
    <tr className="border-b border-rule/70 last:border-0">
      <td className="py-2.5 pr-4 align-top">
        <div className="font-medium">{label}</div>
        <div className="text-xs text-ink-faint">{help}</div>
      </td>
      <td className="py-2.5 pr-2 align-top">
        <Select value={cfg.agent} onChange={(e) => onChange({ ...cfg, agent: e.target.value as AgentConfig["agent"] })} aria-label={`${label} agent`}>
          {agents.map((a) => (
            <option key={a.agent} value={a.agent}>
              {AGENT_LABEL[a.agent]}
              {a.available ? "" : " (offline)"}
            </option>
          ))}
        </Select>
      </td>
      <td className="py-2.5 pr-2 align-top">
        <Input value={cfg.model} placeholder={MODEL_HINTS[cfg.agent]} onChange={(e) => onChange({ ...cfg, model: e.target.value })} aria-label={`${label} model`} />
      </td>
      <td className="py-2.5 pr-2 align-top">
        <Select value={cfg.effort} onChange={(e) => onChange({ ...cfg, effort: e.target.value as AgentConfig["effort"] })} aria-label={`${label} effort`}>
          {EFFORTS.map((e) => (
            <option key={e} value={e}>{e}</option>
          ))}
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

export function PipelineEditor({ value, onChange, agents }: { value: PipelineConfig; onChange: (p: PipelineConfig) => void; agents: AgentAvailability[] }) {
  const setPhase = (p: (typeof AGENT_PHASES)[number], c: AgentConfig) => onChange({ ...value, phases: { ...value.phases, [p]: c } });
  const loop = value.loop;
  const setLoop = (patch: Partial<PipelineConfig["loop"]>) => onChange({ ...value, loop: { ...loop, ...patch } });

  return (
    <div className="space-y-6">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead>
            <tr className="border-b border-rule text-left text-xs text-ink-faint">
              <th className="pb-2 font-medium">Step</th>
              <th className="w-40 pb-2 font-medium">Agent</th>
              <th className="pb-2 font-medium">Model</th>
              <th className="w-32 pb-2 font-medium">Effort</th>
              <th className="w-24 pb-2 font-medium">Budget $</th>
            </tr>
          </thead>
          <tbody>
            {AGENT_PHASES.map((p) => (
              <AgentRow key={p} label={PHASE_LABEL[p]} help={PHASE_HELP[p]} cfg={value.phases[p]} onChange={(c) => setPhase(p, c)} agents={agents} />
            ))}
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
                    <Select value={loop.escalation.agent} onChange={(e) => setLoop({ escalation: { ...loop.escalation!, agent: e.target.value as AgentConfig["agent"] } })} aria-label="Escalation agent">
                      {agents.map((a) => <option key={a.agent} value={a.agent}>{AGENT_LABEL[a.agent]}</option>)}
                    </Select>
                  </td>
                  <td className="py-2.5 pr-2 align-top">
                    <Input value={loop.escalation.model} placeholder={MODEL_HINTS[loop.escalation.agent]} onChange={(e) => setLoop({ escalation: { ...loop.escalation!, model: e.target.value } })} aria-label="Escalation model" />
                  </td>
                  <td className="py-2.5 pr-2 align-top">
                    <Select value={loop.escalation.effort} onChange={(e) => setLoop({ escalation: { ...loop.escalation!, effort: e.target.value as AgentConfig["effort"] } })} aria-label="Escalation effort">
                      {EFFORTS.map((e) => <option key={e} value={e}>{e}</option>)}
                    </Select>
                  </td>
                  <td />
                </>
              ) : (
                <td colSpan={4} className="py-2.5 text-xs text-ink-faint align-top">Off: a repeated failure hands the change to you.</td>
              )}
            </tr>
          </tbody>
        </table>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <NumberField label="Fix rounds before asking you" value={loop.maxIterations} min={1} max={20} onChange={(n) => setLoop({ maxIterations: n })} />
        <NumberField label="Passing runs required" value={loop.consistencyRuns} min={1} max={10} onChange={(n) => setLoop({ consistencyRuns: n })} hint="The whole suite must pass this many times in a row" />
        <label className={cn("flex items-start gap-2.5 rounded-lg border px-3 py-2.5", loop.approvalGate ? "border-draft/50 bg-draft-soft/50" : "border-rule")}>
          <input type="checkbox" className="mt-1 accent-draft" checked={loop.approvalGate} onChange={(e) => setLoop({ approvalGate: e.target.checked })} />
          <span>
            <span className="block text-sm font-medium">Approve spec before building</span>
            <span className="block text-xs text-ink-faint">Pauses after the task list</span>
          </span>
        </label>
      </div>
    </div>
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
