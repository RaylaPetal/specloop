import type { ChangeStatus } from "@specloop/shared";
import { cn } from "./ui";

export const STATUS_META: Record<ChangeStatus, { label: string; tone: string; bar: string }> = {
  queued: { label: "Queued", tone: "bg-rule/70 text-ink-soft", bar: "bg-ink-faint" },
  running: { label: "Running", tone: "bg-draft-soft text-draft", bar: "bg-draft" },
  awaiting_approval: { label: "Needs approval", tone: "bg-wait-soft text-wait", bar: "bg-wait" },
  paused: { label: "Paused", tone: "bg-rule/70 text-ink-soft", bar: "bg-ink-faint" },
  needs_attention: { label: "Needs you", tone: "bg-wait-soft text-wait", bar: "bg-wait" },
  done: { label: "Done", tone: "bg-pass-soft text-pass", bar: "bg-pass" },
  failed: { label: "Failed", tone: "bg-fail-soft text-fail", bar: "bg-fail" },
  cancelled: { label: "Cancelled", tone: "bg-rule/70 text-ink-faint", bar: "bg-rule-strong" },
};

export function StatusPill({ status, className }: { status: ChangeStatus; className?: string }) {
  const m = STATUS_META[status];
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium", m.tone, className)}>
      {status === "running" && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current motion-reduce:animate-none" />}
      {m.label}
    </span>
  );
}

export const AGENT_LABEL: Record<string, string> = { claude: "Claude", codex: "Codex", fake: "Scripted", system: "Runner" };
