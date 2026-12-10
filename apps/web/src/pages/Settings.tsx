import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { DEFAULT_PIPELINE, type PipelineConfig } from "@specloop/shared";
import { api, type LimitKey, type Limits } from "../api";
import { PipelineEditor, withLoop } from "../components/PipelineEditor";
import { MachinePanel, ToolsPanel } from "../components/Setup";
import { ThemeSelect } from "../components/ThemeSelect";
import { AGENT_LABEL } from "../components/status";
import { Button, cn, Field, Input } from "../components/ui";

export function Settings() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const { data: agents = [] } = useQuery({ queryKey: ["agents"], queryFn: api.agents });
  const [pipeline, setPipeline] = useState<PipelineConfig | null>(null);
  const [editor, setEditor] = useState("");
  useEffect(() => {
    if (data) {
      setPipeline(data.pipeline);
      setEditor(data.editor);
    }
  }, [data]);

  const save = useMutation({
    // The agents are set on their own page, maybe in another window since this one loaded.
    mutationFn: async () => api.saveSettings({ pipeline: withLoop((await api.settings()).pipeline, pipeline!), editor }),
    onSuccess: (s) => qc.setQueryData(["settings"], s),
  });
  const dirty = !!data && (JSON.stringify(data.pipeline) !== JSON.stringify(pipeline) || data.editor !== editor);

  if (!pipeline) return null;
  return (
    <div className="mx-auto max-w-4xl px-8 py-7 pb-24">
      <h1 className="text-2xl font-bold tracking-tight">Settings</h1>
      <p className="mb-6 text-sm text-ink-soft">Defaults for new changes. Projects and single changes can override them.</p>

      <section className="mb-6 rounded-xl border border-rule bg-sheet p-5">
        <h2 className="mb-1 font-semibold">How changes run</h2>
        <p className="mb-4 text-sm text-ink-soft">
          Which agent and model does each step, with its instructions and skills, is on the{" "}
          <Link to="/agents" className="text-draft hover:underline">Agents</Link> page.
        </p>
        <PipelineEditor show="loop" value={pipeline} onChange={setPipeline} agents={agents} />
        <button className="mt-4 text-sm text-draft hover:underline" onClick={() => setPipeline(withLoop(pipeline, structuredClone(DEFAULT_PIPELINE)))}>
          Reset to recommended
        </button>
      </section>

      <section className="mb-6 rounded-xl border border-rule bg-sheet p-5">
        <h2 className="mb-1 font-semibold">Appearance</h2>
        <p className="mb-3 text-sm text-ink-soft">Saved on this computer. System default follows your operating system's light or dark setting.</p>
        <ThemeSelect />
      </section>

      <section className="mb-6 rounded-xl border border-rule bg-sheet p-5">
        <h2 className="mb-4 font-semibold">Editor</h2>
        <Field label="Command used by Open in editor" hint="Receives the worktree folder, then the file. Examples: code, codium, zed, rider, subl">
          <Input value={editor} onChange={(e) => setEditor(e.target.value)} className="max-w-sm font-mono" />
        </Field>
      </section>

      <section className="mb-6 rounded-xl border border-rule bg-sheet p-5">
        <h2 className="mb-1 font-semibold">AI tools</h2>
        <p className="mb-2 text-sm text-ink-soft">
          Installed on this machine and wired into Specloop's agent sessions only. Your own Claude Code and Codex configuration is not changed.
        </p>
        <ToolsPanel />
        <h3 className="mt-5 mb-1 text-sm font-semibold">This computer</h3>
        <p className="mb-1 text-sm text-ink-soft">Programs Specloop uses from your machine. It checks again every few seconds.</p>
        <MachinePanel />
      </section>

      <RunLimits />

      <WorktreeDisk />

      <section className="rounded-xl border border-rule bg-sheet p-5">
        <h2 className="mb-3 font-semibold">Agent connections</h2>
        <ul className="space-y-2 text-sm">
          {agents.map((a) => (
            <li key={a.agent} className="flex items-center gap-3">
              <span className={cn("h-2.5 w-2.5 rounded-full", a.available ? "bg-pass" : "bg-rule-strong")} />
              <span className="w-24 font-medium">{AGENT_LABEL[a.agent]}</span>
              <span className="text-ink-soft">{a.detail}</span>
            </li>
          ))}
        </ul>
      </section>

      {dirty && (
        <div className="fixed inset-x-0 bottom-0 border-t border-rule bg-sheet/95 px-8 py-3 backdrop-blur">
          <div className="mx-auto flex max-w-4xl items-center justify-end gap-3">
            <span className="text-sm text-ink-soft">Unsaved changes</span>
            <Button variant="quiet" onClick={() => (setPipeline(data!.pipeline), setEditor(data!.editor))}>Discard</Button>
            <Button variant="primary" onClick={() => save.mutate()} disabled={save.isPending}>Save settings</Button>
          </div>
        </div>
      )}
    </div>
  );
}

const bytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.round(n / 1e3)} KB`);

/** Disk used by change worktrees, and removing the ones of shipped and cancelled changes. */
function WorktreeDisk() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["worktree-usage"], queryFn: api.worktreeUsage });
  const cleanup = useMutation({
    mutationFn: api.cleanupWorktrees,
    onSuccess: (r) => {
      qc.setQueryData(["worktree-usage"], r.usage);
      void qc.invalidateQueries({ queryKey: ["changes"] });
    },
  });
  if (!data) return null;
  const removable = data.worktrees.filter((w) => w.delivery === "shipped" || w.status === "cancelled");
  return (
    <section className="mb-6 rounded-xl border border-rule bg-sheet p-5">
      <div className="mb-1 flex flex-wrap items-center gap-3">
        <h2 className="flex-1 font-semibold">Worktrees on disk</h2>
        <span className="text-sm tabular-nums text-ink-soft">
          {data.worktrees.length ? `${bytes(data.totalBytes)} in ${data.worktrees.length} worktree${data.worktrees.length === 1 ? "" : "s"}` : "None on disk"}
        </span>
        <Button onClick={() => cleanup.mutate()} disabled={!removable.length || cleanup.isPending} title="Shipped and cancelled changes only; worktrees with uncommitted edits are kept">
          Clean up {removable.length || ""} finished
        </Button>
      </div>
      <p className="mb-3 text-sm text-ink-soft">
        Each change works in its own worktree. A change's worktree is removed when it ships; branches, documents and activity are kept.
      </p>
      {cleanup.data && (
        <div className="mb-3 rounded-md border border-rule bg-paper px-3 py-2 text-sm">
          Freed {bytes(cleanup.data.freedBytes)} ({cleanup.data.removed.length} removed).
          {cleanup.data.kept.map((k) => (
            <p key={k.changeId} className="mt-1 text-wait-ink">
              Kept <b className="font-medium">{k.title}</b>: uncommitted edits in <span className="font-mono text-xs">{k.files.join(", ")}</span>
            </p>
          ))}
        </div>
      )}
      {cleanup.error && <p className="mb-3 text-sm text-fail">{cleanup.error.message}</p>}
      {data.worktrees.length > 0 && (
        <ul className="divide-y divide-rule rounded-md border border-rule text-sm">
          {data.worktrees.map((w) => (
            <li key={w.changeId} className="flex items-center gap-3 px-3 py-2">
              <Link to="/changes/$id" params={{ id: w.changeId }} className="min-w-0 flex-1 truncate hover:underline">
                {w.title}
              </Link>
              <span className="text-xs text-ink-faint">{w.delivery === "shipped" ? "shipped" : w.status}</span>
              <span className="w-16 text-right tabular-nums text-ink-soft">{bytes(w.bytes)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const LIMIT_FIELDS: { key: LimitKey; label: string; hint: string; env: string }[] = [
  { key: "changes", label: "Changes at once", hint: "More wait in the queue and start as others finish", env: "SPECLOOP_MAX_CHANGES" },
  { key: "claude", label: "Claude sessions at once", hint: "Across all running changes", env: "SPECLOOP_MAX_CLAUDE" },
  { key: "codex", label: "Codex sessions at once", hint: "Across all running changes", env: "SPECLOOP_MAX_CODEX" },
];

/** How much runs in parallel. Saved and applied right away; running work is never interrupted. */
function RunLimits() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["limits"], queryFn: api.limits });
  const save = useMutation({ mutationFn: api.saveLimits, onSuccess: (l) => qc.setQueryData(["limits"], l) });
  if (!data) return null;
  return (
    <section className="mb-6 rounded-xl border border-rule bg-sheet p-5">
      <h2 className="mb-1 font-semibold">Running at once</h2>
      <p className="mb-4 text-sm text-ink-soft">
        Applies right away to what starts next. Lowering it never stops work that is already running.
      </p>
      <div className="grid gap-x-4 gap-y-3 sm:grid-cols-3">
        {LIMIT_FIELDS.map((f) => {
          const l = data[f.key];
          const env = l.source === "env";
          return (
            <label key={f.key} className="block">
              <span className="mb-1 block text-sm font-medium">{f.label}</span>
              <Input
                type="number"
                min={1}
                max={10}
                value={l.value}
                disabled={env}
                onChange={(e) => {
                  const n = Math.max(1, Math.min(10, Number(e.target.value) || 1));
                  qc.setQueryData<Limits>(["limits"], { ...data, [f.key]: { value: n, source: "setting" } });
                  save.mutate({ [f.key]: n });
                }}
              />
              <span className="mt-1 block text-xs text-ink-faint">
                {env ? (
                  <>
                    Set by <code className="font-mono">{f.env}</code>; unset it to change this here.
                  </>
                ) : (
                  f.hint
                )}
              </span>
            </label>
          );
        })}
      </div>
      {save.error && <p role="alert" className="mt-2 text-sm text-fail">{save.error.message}</p>}
    </section>
  );
}
