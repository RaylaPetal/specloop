// OpenSpec changes that were started in a project's repository, outside Specloop: their cards on the board, and the
// dialog that hands one to the agents.
import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CHANGE_TYPE_PRESETS, depthFor, presetOf, quickPipeline, type ChangeType, type Depth, type PipelineConfig, type Project, type RepoChange } from "@specloop/shared";
import { FolderGit2 } from "lucide-react";
import { api } from "../api";
import { DepthChoice, TypeChoice } from "./ChangeType";
import { PipelineEditor } from "./PipelineEditor";
import { ago, Button, Dialog } from "./ui";

export const REPO_POLL_MS = 15_000;

/** "proposal, 2 specs, tasks": the documents it has. */
export function docsText(c: RepoChange): string {
  const d = c.docs;
  return [d.exploration && "exploration", d.proposal && "proposal", d.specs > 0 && `${d.specs} spec${d.specs === 1 ? "" : "s"}`, d.design && "design", d.tasks && "tasks"].filter(Boolean).join(", ") || "no documents yet";
}

export function RepoProgress({ change: c }: { change: RepoChange }) {
  if (!c.tasksTotal) {
    const only = docsText(c);
    return <p className="text-xs text-ink-soft">Being planned: {only}{only.includes(",") || only.startsWith("no ") ? "" : " only"}</p>;
  }
  const pct = Math.round((c.tasksDone / c.tasksTotal) * 100);
  return (
    <div>
      <p className="flex items-baseline justify-between gap-2 text-xs text-ink-soft">
        <span className="tabular-nums">{c.tasksDone} of {c.tasksTotal} tasks</span>
        <span className="truncate text-ink-faint" title={docsText(c)}>{docsText(c)}</span>
      </p>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-rule" role="progressbar" aria-valuenow={c.tasksDone} aria-valuemin={0} aria-valuemax={c.tasksTotal} aria-label={`${c.slug}: tasks done`}>
        <div className="h-full rounded-full bg-draft" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** The board's section for them; nothing while there are none and every repository could be read. */
export function RepoChangesSection({ projects, all, q }: { projects: Project[]; all: boolean; q: string }) {
  const only = all ? undefined : projects[0]?.id;
  const { data } = useRepoChanges(only, projects.length > 0);
  if (!data) return null;
  const t = q.trim().toLowerCase();
  const items = data.changes.filter((c) => !t || c.slug.toLowerCase().includes(t) || c.slug.replace(/-/g, " ").toLowerCase().includes(t));
  if (!items.length && !data.errors.length) return null;
  const name = (id: string) => projects.find((p) => p.id === id)?.name ?? "";
  return (
    <section className="mb-6">
      <h2 className="mb-2 flex items-baseline gap-2 px-1 text-sm font-semibold">
        <FolderGit2 size={14} className="self-center text-ink-faint" aria-hidden /> Open in the repository
        <span className="font-normal text-ink-faint">{items.length || ""}</span>
      </h2>
      {items.length > 0 && (
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-4">
          {items.map((c) => (
            <Link
              key={`${c.projectId}/${c.slug}`}
              to="/projects/$id/changes/$slug"
              params={{ id: c.projectId, slug: c.slug }}
              className="block rounded-md border border-dashed border-rule-strong bg-card px-3.5 py-2.5 hover:border-ink-soft"
            >
              <p className="truncate font-medium leading-snug" title={c.slug}>{c.slug}</p>
              {all && <p className="text-[11px] text-ink-faint">{name(c.projectId)}</p>}
              <div className="mt-2"><RepoProgress change={c} /></div>
              <p className="mt-1.5 flex gap-2 text-[11px] text-ink-faint">
                <span>Edited {ago(c.editedAt)}</span>
                {c.committed === "no" && <span className="ml-auto text-wait-ink">Not committed</span>}
              </p>
            </Link>
          ))}
        </div>
      )}
      {data.errors.map((e) => (
        <p key={e.projectId} role="alert" className="mt-2 px-1 text-sm text-wait-ink">Couldn't read {name(e.projectId)}: {e.message}</p>
      ))}
    </section>
  );
}

export const useRepoChanges = (projectId: string | undefined, enabled = true) =>
  useQuery({ queryKey: ["repo-changes", projectId ?? "all"], queryFn: () => api.repoChanges(projectId), refetchInterval: REPO_POLL_MS, enabled });

/** What a takeover does with the change as it is. */
function plan(c: RepoChange, type: ChangeType, depth: Depth, base: string) {
  const specs = presetOf(type).deltaSpecs === "none" || c.docs.specs > 0;
  if (c.docs.proposal && specs && c.docs.tasks) return "Its spec is complete: if it passes OpenSpec's validation, work starts at Acceptance tests and the documents stay as they are.";
  if (depth === "quick") return c.docs.proposal ? "The agent completes its spec, then you accept it." : "The agent writes its spec, then you accept it.";
  if (!c.docs.proposal) return "The agent writes its proposal first.";
  return `The agents go on from the documents it has, starting with the first missing one.${c.committed === "no" ? ` They are committed to ${base} first.` : ""}`;
}

export function AdoptDialog({ open, onClose, change, project }: { open: boolean; onClose: () => void; change: RepoChange; project: Project }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const { data: agents = [] } = useQuery({ queryKey: ["agents"], queryFn: api.agents });
  const [type, setType] = useState<ChangeType>("feature");
  const [asked, setAsked] = useState<Depth>(() => (localStorage.getItem("specloop.depth") === "full" ? "full" : "quick"));
  const [custom, setCustom] = useState<PipelineConfig | null>(null);
  const depth = depthFor(type, asked);
  const base = project.pipeline ?? settings?.pipeline;
  const adopt = useMutation({
    mutationFn: () => api.adoptRepoChange(project.id, change.slug, { type, depth, pipeline: custom ?? undefined }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: ["repo-changes"] });
      void qc.invalidateQueries({ queryKey: ["changes"] });
      void nav({ to: "/changes/$id", params: { id: c.id } });
    },
  });
  return (
    <Dialog open={open} onClose={onClose} title={`Implement ${change.slug}`} wide={!!custom}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          adopt.mutate();
        }}
      >
        <p className="text-sm text-ink-soft">{plan(change, type, depth, project.baseBranch)}</p>
        {change.tasksDone > 0 && (
          <p role="alert" className="rounded-lg border border-wait/40 bg-wait-soft px-3 py-2 text-sm text-wait-ink">
            {change.tasksDone} of {change.tasksTotal} tasks are ticked, so code for this change may already exist. Specloop can't check that its new
            tests fail before the implementation: it locks them without that check and goes on with the unticked tasks. Commit the existing code to{" "}
            {project.baseBranch} first, or the agents won't have it.
          </p>
        )}
        <DepthChoice value={depth} onChange={setAsked} />
        <TypeChoice value={type} onChange={setType} types={(Object.keys(CHANGE_TYPE_PRESETS) as ChangeType[]).filter((t) => CHANGE_TYPE_PRESETS[t].delivers)} />
        {base && (
          <div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="accent-draft" checked={!!custom} onChange={(e) => setCustom(e.target.checked ? structuredClone(depth === "quick" ? quickPipeline(base) : base) : null)} />
              Choose agents for this change only
            </label>
            {custom && (
              <div className="mt-3 rounded-lg border border-rule bg-card p-4">
                <PipelineEditor value={custom} onChange={setCustom} agents={agents} />
              </div>
            )}
          </div>
        )}
        {adopt.error && <p role="alert" className="text-sm text-fail">{adopt.error.message}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="quiet" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={adopt.isPending}>{change.tasksDone > 0 ? "Continue it" : "Start"}</Button>
        </div>
      </form>
    </Dialog>
  );
}
