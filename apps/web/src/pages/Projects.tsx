import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PipelineConfig, Project } from "@specloop/shared";
import { Code2, Pencil, Plus } from "lucide-react";
import { api, type ProjectInput } from "../api";
import { PipelineEditor } from "../components/PipelineEditor";
import { Button, Dialog, Empty, Field, Input, Textarea } from "../components/ui";

export function Projects() {
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const [editing, setEditing] = useState<Project | "new" | null>(null);
  return (
    <div className="mx-auto max-w-4xl px-8 py-7">
      <header className="mb-6 flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Projects</h1>
          <p className="text-sm text-ink-soft">Local git repositories the agents work in. Each change gets its own worktree, so your checkout is never touched.</p>
        </div>
        <Button variant="primary" onClick={() => setEditing("new")}>
          <Plus size={16} /> Add project
        </Button>
      </header>
      {!projects.length && <Empty title="No projects yet">Add the path to a git repository on this machine.</Empty>}
      <ul className="divide-y divide-rule overflow-hidden rounded-xl border border-rule bg-sheet">
        {projects.map((p) => (
          <li key={p.id} className="flex items-start gap-4 px-5 py-4">
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{p.name}</p>
              <p className="truncate font-mono text-[12.5px] text-ink-soft">{p.repoPath}</p>
              <p className="mt-1 text-sm text-ink-faint">
                Base branch {p.baseBranch}
                {p.testCommand ? <>, tests run with <code className="font-mono text-[12px]">{p.testCommand}</code></> : ", test command chosen by the tests agent"}
                {p.pipeline ? ", custom agents" : ""}
              </p>
            </div>
            <Button variant="quiet" onClick={() => api.open({ projectId: p.id })}>
              <Code2 size={15} /> Open
            </Button>
            <Button onClick={() => setEditing(p)}>
              <Pencil size={14} /> Edit
            </Button>
          </li>
        ))}
      </ul>
      {editing && <ProjectDialog project={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function ProjectDialog({ project, onClose }: { project: Project | null; onClose: () => void }) {
  const qc = useQueryClient();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const { data: agents = [] } = useQuery({ queryKey: ["agents"], queryFn: api.agents });
  const [f, setF] = useState<ProjectInput>(
    project ?? { name: "", repoPath: "", baseBranch: "", setupCommand: "", testCommand: "", junitPath: "", extraRepos: [], notes: "", pipeline: null },
  );
  const [extra, setExtra] = useState(f.extraRepos.join("\n"));
  const set = <K extends keyof ProjectInput>(k: K, v: ProjectInput[K]) => setF((x) => ({ ...x, [k]: v }));

  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, extraRepos: extra.split("\n").map((s) => s.trim()).filter(Boolean) };
      return project ? api.updateProject(project.id, body) : api.createProject(body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["projects"] });
      onClose();
    },
  });
  const del = useMutation({
    mutationFn: () => api.deleteProject(project!.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["projects"] });
      onClose();
    },
  });

  return (
    <Dialog open onClose={onClose} title={project ? `Edit ${project.name}` : "Add project"} wide>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input value={f.name} onChange={(e) => set("name", e.target.value)} required autoFocus />
          </Field>
          <Field label="Base branch" hint="Leave empty to use the current branch">
            <Input value={f.baseBranch} onChange={(e) => set("baseBranch", e.target.value)} placeholder="main" />
          </Field>
        </div>
        <Field label="Repository path">
          <Input value={f.repoPath} onChange={(e) => set("repoPath", e.target.value)} placeholder="~/code/my-plugin" required className="font-mono" disabled={!!project} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Test command" hint="Optional. The tests agent proposes one if empty.">
            <Input value={f.testCommand} onChange={(e) => set("testCommand", e.target.value)} placeholder="dotnet test" className="font-mono" />
          </Field>
          <Field label="JUnit report path" hint="Optional. Gives per-test results in the matrix.">
            <Input value={f.junitPath} onChange={(e) => set("junitPath", e.target.value)} placeholder="TestResults/junit.xml" className="font-mono" />
          </Field>
        </div>
        <Field label="Setup command" hint="Runs in the worktree before each test round, e.g. installing dependencies">
          <Input value={f.setupCommand} onChange={(e) => set("setupCommand", e.target.value)} placeholder="pnpm install --frozen-lockfile" className="font-mono" />
        </Field>
        <Field label="Other repositories agents may read" hint="One path per line. Useful for shared libraries or a sibling plugin.">
          <Textarea rows={2} value={extra} onChange={(e) => setExtra(e.target.value)} className="font-mono" />
        </Field>
        <Field label="Notes for agents" hint="Added to every prompt: conventions, gotchas, things they keep getting wrong.">
          <Textarea rows={3} value={f.notes} onChange={(e) => set("notes", e.target.value)} />
        </Field>
        <div>
          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              className="accent-draft"
              checked={!!f.pipeline}
              onChange={(e) => set("pipeline", e.target.checked && settings ? (structuredClone(settings.pipeline) as PipelineConfig) : null)}
            />
            Use different agents for this project
          </label>
          {f.pipeline && (
            <div className="mt-3 rounded-lg border border-rule bg-white p-4">
              <PipelineEditor value={f.pipeline} onChange={(p) => set("pipeline", p)} agents={agents} />
            </div>
          )}
        </div>
        {save.error && <p className="text-sm text-fail">{save.error.message}</p>}
        <div className="flex items-center gap-2 pt-1">
          {project && (
            <Button type="button" variant="danger" onClick={() => del.mutate()}>
              Remove project
            </Button>
          )}
          <span className="flex-1" />
          <Button type="button" variant="quiet" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={save.isPending}>{project ? "Save project" : "Add project"}</Button>
        </div>
      </form>
    </Dialog>
  );
}
