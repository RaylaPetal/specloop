import { useEffect, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { Check, Code2, Loader2 } from "lucide-react";
import { api } from "../api";
import { Button, cn } from "./ui";

type Target = { changeId?: string; projectId?: string; file?: string };

/** Opens a folder/file in the configured editor and shows whether it worked. */
export function useOpenInEditor() {
  const [flash, setFlash] = useState(false);
  const m = useMutation({ mutationFn: (t: Target) => api.open(t), onSuccess: () => setFlash(true) });
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(false), 2500);
    return () => clearTimeout(t);
  }, [flash]);
  return { open: m.mutate, pending: m.isPending, opened: flash, error: m.error?.message ?? "", reset: m.reset };
}

export function OpenButton({ target, label = "Open in editor", variant = "outline", disabled, title }: {
  target: Target;
  label?: ReactNode;
  variant?: "outline" | "quiet";
  disabled?: boolean;
  title?: string;
}) {
  const { open, pending, opened, error } = useOpenInEditor();
  return (
    <span className="relative inline-flex flex-col items-end">
      <Button variant={variant} onClick={() => open(target)} disabled={disabled || pending} title={error || title}>
        {pending ? <Loader2 size={15} className="animate-spin" /> : opened ? <Check size={15} className="text-pass" /> : <Code2 size={15} />}
        {opened ? "Opened" : label}
      </Button>
      {error && (
        <span role="alert" className={cn("absolute top-full right-0 z-10 mt-1 w-72 rounded-md border border-fail/40 bg-sheet px-2.5 py-1.5 text-xs text-fail shadow")}>
          {error}
        </span>
      )}
    </span>
  );
}
