import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CheckCheck, ExternalLink } from "lucide-react";
import type { InboxItem } from "@specloop/shared";
import { api } from "../api";
import { ago, Button, Empty, Select } from "../components/ui";

export interface InboxSearch {
  project?: string;
}

export function inboxSearch(s: Record<string, unknown>): InboxSearch {
  return { project: typeof s.project === "string" && s.project ? s.project : undefined };
}

/** What the list can do for an item without opening its change. */
function quickAction(item: InboxItem): { label: string; run: () => Promise<unknown> } | null {
  if (item.kind === "checkpoint" && item.checkpoint.kind === "proposal") return { label: "Accept", run: () => api.action(item.changeId, "approve") };
  if (item.kind === "checkpoint" && item.checkpoint.kind === "tasks") return { label: "Approve", run: () => api.action(item.changeId, "approve") };
  if (item.kind === "decision") return { label: "Mark reviewed", run: () => api.markReviewed(item.decision.id) };
  return null;
}

const KIND_LABEL: Record<string, string> = { checkpoint: "Checkpoint", decision: "Decision", pr_comment: "PR comments" };

function Row({ item }: { item: InboxItem }) {
  const qc = useQueryClient();
  const action = quickAction(item);
  const act = useMutation({
    mutationFn: () => action!.run(),
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ["inbox"] }),
        qc.invalidateQueries({ queryKey: ["changes"] }),
        qc.invalidateQueries({ queryKey: ["change", item.changeId] }),
      ]),
  });
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-2 rounded-md border border-rule bg-card px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">{KIND_LABEL[item.kind] ?? item.kind}</p>
        <p className="font-medium text-ink">{item.title}</p>
        {item.detail && <p className="mt-0.5 line-clamp-2 text-sm text-ink-soft">{item.detail}</p>}
        <p className="mt-1 text-xs text-ink-faint">
          {item.changeTitle} · {item.projectName} · waiting since {ago(item.since)}
        </p>
        {act.error && <p className="mt-1 text-sm text-fail">{act.error.message}</p>}
      </div>
      <div className="flex shrink-0 gap-2">
        {action && (
          <Button variant="primary" onClick={() => act.mutate()} disabled={act.isPending}>
            {item.kind === "decision" ? <CheckCheck size={15} /> : <Check size={15} />} {action.label}
          </Button>
        )}
        <Link
          to="/changes/$id"
          params={{ id: item.changeId }}
          search={item.kind === "decision" ? { tab: "Decisions" } : item.kind === "pr_comment" ? { tab: "Code changes" } : {}}
          className="inline-flex items-center gap-1.5 rounded-md border border-rule-strong px-3 py-1.5 text-sm text-ink hover:bg-rule/40"
        >
          <ExternalLink size={14} /> Open
        </Link>
      </div>
    </li>
  );
}

/** Everything waiting on the user across projects, oldest first. */
export function Inbox() {
  const search = useSearch({ from: "/inbox" });
  const nav = useNavigate({ from: "/inbox" });
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const { data } = useQuery({ queryKey: ["inbox", search.project ?? ""], queryFn: () => api.inbox(search.project), refetchInterval: 5000 });
  const items = data?.items ?? [];

  return (
    <div className="mx-auto max-w-4xl px-8 py-7">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight">Inbox</h1>
            {projects.length > 1 && (
              <Select
                value={search.project ?? ""}
                onChange={(e) => void nav({ search: { project: e.target.value || undefined }, replace: true })}
                aria-label="Project"
                className="w-auto min-w-48 py-1 font-medium"
              >
                <option value="">All projects</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </Select>
            )}
          </div>
          <p className="text-sm text-ink-soft">Checkpoints, low-confidence decisions and new pull request comments waiting on you, oldest first.</p>
        </div>
      </header>

      {!data ? null : items.length ? (
        <ul className="space-y-2">
          {items.map((item) => (
            <Row key={item.id} item={item} />
          ))}
        </ul>
      ) : (
        <Empty title="Nothing is waiting on you">
          {search.project && data.count ? `${data.count} item${data.count === 1 ? "" : "s"} in other projects.` : "Checkpoints, decisions and pull request comments that need a look show up here."}
        </Empty>
      )}
    </div>
  );
}
