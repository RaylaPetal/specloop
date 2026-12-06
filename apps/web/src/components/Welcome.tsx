import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AgentAvailability } from "@specloop/shared";
import { Check, CheckCircle2, Circle, Copy, Sparkles } from "lucide-react";
import { api } from "../api";
import { DemoButton, MachinePanel } from "./Setup";
import { cn } from "./ui";

const KEY = "specloop.welcome.dismissed";

function CopyLine({ cmd }: { cmd: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2 rounded-md bg-console px-3 py-1.5 font-mono text-[12.5px] text-console-ink">
      <span className="select-all text-console-faint">$</span>
      <code className="min-w-0 flex-1 truncate select-all">{cmd}</code>
      <button
        onClick={() => {
          void navigator.clipboard?.writeText(cmd);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
        className="shrink-0 text-console-faint hover:text-console-ink"
        aria-label={`Copy ${cmd}`}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </div>
  );
}

const AGENTS = [
  {
    id: "claude",
    name: "Claude",
    by: "Anthropic",
    login: "npx @anthropic-ai/claude-code",
    loginHint: "Opens Claude Code: run /login inside it with your Claude subscription, then quit.",
    key: "ANTHROPIC_API_KEY",
  },
  {
    id: "codex",
    name: "Codex",
    by: "OpenAI",
    login: "npx @openai/codex login",
    loginHint: "Signs in with your ChatGPT plan in the browser.",
    key: "OPENAI_API_KEY",
  },
] as const;

function AgentCard({ a, status }: { a: (typeof AGENTS)[number]; status?: AgentAvailability }) {
  const ok = !!status?.available;
  return (
    <div className={cn("rounded-lg border bg-card px-4 py-3.5", ok ? "border-pass/50" : "border-rule")}>
      <div className="mb-2.5 flex items-center gap-2">
        {ok ? <CheckCircle2 size={17} className="text-pass" /> : <Circle size={17} className="text-rule-strong" />}
        <h3 className="font-semibold">{a.name}</h3>
        <span className="text-xs text-ink-faint">by {a.by}</span>
        <span className={cn("ml-auto text-xs", ok ? "text-pass" : "text-ink-faint")}>{ok ? status?.detail : "not connected"}</span>
      </div>
      {!ok && (
        <div className="space-y-2 text-sm">
          <p className="text-ink-soft">Log in once:</p>
          <CopyLine cmd={a.login} />
          <p className="text-xs text-ink-faint">{a.loginHint}</p>
          <p className="pt-1 text-xs text-ink-faint">
            Or set <code className="font-mono">{a.key}</code> in the environment before starting Specloop.
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * First-run guide, shown while no real agent is connected. Specloop bundles both agents' runtimes, so there is
 * nothing to install: one login (or an API key) is enough. Detection refreshes on its own.
 */
export function Welcome() {
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(KEY) === "1");
  const { data: agents } = useQuery({ queryKey: ["agents"], queryFn: api.agents, refetchInterval: (q) => (q.state.data?.some((a) => a.agent !== "fake" && a.available) ? false : 4000) });
  if (!agents) return null;
  const connected = agents.some((a) => a.agent !== "fake" && a.available);
  if (connected) return null;

  if (dismissed)
    return (
      <div className="mb-5 flex flex-wrap items-center gap-3 rounded-lg border border-wait/40 bg-wait-soft px-4 py-2.5 text-sm text-wait-ink">
        <span>No agent connected yet, so changes can't run (the demo still works).</span>
        <button onClick={() => { localStorage.removeItem(KEY); setDismissed(false); }} className="font-medium underline-offset-2 hover:underline">
          Show me how
        </button>
      </div>
    );

  return (
    <section className="mb-6 overflow-hidden rounded-xl border border-draft/40 bg-sheet">
      <header className="border-b border-rule bg-draft-soft/50 px-6 py-5">
        <p className="mb-1 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-draft">
          <Sparkles size={13} /> Welcome to Specloop
        </p>
        <h2 className="text-xl font-bold tracking-tight">Connect an AI agent to get started</h2>
        <p className="mt-1 max-w-[70ch] text-sm text-ink-soft">
          Specloop drives Claude and Codex to spec, test and build changes in your repos. Both come bundled, so there's nothing to install: log in to
          either one (both is best, they can review each other). This page notices on its own once you're in.
        </p>
      </header>
      <div className="grid gap-3 px-6 py-5 md:grid-cols-2">
        {AGENTS.map((a) => (
          <AgentCard key={a.id} a={a} status={agents.find((s) => s.agent === a.id)} />
        ))}
      </div>
      <div className="px-6 empty:hidden [&:has(ul)]:pb-4">
        <MachinePanel missingOnly />
      </div>
      <footer className="flex flex-wrap items-center gap-3 border-t border-rule px-6 py-4">
        <p className="mr-auto text-sm text-ink-soft">Want to see the whole flow first? The demo uses a scripted agent and spends no tokens.</p>
        <DemoButton />
        <button
          onClick={() => {
            localStorage.setItem(KEY, "1");
            setDismissed(true);
          }}
          className="text-sm text-ink-soft hover:text-ink"
        >
          Skip for now
        </button>
      </footer>
    </section>
  );
}
