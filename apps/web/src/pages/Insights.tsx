import { useEffect, type ReactNode } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { CHANGE_TYPE_PRESETS, CHANGE_TYPES, INSIGHT_PERIODS, PHASE_LABEL, type ChangeType, type InsightPeriod, type Insights as InsightsData } from "@specloop/shared";
import { api } from "../api";
import { BarChart, HBarChart, RangeChart } from "../components/charts";
import { AGENT_LABEL } from "../components/status";
import { cn, duration, Empty, money, Select, tokens } from "../components/ui";

/** The page's filters, kept in the URL; a missing or invalid value means its default. */
export interface InsightsSearch {
  project?: string;
  type?: ChangeType;
  period?: InsightPeriod;
}

export function insightsSearch(s: Record<string, unknown>): InsightsSearch {
  const str = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : undefined);
  const type = str(s.type);
  const period = str(s.period);
  return {
    project: str(s.project),
    type: type && (CHANGE_TYPES as readonly string[]).includes(type) ? (type as ChangeType) : undefined,
    period: period && (INSIGHT_PERIODS as readonly string[]).includes(period) ? (period as InsightPeriod) : undefined,
  };
}

const PERIOD_LABEL: Record<InsightPeriod, string> = { "7": "Last 7 days", "30": "Last 30 days", "90": "Last 90 days", all: "All time" };
const KIND_LABEL: Record<string, string> = {
  exploration: "Exploration",
  proposal: "Proposal review",
  tasks: "Spec approval",
  sync: "Sync conflicts",
  needs_you: "Needs you",
  total: "All stops",
};

const pct = (n: number | null) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const wait = (ms: number | null) => (ms === null ? "—" : duration(ms));
const day = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });

function Section({ title, hint, children, className }: { title: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("rounded-xl border border-rule bg-sheet px-5 py-4", className)}>
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {hint && <p className="mb-3 text-xs text-ink-faint">{hint}</p>}
      <div className={hint ? "" : "mt-3"}>{children}</div>
    </section>
  );
}

function Tile({ label, value, note }: { label: string; value: ReactNode; note?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-lg border border-rule bg-card px-4 py-3">
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-faint">{label}</h3>
      <p className="text-xl font-semibold tabular-nums">{value}</p>
      {note && <p className="mt-0.5 text-xs text-ink-soft">{note}</p>}
    </div>
  );
}

const th = "px-3 py-2 text-left font-medium text-ink-soft";
const td = "px-3 py-1.5 tabular-nums";

function Totals({ d }: { d: InsightsData }) {
  const t = d.totals;
  return (
    <div className="space-y-2">
      <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <Tile label="Finished" value={t.finished} />
        <Tile label="Shipped" value={t.shipped} />
        <Tile label="Cancelled" value={t.cancelled} />
        <Tile label="Spend" value={money(t.costUsd)} note={`${tokens(t.tokensIn)} in · ${tokens(t.tokensOut)} out`} />
        <Tile label="Median cost" value={t.medianCostUsd === null ? "—" : money(t.medianCostUsd)} note="per finished change" />
        <Tile label="Median time" value={wait(t.medianDurationMs)} note="created to finished" />
      </div>
      {t.unpricedRuns > 0 && (
        <p className="text-xs text-wait-ink">
          {plural(t.unpricedRuns, "run")} reported tokens but no cost (Codex reports none), so spend is understated
          {t.partlyPricedChanges ? `; ${plural(t.partlyPricedChanges, "finished change")} include${t.partlyPricedChanges === 1 ? "s" : ""} one` : ""}.
        </p>
      )}
    </div>
  );
}

function Agents({ d }: { d: InsightsData }) {
  if (!d.agents.length) return <p className="text-sm text-ink-soft">No agent ran in this period.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-rule">
            <th className={th}>Step</th>
            <th className={th}>Agent</th>
            <th className={th}>Model</th>
            <th className={cn(th, "text-right")}>Runs</th>
            <th className={cn(th, "text-right")}>Success</th>
            <th className={cn(th, "text-right")}>Median cost</th>
            <th className={cn(th, "text-right")}>Median tokens</th>
            <th className={cn(th, "text-right")} title="Changes where the engine escalated after this agent's implement run">
              Escalation
            </th>
          </tr>
        </thead>
        <tbody>
          {d.agents.map((a) => (
            <tr key={`${a.phase}|${a.agent}|${a.model}`} className="border-b border-rule/60 last:border-0">
              <td className="px-3 py-1.5">{PHASE_LABEL[a.phase]}</td>
              <td className="px-3 py-1.5">{AGENT_LABEL[a.agent] ?? a.agent}</td>
              <td className={cn("px-3 py-1.5", !a.model && "text-ink-soft")}>{a.model || "Default"}</td>
              <td className={cn(td, "text-right")} title={plural(a.changes, "change")}>
                {a.runs}
              </td>
              <td className={cn(td, "text-right")}>{pct(a.successRate)}</td>
              <td className={cn(td, "text-right", a.medianCostUsd === null && "text-ink-faint")}>{a.medianCostUsd === null ? "not reported" : money(a.medianCostUsd)}</td>
              <td className={cn(td, "text-right")}>{a.medianTokens === null ? "—" : tokens(a.medianTokens)}</td>
              <td className={cn(td, "text-right")}>{pct(a.escalationRate)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Stops({ d }: { d: InsightsData }) {
  const c = d.checkpoints;
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-rule">
            <th className={th}>Stop</th>
            <th className={cn(th, "text-right")}>Stops</th>
            <th className={cn(th, "text-right")}>Changes</th>
            <th className={cn(th, "text-right")}>Per change</th>
            <th className={cn(th, "text-right")}>Median wait</th>
            <th className={cn(th, "text-right")}>Still open</th>
          </tr>
        </thead>
        <tbody>
          {c.kinds.map((k) => (
            <tr key={k.kind} className={cn("border-b border-rule/60 last:border-0", k.kind === "total" && "font-medium")}>
              <td className="px-3 py-1.5">{KIND_LABEL[k.kind] ?? k.kind}</td>
              <td className={cn(td, "text-right")}>{k.stops}</td>
              <td className={cn(td, "text-right")}>{pct(k.changesShare)}</td>
              <td className={cn(td, "text-right")}>{k.perChange === null ? "—" : k.perChange.toFixed(1)}</td>
              <td className={cn(td, "text-right")}>{wait(k.medianWaitMs)}</td>
              <td className={cn(td, "text-right", k.open && "text-wait-ink")} title={k.longestOpenMs === null ? undefined : `Longest waiting for ${duration(k.longestOpenMs)}`}>
                {k.open ? `${k.open}, up to ${duration(k.longestOpenMs ?? 0)}` : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Estimates({ d }: { d: InsightsData }) {
  const e = d.estimates;
  const counted = e.below + e.within + e.above;
  return (
    <>
      <p className="mb-3 text-sm text-ink-soft tabular-nums">
        {counted ? (
          <>
            <span className="text-wait-ink">{e.below} below</span> · <span className="text-pass">{e.within} within</span> ·{" "}
            <span className="text-fail">{e.above} above</span> the range
            {e.medianRatio !== null && <> · median actual is {e.medianRatio.toFixed(2)}× the middle of the range</>}
          </>
        ) : (
          "No finished change with an estimate in this period."
        )}
        {e.withoutEstimate > 0 && <> · {plural(e.withoutEstimate, "finished change")} had no estimate</>}
      </p>
      {e.points.length > 0 && (
        <RangeChart
          ariaLabel={`Estimated range and actual cost of ${plural(e.points.length, "finished change")}: ${e.below} below, ${e.within} within, ${e.above} above`}
          format={money}
          points={e.points.map((p) => ({
            label: p.title,
            low: p.low,
            high: p.high,
            actual: p.actual,
            title: `${p.title}: estimated ${money(p.low)}–${money(p.high)}, cost ${money(p.actual)}${p.partlyPriced ? " (some runs unpriced)" : ""}`,
          }))}
        />
      )}
    </>
  );
}

function Flaky({ d }: { d: InsightsData }) {
  if (!d.flakyTests.length) return <p className="text-sm text-ink-soft">No test both passed and failed within one verification.</p>;
  const many = new Set(d.flakyTests.map((t) => t.projectId)).size > 1 || d.filters.projectId === "all";
  return (
    <ul className="divide-y divide-rule/60 text-sm">
      {d.flakyTests.map((t) => (
        <li key={`${t.projectId}|${t.name}`} className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 py-1.5">
          <span className={cn("min-w-0 flex-1 break-all", t.name === "(suite)" ? "italic text-ink-soft" : "font-mono text-[12.5px]")}>
            {t.name === "(suite)" ? "Whole suite (no per-test report)" : t.name}
          </span>
          {many && <span className="text-xs text-ink-faint">{t.projectName}</span>}
          <span className="text-xs tabular-nums text-ink-soft">
            flaky in {t.flaky} of {plural(t.verifications, "verification")} · {plural(t.changes, "change")} · last {day(t.lastAt)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Cost, agent performance, stops, estimates and flaky tests across changes. */
export function Insights() {
  const search = useSearch({ from: "/insights" });
  const nav = useNavigate({ from: "/insights" });
  const setSearch = (patch: Partial<InsightsSearch>) => void nav({ search: (old: InsightsSearch) => ({ ...old, ...patch }), replace: true });
  const { data: projects } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const filters = { projectId: search.project ?? "all", type: search.type ?? "all", period: search.period ?? "30" } as const;
  const { data, error } = useQuery({
    queryKey: ["insights", filters.projectId, filters.type, filters.period],
    queryFn: () => api.insights(filters),
    placeholderData: keepPreviousData,
  });

  // A project that no longer exists: show all projects.
  useEffect(() => {
    if (projects && search.project && !projects.some((p) => p.id === search.project)) setSearch({ project: undefined });
  }, [projects, search.project]);

  return (
    <div className="px-8 py-7">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight">Insights</h1>
          <p className="text-sm text-ink-soft">What changes cost, how agents do per step, how often changes stop for you and which tests are flaky.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Select value={search.project ?? ""} onChange={(e) => setSearch({ project: e.target.value || undefined })} aria-label="Project" className="w-auto py-1.5">
            <option value="">All projects</option>
            {projects?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <Select value={search.type ?? ""} onChange={(e) => setSearch({ type: (e.target.value || undefined) as ChangeType | undefined })} aria-label="Change type" className="w-auto py-1.5">
            <option value="">All types</option>
            {CHANGE_TYPES.map((t) => (
              <option key={t} value={t}>
                {CHANGE_TYPE_PRESETS[t].label}
              </option>
            ))}
          </Select>
          <Select
            value={filters.period}
            onChange={(e) => setSearch({ period: e.target.value === "30" ? undefined : (e.target.value as InsightPeriod) })}
            aria-label="Period"
            className="w-auto py-1.5"
          >
            {INSIGHT_PERIODS.map((p) => (
              <option key={p} value={p}>
                {PERIOD_LABEL[p]}
              </option>
            ))}
          </Select>
        </div>
      </header>

      {error && <p className="mb-4 text-sm text-fail">{error.message}</p>}
      {!data ? null : data.empty ? (
        <Empty title="Nothing to show yet">Insights appear once changes have run{filters.period === "all" ? "" : " in this period"}.</Empty>
      ) : (
        <div className="space-y-4">
          <Totals d={data} />
          <div className="grid gap-4 xl:grid-cols-2">
            <Section title="Cost per week" hint="Phase runs by the week they started (Monday to Sunday).">
              <BarChart
                ariaLabel={`Cost per week over ${plural(data.costByWeek.length, "week")}, ${money(data.totals.costUsd)} in total`}
                format={(v) => `$${v < 10 ? v.toFixed(2) : Math.round(v)}`}
                data={data.costByWeek.map((w) => ({ label: day(w.weekStart), value: w.costUsd, title: `Week of ${day(w.weekStart)}: ${money(w.costUsd)}` }))}
              />
            </Section>
            <Section title="Cost per step" hint="Agent steps only; Verify runs no agent.">
              {data.costByStep.length ? (
                <HBarChart
                  ariaLabel={`Cost per step: ${data.costByStep.map((s) => `${PHASE_LABEL[s.phase]} ${money(s.costUsd)}`).join(", ")}`}
                  data={data.costByStep.map((s) => ({
                    label: PHASE_LABEL[s.phase],
                    value: s.costUsd,
                    note: `${money(s.costUsd)} · ${pct(s.share)}`,
                    title: `${PHASE_LABEL[s.phase]}: ${money(s.costUsd)} (${pct(s.share)}) over ${plural(s.runs, "run")}`,
                  }))}
                />
              ) : (
                <p className="text-sm text-ink-soft">No agent ran in this period.</p>
              )}
            </Section>
          </div>
          <Section title="Agents and models per step" hint="Success leaves out paused and cancelled runs; median cost and tokens are per change; escalation is for implement only.">
            <Agents d={data} />
          </Section>
          <div className="grid gap-4 xl:grid-cols-2">
            <Section title="Rounds to green" hint="Verifications a change needed before its locked tests first passed, by when its first one ran.">
              <BarChart
                ariaLabel={`Rounds to green: ${data.roundsToGreen.buckets.map((b) => `${b.label}: ${b.changes}`).join(", ")}`}
                format={(v) => (Number.isInteger(v) ? String(v) : v.toFixed(1))}
                data={data.roundsToGreen.buckets.map((b) => ({
                  label: b.label,
                  value: b.changes,
                  tone: b.label === "not green" ? "fail" : undefined,
                  title: `${b.label === "not green" ? "Never green" : `Green after ${b.label} verification${b.label === "1" ? "" : "s"}`}: ${plural(b.changes, "change")}`,
                }))}
              />
            </Section>
            <Section title="Stops for you" hint={`Checkpoints opened in the period, against ${plural(data.checkpoints.activeChanges, "active change")}.`}>
              <Stops d={data} />
            </Section>
          </div>
          <Section title="Estimate against actual" hint="Finished changes with an estimate, newest first.">
            <Estimates d={data} />
          </Section>
          <Section title="Flaky tests" hint="Tests that both passed and failed within one verification, most flaky first.">
            <Flaky d={data} />
          </Section>
        </div>
      )}
    </div>
  );
}
