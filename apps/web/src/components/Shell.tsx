import { Link, Outlet } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Bell, BellOff, BookOpen, Bot, ChartColumn, FolderGit2, Inbox, LayoutGrid, SlidersHorizontal } from "lucide-react";
import { api } from "../api";
import { useChangeNotifications, useInbox } from "../notifications";
import { AGENT_LABEL } from "./status";
import { ThemeSelect } from "./ThemeSelect";
import { GlobalKeys } from "./Keys";
import { cn } from "./ui";

function Mark() {
  return (
    <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden>
      <circle cx="16" cy="16" r="11" fill="none" stroke="var(--color-draft)" strokeWidth="3.5" />
      <circle cx="27" cy="16" r="4" fill="var(--color-pass)" />
    </svg>
  );
}

const NAV = [
  { to: "/inbox", label: "Inbox", Icon: Inbox },
  { to: "/", label: "Changes", Icon: LayoutGrid },
  { to: "/insights", label: "Insights", Icon: ChartColumn },
  { to: "/specs", label: "Specs", Icon: BookOpen },
  { to: "/agents", label: "Agents", Icon: Bot },
  { to: "/projects", label: "Projects", Icon: FolderGit2 },
  { to: "/settings", label: "Settings", Icon: SlidersHorizontal },
] as const;

export function Shell() {
  const { data: agents } = useQuery({ queryKey: ["agents"], queryFn: api.agents, staleTime: 60_000 });
  const notify = useChangeNotifications();
  const inboxCount = useInbox().data?.count ?? 0;
  return (
    <div className="flex h-full flex-col md:flex-row">
      <aside className="flex shrink-0 items-center gap-4 border-b border-rule bg-sheet px-3 py-2 md:w-52 md:flex-col md:items-stretch md:gap-0 md:border-b-0 md:border-r md:py-4">
        <Link to="/" className="flex items-center gap-2 px-2 md:mb-6">
          <Mark />
          <span className="text-[17px] font-bold tracking-tight">Specloop</span>
        </Link>
        <nav className="flex gap-0.5 md:block md:space-y-0.5">
          {NAV.map(({ to, label, Icon }) => (
            <Link
              key={to}
              to={to}
              activeOptions={{ exact: to === "/" }}
              className="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-ink-soft hover:bg-rule/50 hover:text-ink [&.active]:bg-draft-soft [&.active]:font-medium [&.active]:text-draft"
            >
              <Icon size={16} /> <span className="hidden sm:inline">{label}</span>
              {to === "/inbox" && inboxCount > 0 && (
                <span className="ml-auto rounded-full bg-wait-soft px-1.5 py-px text-[11px] font-medium tabular-nums text-wait-ink" title={`${inboxCount} waiting on you`}>
                  {inboxCount}
                </span>
              )}
            </Link>
          ))}
        </nav>
        <div className="mt-auto hidden space-y-1.5 px-2 text-xs md:block">
          {agents
            ?.filter((a) => a.agent !== "fake")
            .map((a) => (
              <div key={a.agent} className="flex items-center gap-2" title={a.detail}>
                <span className={cn("h-2 w-2 rounded-full", a.available ? "bg-pass" : "bg-rule-strong")} />
                <span className={a.available ? "text-ink-soft" : "text-ink-faint"}>
                  {AGENT_LABEL[a.agent]} {a.available ? "ready" : "not set up"}
                </span>
              </div>
            ))}
          {notify.permission === "default" && (
            <button onClick={() => void notify.request()} className="mt-1 flex items-center gap-2 text-draft hover:underline" title="Get a desktop notification when a change needs you or finishes">
              <Bell size={13} /> Turn on notifications
            </button>
          )}
          {notify.permission === "granted" && (
            <p className="mt-1 flex items-center gap-2 text-ink-faint" title="You get a desktop notification when a change needs you or finishes">
              <Bell size={13} /> Notifications on
            </p>
          )}
          {notify.permission === "denied" && (
            <p className="mt-1 flex items-center gap-2 text-ink-faint" title="Allow notifications for this site in your browser settings to turn them on">
              <BellOff size={13} /> Notifications blocked
            </p>
          )}
          <ThemeSelect compact className="-ml-0.5 pt-1" />
          <p className="pt-1 text-ink-faint">Runs on this machine only.</p>
        </div>
      </aside>
      <main className="drafting min-w-0 flex-1 overflow-y-auto">
        <Outlet />
        <GlobalKeys />
      </main>
    </div>
  );
}
