import { useMemo } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { marked } from "marked";
import { BookOpen, ExternalLink, Search, X } from "lucide-react";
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
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(16rem,22rem)_1fr]">
          <div className="space-y-4">
            {!groups.length && <p className="text-sm text-ink-soft">No capability matches “{search.q}”.</p>}
            {groups.map(({ specs, caps }) => (
              <section key={specs.project.id} className="rounded-xl border border-rule bg-sheet px-4 py-3">
                <h2 className="text-[15px] font-semibold">{specs.project.name}</h2>
                <p className="mb-2 text-xs text-ink-faint">
                  {specs.error ? "" : `From ${where(specs)} · ${plural(specs.capabilities.length, "capability", "capabilities")}`}
                </p>
                {specs.error ? (
                  <p className="text-sm text-fail">Couldn't read its specs: {specs.error}</p>
                ) : !specs.capabilities.length ? (
                  <p className="text-sm text-ink-soft">
                    No capabilities in <code className="font-mono text-[12.5px]">openspec/specs</code> on {where(specs)} yet. They appear as finished changes are
                    archived.
                  </p>
                ) : (
                  <ul className="divide-y divide-rule rounded-lg border border-rule bg-card">
                    {caps.map((c) => {
                      const open = openProject === specs.project.id && search.cap === c.path;
                      return (
                        <li key={c.path}>
                          <button
                            className={cn("flex w-full items-start gap-3 px-3 py-2 text-left hover:bg-paper", open && "bg-draft-soft hover:bg-draft-soft")}
                            onClick={() => setSearch({ project: specs.project.id, cap: c.path })}
                            aria-current={open || undefined}
                          >
                            <BookOpen size={14} className="mt-0.5 shrink-0 text-ink-faint" aria-hidden />
                            <span className="min-w-0 flex-1">
                              <span className="block break-all font-mono text-[13px] text-ink">{c.path}</span>
                              {c.purpose && <span className="line-clamp-2 block text-sm text-ink-soft">{c.purpose}</span>}
                            </span>
                            <span className="shrink-0 text-xs text-ink-faint tabular-nums">{plural(c.requirements.length, "requirement")}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            ))}
          </div>
          <div className="min-w-0">
            {search.cap && openProject ? (
              <CapabilityView projectId={openProject} path={search.cap} onClose={() => setSearch({ cap: undefined })} />
            ) : search.cap ? (
              <NotFound path={search.cap} onClose={() => setSearch({ cap: undefined })} />
            ) : (
              <p className="rounded-xl border border-dashed border-rule px-5 py-8 text-center text-sm text-ink-faint">
                Open a capability to see its requirements and what's behind each.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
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
