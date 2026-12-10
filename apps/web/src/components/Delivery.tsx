import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Archive, CheckCheck, ExternalLink, GitMerge, GitPullRequestArrow, Loader2, PackageCheck, Undo2, Upload } from "lucide-react";
import { CHANGE_TYPE_PRESETS, type Change, type Delivery } from "@specloop/shared";
import { api } from "../api";
import { ago, Button, cn } from "./ui";

type Detail = Awaited<ReturnType<typeof api.change>>;

function usePut(id: string) {
  const qc = useQueryClient();
  return {
    put: (c: Change) => qc.setQueryData(["change", id], (old: Detail | undefined) => (old ? { ...old, change: c } : old)),
    refresh: () => qc.invalidateQueries({ queryKey: ["change", id] }),
  };
}

export const DELIVERY_LABEL: Record<Delivery, string> = { none: "Not delivered", pr: "PR open", applied: "Applied", shipped: "Shipped" };

/** Small delivery badge for board cards. Nothing for a type with nothing to deliver (a spike). */
export function DeliveryPill({ change }: { change: Pick<Change, "status" | "delivery"> & { prState?: Change["prState"]; type?: Change["type"] } }) {
  if (change.status !== "done" || (change.type && !CHANGE_TYPE_PRESETS[change.type]?.delivers)) return null;
  const d = change.delivery;
  const closed = d === "none" && change.prState === "closed";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium",
        d === "shipped" ? "bg-pass-soft text-pass-ink" : d === "none" ? "bg-paper text-ink-soft" : "bg-draft-soft text-draft",
        closed && "bg-wait-soft text-wait-ink",
      )}
    >
      {d === "shipped" ? <PackageCheck size={11} /> : d === "pr" ? <GitPullRequestArrow size={11} /> : d === "applied" ? <GitMerge size={11} /> : null}
      {closed ? "PR closed" : DELIVERY_LABEL[d]}
    </span>
  );
}

/** Everything about a finished change's way into the base branch: PR, apply, shipped, the spec archive. */
export function DeliveryBanner({ change, base, unpushed, baseSpecCommits }: { change: Change; base: string; unpushed: boolean; baseSpecCommits: number }) {
  return (
    <>
      {change.delivery === "shipped" ? <ShippedBanner change={change} base={base} /> : <ReadyBanner change={change} base={base} unpushed={unpushed} baseSpecCommits={baseSpecCommits} />}
      <SpecArchive change={change} />
    </>
  );
}

function ShippedBanner({ change, base }: { change: Change; base: string }) {
  const { put, refresh } = usePut(change.id);
  const unship = useMutation({ mutationFn: () => api.unship(change.id), onSuccess: (r) => put(r.change), onSettled: refresh });
  const retry = useMutation({ mutationFn: () => api.ship(change.id), onSuccess: (r) => put(r.change), onSettled: refresh });
  const how = change.prState === "merged" ? "its pull request was merged" : change.appliedCommit ? `its edits were committed on ${base}` : "marked by hand";
  const kept = change.shipNote ? change.shipNote.split("\n").slice(1).filter(Boolean) : [];
  return (
    <div className="mb-4 rounded-lg border border-pass/40 bg-pass-soft px-4 py-3 text-sm text-pass-ink">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="flex min-w-0 flex-1 items-center gap-2 font-medium">
          <PackageCheck size={16} /> Shipped {change.shippedAt ? ago(change.shippedAt) : ""}: {how}.
        </p>
        <div className="flex flex-wrap gap-2">
          {change.prUrl && (
            <a href={change.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-md border border-pass/50 bg-sheet px-3 py-1.5 text-sm font-medium text-ink hover:border-ink-soft">
              <GitPullRequestArrow size={15} /> View PR <ExternalLink size={12} />
            </a>
          )}
          <Button variant="quiet" onClick={() => unship.mutate()} disabled={unship.isPending} title="It isn't in the base branch after all. The spec archive stays; a removed worktree is re-created from the branch when needed.">
            <Undo2 size={15} /> Not shipped
          </Button>
        </div>
      </div>
      {kept.length ? (
        <div className="mt-2 rounded border border-wait/40 bg-sheet px-3 py-2 text-wait-ink">
          <p>The worktree was kept because it has uncommitted edits:</p>
          <ul className="my-1 font-mono text-xs">
            {kept.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
          <div className="flex items-center gap-3">
            <code className="min-w-0 truncate font-mono text-xs">{change.worktreePath}</code>
            <Button className="px-2.5 py-1 text-xs" onClick={() => retry.mutate()} disabled={retry.isPending}>
              {retry.isPending && <Loader2 size={13} className="animate-spin" />} I dealt with them, remove it
            </Button>
          </div>
          {retry.error && <p className="mt-1 text-fail">{retry.error.message}</p>}
        </div>
      ) : (
        <p className="mt-1.5 opacity-80">
          The worktree was removed; branch <code className="font-mono">{change.branch}</code> is kept. Documents, diff and activity stay here, and Open in editor opens your checkout.
        </p>
      )}
      {unship.error && <p className="mt-2 text-fail">{unship.error.message}</p>}
    </div>
  );
}

function ReadyBanner({ change, base, unpushed, baseSpecCommits }: { change: Change; base: string; unpushed: boolean; baseSpecCommits: number }) {
  const { put, refresh } = usePut(change.id);
  const pr = useMutation({ mutationFn: () => api.openPr(change.id), onSuccess: (r) => put(r.change), onSettled: refresh });
  const apply = useMutation({ mutationFn: () => api.applyToBase(change.id), onSuccess: (r) => put(r.change), onSettled: refresh });
  const ship = useMutation({ mutationFn: () => api.ship(change.id), onSuccess: (r) => put(r.change), onSettled: refresh });
  const prNumber = change.prUrl.match(/\/pull\/(\d+)/)?.[1];
  const busy = pr.isPending || apply.isPending || ship.isPending;
  const error = pr.error ?? apply.error ?? ship.error;
  const markShipped = (
    <Button variant="quiet" onClick={() => ship.mutate()} disabled={busy} title={`It's in ${base} some other way: archive the spec and remove the worktree now`}>
      {ship.isPending ? <Loader2 size={15} className="animate-spin" /> : <CheckCheck size={15} />} Mark shipped
    </Button>
  );

  if (change.delivery === "applied")
    return (
      <div className="mb-4 rounded-lg border border-pass/40 bg-pass-soft px-4 py-3 text-sm text-pass-ink">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <p className="flex min-w-0 flex-1 items-center gap-2 font-medium">
            <GitMerge size={15} /> Applied to <code className="font-mono">{base}</code> as uncommitted changes
          </p>
          {markShipped}
        </div>
        <p className="mt-1.5 opacity-80">
          They're staged in your checkout of <code className="font-mono">{base}</code>; nothing was committed or pushed. Review them in your editor or with{" "}
          <code className="font-mono">git diff --cached</code>, then commit: Specloop marks the change shipped once they're in a commit. To drop them:{" "}
          <code className="font-mono">git reset --hard</code>.
        </p>
        {error && <p className="mt-2 whitespace-pre-wrap rounded border border-fail/40 bg-sheet px-3 py-2 text-fail">{error.message}</p>}
      </div>
    );

  const prOpen = change.delivery === "pr";
  const prClosed = !!change.prUrl && change.prState === "closed";
  return (
    <div className="mb-4 rounded-lg border border-pass/40 bg-pass-soft px-4 py-3 text-sm text-pass-ink">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 font-medium">
          {prOpen ? "Pull request open." : "Ready to merge."} Every acceptance test passed {change.pipeline.loop.consistencyRuns} times in a row and review approved.
        </p>
        <div className="flex flex-wrap gap-2">
          {change.prUrl && (
            <a href={change.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-md border border-pass/50 bg-sheet px-3 py-1.5 text-sm font-medium text-ink hover:border-ink-soft">
              <GitPullRequestArrow size={15} /> {prNumber ? `PR #${prNumber}` : "View PR"} <ExternalLink size={12} />
            </a>
          )}
          <Button variant={change.prUrl && !unpushed ? "outline" : "primary"} onClick={() => pr.mutate()} disabled={busy}>
            {pr.isPending ? <Loader2 size={15} className="animate-spin" /> : change.prUrl ? <Upload size={15} /> : <GitPullRequestArrow size={15} />}
            {pr.isPending ? "Pushing…" : change.prUrl ? "Push updates" : "Push & open PR"}
          </Button>
          <Button onClick={() => apply.mutate()} disabled={busy} title={`Put this change's edits into your ${base} checkout, uncommitted, to review and commit yourself`}>
            {apply.isPending ? <Loader2 size={15} className="animate-spin" /> : <GitMerge size={15} />} Apply to {base} (uncommitted)
          </Button>
          {markShipped}
        </div>
      </div>
      {baseSpecCommits > 0 && !change.prUrl && (
        <p className="mt-2 rounded border border-wait/40 bg-sheet px-3 py-2 text-wait-ink">
          Your local <code className="font-mono">{base}</code> has {baseSpecCommits} spec commit{baseSpecCommits === 1 ? "" : "s"} its remote doesn't. A pull request opened now may
          include them; run <code className="font-mono">git push</code> on <code className="font-mono">{base}</code> first to keep them out.
        </p>
      )}
      {prClosed && <p className="mt-2 rounded border border-wait/40 bg-sheet px-3 py-2 text-wait-ink">The pull request was closed without merging. Push again to reopen work on it, or apply the change instead.</p>}
      {error && <p className="mt-2 whitespace-pre-wrap rounded border border-fail/40 bg-sheet px-3 py-2 text-fail">{error.message}</p>}
      {!change.prUrl ? (
        <p className="mt-1.5 opacity-80">
          <b className="font-medium">Push & open PR</b> pushes <code className="font-mono">{change.branch}</code> and opens a PR with <code className="font-mono">gh</code>.{" "}
          <b className="font-medium">Apply to {base}</b> puts the edits in your <code className="font-mono">{base}</code> checkout without committing. Either way, Specloop
          marks the change shipped when the work is in <code className="font-mono">{base}</code>, then archives its spec and removes its worktree.
        </p>
      ) : (
        prOpen && (
          <p className="mt-1.5 opacity-80">
            {unpushed && <b className="font-medium">The branch has commits the pull request doesn't (a rerun or a sync): Push updates sends them. </b>}
            Specloop marks the change shipped when the pull request is merged.
          </p>
        )
      )}
    </div>
  );
}

/** Where the change's OpenSpec documents are, and archiving them when that hasn't happened yet. */
function SpecArchive({ change }: { change: Change }) {
  const { put, refresh } = usePut(change.id);
  const archive = useMutation({ mutationFn: () => api.archiveSpec(change.id), onSuccess: (r) => put(r.change), onSettled: refresh });
  if (change.specArchive)
    return (
      <p className="-mt-2 mb-4 flex items-center gap-2 px-1 text-sm text-ink-soft">
        <Archive size={14} /> Spec archived{change.specsLocal ? " in your checkout" : ""}: <code className="font-mono text-ink">openspec/changes/archive/{change.specArchive}</code>
      </p>
    );
  return (
    <div className="-mt-2 mb-4 rounded-lg border border-rule bg-sheet px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 text-ink-soft">
          {change.specsLocal ? (
            <>
              The OpenSpec change is in your checkout at <code className="font-mono text-ink">openspec/changes/{change.slug}</code>, outside git (this repository ignores{" "}
              <code className="font-mono text-ink">openspec/</code>). It's archived when the change ships, or now:
            </>
          ) : (
            <>The OpenSpec change isn't archived yet. Archiving applies its spec deltas to <code className="font-mono text-ink">openspec/specs</code>.</>
          )}
        </p>
        <Button onClick={() => archive.mutate()} disabled={archive.isPending}>
          {archive.isPending ? <Loader2 size={15} className="animate-spin" /> : <Archive size={15} />} Archive spec
        </Button>
      </div>
      {archive.error && <p className="mt-2 whitespace-pre-wrap rounded border border-fail/40 bg-paper px-3 py-2 text-fail">{archive.error.message}</p>}
    </div>
  );
}
