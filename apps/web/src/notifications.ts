import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { gateOf, type Change, type ChangeStatus } from "@specloop/shared";
import { api } from "./api";

/** Statuses that need the human, or that end a change. */
const WAITING: ChangeStatus[] = ["awaiting_approval", "needs_attention", "paused", "failed"];
const NOTIFY: ChangeStatus[] = ["awaiting_approval", "needs_attention", "done", "failed"];

function message(c: Change): string {
  const gate = gateOf(c);
  if (gate === "exploration") return "Exploration ready: steer it before the proposal";
  if (gate === "proposal") return "Proposal ready for your review";
  if (gate === "tasks") return "Spec ready for approval";
  if (c.status === "done") return "Done: all tests pass and review approved";
  if (c.status === "failed") return `Failed: ${c.error}`;
  return c.error || "Needs your attention";
}

const supported = typeof window !== "undefined" && "Notification" in window;

/**
 * Watches every change and, when one stops for the human or finishes, shows a desktop notification (if allowed) and
 * keeps the "waiting on you" count in the tab title.
 */
export function useChangeNotifications() {
  const nav = useNavigate();
  const { data: changes } = useQuery({ queryKey: ["changes"], queryFn: api.changes, refetchInterval: 5000 });
  const seen = useRef<Map<string, ChangeStatus> | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(supported ? Notification.permission : "unsupported");

  useEffect(() => {
    if (!changes) return;
    const prev = seen.current;
    seen.current = new Map(changes.map((c) => [c.id, c.status]));
    const waiting = changes.filter((c) => WAITING.includes(c.status)).length;
    document.title = waiting ? `(${waiting}) Specloop` : "Specloop";
    if (!prev || !supported || Notification.permission !== "granted") return; // first load: no backlog of alerts
    for (const c of changes) {
      const before = prev.get(c.id);
      if (before === undefined || before === c.status || !NOTIFY.includes(c.status)) continue;
      const n = new Notification(c.title, { body: message(c), tag: `specloop-${c.id}` });
      n.onclick = () => {
        window.focus();
        void nav({ to: "/changes/$id", params: { id: c.id } });
        n.close();
      };
    }
  }, [changes, nav]);

  const request = async () => {
    if (!supported) return;
    setPermission(await Notification.requestPermission());
  };
  return { permission, request };
}
