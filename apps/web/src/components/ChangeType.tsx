import { CHANGE_TYPE_PRESETS, type ChangeType } from "@specloop/shared";
import { cn } from "./ui";

const TONE: Record<ChangeType, string> = {
  feature: "bg-rule/70 text-ink-soft",
  bugfix: "bg-fail-soft text-fail",
  refactor: "bg-draft-soft text-draft",
  upgrade: "bg-wait-soft text-wait-ink",
  spike: "bg-pass-soft text-pass-ink",
};

/** The change's type: muted for a Feature (the usual case), coloured for the others. */
export function TypeBadge({ type, className }: { type: ChangeType; className?: string }) {
  const preset = CHANGE_TYPE_PRESETS[type] ?? CHANGE_TYPE_PRESETS.feature;
  return (
    <span title={preset.hint} className={cn("inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium", TONE[type] ?? TONE.feature, className)}>
      {preset.label}
    </span>
  );
}
