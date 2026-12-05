import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PHASE_LABEL, type Change, type PipelineConfig } from "@specloop/shared";
import { Plus } from "lucide-react";
import { api, useBoardStream } from "../api";
import { PipelineEditor } from "../components/PipelineEditor";
import { STATUS_META, StatusPill } from "../components/status";
import { ago, Button, cn, Dialog, Empty, Field, Input, money, Select, Textarea } from "../components/ui";

const COLUMNS: { id: string; title: string; match: (c: Change) => boolean }[] = [
  { id: "spec", title: "Writing the spec", match: (c) => ["queued", "running"].includes(c.status) && ["propose", "design", "tasks"].includes(c.phase) },
  { id: "you", title: "Waiting on you", match: (c) => ["awaiting_approval", "needs_attention", "paused", "failed"].includes(c.status) },
  { id: "build", title: "Building and testing", match: (c) => ["queued", "running"].includes(c.status) && ["tests", "implement", "verify"].includes(c.phase) },
  { id: "review", title: "In review", match: (c) => ["queued", "running"].includes(c.status) && c.phase === "review" },
  { id: "done", title: "Finished", match: (c) => ["done", "cancelled"].includes(c.status) },
];

function ChangeCard({ c, projectName }: { c: Change; projectName: string }) {
  const inLoop = ["implement", "verify", "review"].includes(c.phase) && c.iteration > 0;
  return (
    <Link
      to="/changes/$id"
      params={{ id: c.id }}
      className={cn("relative block overflow-hidden rounded-md border border-rule bg-white py-2.5 pl-4 pr-3 hover:border-rule-strong", c.status === "cancelled" && "opacity-60")}
    >
      <span className={cn("absolute inset-y-0 left-0 w-1", STATUS_META[c.status].bar)} />
      <p className="font-medium leading-snug">{c.title}</p>
      <p className="mt-0.5 text-xs text-ink-faint">{projectName}</p>
      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-soft">
        <StatusPill status={c.status} />
        {c.status !== "done" && (
          <span>
            {PHASE_LABEL[c.phase]}
            {inLoop ? `, round ${c.iteration}` : ""}
          </span>
        )}
        <span className="ml-auto tabular-nums">{c.costUsd > 0 ? money(c.costUsd) : ""}</span>
      </div>
      {c.status === "needs_attention" && c.error && <p className="mt-2 line-clamp-2 text-xs text-wait">{c.error}</p>}
      <p className="mt-1.5 text-[11px] text-ink-faint">Updated {ago(c.updatedAt)}</p>
    </Link>
  );
}

export function Board() {
  useBoardStream();
  const { data: changes = [] } = useQuery({ queryKey: ["changes"], queryFn: api.changes });
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const [open, setOpen] = useState(false);
  const pname = (id: string) => projects.find((p) => p.id === id)?.name ?? "";

  return (
    <div className="px-8 py-7">
      <header className="mb-6 flex items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Changes</h1>
          <p className="text-sm text-ink-soft">Each change goes from proposal to reviewed code on its own branch.</p>
        </div>
        <Button variant="primary" onClick={() => setOpen(true)} disabled={!projects.length}>
          <Plus size={16} /> New change
        </Button>
      </header>

      {!projects.length ? (
        <Empty title="Add a project to get started">
          Point Specloop at a local git repository on the <Link to="/projects" className="text-draft underline">Projects</Link> page.
        </Empty>
      ) : !changes.length ? (
        <Empty title="No changes yet">Describe what you want built and the agents take it from there.</Empty>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-5">
          {COLUMNS.map((col) => {
            const items = changes.filter(col.match);
            return (
              <section key={col.id} className="min-w-0">
                <h2 className="mb-2 flex items-baseline gap-2 px-1 text-sm font-semibold">
                  {col.title}
                  <span className="font-normal text-ink-faint">{items.length || ""}</span>
                </h2>
                <div className="space-y-2">
                  {items.map((c) => (
                    <ChangeCard key={c.id} c={c} projectName={pname(c.projectId)} />
                  ))}
                  {!items.length && <div className="rounded-md border border-dashed border-rule px-3 py-4 text-center text-xs text-ink-faint">Empty</div>}
                </div>
              </section>
            );
          })}
        </div>
      )}
      <NewChangeDialog open={open} onClose={() => setOpen(false)} />
    </div>
  );
}

function NewChangeDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const { data: agents = [] } = useQuery({ queryKey: ["agents"], queryFn: api.agents });
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const [request, setRequest] = useState("");
  const [custom, setCustom] = useState<PipelineConfig | null>(null);
  const pid = projectId || projects[0]?.id || "";
  const project = projects.find((p) => p.id === pid);
  const base = project?.pipeline ?? settings?.pipeline;

  const create = useMutation({
    mutationFn: () => api.createChange({ projectId: pid, title, request, pipeline: custom ?? undefined }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: ["changes"] });
      onClose();
      setTitle("");
      setRequest("");
      setCustom(null);
      void nav({ to: "/changes/$id", params: { id: c.id } });
    },
  });

  return (
    <Dialog open={open} onClose={onClose} title="New change" wide={!!custom}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field label="Project">
          <Select value={pid} onChange={(e) => setProjectId(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </Select>
        </Field>
        <Field label="Title">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add slugify utility" required autoFocus />
        </Field>
        <Field label="What should be built" hint="Write it like an issue. Agents look up the details in the code themselves and log any judgement calls.">
          <Textarea rows={6} value={request} onChange={(e) => setRequest(e.target.value)} required placeholder="Titles end up in URLs but nothing normalizes them. Add a slugify helper that…" />
        </Field>
        {base && (
          <div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="accent-draft" checked={!!custom} onChange={(e) => setCustom(e.target.checked ? structuredClone(base) : null)} />
              Choose agents for this change only
            </label>
            {custom && (
              <div className="mt-3 rounded-lg border border-rule bg-white p-4">
                <PipelineEditor value={custom} onChange={setCustom} agents={agents} />
              </div>
            )}
          </div>
        )}
        {create.error && <p className="text-sm text-fail">{create.error.message}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="quiet" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={create.isPending || !pid}>Start change</Button>
        </div>
      </form>
    </Dialog>
  );
}
