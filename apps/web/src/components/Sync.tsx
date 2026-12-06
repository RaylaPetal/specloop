import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bot, GitMerge, Hand, Loader2, RefreshCw } from "lucide-react";
import type { ChangeDetail } from "@specloop/shared";
import { api } from "../api";
import { OpenButton } from "./OpenButton";
import { Button } from "./ui";

function useSync(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (mode: "merge" | "manual" | "agent") => api.sync(id, mode),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["change", id] });
      void qc.invalidateQueries({ queryKey: ["changes"] });
    },
  });
}

/** "N commits behind main", with Sync with base, for a change that isn't running or shipped. */
export function SyncBanner({ detail }: { detail: ChangeDetail }) {
  const { change, project, behind, lockedFiles } = detail;
  const sync = useSync(change.id);
  if (!behind?.count || ["running", "queued"].includes(change.status) || change.syncConflicts.length) return null;
  const base = project.baseBranch;
  const lockedConflicts = behind.conflicts.filter((f) => lockedFiles.includes(f));
  const n = `${behind.count} commit${behind.count === 1 ? "" : "s"}`;
  return (
    <div className="mb-4 rounded-lg border border-wait/40 bg-wait-soft px-4 py-3 text-sm text-wait-ink">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="flex min-w-0 flex-1 items-center gap-2 font-medium">
          <GitMerge size={15} />
          <span>
            {n} behind <code className="font-mono">{base}</code>
            {behind.conflicts.length ? `, conflicting in ${behind.conflicts.length} file${behind.conflicts.length === 1 ? "" : "s"}` : ", merges cleanly"}
          </span>
        </p>
        <div className="flex flex-wrap gap-2">
          {behind.conflicts.length === 0 ? (
            <Button onClick={() => sync.mutate("merge")} disabled={sync.isPending} title={`Merge ${base} into this branch, then run the acceptance tests again`}>
              {sync.isPending ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />} Sync with {base}
            </Button>
          ) : (
            <>
              <Button onClick={() => sync.mutate("manual")} disabled={sync.isPending} title="Start the merge in the worktree; you resolve and commit it, then continue">
                <Hand size={15} /> Resolve myself
              </Button>
              <Button
                onClick={() => sync.mutate("agent")}
                disabled={sync.isPending || lockedConflicts.length > 0}
                title={lockedConflicts.length ? "The conflicts touch locked acceptance tests, which the agent may not edit" : "The implement agent resolves the conflicts, then the tests run again"}
              >
                <Bot size={15} /> Let the agent resolve
              </Button>
            </>
          )}
        </div>
      </div>
      {behind.conflicts.length > 0 && (
        <ul className="mt-2 font-mono text-xs">
          {behind.conflicts.map((f) => (
            <li key={f}>
              {f}
              {lockedFiles.includes(f) && <span className="ml-2 font-sans text-[11px]">(locked test)</span>}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-1.5 opacity-80">
        Syncing merges <code className="font-mono">{base}</code> into <code className="font-mono">{change.branch}</code> and runs the acceptance tests again; the
        spec steps and the review don't run again.
      </p>
      {sync.error && <p className="mt-2 whitespace-pre-wrap rounded border border-fail/40 bg-sheet px-3 py-2 text-fail">{sync.error.message}</p>}
    </div>
  );
}

/** The sync checkpoint: the merge waits in the worktree for the maintainer to resolve and commit it. */
export function SyncCheckpoint({ detail, card }: { detail: ChangeDetail; card: (o: { icon: React.ReactNode; kicker: string; title: string; children: React.ReactNode }) => React.ReactNode }) {
  const { change, project } = detail;
  const qc = useQueryClient();
  const go = useMutation({
    mutationFn: () => api.action(change.id, "approve"),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["change", change.id] });
      void qc.invalidateQueries({ queryKey: ["changes"] });
    },
  });
  return card({
    icon: <GitMerge size={16} />,
    kicker: `Sync with ${project.baseBranch}`,
    title: "Resolve the merge conflicts",
    children: (
      <>
        <p className="text-sm text-ink-soft">
          The merge of <code className="font-mono">{project.baseBranch}</code> is waiting in the change's worktree with conflict markers in these files. Resolve them, then{" "}
          <code className="font-mono">git add</code> and <code className="font-mono">git commit</code> in the worktree, and continue: the acceptance tests run again.
        </p>
        <ul className="my-3 divide-y divide-rule rounded-md border border-rule">
          {change.syncConflicts.map((f) => (
            <li key={f} className="flex items-center gap-3 px-3 py-1.5">
              <code className="min-w-0 flex-1 truncate font-mono text-[13px]">{f}</code>
              <OpenButton target={{ changeId: change.id, file: f }} label="Open" variant="quiet" />
            </li>
          ))}
        </ul>
        <p className="mb-3 font-mono text-xs text-ink-faint">{change.worktreePath}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" onClick={() => go.mutate()} disabled={go.isPending}>
            {go.isPending && <Loader2 size={15} className="animate-spin" />} Resolved, continue
          </Button>
          <OpenButton target={{ changeId: change.id }} label="Open worktree" />
        </div>
        {go.error && <p className="mt-2 whitespace-pre-wrap rounded border border-fail/40 bg-fail-soft px-3 py-2 text-sm text-fail">{go.error.message}</p>}
      </>
    ),
  });
}
