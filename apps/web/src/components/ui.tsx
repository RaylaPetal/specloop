import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import { useEffect, useRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { X } from "lucide-react";

export const cn = (...a: Parameters<typeof clsx>) => twMerge(clsx(a));

type Variant = "primary" | "quiet" | "danger" | "outline";
export function Button({ variant = "outline", className, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return (
    <button
      {...p}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-45 disabled:pointer-events-none",
        variant === "primary" && "bg-draft text-white hover:bg-draft-hover",
        variant === "outline" && "border border-rule-strong bg-sheet text-ink hover:border-ink-soft",
        variant === "quiet" && "text-ink-soft hover:text-ink hover:bg-rule/50",
        variant === "danger" && "border border-fail/40 text-fail bg-sheet hover:bg-fail-soft",
        className,
      )}
    />
  );
}

const field = "w-full rounded-md border border-rule-strong bg-card px-2.5 py-1.5 text-sm text-ink placeholder:text-ink-faint focus:border-draft focus:outline-none disabled:cursor-not-allowed disabled:bg-paper disabled:text-ink-soft";
export const Input = ({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={cn(field, className)} />;
export const Textarea = ({ className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...p} className={cn(field, "leading-relaxed", className)} />;
export const Select = ({ className, ...p }: SelectHTMLAttributes<HTMLSelectElement>) => <select {...p} className={cn(field, "pr-7", className)} />;

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-ink">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-ink-faint">{hint}</span>}
    </label>
  );
}

export function Dialog({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
      className={cn("m-auto rounded-xl border border-rule bg-sheet p-0 text-ink shadow-[0_20px_60px_-20px_rgb(0_0_0/0.45)] backdrop:bg-black/40", wide ? "w-[min(760px,94vw)]" : "w-[min(520px,94vw)]")}
    >
      {open && (
        <div className="p-6">
          <div className="mb-5 flex items-start justify-between gap-4">
            <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
            <button onClick={onClose} className="rounded p-1 text-ink-faint hover:text-ink" aria-label="Close">
              <X size={18} />
            </button>
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-rule-strong px-6 py-10 text-center">
      <p className="font-medium text-ink">{title}</p>
      {children && <div className="mt-1 text-sm text-ink-soft">{children}</div>}
    </div>
  );
}

export const money = (n: number) => (n < 0.01 && n > 0 ? "<$0.01" : `$${n.toFixed(2)}`);
export const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
/** Input and output tokens, with fresh and cached input apart when that was recorded: "228k new · 8.4M cached · 12k out". */
export function tokenText(u: { tokensIn: number; tokensCached: number | null; tokensOut: number }) {
  const input = u.tokensCached === null ? `${tokens(u.tokensIn)} in` : `${tokens(u.tokensIn - u.tokensCached)} new · ${tokens(u.tokensCached)} cached`;
  return `${input} · ${tokens(u.tokensOut)} out`;
}
/** What the figures mean, for a tooltip. */
export const tokenHint = (u: { tokensCached: number | null }) =>
  u.tokensCached === null ? "Input and output tokens (some runs didn't record how much came from the cache)" : "New input, input read from the cache (about a tenth of the price), and output tokens";
export function ago(ts: number) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString();
}
export function duration(ms: number) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
