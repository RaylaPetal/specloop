// Keyboard shortcuts and the command palette (Ctrl/Cmd+K). No libraries: a keydown listener that stays quiet while the
// maintainer types in a field, and a small registry the current page fills with its actions.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, Bot, ChartColumn, CornerDownLeft, FolderGit2, Github, Inbox, LayoutGrid, Search, SlidersHorizontal, Zap } from "lucide-react";
import { api } from "../api";
import { ALL_SPECS_KEY } from "../pages/Specs";
import { STATUS_META } from "./status";
import { cn, Dialog } from "./ui";

/** True when a key press belongs to a text field, not to the app. */
export function typing(e: KeyboardEvent) {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  return t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName);
}

/** Single-key shortcuts (no Ctrl, Alt or Cmd), ignored while typing in a field or while a dialog is open. */
export function useHotkeys(keys: Record<string, () => void>, enabled = true) {
  const ref = useRef(keys);
  ref.current = keys;
  useEffect(() => {
    if (!enabled) return;
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || typing(e)) return;
      if (document.querySelector("dialog[open]")) return;
      const fn = ref.current[e.key] ?? ref.current[e.key.toLowerCase()];
      if (!fn) return;
      e.preventDefault();
      fn();
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [enabled]);
}

/** Every shortcut, for the help overlay and the README. */
export const SHORTCUTS: { keys: string[]; what: string }[] = [
  { keys: ["Ctrl", "K"], what: "Command palette (Cmd+K on macOS)" },
  { keys: ["N"], what: "New change" },
  { keys: ["J"], what: "Next file in the diff" },
  { keys: ["K"], what: "Previous file in the diff" },
  { keys: ["R"], what: "Mark the file reviewed (or not)" },
  { keys: ["?"], what: "Show these shortcuts" },
];

// ---- "New change" from anywhere: the board opens its form when asked (with the GitHub issue picker open if asked).
export interface NewChangeRequest {
  issue?: boolean;
}
let pendingNew: NewChangeRequest | null = null;
const newListeners = new Set<() => void>();
export function requestNewChange(o: NewChangeRequest = {}) {
  pendingNew = o;
  for (const l of newListeners) l();
}
/** The board calls `open` when N was pressed or the palette asked for a new change, even from another page. */
export function useNewChangeRequests(open: (o: NewChangeRequest) => void) {
  const ref = useRef(open);
  ref.current = open;
  useEffect(() => {
    const take = () => {
      if (!pendingNew) return;
      const o = pendingNew;
      pendingNew = null;
      ref.current(o);
    };
    take();
    newListeners.add(take);
    return () => void newListeners.delete(take);
  }, []);
}

// ---- actions the current page offers to the palette
export interface PaletteAction {
  id: string;
  label: string;
  run: () => void;
}
let actions: PaletteAction[] = [];
const actionListeners = new Set<() => void>();
/** The change page registers what can be done to its change right now (approve, pause, follow up…). */
export function usePaletteActions(list: PaletteAction[]) {
  const key = list.map((a) => a.id).join("|");
  const ref = useRef(list);
  ref.current = list;
  useEffect(() => {
    actions = ref.current.map((a) => ({ ...a, run: () => ref.current.find((x) => x.id === a.id)?.run() }));
    for (const l of actionListeners) l();
    return () => {
      actions = [];
      for (const l of actionListeners) l();
    };
  }, [key]);
}
const usePageActions = () =>
  useSyncExternalStore(
    (cb) => {
      actionListeners.add(cb);
      return () => actionListeners.delete(cb);
    },
    () => actions,
  );

interface Item {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: ReactNode;
  run: () => void;
}

/** Ctrl/Cmd+K anywhere, the shortcuts above, and the ? overlay. Mounted once, in the shell. */
export function GlobalKeys() {
  const nav = useNavigate();
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((v) => !v);
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);
  useHotkeys({
    n: () => {
      requestNewChange();
      if (location.pathname !== "/") void nav({ to: "/" });
    },
    "?": () => setHelp(true),
  });
  return (
    <>
      {palette && <Palette onClose={() => setPalette(false)} onHelp={() => (setPalette(false), setHelp(true))} />}
      <Dialog open={help} onClose={() => setHelp(false)} title="Keyboard shortcuts">
        <ul className="space-y-2 text-sm">
          {SHORTCUTS.map((s) => (
            <li key={s.what} className="flex items-center gap-3">
              <span className="flex w-24 shrink-0 gap-1">
                {s.keys.map((k) => (
                  <kbd key={k} className="rounded border border-rule-strong bg-card px-1.5 py-0.5 font-mono text-xs">{k}</kbd>
                ))}
              </span>
              <span className="text-ink-soft">{s.what}</span>
            </li>
          ))}
        </ul>
        <p className="mt-4 text-xs text-ink-faint">Shortcuts don't fire while you type in a field.</p>
      </Dialog>
    </>
  );
}

function Palette({ onClose, onHelp }: { onClose: () => void; onHelp: () => void }) {
  const nav = useNavigate();
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const { data: changes = [] } = useQuery({ queryKey: ["changes"], queryFn: api.changes });
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const { data: specs = [] } = useQuery({ queryKey: ALL_SPECS_KEY, queryFn: api.allSpecs });
  const pageActions = usePageActions();
  useEffect(() => ref.current?.showModal(), []);

  const items = useMemo<Item[]>(() => {
    const go = (to: "/inbox" | "/" | "/insights" | "/specs" | "/agents" | "/projects" | "/settings") => () => void nav({ to });
    const t = q.trim().toLowerCase();
    const all: Item[] = [
      ...pageActions.map((a) => ({ id: `a:${a.id}`, group: "This change", label: a.label, icon: <Zap size={14} />, run: a.run })),
      { id: "new", group: "Actions", label: "New change", hint: "N", icon: <Zap size={14} />, run: () => (requestNewChange(), void nav({ to: "/" })) },
      { id: "new-issue", group: "Actions", label: "New change from GitHub issue", icon: <Github size={14} />, run: () => (requestNewChange({ issue: true }), void nav({ to: "/" })) },
      { id: "keys", group: "Actions", label: "Keyboard shortcuts", hint: "?", icon: <Zap size={14} />, run: onHelp },
      { id: "p:/inbox", group: "Pages", label: "Inbox", icon: <Inbox size={14} />, run: go("/inbox") },
      { id: "p:/", group: "Pages", label: "Changes", icon: <LayoutGrid size={14} />, run: go("/") },
      { id: "p:/insights", group: "Pages", label: "Insights", icon: <ChartColumn size={14} />, run: go("/insights") },
      { id: "p:/specs", group: "Pages", label: "Specs", icon: <BookOpen size={14} />, run: go("/specs") },
      { id: "p:/agents", group: "Pages", label: "Agents", icon: <Bot size={14} />, run: go("/agents") },
      { id: "p:/projects", group: "Pages", label: "Projects", icon: <FolderGit2 size={14} />, run: go("/projects") },
      { id: "p:/settings", group: "Pages", label: "Settings", icon: <SlidersHorizontal size={14} />, run: go("/settings") },
      // The 8 most recent until a search narrows them down.
      ...(t ? changes : changes.slice(0, 8)).map((c) => ({
        id: `c:${c.id}`,
        group: "Changes",
        label: c.title,
        hint: STATUS_META[c.status].label,
        icon: <span className={cn("h-2 w-2 rounded-full", STATUS_META[c.status].bar)} />,
        run: () => void nav({ to: "/changes/$id", params: { id: c.id } }),
      })),
      ...projects.map((p) => ({
        id: `pr:${p.id}`,
        group: "Projects",
        label: p.name,
        hint: "Show its changes",
        icon: <FolderGit2 size={14} />,
        run: () => void nav({ to: "/", search: { project: p.id } }),
      })),
      // Capabilities only once a search narrows them down.
      ...(t
        ? specs.flatMap((s) =>
            s.capabilities.map((c) => ({
              id: `s:${s.project.id}:${c.path}`,
              group: "Specs",
              label: `${s.project.name} · ${c.path}`,
              hint: "Open spec",
              icon: <BookOpen size={14} />,
              run: () => void nav({ to: "/specs", search: { project: s.project.id, cap: c.path } }),
            })),
          )
        : []),
    ];
    if (!t) return all;
    const words = t.split(/\s+/);
    return all.filter((i) => words.every((w) => `${i.label} ${i.group}`.toLowerCase().includes(w)));
  }, [q, changes, projects, specs, pageActions, nav, onHelp]);

  useEffect(() => setAt(0), [q]);
  const run = (i: Item | undefined) => {
    if (!i) return;
    onClose();
    i.run();
  };

  let lastGroup = "";
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
      aria-label="Command palette"
      className="mx-auto mt-[12vh] w-[min(600px,94vw)] rounded-xl border border-rule bg-sheet p-0 text-ink shadow-[0_20px_60px_-20px_rgb(0_0_0/0.45)] backdrop:bg-black/40"
    >
      <div className="flex items-center gap-2 border-b border-rule px-4">
        <Search size={16} className="shrink-0 text-ink-faint" aria-hidden />
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), setAt((n) => Math.min(n + 1, items.length - 1)));
            else if (e.key === "ArrowUp") (e.preventDefault(), setAt((n) => Math.max(n - 1, 0)));
            else if (e.key === "Enter") (e.preventDefault(), run(items[at]));
          }}
          placeholder="Go to a change, a page, or run an action"
          aria-label="Search commands"
          className="w-full bg-transparent py-3.5 text-[15px] outline-none placeholder:text-ink-faint focus-visible:outline-none"
        />
      </div>
      <ul className="max-h-[50vh] overflow-y-auto p-2" role="listbox">
        {items.map((i, n) => {
          const header = i.group !== lastGroup ? i.group : null;
          lastGroup = i.group;
          return (
            <li key={i.id}>
              {header && <p className="px-2 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-ink-faint">{header}</p>}
              <button
                role="option"
                aria-selected={n === at}
                onMouseMove={() => setAt(n)}
                onClick={() => run(i)}
                className={cn("flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm", n === at ? "bg-draft-soft text-ink" : "text-ink-soft")}
              >
                <span className="flex w-4 shrink-0 justify-center text-ink-faint">{i.icon}</span>
                <span className="min-w-0 flex-1 truncate">{i.label}</span>
                {i.hint && <span className="shrink-0 text-xs text-ink-faint">{i.hint}</span>}
                {n === at && <CornerDownLeft size={13} className="shrink-0 text-ink-faint" aria-hidden />}
              </button>
            </li>
          );
        })}
        {!items.length && <li className="px-2 py-6 text-center text-sm text-ink-faint">Nothing matches</li>}
      </ul>
    </dialog>
  );
}
