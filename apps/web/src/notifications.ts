import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { CHECKPOINT_LABEL, type Change, type ChangeStatus, type InboxItem } from "@specloop/shared";
import { api } from "./api";

/** Statuses that end a change. Waiting states notify through the inbox instead. */
const NOTIFY: ChangeStatus[] = ["done", "failed"];

function message(c: Change): string {
  if (c.status === "done") return "Done: all tests pass and review approved";
  return `Failed: ${c.error}`;
}

const supported = typeof window !== "undefined" && "Notification" in window;

/** Everything waiting on the user, across all projects (shared by the sidebar, the tab title and the notifier). */
export function useInbox() {
  return useQuery({ queryKey: ["inbox"], queryFn: () => api.inbox(), refetchInterval: 5000 });
}

/** One notice per new checkpoint; new decisions of one change are grouped into one notice. */
function notices(items: InboxItem[]): { changeId: string; title: string; body: string }[] {
  const out: { changeId: string; title: string; body: string }[] = [];
  const decisions = new Map<string, InboxItem[]>();
  for (const item of items) {
    if (item.kind === "checkpoint") {
      const label = CHECKPOINT_LABEL[item.checkpoint.kind];
      out.push({ changeId: item.changeId, title: item.changeTitle, body: item.checkpoint.kind === "needs_you" && item.detail ? `${label}: ${item.detail}` : label });
    } else if (item.kind === "decision") decisions.set(item.changeId, [...(decisions.get(item.changeId) ?? []), item]);
    else out.push({ changeId: item.changeId, title: item.changeTitle, body: item.title });
  }
  for (const [changeId, ds] of decisions)
    out.push({ changeId, title: ds[0].changeTitle, body: ds.length === 1 ? `A decision needs a look: ${ds[0].title}` : `${ds.length} decisions need a look` });
  return out;
}

/**
 * Keeps the inbox count in the tab title and shows a desktop notification (if allowed) when an item is added to the
 * inbox, or when a change finishes or fails.
 */
export function useChangeNotifications() {
  const nav = useNavigate();
  const { data: changes } = useQuery({ queryKey: ["changes"], queryFn: api.changes, refetchInterval: 5000 });
  const { data: inbox } = useInbox();
  const seen = useRef<Map<string, ChangeStatus> | null>(null);
  const seenItems = useRef<Set<string> | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(supported ? Notification.permission : "unsupported");

  const show = (title: string, body: string, changeId: string) => {
    const n = new Notification(title, { body, tag: `specloop-${changeId}` });
    n.onclick = () => {
      window.focus();
      void nav({ to: "/changes/$id", params: { id: changeId } });
      n.close();
    };
  };

  useEffect(() => {
    if (!inbox) return;
    document.title = inbox.count ? `(${inbox.count}) Specloop` : "Specloop";
    const prev = seenItems.current;
    seenItems.current = new Set(inbox.items.map((i) => i.id));
    if (!prev || !supported || Notification.permission !== "granted") return; // first load: no backlog of alerts
    for (const n of notices(inbox.items.filter((i) => !prev.has(i.id)))) show(n.title, n.body, n.changeId);
  }, [inbox, nav]);

  useEffect(() => {
    if (!changes) return;
    const prev = seen.current;
    seen.current = new Map(changes.map((c) => [c.id, c.status]));
    if (!prev || !supported || Notification.permission !== "granted") return; // first load: no backlog of alerts
    for (const c of changes) {
      const before = prev.get(c.id);
      if (before === undefined || before === c.status || !NOTIFY.includes(c.status)) continue;
      show(c.title, message(c), c.id);
    }
  }, [changes, nav]);

  const request = async () => {
    if (!supported) return;
    setPermission(await Notification.requestPermission());
  };
  return { permission, request };
}
