import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MachineCheck, ProjectSetup, SetupStep, ToolStatus } from "@specloop/shared";
import { Check, CircleDashed, ExternalLink, FlaskConical, Loader2, MinusCircle, X } from "lucide-react";
import { api } from "../api";
import { selectProject } from "../selectedProject";
import { Button, cn } from "./ui";

const STEP_ICON: Record<SetupStep["status"], React.ReactNode> = {
  pending: <CircleDashed size={15} className="text-ink-faint" />,
  running: <Loader2 size={15} className="animate-spin text-draft" />,
  done: <Check size={15} className="text-pass" />,
  skipped: <MinusCircle size={15} className="text-ink-faint" />,
  failed: <X size={15} className="text-fail" />,
};

/** Checklist of the setup steps with what each one found or did. */
export function SetupProgress({ setup }: { setup: ProjectSetup }) {
  return (
    <ol className="space-y-2">
      {setup.steps.map((s) => (
        <li key={s.id} className="flex gap-2.5">
          <span className="mt-0.5 shrink-0">{STEP_ICON[s.status]}</span>
          <div className="min-w-0 flex-1">
            <p className={cn("text-sm", s.status === "pending" ? "text-ink-faint" : "text-ink")}>{s.label}</p>
            {s.detail && (
              <pre className={cn("mt-0.5 whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed", s.status === "failed" ? "text-fail" : "text-ink-soft")}>
                {s.detail}
              </pre>
            )}
          </div>
        </li>
      ))}
      {setup.prUrl && (
        <li>
          <a href={setup.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-draft hover:underline">
            Setup pull request <ExternalLink size={12} />
          </a>
        </li>
      )}
    </ol>
  );
}

/** Installed state of the AI tools, with install buttons. */
/** The programs Specloop needs from this computer, with how to get the missing ones. */
export function MachinePanel({ missingOnly = false }: { missingOnly?: boolean }) {
  const { data = [] } = useQuery({ queryKey: ["system"], queryFn: api.system, refetchInterval: 15_000 });
  const shown: MachineCheck[] = missingOnly ? data.filter((m) => m.required && !m.found) : data;
  if (!shown.length) return null;
  return (
    <ul className="divide-y divide-rule">
      {shown.map((m) => (
        <li key={m.id} className="flex items-start gap-3 py-2.5 text-sm">
          <span className={cn("mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full", m.found ? "bg-pass" : m.required ? "bg-fail" : "bg-rule-strong")} />
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              {m.label} {m.found && <span className="break-all font-normal text-ink-faint">{m.detail}</span>}
              {m.required && !m.found && <span className="ml-2 rounded bg-fail/15 px-1.5 text-[11px] font-normal text-fail">missing</span>}
            </p>
            <p className="text-ink-soft">{m.purpose}</p>
            {!m.found && <p className="mt-1 text-xs text-ink-faint">{m.fix}</p>}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** A warning above the project list when something project setup needs is missing from this computer. */
export function MissingPrereqs() {
  const { data = [] } = useQuery({ queryKey: ["system"], queryFn: api.system, refetchInterval: 15_000 });
  if (!data.some((m) => m.required && !m.found)) return null;
  return (
    <div className="mb-5 rounded-xl border border-fail/40 bg-sheet px-5 py-3">
      <p className="text-sm font-medium">Project setup needs something this computer doesn't have</p>
      <MachinePanel missingOnly />
    </div>
  );
}

export function ToolsPanel() {
  const qc = useQueryClient();
  const { data: tools = [], isFetching } = useQuery({ queryKey: ["tools"], queryFn: () => api.tools(true) });
  const install = useMutation({
    mutationFn: (t: ToolStatus) => api.installTool(t.id),
    onSettled: () => qc.invalidateQueries({ queryKey: ["tools"] }),
  });
  return (
    <ul className="divide-y divide-rule">
      {tools.map((t) => {
        const busy = install.isPending && install.variables?.id === t.id;
        return (
          <li key={t.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2.5 text-sm">
            <span className={cn("mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full", t.installed ? "bg-pass" : "bg-rule-strong")} />
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                {t.label} {t.installed && <span className="font-normal text-ink-faint">{t.version}</span>}
                {t.required && <span className="ml-2 rounded bg-rule/70 px-1.5 text-[11px] font-normal text-ink-soft">required</span>}
              </p>
              <p className="text-ink-soft">{t.purpose}</p>
              {!t.installed && <code className="mt-1 block break-all font-mono text-[12px] text-ink-faint">{t.install}</code>}
              {install.isError && install.variables?.id === t.id && <p className="mt-1 text-xs text-fail">{install.error.message}</p>}
            </div>
            {!t.installed && t.canInstall && (
              <Button onClick={() => install.mutate(t)} disabled={install.isPending}>
                {busy ? <Loader2 size={14} className="animate-spin" /> : null} {busy ? "Installing…" : "Install"}
              </Button>
            )}
          </li>
        );
      })}
      {!tools.length && isFetching && <li className="py-3 text-sm text-ink-faint">Checking installed tools…</li>}
    </ul>
  );
}

/** Starts the scripted demo (no tokens): demo project through the real setup, then a full change run. */
export function DemoButton({ variant = "outline" }: { variant?: "outline" | "quiet" }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const demo = useMutation({
    mutationFn: api.demo,
    onSuccess: ({ changeId, projectId }) => {
      selectProject(projectId);
      void qc.invalidateQueries({ queryKey: ["projects"] });
      void qc.invalidateQueries({ queryKey: ["changes"] });
      void nav({ to: "/changes/$id", params: { id: changeId } });
    },
  });
  return (
    <span className="inline-flex flex-col items-end">
      <Button
        variant={variant}
        onClick={() => demo.mutate()}
        disabled={demo.isPending}
        title="Runs the whole flow on a sample repo with a scripted agent. Spends no tokens."
      >
        {demo.isPending ? <Loader2 size={15} className="animate-spin" /> : <FlaskConical size={15} />} Run demo (no tokens)
      </Button>
      {demo.error && <span className="mt-1 text-xs text-fail">{demo.error.message}</span>}
    </span>
  );
}
