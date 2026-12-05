import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DEFAULT_PIPELINE, type PipelineConfig } from "@specloop/shared";
import { api } from "../api";
import { PipelineEditor } from "../components/PipelineEditor";
import { ToolsPanel } from "../components/Setup";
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
    mutationFn: () => api.saveSettings({ pipeline: pipeline!, editor }),
    onSuccess: (s) => qc.setQueryData(["settings"], s),
  });
  const dirty = !!data && (JSON.stringify(data.pipeline) !== JSON.stringify(pipeline) || data.editor !== editor);

  if (!pipeline) return null;
  return (
    <div className="mx-auto max-w-4xl px-8 py-7 pb-24">
      <h1 className="text-2xl font-bold tracking-tight">Settings</h1>
      <p className="mb-6 text-sm text-ink-soft">Defaults for new changes. Projects and single changes can override them.</p>

      <section className="mb-6 rounded-xl border border-rule bg-sheet p-5">
        <h2 className="mb-1 font-semibold">Agents for each step</h2>
        <p className="mb-4 text-sm text-ink-soft">Mixing vendors helps: the reviewer catches more when it isn't the model that wrote the code.</p>
        <PipelineEditor value={pipeline} onChange={setPipeline} agents={agents} />
        <button className="mt-4 text-sm text-draft hover:underline" onClick={() => setPipeline(structuredClone(DEFAULT_PIPELINE))}>
          Reset to recommended
        </button>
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
      </section>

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
