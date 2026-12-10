import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  AGENT_ROLE_INFO,
  AGENT_ROLES,
  DEFAULT_PIPELINE,
  DEPTH_PRESETS,
  DEPTHS,
  EMPTY_PROFILE,
  INSTRUCTIONS_MAX,
  PHASE_LABEL,
  type AgentPhase,
  type AgentProfile,
  type AgentProfiles,
  type AgentRole,
  type Depth,
  type PipelineConfig,
  type Project,
  type SkillInfo,
} from "@specloop/shared";
import { api } from "../api";
import { AgentRow, AgentTable, CostProfile, EscalationRow, PHASE_HELP, withAgents } from "../components/PipelineEditor";
import { Button, cn, Select, Textarea } from "../components/ui";

export function agentsSearch(s: Record<string, unknown>): { project?: string } {
  return { project: typeof s.project === "string" && s.project ? s.project : undefined };
}

/** Who works on changes: each agent's model, standing instructions and skills, for all projects or one of them. */
export function Agents() {
  const { project: id } = useSearch({ from: "/agents" });
  const nav = useNavigate({ from: "/agents" });
  const { data: projects } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const [dirty, setDirty] = useState(false);
  const project = projects?.find((p) => p.id === id) ?? null;
  return (
    <div className="mx-auto max-w-4xl px-4 py-7 pb-24 sm:px-8">
      <div className="mb-6 flex flex-wrap items-end gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-bold tracking-tight">Agents</h1>
          <p className="text-sm text-ink-soft">Four agents work on every change. Set who they run on, and what they should always know.</p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <span className="shrink-0 text-ink-soft">Settings for</span>
          <Select
            className="w-52"
            value={project?.id ?? ""}
            disabled={dirty}
            title={dirty ? "Save or discard your changes first" : undefined}
            onChange={(e) => void nav({ search: { project: e.target.value || undefined }, replace: true })}
          >
            <option value="">All projects</option>
            {projects?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </label>
      </div>
      {projects && <AgentsForm key={project?.id ?? ""} project={project} onDirty={setDirty} />}
    </div>
  );
}

function AgentsForm({ project, onDirty }: { project: Project | null; onDirty: (v: boolean) => void }) {
  const qc = useQueryClient();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const { data: agents = [] } = useQuery({ queryKey: ["agents"], queryFn: api.agents });
  const { data: catalog } = useQuery({ queryKey: ["models"], queryFn: api.models, staleTime: 10 * 60_000 });
  const key = ["agent-profiles", project?.id ?? ""];
  const { data: view, error } = useQuery({ queryKey: key, queryFn: () => api.agentProfiles(project?.id) });

  // Unsaved edits; undefined and missing ones show what is saved. A null pipeline goes back to the defaults.
  const [pipeline, setPipeline] = useState<PipelineConfig | null | undefined>(undefined);
  const [edits, setEdits] = useState<Partial<AgentProfiles>>({});
  const dirty = pipeline !== undefined || Object.keys(edits).length > 0;
  const mark = (v: boolean) => onDirty(v);
  const changePipeline = (p: PipelineConfig | null) => (setPipeline(p), mark(true));
  const discard = () => (setPipeline(undefined), setEdits({}), mark(false));

  const save = useMutation({
    mutationFn: async () => {
      if (pipeline !== undefined) {
        // Only the agents: the loop settings are edited elsewhere, maybe since this page loaded.
        if (project) {
          const saved = (await api.projects()).find((p) => p.id === project.id)?.pipeline;
          await api.updateProject(project.id, { pipeline: pipeline && (saved ? withAgents(saved, pipeline) : pipeline) });
        } else if (pipeline) await api.saveSettings({ pipeline: withAgents((await api.settings()).pipeline, pipeline) });
        setPipeline(undefined);
      }
      for (const role of AGENT_ROLES) {
        const profile = edits[role];
        if (!profile) continue;
        await api.saveAgentProfile({ projectId: project?.id, role, profile });
      }
    },
    onSettled: async () => {
      await Promise.all(["settings", "projects", "agent-profiles"].map((k) => qc.invalidateQueries({ queryKey: [k] })));
    },
    onSuccess: discard,
  });

  if (error) return <p role="alert" className="text-sm text-fail">{error.message}</p>;
  if (!view || !settings) return null;
  const own = pipeline !== undefined ? pipeline : project ? project.pipeline : settings.pipeline;
  const shown = own ?? settings.pipeline;
  const saved = (project ? view.project : view.global)!;
  const tooLong = AGENT_ROLES.some((r) => (edits[r]?.instructions.length ?? 0) > INSTRUCTIONS_MAX);

  return (
    <>
      <section className="mb-5 rounded-xl border border-rule bg-sheet p-5">
        {own ? (
          <>
            <CostProfile value={own} onChange={changePipeline} />
            <p className="mt-3 text-xs text-ink-faint">
              New changes start with these; existing ones keep theirs. Mixing vendors helps: the reviewer catches more when it isn't the model that wrote the code. Fix rounds, the cost cap and where
              changes stop for you are {project ? "in the project's form on " : "in "}
              <Link to={project ? "/projects" : "/settings"} className="text-draft hover:underline">{project ? "Projects" : "Settings"}</Link>.
            </p>
            <button className="mt-2 text-sm text-draft hover:underline" onClick={() => changePipeline(project ? null : withAgents(own, structuredClone(DEFAULT_PIPELINE)))}>
              {project ? "Use the models for all projects again" : "Reset to recommended"}
            </button>
            {project && pipeline !== null && <p className="text-xs text-ink-faint">That also drops this project's own fix rounds, cost cap and checkpoints.</p>}
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <p className="flex-1 text-ink-soft">{project!.name} uses the models set for all projects. Instructions and skills below come on top of the ones for all projects.</p>
            <Button onClick={() => changePipeline(structuredClone(settings.pipeline))}>Choose other models</Button>
          </div>
        )}
      </section>

      {AGENT_ROLES.map((role) => (
        <section key={role} aria-labelledby={`role-${role}`} className="mb-5 rounded-xl border border-rule bg-sheet p-5">
          <h2 id={`role-${role}`} className="font-semibold">{AGENT_ROLE_INFO[role].label}</h2>
          <p className="mb-4 text-sm text-ink-soft">
            {AGENT_ROLE_INFO[role].hint}.{role === "spec" && " In a Quick change it writes the whole spec in one go, with the Proposal step's agent."}
          </p>
          <fieldset disabled={!own} className={cn(!own && "opacity-70")}>
            <AgentTable>
              {AGENT_ROLE_INFO[role].phases.map((p) => (
                <AgentRow
                  key={p}
                  label={PHASE_LABEL[p]}
                  help={PHASE_HELP[p]}
                  cfg={shown.phases[p]}
                  onChange={(c) => changePipeline({ ...shown, phases: { ...shown.phases, [p]: c } })}
                  agents={agents}
                  catalog={catalog?.[shown.phases[p].agent]}
                />
              ))}
              {role === "implement" && <EscalationRow value={shown} onChange={changePipeline} agents={agents} catalog={catalog} />}
            </AgentTable>
          </fieldset>
          <ProfileEditor
            role={role}
            project={project}
            value={edits[role] ?? saved[role] ?? EMPTY_PROFILE}
            global={view.global[role]}
            skills={view.skills}
            onChange={(p) => (setEdits((e) => ({ ...e, [role]: p })), mark(true))}
          />
          <BuiltIn phases={AGENT_ROLE_INFO[role].phases} />
        </section>
      ))}

      {dirty && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-rule bg-sheet/95 px-8 py-3 backdrop-blur">
          <div className="mx-auto flex max-w-4xl items-center justify-end gap-3">
            {save.error ? <span role="alert" className="text-sm text-fail">{save.error.message}</span> : <span className="text-sm text-ink-soft">Unsaved changes for {project ? project.name : "all projects"}</span>}
            <Button variant="quiet" onClick={discard}>Discard</Button>
            <Button variant="primary" onClick={() => save.mutate()} disabled={save.isPending || tooLong}>Save agents</Button>
          </div>
        </div>
      )}
    </>
  );
}

function ProfileEditor({ role, project, value, global, skills, onChange }: { role: AgentRole; project: Project | null; value: AgentProfile; global: AgentProfile; skills: SkillInfo[]; onChange: (p: AgentProfile) => void }) {
  const n = value.instructions.length;
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((x) => x !== id));
  const repo = skills.filter((s) => s.source === "repo");
  // A missing skill only concerns the agent it was given to.
  const personal = skills.filter((s) => s.source === "user" && (!s.missing || value.skills.includes(s.id) || (project && global.skills.includes(s.id))));
  const given = repo.filter((s) => !value.skillsOff.includes(s.id)).length + new Set([...value.skills, ...(project ? global.skills : [])]).size;
  return (
    <div className="mt-5 space-y-4">
      <div>
        <label className="mb-1 block text-sm font-medium" htmlFor={`instructions-${role}`}>Standing instructions{project ? ` for ${project.name}` : ""}</label>
        {project && global.instructions && (
          <details className="mb-2 rounded-md border border-rule bg-paper px-3 py-2 text-sm">
            <summary className="cursor-pointer text-ink-soft">It also gets the instructions for all projects. This project's win where they disagree.</summary>
            <p className="mt-2 whitespace-pre-wrap text-ink-soft">{global.instructions}</p>
          </details>
        )}
        <Textarea
          id={`instructions-${role}`}
          rows={4}
          value={value.instructions}
          onChange={(e) => onChange({ ...value, instructions: e.target.value })}
          placeholder={PLACEHOLDER[role]}
          aria-invalid={n > INSTRUCTIONS_MAX}
          aria-describedby={`instructions-hint-${role}`}
        />
        <p id={`instructions-hint-${role}`} className={cn("mt-1 text-xs", n > INSTRUCTIONS_MAX ? "text-fail" : "text-ink-faint")}>
          Only this agent gets them, from the next step it starts. They can't unlock tests or skip checks.{" "}
          {n > 0 && `${n.toLocaleString()} of ${INSTRUCTIONS_MAX.toLocaleString()} characters, about ${Math.ceil(n / 4).toLocaleString()} tokens sent on every turn.`}
        </p>
      </div>

      <details>
        <summary className="cursor-pointer text-sm font-medium">
          Skills <span className="font-normal text-ink-faint">{given ? `${given} given` : "none given"}</span>
        </summary>
        <div className="mt-2 space-y-3">
          {project ? (
            <SkillList title={`In ${project.name}'s repository`} empty="No skills in .claude/skills or .agents/skills." skills={repo} checked={(s) => !value.skillsOff.includes(s.id)} onToggle={(s, on) => onChange({ ...value, skillsOff: toggle(value.skillsOff, s.id, !on) })} />
          ) : (
            <p className="text-xs text-ink-faint">A repository's own skills are on for every agent. Pick a project above to turn one off.</p>
          )}
          <SkillList
            title="Yours"
            empty="No skills in your Claude Code or Codex skills folders."
            skills={personal}
            checked={(s) => value.skills.includes(s.id) || (!!project && global.skills.includes(s.id))}
            fixed={(s) => !!project && global.skills.includes(s.id)}
            onToggle={(s, on) => onChange({ ...value, skills: toggle(value.skills, s.id, on) })}
          />
        </div>
      </details>
    </div>
  );
}

const PLACEHOLDER: Record<AgentRole, string> = {
  spec: "Keep proposals under a page. Prefer extending an existing capability over adding one…",
  tests: "Use the helpers in test/support. One behavior per test…",
  implement: "No new dependencies. Follow the patterns in src/services…",
  review: "Check that public functions are documented. Don't comment on formatting…",
};

function SkillList({ title, empty, skills, checked, fixed, onToggle }: { title: string; empty: string; skills: SkillInfo[]; checked: (s: SkillInfo) => boolean; fixed?: (s: SkillInfo) => boolean; onToggle: (s: SkillInfo, on: boolean) => void }) {
  return (
    <fieldset>
      <legend className="mb-1 text-xs text-ink-soft">{title}</legend>
      {!skills.length && <p className="text-xs text-ink-faint">{empty}</p>}
      {skills.length > 0 && (
        <ul className="max-h-72 divide-y divide-rule overflow-y-auto rounded-md border border-rule">
          {skills.map((s) => (
            <li key={s.id}>
              <label className="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-sm hover:bg-rule/30" title={s.path}>
                <input type="checkbox" className="mt-1 accent-draft" checked={checked(s)} disabled={fixed?.(s)} onChange={(e) => onToggle(s, e.target.checked)} />
                <span className="min-w-0">
                  <span className="font-medium">{s.name}</span>
                  {fixed?.(s) && <span className="ml-2 text-xs text-ink-faint">given for all projects</span>}
                  {s.missing && <span className="ml-2 rounded-full bg-wait-soft px-1.5 py-px text-xs text-wait-ink">missing</span>}
                  <span className="line-clamp-2 text-xs text-ink-soft">{s.missing ? "Its folder isn't there any more. Steps run without it." : s.description}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}

/** What Specloop itself tells the agent, as it is sent. */
function BuiltIn({ phases }: { phases: readonly AgentPhase[] }) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<AgentPhase>(phases.includes("propose") ? "propose" : phases[0]);
  const [depth, setDepth] = useState<Depth>("full");
  const { data, error } = useQuery({ queryKey: ["agent-prompt", phase, depth], queryFn: () => api.agentPrompt(phase, depth), enabled: open, staleTime: Infinity });
  return (
    <details className="mt-4" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-sm font-medium">
        Built-in instructions <span className="font-normal text-ink-faint">what Specloop tells it, read-only</span>
      </summary>
      <div className="mt-2 flex flex-wrap gap-2">
        {phases.length > 1 && (
          <Select className="w-44" value={phase} onChange={(e) => setPhase(e.target.value as AgentPhase)} aria-label="Step">
            {phases.map((p) => <option key={p} value={p}>{PHASE_LABEL[p]}</option>)}
          </Select>
        )}
        <Select className="w-32" value={depth} onChange={(e) => setDepth(e.target.value as Depth)} aria-label="Depth">
          {DEPTHS.map((d) => <option key={d} value={d}>{DEPTH_PRESETS[d].label}</option>)}
        </Select>
      </div>
      {error && <p className="mt-2 text-sm text-fail">{error.message}</p>}
      {data && (
        <pre tabIndex={0} aria-label="Built-in instructions" className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-console px-3 py-2 font-mono text-xs leading-relaxed text-console-ink">
          {`${data.system}\n\n${"─".repeat(24)}\n\n${data.prompt}`}
        </pre>
      )}
    </details>
  );
}
