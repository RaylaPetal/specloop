import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PipelineConfig, Project } from "@specloop/shared";
import { marked } from "marked";
import { BookOpen, ChevronDown, ExternalLink, Loader2, Pencil, Plus, RotateCcw } from "lucide-react";
import { api, type ProjectInput } from "../api";
import { OpenButton } from "../components/OpenButton";
import { PipelineEditor } from "../components/PipelineEditor";
import { selectProject } from "../selectedProject";
import { DemoButton, SetupProgress } from "../components/Setup";
import { Button, cn, Dialog, Empty, Field, Input, Textarea } from "../components/ui";

export function Projects() {
  const { data: projects = [] } = useQuery({
    queryKey: ["projects"],
    queryFn: api.projects,
    // Poll while a setup is running; progress is stored on the project.
    refetchInterval: (q) => (q.state.data?.some((p) => p.setup?.status === "running") ? 1000 : false),
  });
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Project | null>(null);
  return (
    <div className="mx-auto max-w-4xl px-8 py-7">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight">Projects</h1>
          <p className="text-sm text-ink-soft">Local git repositories the agents work in. Each change gets its own worktree, so your checkout is never touched.</p>
        </div>
        <div className="flex gap-2">
          <DemoButton />
          <Button variant="primary" onClick={() => setAdding(true)}>
            <Plus size={16} /> Add project
          </Button>
        </div>
      </header>
      {!projects.length && <Empty title="No projects yet">Add the path to a git repository on this machine. Setup does the rest.</Empty>}
      <ul className="space-y-3">
        {projects.map((p) => (
          <ProjectCard key={p.id} p={p} onEdit={() => setEditing(p)} />
        ))}
      </ul>
      {adding && <AddProjectDialog onClose={() => setAdding(false)} />}
      {editing && <EditProjectDialog project={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function ProjectCard({ p, onEdit }: { p: Project; onEdit: () => void }) {
  const qc = useQueryClient();
  const status = p.setup?.status;
  const [showSetup, setShowSetup] = useState(false);
  const rerun = useMutation({
    mutationFn: () => api.rerunSetup(p.id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["projects"] }),
  });
  const expanded = status === "running" || status === "failed" || showSetup;
  return (
    <li className="rounded-xl border border-rule bg-sheet">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-5 py-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-semibold">{p.name}</p>
            <SetupBadge status={status} />
          </div>
          <p className="truncate font-mono text-[12.5px] text-ink-soft">{p.repoPath}</p>
          <p className="mt-1 text-sm text-ink-faint">
            Base branch {p.baseBranch}
            {p.setup?.stack.length ? `, ${p.setup.stack.join(", ")}` : ""}
            {p.pipeline ? ", custom agents" : ""}
          </p>
          {p.setup?.prUrl && status === "ready" && (
            <a href={p.setup.prUrl} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 text-sm text-draft hover:underline">
              Setup pull request <ExternalLink size={12} />
            </a>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <OpenButton variant="quiet" target={{ projectId: p.id }} label="Open" title={p.repoPath} />
          <Button onClick={onEdit}>
            <Pencil size={14} /> Edit
          </Button>
        </div>
      </div>
      {p.setup && (
        <div className="border-t border-rule px-5 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <button className="inline-flex items-center gap-1 text-sm text-ink-soft hover:text-ink" onClick={() => setShowSetup((v) => !v)}>
              <ChevronDown size={14} className={cn("transition-transform", !expanded && "-rotate-90")} /> Setup
            </button>
            <span className="flex-1" />
            {status !== "running" && (
              <Button variant="quiet" onClick={() => rerun.mutate()} disabled={rerun.isPending}>
                <RotateCcw size={14} /> Run setup again
              </Button>
            )}
          </div>
          {expanded && (
            <div className="mt-2 pb-1">
              <SetupProgress setup={p.setup} />
            </div>
          )}
        </div>
      )}
      {!p.setup && (
        <div className="flex items-center gap-3 border-t border-rule px-5 py-3 text-sm text-ink-soft">
          Added before automatic setup existed.
          <Button variant="outline" onClick={() => rerun.mutate()} disabled={rerun.isPending}>Run setup</Button>
        </div>
      )}
      <ProjectSpecs p={p} onShowSetup={() => (p.setup ? setShowSetup(true) : rerun.mutate())} />
    </li>
  );
}

/** The project's OpenSpec capabilities: from the base branch, or from the checkout when specs are local. */
function ProjectSpecs({ p, onShowSetup }: { p: Project; onShowSetup: () => void }) {
  const [open, setOpen] = useState(false);
  const [reading, setReading] = useState<string | null>(null);
  const { data } = useQuery({ queryKey: ["specs", p.id], queryFn: () => api.specs(p.id) });
  const caps = data?.capabilities ?? [];
  const where = data?.local ? "your checkout (specs are git-ignored here)" : `${p.baseBranch}`;
  return (
    <div className="border-t border-rule px-5 py-3">
      <button className="inline-flex items-center gap-1 text-sm text-ink-soft hover:text-ink" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <ChevronDown size={14} className={cn("transition-transform", !open && "-rotate-90")} /> Specs
        <span className="text-ink-faint">{data ? `· ${caps.length} capabilit${caps.length === 1 ? "y" : "ies"}` : ""}</span>
      </button>
      {open && data && (
        <div className="mt-2 pb-1">
          {!caps.length ? (
            <p className="text-sm text-ink-soft">
              No capabilities in <code className="font-mono text-[12.5px]">openspec/specs</code> on {where} yet. They appear as finished changes are
              archived.{" "}
              <button className="text-draft hover:underline" onClick={onShowSetup}>
                {p.setup ? "See the project setup" : "Run setup"}
              </button>
            </p>
          ) : (
            <>
              <p className="mb-2 text-xs text-ink-faint">From {where}. Explore and propose are given the ones related to each request.</p>
              <ul className="divide-y divide-rule rounded-lg border border-rule bg-card">
                {caps.map((c) => (
                  <li key={c.path}>
                    <button className="flex w-full items-start gap-3 px-3 py-2 text-left hover:bg-paper" onClick={() => setReading(c.path)}>
                      <BookOpen size={14} className="mt-0.5 shrink-0 text-ink-faint" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block font-mono text-[13px] text-ink">{c.path}</span>
                        {c.purpose && <span className="line-clamp-2 block text-sm text-ink-soft">{c.purpose}</span>}
                      </span>
                      <span className="shrink-0 text-xs text-ink-faint tabular-nums">
                        {c.requirements.length} requirement{c.requirements.length === 1 ? "" : "s"}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {reading && <SpecDialog projectId={p.id} path={reading} onClose={() => setReading(null)} />}
    </div>
  );
}

function SpecDialog({ projectId, path, onClose }: { projectId: string; path: string; onClose: () => void }) {
  const { data, error } = useQuery({ queryKey: ["spec", projectId, path], queryFn: () => api.spec(projectId, path) });
  return (
    <Dialog open onClose={onClose} title={path} wide>
      {error && <p className="text-sm text-fail">{error.message}</p>}
      {/* The spec comes from the maintainer's own repository. */}
      {data && <article className="doc" dangerouslySetInnerHTML={{ __html: marked.parse(data.text, { async: false }) as string }} />}
    </Dialog>
  );
}

function SetupBadge({ status }: { status?: "running" | "ready" | "failed" }) {
  if (!status) return null;
  const meta = {
    running: ["Setting up", "bg-draft-soft text-draft"],
    ready: ["Ready", "bg-pass-soft text-pass-ink"],
    failed: ["Setup failed", "bg-fail-soft text-fail"],
  }[status];
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium", meta[1])}>
      {status === "running" && <Loader2 size={11} className="animate-spin" />}
      {meta[0]}
    </span>
  );
}

function AddProjectDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [repoPath, setRepoPath] = useState("");
  const add = useMutation({
    mutationFn: () => api.createProject({ repoPath }),
    onSuccess: (p) => {
      selectProject(p.id);
      void qc.invalidateQueries({ queryKey: ["projects"] });
      onClose();
    },
  });
  return (
    <Dialog open onClose={onClose} title="Add project">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        <Field label="Repository path" hint="Any local git repository. You can edit the name and notes afterwards.">
          <Input value={repoPath} onChange={(e) => setRepoPath(e.target.value)} placeholder="~/Documents/Projects/my-plugin" required autoFocus className="font-mono" />
        </Field>
        <div className="rounded-lg bg-paper px-4 py-3 text-sm text-ink-soft">
          <p className="mb-1 font-medium text-ink">Setup runs automatically</p>
          <ul className="list-disc space-y-0.5 pl-5">
            <li>Detects the stack and how to install and test it</li>
            <li>Installs OpenSpec, CodeGraph, RTK and Context7 if missing (used only by Specloop's agents)</li>
            <li>Adds OpenSpec on a <code className="font-mono text-[12px]">specloop/setup</code> branch and opens a PR. Your checkout isn't touched.</li>
          </ul>
        </div>
        {add.error && <p className="text-sm text-fail">{add.error.message}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="quiet" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={add.isPending}>
            {add.isPending && <Loader2 size={14} className="animate-spin" />} Add and set up
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function EditProjectDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const qc = useQueryClient();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const { data: agents = [] } = useQuery({ queryKey: ["agents"], queryFn: api.agents });
  const [f, setF] = useState<ProjectInput>(project);
  const [extra, setExtra] = useState(f.extraRepos.join("\n"));
  const set = <K extends keyof ProjectInput>(k: K, v: ProjectInput[K]) => setF((x) => ({ ...x, [k]: v }));

  const save = useMutation({
    mutationFn: () => {
      const { name, baseBranch, setupCommand, testCommand, junitPath, notes, pipeline } = f;
      return api.updateProject(project.id, { name, baseBranch, setupCommand, testCommand, junitPath, notes, pipeline, extraRepos: extra.split("\n").map((s) => s.trim()).filter(Boolean) });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["projects"] });
      onClose();
    },
  });
  const { data: changes = [] } = useQuery({ queryKey: ["changes"], queryFn: api.changes });
  const owned = changes.filter((c) => c.projectId === project.id).length;
  const [confirmDel, setConfirmDel] = useState(false);
  const del = useMutation({
    mutationFn: () => api.deleteProject(project.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["projects"] });
      void qc.invalidateQueries({ queryKey: ["changes"] });
      onClose();
    },
  });

  return (
    <Dialog open onClose={onClose} title={`Edit ${project.name}`} wide>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input value={f.name} onChange={(e) => set("name", e.target.value)} required />
          </Field>
          <Field label="Base branch">
            <Input value={f.baseBranch} onChange={(e) => set("baseBranch", e.target.value)} />
          </Field>
        </div>
        <Field label="Repository path">
          <Input value={f.repoPath} className="font-mono" disabled />
        </Field>
        <Field label="Notes for agents" hint="Added to every prompt: conventions, gotchas, things they keep getting wrong.">
          <Textarea rows={3} value={f.notes} onChange={(e) => set("notes", e.target.value)} />
        </Field>
        <Field label="Other repositories agents may read" hint="One path per line. Useful for shared libraries or a sibling plugin.">
          <Textarea rows={2} value={extra} onChange={(e) => setExtra(e.target.value)} className="font-mono" />
        </Field>

        <details className="rounded-lg border border-rule bg-card px-4 py-3">
          <summary className="cursor-pointer text-sm font-medium">Commands (detected by setup)</summary>
          <div className="mt-3 space-y-4">
            <Field label="Install command" hint="Runs in the worktree before each test round">
              <Input value={f.setupCommand} onChange={(e) => set("setupCommand", e.target.value)} className="font-mono" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Test command" hint="Empty: the tests agent picks one">
                <Input value={f.testCommand} onChange={(e) => set("testCommand", e.target.value)} className="font-mono" />
              </Field>
              <Field label="Test report" hint="JUnit/TRX file, or a folder ending in /">
                <Input value={f.junitPath} onChange={(e) => set("junitPath", e.target.value)} className="font-mono" />
              </Field>
            </div>
          </div>
        </details>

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
            <div className="mt-3 rounded-lg border border-rule bg-card p-4">
              <PipelineEditor value={f.pipeline} onChange={(p) => set("pipeline", p)} agents={agents} />
            </div>
          )}
        </div>
        {save.error && <p className="text-sm text-fail">{save.error.message}</p>}
        {confirmDel && (
          <p className="rounded-lg border border-fail/40 bg-fail-soft px-3 py-2 text-sm text-fail">
            Removes the project from Specloop{owned ? ` with its ${owned} change${owned === 1 ? "" : "s"} and their worktrees` : ""}. Branches stay in the
            repository, and nothing else in it changes.
          </p>
        )}
        <div className="flex items-center gap-2 pt-1">
          <Button type="button" variant="danger" onClick={() => (confirmDel ? del.mutate() : setConfirmDel(true))} disabled={del.isPending}>
            {confirmDel ? "Yes, remove it" : "Remove project"}
          </Button>
          <span className="flex-1" />
          <Button type="button" variant="quiet" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={save.isPending}>Save project</Button>
        </div>
      </form>
    </Dialog>
  );
}
