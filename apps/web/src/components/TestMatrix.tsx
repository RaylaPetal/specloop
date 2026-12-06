import { useMemo, useState } from "react";
import {
  effectiveExpectation,
  matchesTestName,
  type Change,
  type GateResult,
  type PhaseRun,
  type TestCaseResult,
  type TestCheck,
  type TestExpectation,
  type TestLabel,
  type TestRun,
} from "@specloop/shared";
import { cn, duration, Empty } from "./ui";

const CELL: Record<TestCaseResult["status"] | "missing", string> = {
  passed: "bg-pass",
  failed: "bg-fail",
  skipped: "bg-wait/70",
  missing: "bg-transparent border border-dashed border-rule-strong",
};

const CHECK: Record<TestCheck["result"], { label: string; className: string }> = {
  met: { label: "met", className: "bg-pass-soft text-pass-ink" },
  mismatch: { label: "mismatch", className: "bg-fail-soft text-fail" },
  unconfirmed: { label: "unconfirmed", className: "bg-wait-soft text-wait-ink" },
  unchecked: { label: "unchecked", className: "bg-rule/70 text-ink-soft" },
};

const GATE_LABEL: Record<GateResult["gate"], string> = { lint: "Lint", typecheck: "Typecheck" };

function ExpectationBadge({ expectation, criterion }: { expectation: TestExpectation; criterion?: string }) {
  return (
    <span
      title={criterion ? `${expectation === "new" ? "New behaviour" : "Existing behaviour"}: ${criterion}` : undefined}
      className={cn("shrink-0 rounded px-1.5 text-[11px] font-medium", expectation === "new" ? "bg-draft-soft text-draft" : "bg-rule/70 text-ink-soft")}
    >
      {expectation}
    </span>
  );
}

export function TestMatrix({
  runs,
  lockedFiles,
  testLabels = [],
  phaseRuns = [],
  change,
}: {
  runs: TestRun[];
  lockedFiles?: string[];
  /** Labels of the locked acceptance tests. */
  testLabels?: TestLabel[];
  /** The change's phase runs: red-before-green checks and Verify's gate results come from them. */
  phaseRuns?: PhaseRun[];
  change?: Pick<Change, "id" | "type">;
}) {
  const [sel, setSel] = useState<{ run: TestRun; test?: TestCaseResult } | null>(null);
  const [gateSel, setGateSel] = useState<{ gate: GateResult; iteration: number } | null>(null);
  const expectation = (l: TestLabel) => (change ? effectiveExpectation(l, change) : l.expectation);
  const labelOf = (name: string) => testLabels.find((l) => matchesTestName(name, l.name));

  // The latest red-before-green check, one row per label (or per check when the tests weren't locked).
  const checks = useMemo(() => {
    const run = phaseRuns.filter((r) => r.phase === "tests" && r.agent === "system" && (r.output as { checks?: unknown } | null)?.checks).at(-1);
    const latest = (run?.output as { checks: TestCheck[] } | undefined)?.checks ?? [];
    return testLabels.length
      ? testLabels.map((l) => ({ label: l as TestLabel | undefined, file: l.file, name: l.name, check: latest.find((c) => c.file === l.file && c.name === l.name) }))
      : latest.map((c) => ({ label: undefined as TestLabel | undefined, file: c.file, name: c.name, check: c as TestCheck | undefined }));
  }, [phaseRuns, testLabels]);

  // Each round's gate results, from its (latest) verify run.
  const gatesByIter = useMemo(() => {
    const m = new Map<number, GateResult[]>();
    for (const r of phaseRuns) {
      const gates = r.phase === "verify" ? (r.output as { gates?: GateResult[] } | null)?.gates : undefined;
      if (gates?.length) m.set(r.iteration, gates);
    }
    return [...m.entries()];
  }, [phaseRuns]);

  const { names, byIter } = useMemo(() => {
    const order = new Map<string, number>();
    for (const r of runs) for (const t of r.results) if (!order.has(t.name)) order.set(t.name, order.size);
    const byIter = new Map<number, TestRun[]>();
    for (const r of runs) byIter.set(r.iteration, [...(byIter.get(r.iteration) ?? []), r]);
    return { names: [...order.keys()], byIter: [...byIter.entries()] };
  }, [runs]);

  const acceptance = checks.length > 0 && (
    <div className="rounded-lg border border-rule bg-card">
      <h3 className="border-b border-rule px-3 py-2 text-sm font-semibold">
        Acceptance tests
        <span className="ml-2 font-normal text-ink-faint">red-before-green: new tests must fail and kept ones pass before implementation</span>
      </h3>
      <ul className="divide-y divide-rule/60 text-sm">
        {checks.map((c) => (
          <li key={`${c.file}\0${c.name}`} className="flex items-start gap-2 px-3 py-1.5">
            {c.label ? <ExpectationBadge expectation={expectation(c.label)} criterion={c.label.criterion} /> : c.check && <ExpectationBadge expectation={c.check.expectation} />}
            <span className="min-w-0 flex-1">
              <span className="block truncate font-mono text-[12.5px]" title={c.label?.criterion || c.name}>{c.name}</span>
              <span className="block truncate text-xs text-ink-faint">
                {c.file}
                {c.label && ` · ${c.label.capability} › ${c.label.requirement}`}
              </span>
            </span>
            {c.check ? (
              <span className="shrink-0 text-right text-xs">
                <span className={cn("rounded px-1.5 py-0.5 font-medium", CHECK[c.check.result].className)}>{CHECK[c.check.result].label}</span>
                {c.check.by === "file" && <span className="ml-1 text-ink-faint">by file</span>}
                {c.check.reason && <span className="mt-0.5 block max-w-[22rem] text-ink-soft">{c.check.reason}</span>}
              </span>
            ) : (
              <span className="shrink-0 text-xs text-ink-faint">not checked</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );

  if (!runs.length)
    return acceptance ? (
      <div className="space-y-5">{acceptance}</div>
    ) : (
      <Empty title="No test runs yet">Tests run after each implementation round, against the locked acceptance tests.</Empty>
    );

  const flaky = (name: string) =>
    byIter.some(([, rs]) => {
      const s = new Set(rs.map((r) => r.results.find((t) => t.name === name)?.status).filter(Boolean));
      return s.has("passed") && s.has("failed");
    });

  const latest = runs[runs.length - 1];
  const current = sel ?? { run: latest };

  return (
    <div className="space-y-5">
      {acceptance}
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
                    <button onClick={() => (setGateSel(null), setSel({ run: r }))} className={cn("rounded px-1", current.run.id === r.id && !sel?.test && "bg-draft-soft text-draft")} title={`Run ${r.run}, ${duration(r.durationMs)}`}>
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
                  <span className="flex items-center gap-1.5">
                    {labelOf(name) && <ExpectationBadge expectation={expectation(labelOf(name)!)} criterion={labelOf(name)!.criterion} />}
                    <span className="block truncate font-mono text-[12.5px]" title={name}>{name}</span>
                  </span>
                  {flaky(name) && <span className="text-xs font-medium text-wait">Flaky: passed and failed in the same round</span>}
                </td>
                {byIter.map(([, rs]) =>
                  rs.map((r, j) => {
                    const t = r.results.find((x) => x.name === name);
                    const active = sel?.test && sel.run.id === r.id && sel.test.name === name;
                    return (
                      <td key={r.id} className={cn("px-1 py-1.5 text-center", j === 0 && "border-l border-rule")}>
                        <button
                          onClick={() => t && (setGateSel(null), setSel({ run: r, test: t }))}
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

      {gatesByIter.length > 0 && (
        <div className="rounded-lg border border-rule bg-card px-3 py-2">
          <h3 className="mb-1.5 text-sm font-semibold">Quality gates</h3>
          <ul className="space-y-1 text-sm">
            {gatesByIter.map(([it, gates]) => (
              <li key={it} className="flex flex-wrap items-center gap-2">
                <span className="w-16 shrink-0 text-xs text-ink-soft">Round {it}</span>
                {gates.map((g) => (
                  <button
                    key={g.gate}
                    onClick={() => setGateSel({ gate: g, iteration: it })}
                    title={`${g.command}${g.reason ? `\nAdvisory: ${g.reason}` : ""}`}
                    className={cn(
                      "rounded px-1.5 py-0.5 text-xs font-medium",
                      g.passed ? "bg-pass-soft text-pass-ink" : g.mode === "blocking" ? "bg-fail-soft text-fail" : "bg-wait-soft text-wait-ink",
                      gateSel?.iteration === it && gateSel.gate.gate === g.gate && "ring-2 ring-ink ring-offset-1",
                    )}
                  >
                    {g.passed ? "✓" : "✗"} {GATE_LABEL[g.gate]}
                    {!g.passed && ` (exit ${g.exitCode})`} · {g.mode}
                    {g.reason && `: ${g.reason}`}
                  </button>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}

      {gateSel ? (
        <div>
          <h3 className="mb-2 text-sm font-semibold">
            {GATE_LABEL[gateSel.gate.gate]}, round {gateSel.iteration}
            <span className="ml-2 font-normal text-ink-faint">
              {gateSel.gate.passed ? "passed" : "failed"}, exit {gateSel.gate.exitCode}, {duration(gateSel.gate.durationMs)}, {gateSel.gate.mode}
              {gateSel.gate.reason && ` (${gateSel.gate.reason})`}
            </span>
          </h3>
          <p className="mb-2 font-mono text-[12.5px] text-ink-soft">$ {gateSel.gate.command}</p>
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-console px-3 py-2 font-mono text-[12px] leading-relaxed text-console-ink">
            {gateSel.gate.outputTail || "(no output)"}
          </pre>
        </div>
      ) : (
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
      )}
    </div>
  );
}
