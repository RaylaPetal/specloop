import { useQuery } from "@tanstack/react-query";
import type { ChangeDetail, PhaseOutput } from "@specloop/shared";
import { CheckCircle2, FileCode2, FlaskConical, MessageSquareText, Scale } from "lucide-react";
import { api } from "../api";
import { cn, duration, money } from "./ui";
import { range } from "./Estimate";

type Tab = "Code changes" | "Tests" | "Decisions";

function lastOutput<P extends "implement" | "review">(detail: ChangeDetail, phase: P) {
  const run = [...detail.runs].reverse().find((r) => r.phase === phase && r.status === "succeeded");
  return (run?.output as PhaseOutput<P> | undefined) ?? null;
}

function Tile({ icon, title, onClick, children }: { icon: React.ReactNode; title: string; onClick?: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} disabled={!onClick} className={cn("min-w-0 rounded-lg border border-rule bg-card px-4 py-3 text-left", onClick && "hover:border-rule-strong")}>
      <h3 className="mb-1 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-ink-faint">
        {icon} {title}
      </h3>
      <div className="text-sm">{children}</div>
    </button>
  );
}

/** "What was done": a finished change at a glance, instead of reading the whole Activity. */
export function ChangeSummary({ detail, onOpenTab }: { detail: ChangeDetail; onOpenTab: (t: Tab) => void }) {
  const { change, testRuns, decisions } = detail;
  const { data: files = [] } = useQuery({ queryKey: ["files", change.id, change.updatedAt], queryFn: () => api.files(change.id) });
  const impl = lastOutput(detail, "implement");
  const review = lastOutput(detail, "review");
  const finalRuns = testRuns.filter((t) => t.iteration === change.iteration);
  const tests = finalRuns.at(-1)?.results.length ?? 0;
  const code = files.filter((f) => !f.test);
  const testFiles = files.filter((f) => f.test);
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const minor = review?.issues.filter((i) => i.severity === "minor") ?? [];
  const unsure = decisions.filter((d) => d.confidence < 0.6 && !d.override.trim()).length;

  return (
    <section className="mb-4 rounded-xl border border-rule bg-sheet px-5 py-4">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h2 className="text-[15px] font-semibold">What was done</h2>
        <p className="text-xs text-ink-faint tabular-nums">
          {change.iteration} round{change.iteration === 1 ? "" : "s"} · {duration(change.updatedAt - change.createdAt)} ·{" "}
          {change.estimate ? `Estimated ${range(change.estimate)}, spent ${money(change.costUsd)}` : change.costUsd ? money(change.costUsd) : "no cost reported"}
        </p>
      </div>
      {impl?.summary && <p className="mb-4 max-w-[80ch] leading-relaxed">{impl.summary}</p>}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Tile icon={<FileCode2 size={13} />} title="Code" onClick={() => onOpenTab("Code changes")}>
          <p>
            {code.length} file{code.length === 1 ? "" : "s"} changed, {testFiles.length} test file{testFiles.length === 1 ? "" : "s"}
          </p>
          <p className="font-mono text-xs tabular-nums">
            <span className="text-pass">+{added}</span> <span className="text-fail">−{removed}</span>
          </p>
          <ul className="mt-1.5 space-y-0.5">
            {code.slice(0, 4).map((f) => (
              <li key={f.path} className="truncate font-mono text-[11.5px] text-ink-soft" title={f.path}>
                {f.path.split("/").pop()}
              </li>
            ))}
            {code.length > 4 && <li className="text-xs text-ink-faint">+{code.length - 4} more</li>}
          </ul>
        </Tile>
        <Tile icon={<FlaskConical size={13} />} title="Tests" onClick={() => onOpenTab("Tests")}>
          <p className="flex items-center gap-1.5">
            <CheckCircle2 size={15} className="text-pass" /> {tests} passing
          </p>
          <p className="text-xs text-ink-soft">
            Full suite green {finalRuns.filter((r) => r.passed).length}× in a row; {detail.lockedFiles.length} locked acceptance file{detail.lockedFiles.length === 1 ? "" : "s"}.
          </p>
        </Tile>
        <Tile icon={<Scale size={13} />} title="Review">
          <p className={review?.verdict === "approve" ? "text-pass" : "text-wait"}>{review?.verdict === "approve" ? "Approved" : "Approved with notes"}</p>
          {minor.length ? (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-ink-soft">
              {minor.slice(0, 3).map((i, n) => (
                <li key={n}>{i.description}</li>
              ))}
              {minor.length > 3 && <li className="list-none text-ink-faint">+{minor.length - 3} more</li>}
            </ul>
          ) : (
            <p className="text-xs text-ink-soft">No remarks.</p>
          )}
        </Tile>
        <Tile icon={<MessageSquareText size={13} />} title="Judgement calls" onClick={() => onOpenTab("Decisions")}>
          <p>{decisions.length} decision{decisions.length === 1 ? "" : "s"}</p>
          <p className={cn("text-xs", unsure ? "text-wait" : "text-ink-soft")}>{unsure ? `${unsure} made with low confidence: worth a look` : "None flagged as unsure."}</p>
        </Tile>
      </div>
    </section>
  );
}
