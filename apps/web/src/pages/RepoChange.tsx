import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Play } from "lucide-react";
import { api } from "../api";
import { DocTabs } from "../components/DocViews";
import { OpenButton } from "../components/OpenButton";
import { AdoptDialog, REPO_POLL_MS, RepoProgress } from "../components/RepoChanges";
import { ago, Button } from "../components/ui";

/** An OpenSpec change of the repository that Specloop didn't make: its documents, read-only, and taking it over. */
export function RepoChangePage({ projectId, slug }: { projectId: string; slug: string }) {
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const project = projects.find((p) => p.id === projectId);
  const { data, error } = useQuery({ queryKey: ["repo-change", projectId, slug], queryFn: () => api.repoChange(projectId, slug), refetchInterval: REPO_POLL_MS });
  const [open, setOpen] = useState(false);
  const back = (
    <Link to="/" className="mb-3 inline-flex items-center gap-1 text-sm text-ink-soft hover:text-ink">
      <ArrowLeft size={15} /> Changes
    </Link>
  );
  if (error)
    return (
      <div className="px-8 py-7">
        {back}
        <p className="text-fail">{error.message}</p>
        <p className="mt-1 text-sm text-ink-soft">It may have been archived, deleted or taken over since the board was loaded.</p>
      </div>
    );
  if (!data || !project) return null;
  const c = data.change;
  return (
    <div className="px-4 py-6 sm:px-8">
      {back}
      <header className="mb-5 flex flex-wrap items-start gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-bold tracking-tight">{c.slug}</h1>
          <p className="mt-1 text-sm text-ink-soft">
            {project.name}, <code className="font-mono text-[13px]">openspec/changes/{c.slug}</code>, edited {ago(c.editedAt)}
            {c.committed === "no" && ", not committed"}
            {c.committed === "ignored" && ", outside git"}
          </p>
          <div className="mt-3 max-w-sm"><RepoProgress change={c} /></div>
        </div>
        <div className="flex flex-wrap gap-2">
          <OpenButton target={{ projectId }} title={project.repoPath} />
          <Button variant="primary" onClick={() => setOpen(true)}>
            <Play size={15} /> Implement with Specloop
          </Button>
        </div>
      </header>
      <div className="rounded-xl border border-rule bg-sheet p-5">
        <DocTabs docs={data.docs} empty="This change has no Markdown documents yet." />
      </div>
      <AdoptDialog open={open} onClose={() => setOpen(false)} change={c} project={project} />
    </div>
  );
}
