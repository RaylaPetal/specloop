import { useMemo, useState } from "react";
import type { TestCaseResult, TestRun } from "@specloop/shared";
import { cn, duration, Empty } from "./ui";

const CELL: Record<TestCaseResult["status"] | "missing", string> = {
  passed: "bg-pass",
  failed: "bg-fail",
  skipped: "bg-wait/70",
  missing: "bg-transparent border border-dashed border-rule-strong",
};

export function TestMatrix({ runs, lockedFiles }: { runs: TestRun[]; lockedFiles?: string[] }) {
  const [sel, setSel] = useState<{ run: TestRun; test?: TestCaseResult } | null>(null);

  const { names, byIter } = useMemo(() => {
    const order = new Map<string, number>();
    for (const r of runs) for (const t of r.results) if (!order.has(t.name)) order.set(t.name, order.size);
    const byIter = new Map<number, TestRun[]>();
    for (const r of runs) byIter.set(r.iteration, [...(byIter.get(r.iteration) ?? []), r]);
    return { names: [...order.keys()], byIter: [...byIter.entries()] };
  }, [runs]);

  if (!runs.length) return <Empty title="No test runs yet">Tests run after each implementation round, against the locked acceptance tests.</Empty>;

  const flaky = (name: string) =>
    byIter.some(([, rs]) => {
      const s = new Set(rs.map((r) => r.results.find((t) => t.name === name)?.status).filter(Boolean));
      return s.has("passed") && s.has("failed");
    });

  const latest = runs[runs.length - 1];
  const current = sel ?? { run: latest };

  return (
    <div className="space-y-5">
      <div className="overflow-x-auto rounded-lg border border-rule bg-card">
        <table className="border-collapse text-sm">
          <thead>
            <tr className="border-b border-rule">
              <th className="sticky left-0 bg-card px-3 py-2 text-left font-medium text-ink-soft">Test</th>
              {byIter.map(([it, rs]) => (
                <th key={it} colSpan={rs.length} className="border-l border-rule px-2 py-2 text-center font-medium text-ink-soft">
                  Round {it}
                </th>
              ))}
            </tr>
            <tr className="border-b border-rule text-xs text-ink-faint">
              <th className="sticky left-0 bg-card" />
              {byIter.map(([it, rs]) =>
                rs.map((r, j) => (
                  <th key={r.id} className={cn("px-1 pb-1 font-normal", j === 0 && "border-l border-rule")}>
                    <button onClick={() => setSel({ run: r })} className={cn("rounded px-1", current.run.id === r.id && !sel?.test && "bg-draft-soft text-draft")} title={`Run ${r.run}, ${duration(r.durationMs)}`}>
                      #{r.run}
                    </button>
                  </th>
                )),
              )}
            </tr>
          </thead>
          <tbody>
            {names.map((name) => (
              <tr key={name} className="border-b border-rule/60 last:border-0">
                <td className="sticky left-0 max-w-[26rem] bg-card px-3 py-1.5">
                  <span className="block truncate font-mono text-[12.5px]" title={name}>{name}</span>
                  {flaky(name) && <span className="text-xs font-medium text-wait">Flaky: passed and failed in the same round</span>}
                </td>
                {byIter.map(([, rs]) =>
                  rs.map((r, j) => {
                    const t = r.results.find((x) => x.name === name);
                    const active = sel?.test && sel.run.id === r.id && sel.test.name === name;
                    return (
                      <td key={r.id} className={cn("px-1 py-1.5 text-center", j === 0 && "border-l border-rule")}>
                        <button
                          onClick={() => t && setSel({ run: r, test: t })}
                          aria-label={`${name}, round ${r.iteration} run ${r.run}: ${t?.status ?? "not run"}`}
                          className={cn("mx-auto block h-4 w-4 rounded-[3px] transition-transform hover:scale-125", CELL[t?.status ?? "missing"], active && "ring-2 ring-ink ring-offset-1")}
                        />
                      </td>
                    );
                  }),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold">
          {current.test ? current.test.name : `Round ${current.run.iteration}, run ${current.run.run}`}
          <span className="ml-2 font-normal text-ink-faint">
            exit {current.run.exitCode}, {duration(current.run.durationMs)}
          </span>
        </h3>
        {current.test?.message && (
          <pre className="mb-3 whitespace-pre-wrap rounded-md border border-fail/30 bg-fail-soft px-3 py-2 font-mono text-[12.5px] text-fail">{current.test.message}</pre>
        )}
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-console px-3 py-2 font-mono text-[12px] leading-relaxed text-console-ink">
          {current.run.outputTail || "(no output)"}
        </pre>
        {lockedFiles && lockedFiles.length > 0 && (
          <p className="mt-3 text-xs text-ink-faint">Locked files: {lockedFiles.join(", ")}</p>
        )}
      </div>
    </div>
  );
}
