import { useEffect, useMemo, useRef } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { marked } from "marked";
import { ExternalLink, Search, X } from "lucide-react";
import type { Capability, CapabilityTrace, ProjectSpecs, RequirementTrace, TraceOp, TraceResult, TraceTest } from "@specloop/shared";
import { api } from "../api";
import { DeliveryPill } from "../components/Delivery";
import { StatusPill } from "../components/status";
import { cn, Empty, Input, Select } from "../components/ui";

/** The page's state, kept in the URL: search text, project filter and the opened capability. */
export interface SpecsSearch {
  q?: string;
  project?: string;
  cap?: string;
}

export function specsSearch(s: Record<string, unknown>): SpecsSearch {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return { q: str(s.q), project: str(s.project), cap: str(s.cap) };
}

/** Same query key for the page and the command palette. */
export const ALL_SPECS_KEY = ["all-specs"] as const;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const where = (s: ProjectSpecs) => (s.local ? "your checkout (specs are git-ignored here)" : s.project.baseBranch);

function matches(c: Capability, q: string) {
  if (!q) return true;
  return [c.path, c.purpose, ...c.requirements].some((t) => t.toLowerCase().includes(q));
}

export function Specs() {
  const search = useSearch({ from: "/specs" });
  const nav = useNavigate({ from: "/specs" });
  const setSearch = (patch: Partial<SpecsSearch>) => void nav({ search: (old: SpecsSearch) => ({ ...old, ...patch }), replace: true });
  const { data: all, error } = useQuery({ queryKey: ALL_SPECS_KEY, queryFn: api.allSpecs });
  const q = (search.q ?? "").trim().toLowerCase();

  const groups = useMemo(
    () =>
      (all ?? [])
        .filter((s) => !search.project || s.project.id === search.project)
        .map((s) => ({ specs: s, caps: s.capabilities.filter((c) => matches(c, q)) }))
        // While searching, hide projects with nothing matching.
        .filter((g) => !q || g.caps.length),
    [all, search.project, q],
  );
  // The opened capability's project: the filtered one, else the first that has it.
  const openProject = search.cap ? (search.project ?? all?.find((s) => s.capabilities.some((c) => c.path === search.cap))?.project.id) : undefined;

  return (
    <div className="px-8 py-7">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight">Specs</h1>
          <p className="text-sm text-ink-soft">Each project's OpenSpec capabilities, with the changes, tests and pull requests behind every requirement.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <label className="relative">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" aria-hidden />
            <Input
              value={search.q ?? ""}
              onChange={(e) => setSearch({ q: e.target.value || undefined })}
              placeholder="Search capabilities and requirements"
              aria-label="Search specs"
              className="w-72 py-1.5 pl-8"
            />
          </label>
          <Select
            value={search.project ?? ""}
            onChange={(e) => setSearch({ project: e.target.value || undefined, ...(e.target.value && e.target.value !== openProject ? { cap: undefined } : {}) })}
            aria-label="Project"
            className="w-auto py-1.5"
          >
            <option value="">All projects</option>
            {all?.map((s) => (
              <option key={s.project.id} value={s.project.id}>
                {s.project.name}
              </option>
            ))}
          </Select>
        </div>
      </header>

      {error && <p className="mb-4 text-sm text-fail">{error.message}</p>}
      {all && !all.length && (
        <Empty title="No projects yet">
          Add a project on the <Link to="/projects" className="text-draft hover:underline">Projects</Link> page; its capabilities show here.
        </Empty>
      )}
      {all && all.length > 0 && (
        <div className={cn(search.cap && "grid items-start gap-5 lg:grid-cols-[18rem_minmax(0,1fr)]")}>
          {/* Beside an opened capability the list is names only, and scrolls by itself; small screens show just the capability. */}
          <div data-list className={cn("space-y-6", search.cap && "hidden lg:sticky lg:top-4 lg:block lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto")}>
            {!groups.length && <p className="text-sm text-ink-soft">No capability matches “{search.q}”.</p>}
            {groups.map(({ specs, caps }) => (
              <section key={specs.project.id}>
                <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
                  <h2 className="text-[15px] font-semibold">{specs.project.name}</h2>
                  <p className="text-xs text-ink-faint">
                    {specs.error ? "" : `${q ? `${caps.length} of ` : ""}${plural(specs.capabilities.length, "capability", "capabilities")}${search.cap ? "" : `, from ${where(specs)}`}`}
                  </p>
                </div>
                {specs.error ? (
                  <p className="text-sm text-fail">Couldn't read its specs: {specs.error}</p>
                ) : !specs.capabilities.length ? (
                  <p className="text-sm text-ink-soft">
                    No capabilities in <code className="font-mono text-[12.5px]">openspec/specs</code> on {where(specs)} yet. They appear as finished changes are
                    archived.
                  </p>
                ) : (
                  byFolder(caps).map(([folder, list]) => (
                    <div key={folder} className="mb-4">
                      {folder && <h3 className="mb-1.5 font-mono text-xs text-ink-soft">{folder}/</h3>}
                      <ul className={search.cap ? "space-y-px" : "grid grid-cols-[repeat(auto-fill,minmax(min(17rem,100%),1fr))] gap-3"}>
                        {list.map((c) => (
                          <li key={c.path}>
                            <CapabilityLink c={c} compact={!!search.cap} open={openProject === specs.project.id && search.cap === c.path} onOpen={() => setSearch({ project: specs.project.id, cap: c.path })} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))
                )}
              </section>
            ))}
          </div>
          {search.cap && (
            <div className="min-w-0">
              {openProject ? (
                <CapabilityView key={`${openProject}/${search.cap}`} projectId={openProject} path={search.cap} onClose={() => setSearch({ cap: undefined })} />
              ) : (
                <NotFound path={search.cap} onClose={() => setSearch({ cap: undefined })} />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Capabilities by the folder they are in ("" for the top), in the order given. */
function byFolder(caps: Capability[]): [string, Capability[]][] {
  const folders = new Map<string, Capability[]>();
  for (const c of caps) {
    const folder = c.path.slice(0, Math.max(0, c.path.lastIndexOf("/")));
    folders.set(folder, [...(folders.get(folder) ?? []), c]);
  }
  return [...folders];
}

/** One capability: a card with its purpose, or just its name and number of requirements beside an opened one. */
function CapabilityLink({ c, compact, open, onOpen }: { c: Capability; compact: boolean; open: boolean; onOpen: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  // Opened from a card or the palette: its row may be far down the list. Only the list scrolls to it, and the page starts
  // at the top of the capability.
  useEffect(() => {
    const row = ref.current;
    if (!open || !row) return;
    row.closest("main")?.scrollTo(0, 0);
    const list = row.closest("[data-list]");
    if (!list) return;
    const [r, l] = [row.getBoundingClientRect(), list.getBoundingClientRect()];
    if (r.top < l.top || r.bottom > Math.min(l.bottom, window.innerHeight)) list.scrollTop += r.top - l.top - l.height / 3;
  }, [open]);
  const n = c.requirements.length;
  if (compact)
    return (
      <button
        ref={ref}
        onClick={onOpen}
        aria-current={open || undefined}
        title={c.purpose ? `${c.path}: ${c.purpose}` : c.path}
        className={cn("flex w-full items-baseline gap-2 rounded-md px-2 py-1 text-left text-[13px] hover:bg-rule/50", open ? "bg-draft-soft font-medium text-draft hover:bg-draft-soft" : "text-ink-soft")}
      >
        <span className="min-w-0 flex-1 truncate">{baseName(c.path)}</span>
        <span className="shrink-0 text-xs tabular-nums text-ink-faint" title={plural(n, "requirement")}>{n}</span>
      </button>
    );
  return (
    <button onClick={onOpen} title={c.purpose || undefined} className="flex h-full w-full flex-col rounded-lg border border-rule bg-card px-3.5 py-3 text-left hover:border-ink-soft">
      <span className="w-full break-words text-sm font-medium text-ink">{baseName(c.path)}</span>
      {c.purpose && <span className="mt-1 line-clamp-2 text-[13px] leading-snug text-ink-soft">{c.purpose}</span>}
      <span className="mt-auto pt-2 text-xs tabular-nums text-ink-faint">{plural(n, "requirement")}</span>
    </button>
  );
}

function NotFound({ path, onClose }: { path: string; onClose: () => void }) {
  return (
    <div className="rounded-xl border border-rule bg-sheet px-5 py-4 text-sm">
      <p className="font-medium">Capability not found</p>
      <p className="mt-1 text-ink-soft">
        <code className="font-mono text-[12.5px]">{path}</code> isn't one of this project's capabilities (any more).{" "}
        <button className="text-draft hover:underline" onClick={onClose}>
          Close it
        </button>
      </p>
    </div>
  );
}

function CapabilityView({ projectId, path, onClose }: { projectId: string; path: string; onClose: () => void }) {
  const { data, error, isPending } = useQuery({ queryKey: ["trace", projectId, path], queryFn: () => api.trace(projectId, path), retry: false });
  if (error) return /no such capability/i.test(error.message) ? <NotFound path={path} onClose={onClose} /> : <p className="text-sm text-fail">{error.message}</p>;
  if (isPending || !data) return <p className="text-sm text-ink-faint">Loading {path}…</p>;
  return <CapabilityPanel trace={data} onClose={onClose} />;
}

function CapabilityPanel({ trace, onClose }: { trace: CapabilityTrace; onClose: () => void }) {
  const untested = trace.requirements.filter((r) => !r.tests.length).length;
  return (
    <article className="rounded-xl border border-rule bg-sheet">
      <header className="flex items-start gap-3 border-b border-rule px-5 py-4">
        <div className="min-w-0 flex-1">
          <h2 className="break-all font-mono text-[17px] font-semibold">{trace.path}</h2>
          {trace.purpose && <p className="mt-1 whitespace-pre-line text-sm text-ink-soft">{trace.purpose}</p>}
          <p className="mt-1.5 text-xs text-ink-faint">
            {plural(trace.requirements.length, "requirement")}
            {trace.requirements.length > 0 && (
              <span className={cn(untested ? "text-wait-ink" : "")}> · {untested ? `${plural(untested, "requirement")} without tests` : "every requirement has tests"}</span>
            )}
            {trace.local && " · from your checkout"}
          </p>
        </div>
        <button onClick={onClose} className="rounded p-1 text-ink-faint hover:bg-rule/50 hover:text-ink" aria-label="Close capability" title="Close">
          <X size={16} />
        </button>
      </header>
      {!trace.requirements.length && <p className="px-5 py-4 text-sm text-ink-soft">This capability has no requirements.</p>}
      <div className="divide-y divide-rule">
        {trace.requirements.map((r, i) => (
          <Requirement key={`${i}:${r.name}`} r={r} />
        ))}
      </div>
    </article>
  );
}

const OP_LABEL: Record<TraceOp, string> = { added: "Added", modified: "Modified", renamed: "Renamed" };

function Requirement({ r }: { r: RequirementTrace }) {
  return (
    <section className="px-5 py-4">
      <h3 className="text-[15px] font-semibold">{r.name}</h3>
      {/* The spec comes from the maintainer's own repository. */}
      {r.text && <div className="doc doc-compact mt-1 text-sm" dangerouslySetInnerHTML={{ __html: marked.parse(r.text, { async: false }) as string }} />}

      <h4 className="mb-1 mt-3 text-xs font-semibold uppercase tracking-wide text-ink-faint">Changes</h4>
      {!r.changes.length ? (
        <p className="text-sm text-ink-soft">Added outside Specloop</p>
      ) : (
        <ul className="space-y-1">
          {r.changes.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
              <Link to="/changes/$id" params={{ id: c.id }} className="font-medium text-ink hover:text-draft hover:underline">
                {c.title}
              </Link>
              <span className="text-xs text-ink-faint">{OP_LABEL[c.op]}</span>
              {c.status === "done" ? <DeliveryPill change={c} /> : <StatusPill status={c.status} />}
              {c.prUrl && (
                <a href={c.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-draft hover:underline">
                  Pull request <ExternalLink size={11} />
                </a>
              )}
            </li>
          ))}
        </ul>
      )}

      <h4 className="mb-1 mt-3 text-xs font-semibold uppercase tracking-wide text-ink-faint">Tests</h4>
      {!r.tests.length ? (
        <p>
          <span className="rounded-full bg-wait-soft px-2 py-0.5 text-[11px] font-medium text-wait-ink">No tests</span>
        </p>
      ) : (
        <ul className="space-y-1.5">
          {r.tests.map((t, i) => (
            <TestRow key={`${t.changeId}:${t.label.file}:${t.label.name}:${i}`} t={t} />
          ))}
        </ul>
      )}
    </section>
  );
}

const RESULT: Record<TraceResult, { label: string; tone: string }> = {
  passed: { label: "Passed", tone: "bg-pass-soft text-pass-ink" },
  failed: { label: "Failed", tone: "bg-fail-soft text-fail" },
  flaky: { label: "Flaky", tone: "bg-wait-soft text-wait-ink" },
  skipped: { label: "Skipped", tone: "bg-paper text-ink-soft" },
  missing: { label: "No result", tone: "bg-paper text-ink-soft" },
  not_run: { label: "Not run", tone: "bg-paper text-ink-soft" },
};

function TestRow({ t }: { t: TraceTest }) {
  const m = RESULT[t.result];
  return (
    <li className="rounded-lg border border-rule bg-card px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 break-words font-mono text-[12.5px]">{t.label.name}</span>
        <span
          className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium", m.tone)}
          title={t.bySuite ? "No per-test report: this is the whole suite's result" : t.runAt ? `Latest round, ${new Date(t.runAt).toLocaleString()}` : undefined}
        >
          {m.label}
          {t.bySuite && " · per suite"}
        </span>
      </div>
      <p className="mt-0.5 break-all font-mono text-[12px] text-ink-faint">{t.label.file}</p>
      <p className="mt-1 text-ink-soft">
        {t.label.criterion}
        <span className="text-ink-faint">
          {" · "}
          {t.label.expectation === "new" ? "new behaviour" : "keeps behaviour"}
          {" · in "}
        </span>
        <Link to="/changes/$id" params={{ id: t.changeId }} className="text-draft hover:underline">
          {t.changeTitle}
        </Link>
      </p>
    </li>
  );
}
