import { Monitor, Moon, Sun } from "lucide-react";
import { THEME_CHOICES, useTheme, type ThemeChoice } from "../theme";
import { cn, Select } from "./ui";

const ICON = { system: Monitor, light: Sun, dark: Moon } as const;

/** Light / Dark / System default. `compact` is the sidebar version. */
export function ThemeSelect({ compact, className }: { compact?: boolean; className?: string }) {
  const [choice, setChoice] = useTheme();
  const Icon = ICON[choice];
  return (
    <label className={cn("flex items-center gap-2", className)}>
      <Icon size={compact ? 13 : 15} className="shrink-0 text-ink-soft" aria-hidden />
      <span className="sr-only">Theme</span>
      <Select
        value={choice}
        onChange={(e) => setChoice(e.target.value as ThemeChoice)}
        className={cn(compact ? "w-auto border-transparent bg-transparent px-1 py-0.5 text-xs text-ink-soft hover:border-rule-strong" : "w-48")}
        title="Theme"
      >
        {THEME_CHOICES.map((t) => (
          <option key={t.value} value={t.value}>
            {t.label}
          </option>
        ))}
      </Select>
    </label>
  );
}
