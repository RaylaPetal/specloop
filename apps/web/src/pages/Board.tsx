import { useEffect, useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { depthFor, exploreFor, phaseLabel, quickPipeline, stepsDone, type Change, type ChangeStatus, type ChangeType, type Depth, type PipelineConfig, type Project } from "@specloop/shared";
import { ChevronDown, FilePen, Github, Plus, Search, TerminalSquare, Wrench, X } from "lucide-react";
import { api, useBoardStream } from "../api";
import { PipelineEditor } from "../components/PipelineEditor";
import { EstimateLine } from "../components/Estimate";
import { useNewChangeRequests } from "../components/Keys";
import { RepoChangesSection, useRepoChanges } from "../components/RepoChanges";
import { DemoButton } from "../components/Setup";
import { Welcome } from "../components/Welcome";
import { selectProject, useSelectedProject } from "../selectedProject";
import { DeliveryPill } from "../components/Delivery";
import { DepthBadge, DepthChoice, TypeBadge, TypeChoice } from "../components/ChangeType";
import { STATUS_META, StatusPill } from "../components/status";
import { ago, Button, cn, Dialog, Empty, Field, Input, money, Select, Textarea } from "../components/ui";

const COLUMNS: { id: string; title: string; match: (c: Change) => boolean }[] = [
  { id: "spec", title: "Writing the spec", match: (c) => ["queued", "running"].includes(c.status) && ["explore", "propose", "design", "tasks"].includes(c.phase) },
  { id: "you", title: "Waiting on you", match: (c) => ["awaiting_approval", "needs_attention", "paused", "failed"].includes(c.status) },
  { id: "build", title: "Building and testing", match: (c) => ["queued", "running"].includes(c.status) && ["tests", "implement", "verify"].includes(c.phase) },
  { id: "review", title: "In review", match: (c) => ["queued", "running"].includes(c.status) && c.phase === "review" },
  { id: "done", title: "Finished", match: (c) => c.status === "done" && c.delivery !== "shipped" },
];
const isArchived = (c: Change) => c.status === "cancelled" || (c.status === "done" && c.delivery === "shipped");
const PAGE = 20;

/** The board's filters, kept in the URL. */
export interface BoardSearch {
  q?: string;
  project?: string;
  status?: ChangeStatus;
}
export function boardSearch(s: Record<string, unknown>): BoardSearch {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const status = str(s.status);
  return { q: str(s.q), project: str(s.project), status: status && status in STATUS_META ? (status as ChangeStatus) : undefined };
}

const matches = (c: Change, q: string) => {
  const t = q.trim().toLowerCase();
  return !t || [c.title, c.request, c.slug, c.branch].some((f) => f.toLowerCase().includes(t));
};

function ChangeCard({ c, project }: { c: Change; project?: string }) {
  const inLoop = ["implement", "verify", "review"].includes(c.phase) && c.iteration > 0;
  const live = c.status === "running" && c.lastStep;
  return (
    <Link
      to="/changes/$id"
      params={{ id: c.id }}
      className={cn("relative block overflow-hidden rounded-md border border-rule bg-card py-2.5 pl-4 pr-3 hover:border-rule-strong", c.status === "cancelled" && "opacity-60")}
    >
      <span className={cn("absolute inset-y-0 left-0 w-1", STATUS_META[c.status].bar)} />
      <p className="font-medium leading-snug">{c.title}</p>
      {project && <p className="text-[11px] text-ink-faint">{project}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-soft">
        <StatusPill status={c.status} />
        <TypeBadge type={c.type} />
        {c.depth === "quick" && <DepthBadge depth="quick" />}
        <DeliveryPill change={c} />
        {c.status !== "done" && (
          <span>
            {phaseLabel(c, c.phase)}
            {inLoop ? `, round ${c.iteration}` : ""}
          </span>
        )}
        {c.status !== "done" && <span className="tabular-nums text-ink-faint">{stepsDone(c).done} of {stepsDone(c).total} steps</span>}
        <span className="ml-auto tabular-nums">{c.costUsd > 0 ? money(c.costUsd) : ""}</span>
      </div>
      {live && (
        <p className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-ink-soft" title={c.lastStep!.title}>
          {c.lastStep!.kind === "command" ? <TerminalSquare size={12} className="shrink-0 text-ink-faint" /> : c.lastStep!.kind === "file" ? <FilePen size={12} className="shrink-0 text-ink-faint" /> : <Wrench size={12} className="shrink-0 text-ink-faint" />}
          <span className="truncate font-mono">{c.lastStep!.title}</span>
        </p>
      )}
      {c.status === "needs_attention" && c.error && <p className="mt-2 line-clamp-2 text-xs text-wait">{c.error}</p>}
      {!live && <p className="mt-1.5 text-[11px] text-ink-faint">Updated {ago(c.updatedAt)}</p>}
    </Link>
  );
}

export function Board() {
  useBoardStream();
  const search = useSearch({ from: "/" });
  const nav = useNavigate({ from: "/" });
  const setSearch = (patch: Partial<BoardSearch>) => void nav({ search: (old: BoardSearch) => ({ ...old, ...patch }), replace: true });
  const qc = useQueryClient();
  const { data: allChanges = [] } = useQuery({ queryKey: ["changes"], queryFn: api.changes });
  // Poll faster while something runs, for the live line on its card. A plain timer: the stream's updates would keep
  // resetting React Query's refetchInterval, so it would never fire while changes run.
  const busy = allChanges.some((c) => c.status === "running" || c.status === "queued");
  useEffect(() => {
    const t = setInterval(() => void qc.refetchQueries({ queryKey: ["changes"], exact: true }), busy ? 3000 : 15000);
    return () => clearInterval(t);
  }, [busy, qc]);
  const { project: remembered, projects } = useSelectedProject();
  // "all" in the URL shows every project; no project in the URL falls back to the one picked last time.
  const all = search.project === "all";
  const project = all ? undefined : (projects.find((p) => p.id === search.project) ?? remembered);
  const [open, setOpen] = useState(false);
  const [issuePicker, setIssuePicker] = useState(false);
  useNewChangeRequests((o) => {
    setIssuePicker(!!o.issue);
    setOpen(true);
  });
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const q = search.q ?? "";
  const changes = allChanges.filter((c) => (all || c.projectId === project?.id) && (!search.status || c.status === search.status) && matches(c, q));
  const archived = changes.filter(isArchived).sort((a, b) => (b.shippedAt ?? b.updatedAt) - (a.shippedAt ?? a.updatedAt));
  const projectName = (id: string) => (all ? projects.find((p) => p.id === id)?.name : undefined);
  const filtered = !!q || !!search.status;
  const inProject = allChanges.filter((c) => all || c.projectId === project?.id);
  const shownProjects = all ? projects : project ? [project] : [];
  const inRepo = useRepoChanges(all ? undefined : project?.id, shownProjects.length > 0).data?.changes.length ?? 0;

  return (
    <div className="px-8 py-7">
      <header className="mb-4 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight">Changes</h1>
            {projects.length > 0 && (
              <Select
                value={all ? "all" : project?.id}
                onChange={(e) => {
                  if (e.target.value !== "all") selectProject(e.target.value);
                  setSearch({ project: e.target.value });
                }}
                aria-label="Project"
                className="w-auto min-w-48 py-1 font-medium"
              >
                {projects.length > 1 && <option value="all">All projects</option>}
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </Select>
            )}
          </div>
          <p className="text-sm text-ink-soft">Each change goes from proposal to reviewed code on its own branch.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <DemoButton />
          <Button variant="primary" onClick={() => (setIssuePicker(false), setOpen(true))} disabled={!project && !remembered} title="New change (N)">
            <Plus size={16} /> New change
          </Button>
        </div>
      </header>

      <Welcome />

      {(inProject.length > 0 || inRepo > 0) && (
        <div className="mb-5 flex flex-wrap items-center gap-2">
          <div className="relative w-full max-w-xs">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" aria-hidden />
            <Input
              type="search"
              value={q}
              onChange={(e) => setSearch({ q: e.target.value || undefined })}
              placeholder="Search title, request, branch"
              aria-label="Search changes"
              className="py-1.5 pl-8"
            />
          </div>
          <Select value={search.status ?? ""} onChange={(e) => setSearch({ status: (e.target.value || undefined) as ChangeStatus | undefined })} aria-label="Status" className="w-auto py-1.5">
            <option value="">Any status</option>
            {(Object.keys(STATUS_META) as ChangeStatus[]).map((s) => (
              <option key={s} value={s}>{STATUS_META[s].label}</option>
            ))}
          </Select>
          {filtered && (
            <Button variant="quiet" onClick={() => setSearch({ q: undefined, status: undefined })}>
              <X size={14} /> Clear
            </Button>
          )}
          {filtered && <span className="text-sm text-ink-faint">{changes.length} of {inProject.length}</span>}
        </div>
      )}

      {/* Changes in the repository have no status, so a status filter leaves them out. */}
      {!search.status && shownProjects.length > 0 && <RepoChangesSection projects={shownProjects} all={all} q={q} />}

      {!projects.length ? (
        <Empty title="Add a project to get started">
          Point Specloop at a local git repository on the <Link to="/projects" className="text-draft underline">Projects</Link> page,
          or press <b>Run demo</b> to watch a full run on a sample repo without spending tokens.
        </Empty>
      ) : !inProject.length ? (
        <Empty title={`No changes in ${all ? "any project" : project?.name} yet`}>Describe what you want built and the agents take it from there.</Empty>
      ) : (
        <>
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
                      <ChangeCard key={c.id} c={c} project={projectName(c.projectId)} />
                    ))}
                    {!items.length && <div className="rounded-md border border-dashed border-rule px-3 py-4 text-center text-xs text-ink-faint">Empty</div>}
                  </div>
                </section>
              );
            })}
          </div>
          {archived.length > 0 && (
            <section className="mt-6">
              <button className="flex items-center gap-1.5 px-1 text-sm font-semibold" onClick={() => setArchiveOpen((v) => !v)} aria-expanded={archiveOpen || filtered}>
                <ChevronDown size={15} className={cn("transition-transform", !(archiveOpen || filtered) && "-rotate-90")} />
                Shipped and cancelled
                <span className="font-normal text-ink-faint">{archived.length}</span>
              </button>
              {(archiveOpen || filtered) && (
                <>
                  <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-4">
                    {archived.slice(0, shown).map((c) => (
                      <ChangeCard key={c.id} c={c} project={projectName(c.projectId)} />
                    ))}
                  </div>
                  {archived.length > shown && (
                    <Button variant="quiet" className="mt-2" onClick={() => setShown((n) => n + PAGE)}>
                      Show {Math.min(PAGE, archived.length - shown)} more
                    </Button>
                  )}
                </>
              )}
            </section>
          )}
        </>
      )}
      {(project ?? remembered) && <NewChangeDialog open={open} onClose={() => setOpen(false)} project={(project ?? remembered)!} issuePicker={issuePicker} />}
    </div>
  );
}

/**
 * The new-change form. With `parent`, it starts a follow-up of that finished change. `issuePicker` opens it with the
 * GitHub issue picker expanded.
 */
export function NewChangeDialog({ open, onClose, project, parent, issuePicker = false }: { open: boolean; onClose: () => void; project: Project; parent?: Change; issuePicker?: boolean }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const { data: agents = [] } = useQuery({ queryKey: ["agents"], queryFn: api.agents });
  const [title, setTitle] = useState(() => (parent ? `Follow up: ${parent.title}` : ""));
  const [request, setRequest] = useState("");
  // A follow-up keeps its parent's agents.
  const [custom, setCustom] = useState<PipelineConfig | null>(() => (parent ? structuredClone(parent.pipeline) : null));
  const { data: leftovers = [] } = useQuery({ queryKey: ["leftover-issues", parent?.id], queryFn: () => api.leftoverIssues(parent!.id), enabled: !!parent && open });
  const [issues, setIssues] = useState<number[]>([]);
  // The type isn't remembered: the form opens on Feature. Explore first is a Feature's option, and is remembered.
  const [type, setType] = useState<ChangeType>("feature");
  const [explore, setExplore] = useState(() => localStorage.getItem("specloop.explore") === "1");
  // Quick the first time, then whatever was chosen last on this computer.
  const [asked, setAsked] = useState<Depth>(() => (localStorage.getItem("specloop.depth") === "full" ? "full" : "quick"));
  const depth = depthFor(type, asked);
  const explores = exploreFor(type, explore, depth);
  const base = project.pipeline ?? settings?.pipeline;
  // The GitHub issue the change starts from (not for follow-ups).
  const [linked, setLinked] = useState<{ number: number; url: string } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(issuePicker);
  useEffect(() => {
    if (open && issuePicker) setPickerOpen(true);
  }, [open, issuePicker]);

  const create = useMutation({
    mutationFn: () =>
      api.createChange({
        projectId: project.id,
        title,
        request,
        pipeline: custom ?? undefined,
        type,
        depth,
        explore: explores,
        parentId: parent?.id,
        issues,
        ...(linked && !parent ? { issueNumber: linked.number, issueUrl: linked.url } : {}),
      }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: ["changes"] });
      onClose();
      setTitle("");
      setRequest("");
      setCustom(null);
      setIssues([]);
      setType("feature");
      setLinked(null);
      setPickerOpen(false);
      void nav({ to: "/changes/$id", params: { id: c.id } });
    },
  });

  return (
    <Dialog open={open} onClose={onClose} title={parent ? "Follow-up change" : `New change in ${project.name}`} wide={!!custom}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        {parent && (
          <p className="rounded-lg border border-rule bg-sheet px-3 py-2 text-sm text-ink-soft">
            Follows up on <span className="font-medium text-ink">{parent.title}</span>. Its agents get that change's summary, the files it
            touched and its spec.{" "}
            {parent.delivery === "shipped"
              ? `It has shipped, so this change starts from ${project.baseBranch}.`
              : "It hasn't shipped, so this change starts from its branch and includes its commits."}
          </p>
        )}
        {!parent && (
          <IssuePicker
            projectId={project.id}
            open={open && pickerOpen}
            onToggle={() => setPickerOpen((v) => !v)}
            linked={linked}
            onUnlink={() => setLinked(null)}
            onPick={(issue) => {
              setTitle(issue.title);
              setRequest(issue.request);
              setLinked({ number: issue.number, url: issue.url });
              setPickerOpen(false);
            }}
          />
        )}
        <Field label="Title">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add slugify utility" required autoFocus={!pickerOpen} />
        </Field>
        <Field label="What should be built" hint="Write it like an issue. Agents look up the details in the code themselves and log any judgement calls.">
          <Textarea rows={6} value={request} onChange={(e) => setRequest(e.target.value)} required placeholder={parent ? "What should this follow-up add or change?" : "Titles end up in URLs but nothing normalizes them. Add a slugify helper that…"} />
        </Field>
        {leftovers.length > 0 && (
          <fieldset>
            <legend className="mb-1.5 text-sm font-medium">Issues its review left open</legend>
            <p className="mb-2 text-xs text-ink-faint">The ones you tick are added to the request.</p>
            <ul className="space-y-1.5">
              {leftovers.map((i, n) => (
                <li key={n}>
                  <label className="flex cursor-pointer items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="mt-1 accent-draft"
                      checked={issues.includes(n)}
                      onChange={(e) => setIssues((old) => (e.target.checked ? [...old, n] : old.filter((x) => x !== n)))}
                    />
                    <span>
                      {i.file && <code className="mr-1.5 font-mono text-xs text-ink-soft">{i.file}</code>}
                      {i.description}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        )}
        {type !== "spike" && <DepthChoice value={depth} onChange={setAsked} />}
        <TypeChoice value={type} onChange={setType}>
          {type === "feature" && depth === "full" && (
            <label className="mt-2 flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1 accent-draft"
                checked={explore}
                onChange={(e) => {
                  setExplore(e.target.checked);
                  localStorage.setItem("specloop.explore", e.target.checked ? "1" : "0");
                }}
              />
              <span>
                <span className="block font-medium">Explore first</span>
                <span className="block text-xs text-ink-faint">The agent investigates and suggests approaches; you answer before the proposal</span>
              </span>
            </label>
          )}
        </TypeChoice>
        {base && (
          <div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="accent-draft" checked={!!custom} onChange={(e) => setCustom(e.target.checked ? structuredClone(base) : null)} />
              Choose agents for this change only
            </label>
            {custom && (
              <div className="mt-3 rounded-lg border border-rule bg-card p-4">
                <PipelineEditor value={custom} onChange={setCustom} agents={agents} />
              </div>
            )}
          </div>
        )}
        <EstimateLine projectId={project.id} pipeline={custom ?? (base && depth === "quick" ? quickPipeline(base) : base)} type={type} depth={depth} explore={explores} />
        {create.error && <p className="text-sm text-fail">{create.error.message}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="quiet" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={create.isPending}>{parent ? "Start follow-up" : "Start change"}</Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * "From a GitHub issue": the project's open issues (searchable), read with gh. Picking one fills the title and the
 * request and links the change to it; "Issue #N" shows the link and removes it. When gh can't list issues, its
 * message replaces the list and the form works as usual.
 */
function IssuePicker({
  projectId,
  open,
  onToggle,
  linked,
  onUnlink,
  onPick,
}: {
  projectId: string;
  open: boolean;
  onToggle: () => void;
  linked: { number: number; url: string } | null;
  onUnlink: () => void;
  onPick: (issue: { number: number; title: string; url: string; request: string }) => void;
}) {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  const list = useQuery({ queryKey: ["issues", projectId, query], queryFn: () => api.issues(projectId, query), enabled: open, staleTime: 30_000 });
  const pick = useMutation({ mutationFn: (n: number) => api.issue(projectId, n), onSuccess: onPick });
  const issues = list.data?.issues ?? [];
  return (
    <div className="rounded-lg border border-rule bg-sheet px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="flex items-center gap-1.5 text-sm font-medium" onClick={onToggle} aria-expanded={open}>
          <ChevronDown size={15} className={cn("transition-transform", !open && "-rotate-90")} />
          <Github size={14} aria-hidden /> From a GitHub issue
        </button>
        {linked && (
          <span className="ml-auto inline-flex items-center gap-1 rounded-full border border-draft/40 bg-draft-soft px-2 py-0.5 text-xs">
            <a href={linked.url} target="_blank" rel="noreferrer" className="hover:underline">Issue #{linked.number}</a>
            <button type="button" onClick={onUnlink} className="text-ink-faint hover:text-fail" title="Don't link this issue" aria-label={`Remove issue #${linked.number}`}>
              <X size={12} />
            </button>
          </span>
        )}
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          {list.data?.unavailable ? (
            <p role="alert" className="text-sm text-ink-soft">{list.data.unavailable}</p>
          ) : (
            <>
              <div className="relative">
                <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" aria-hidden />
                <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search open issues" aria-label="Search issues" className="py-1.5 pl-8" autoFocus />
              </div>
              {list.isLoading ? (
                <p className="text-sm text-ink-faint">Loading issues…</p>
              ) : list.error ? (
                <p role="alert" className="text-sm text-fail">{list.error.message}</p>
              ) : !issues.length ? (
                <p className="text-sm text-ink-faint">{query ? "No open issues match." : "No open issues."}</p>
              ) : (
                <ul className="max-h-56 space-y-px overflow-y-auto">
                  {issues.map((i) => (
                    <li key={i.number}>
                      <button
                        type="button"
                        className={cn("flex w-full items-baseline gap-2 rounded px-2 py-1 text-left text-sm hover:bg-rule/50", linked?.number === i.number && "bg-draft-soft")}
                        onClick={() => pick.mutate(i.number)}
                        disabled={pick.isPending}
                      >
                        <span className="shrink-0 font-mono text-xs text-ink-faint">#{i.number}</span>
                        <span className="min-w-0 flex-1 truncate">{i.title}</span>
                        {i.labels.map((l) => (
                          <span key={l} className="shrink-0 rounded-full border border-rule px-1.5 text-[11px] text-ink-soft">{l}</span>
                        ))}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {pick.error && <p role="alert" className="text-sm text-fail">{pick.error.message}</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
}
