import type { ReactNode } from "react";
import { CHANGE_TYPE_PRESETS, CHANGE_TYPES, DEPTH_PRESETS, DEPTHS, type ChangeType, type Depth } from "@specloop/shared";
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

/** Quick or Full, next to the type. */
export function DepthBadge({ depth, className }: { depth: Depth; className?: string }) {
  const preset = DEPTH_PRESETS[depth] ?? DEPTH_PRESETS.full;
  return (
    <span title={preset.hint} className={cn("inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-rule-strong px-2 py-px text-[11px] font-medium text-ink-soft", className)}>
      {preset.label}
    </span>
  );
}

const card = (on: boolean) => cn("flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5", on ? "border-draft/60 bg-draft-soft/50" : "border-rule hover:border-rule-strong");

/** Quick or Full. The choice is remembered on this computer. */
export function DepthChoice({ value, onChange }: { value: Depth; onChange: (d: Depth) => void }) {
  return (
    <fieldset>
      <legend className="mb-1.5 text-sm font-medium">Depth</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {DEPTHS.map((d) => (
          <label key={d} className={card(value === d)}>
            <input
              type="radio"
              name="depth"
              className="mt-1 accent-draft"
              checked={value === d}
              onChange={() => {
                onChange(d);
                localStorage.setItem("specloop.depth", d);
              }}
            />
            <span>
              <span className="block text-sm font-medium">{DEPTH_PRESETS[d].label}</span>
              <span className="block text-xs text-ink-faint">{DEPTH_PRESETS[d].hint}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The kind of work; `children` are options of the chosen type. */
export function TypeChoice({ value, onChange, types = CHANGE_TYPES, children }: { value: ChangeType; onChange: (t: ChangeType) => void; types?: readonly ChangeType[]; children?: ReactNode }) {
  return (
    <fieldset>
      <legend className="mb-1.5 text-sm font-medium">Type</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {types.map((t) => (
          <label key={t} className={card(value === t)}>
            <input type="radio" name="type" className="mt-1 accent-draft" checked={value === t} onChange={() => onChange(t)} />
            <span>
              <span className="block text-sm font-medium">{CHANGE_TYPE_PRESETS[t].label}</span>
              <span className="block text-xs text-ink-faint">{CHANGE_TYPE_PRESETS[t].hint}</span>
            </span>
          </label>
        ))}
      </div>
      {children}
    </fieldset>
  );
}
