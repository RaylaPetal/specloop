import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  ChangedFile,
  AgentAvailability,
  AgentEvent,
  AgentPhase,
  AgentProfile,
  AgentProfilesView,
  AgentRole,
  Change,
  ChangeDetail,
  ChangeType, Depth,
  Phase,
  PipelineConfig,
  Project,
  ReviewComment,
  LeftoverIssue,
  Capability,
  CapabilityTrace,
  CostEstimate,
  Decision,
  Inbox,
  RepoChange,
  RepoChanges,
  Insights,
  IssueSummary,
  LastStep,
  InsightsFilters,
  StreamMessage,
  ModelCatalog,
  ProjectSpecs,
  ToolId,
  MachineCheck,
  ToolStatus,
} from "@specloop/shared";

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get("content-type") ?? "";
  const data = ct.includes("json") ? await res.json() : await res.text();
  if (!res.ok) throw new Error(typeof data === "object" && data && "error" in data ? String(data.error) : res.statusText);
  return data as T;
}

export type LimitKey = "changes" | "claude" | "codex";
export type Limits = Record<LimitKey, { value: number; source: "env" | "setting" | "default" }>;

export interface WorktreeUsage {
  totalBytes: number;
  worktrees: { changeId: string; title: string; status: Change["status"]; delivery: Change["delivery"]; path: string; bytes: number }[];
}

export type ProjectInput = Omit<Project, "id" | "createdAt" | "setup" | "agentProfiles">;
/** When a change's pull request comments were last read, and why that failed if it did. */
export interface GithubStatus {
  checkedAt: number | null;
  problem: string;
}
export interface Settings {
  pipeline: PipelineConfig;
  editor: string;
}

export const api = {
  agents: () => req<AgentAvailability[]>("GET", "/agents"),
  models: () => req<ModelCatalog>("GET", "/models"),
  settings: () => req<Settings>("GET", "/settings"),
  saveSettings: (s: Partial<Settings>) => req<Settings>("PUT", "/settings", s),
  agentProfiles: (projectId?: string) => req<AgentProfilesView>("GET", `/agent-profiles${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`),
  saveAgentProfile: (b: { projectId?: string; role: AgentRole; profile: AgentProfile }) => req<Pick<AgentProfilesView, "global" | "project">>("PUT", "/agent-profiles", b),
  agentPrompt: (phase: AgentPhase, depth: Depth) => req<{ system: string; prompt: string }>("GET", `/agent-prompts/${phase}?depth=${depth}`),
  projects: () => req<Project[]>("GET", "/projects"),
  createProject: (p: Partial<ProjectInput>) => req<Project>("POST", "/projects", p),
  updateProject: (id: string, p: Partial<ProjectInput>) => req<Project>("PATCH", `/projects/${id}`, p),
  deleteProject: (id: string) => req("DELETE", `/projects/${id}`),
  rerunSetup: (id: string) => req<Project>("POST", `/projects/${id}/setup`),
  system: () => req<MachineCheck[]>("GET", "/system"),
  tools: (fresh = false) => req<ToolStatus[]>("GET", `/tools${fresh ? "?fresh=1" : ""}`),
  installTool: (id: ToolId) => req<ToolStatus>("POST", `/tools/${id}/install`),
  demo: () => req<{ projectId: string; changeId: string }>("POST", "/demo"),
  changes: () => req<Change[]>("GET", "/changes"),
  /** Open OpenSpec changes in the repositories that Specloop didn't make. */
  repoChanges: (projectId?: string) => req<RepoChanges>("GET", `/repo-changes${projectId ? `?projectId=${projectId}` : ""}`),
  repoChange: (projectId: string, slug: string) => req<{ change: RepoChange; docs: Record<string, string> }>("GET", `/projects/${projectId}/repo-changes/${encodeURIComponent(slug)}`),
  adoptRepoChange: (projectId: string, slug: string, body: { type: ChangeType; depth: Depth; pipeline?: PipelineConfig }) =>
    req<Change>("POST", `/projects/${projectId}/repo-changes/${encodeURIComponent(slug)}/adopt`, body),
  limits: () => req<Limits>("GET", "/settings/limits"),
  saveLimits: (l: Partial<Record<LimitKey, number>>) => req<Limits>("PUT", "/settings/limits", l),
  estimate: (projectId: string, pipeline: PipelineConfig | undefined, type: ChangeType, depth: Depth, explore: boolean) =>
    req<{ estimate: CostEstimate | null }>("GET", `/projects/${projectId}/estimate?${new URLSearchParams({ ...(pipeline ? { pipeline: JSON.stringify(pipeline) } : {}), type, depth, explore: explore ? "1" : "0" })}`),
  specs: (projectId: string) => req<{ local: boolean; capabilities: Capability[] }>("GET", `/projects/${projectId}/specs`),
  allSpecs: () => req<ProjectSpecs[]>("GET", "/specs"),
  trace: (projectId: string, path: string) => req<CapabilityTrace>("GET", `/projects/${projectId}/trace/${path.split("/").map(encodeURIComponent).join("/")}`),
  leftoverIssues: (id: string) => req<LeftoverIssue[]>("GET", `/changes/${id}/leftover-issues`),
  createChange: (c: {
    projectId: string;
    title: string;
    request: string;
    depth: Depth;
    pipeline?: PipelineConfig;
    type?: ChangeType;
    explore?: boolean;
    parentId?: string;
    /** Indices of the parent's leftover review issues. */
    issues?: number[];
    /** The GitHub issue the change starts from. */
    issueNumber?: number;
    issueUrl?: string;
  }) => req<Change>("POST", "/changes", c),
  /** Open GitHub issues of the project; `unavailable` says why gh can't list them. */
  issues: (projectId: string, q = "") =>
    req<{ issues: IssueSummary[]; unavailable: string }>("GET", `/projects/${projectId}/issues${q.trim() ? `?${new URLSearchParams({ q: q.trim() })}` : ""}`),
  issue: (projectId: string, n: number) => req<{ number: number; title: string; url: string; request: string }>("GET", `/projects/${projectId}/issues/${n}`),
  change: (id: string) => req<ChangeDetail>("GET", `/changes/${id}`),
  docs: (id: string) => req<Record<string, string>>("GET", `/changes/${id}/docs`),
  diff: (id: string, o: { run?: string; file?: string } = {}) =>
    req<string>("GET", `/changes/${id}/diff?${new URLSearchParams(Object.entries(o).filter(([, v]) => v) as [string, string][])}`),
  files: (id: string) => req<ChangedFile[]>("GET", `/changes/${id}/files`),
  action: (id: string, action: "pause" | "resume" | "cancel" | "approve" | "finish" | "one-more-round", body?: unknown) =>
    req<Change>("POST", `/changes/${id}/${action}`, body ?? {}),
  continueAsFeature: (id: string, notes: string) => req<Change>("POST", `/changes/${id}/continue`, { notes }),
  requestChanges: (id: string, feedback: string) => req<Change>("POST", `/changes/${id}/request-changes`, { feedback }),
  saveDoc: (id: string, file: string, content: string) => req("PUT", `/changes/${id}/docs`, { file, content }),
  retry: (id: string, phase: Phase, instruction = "", depth?: Depth) => req<Change>("POST", `/changes/${id}/retry`, { phase, instruction, depth }),
  applyToBase: (id: string) => req<{ base: string; checkout: string; files: string[]; change: Change }>("POST", `/changes/${id}/apply`),
  sync: (id: string, mode: "merge" | "manual" | "agent") => req<{ change: Change }>("POST", `/changes/${id}/sync`, { mode }),
  ship: (id: string) => req<{ change: Change }>("POST", `/changes/${id}/ship`),
  unship: (id: string) => req<{ change: Change }>("POST", `/changes/${id}/unship`),
  worktreeUsage: () => req<WorktreeUsage>("GET", "/worktrees/usage"),
  cleanupWorktrees: () => req<{ removed: string[]; kept: { changeId: string; title: string; files: string[] }[]; freedBytes: number; usage: WorktreeUsage }>("POST", "/worktrees/cleanup"),
  archiveSpec: (id: string) => req<{ archive: string; change: Change }>("POST", `/changes/${id}/archive-spec`),
  comments: (id: string) => req<ReviewComment[]>("GET", `/changes/${id}/comments`),
  addComment: (id: string, c: { file: string; line: number; lineText: string; body: string }) => req<ReviewComment>("POST", `/changes/${id}/comments`, c),
  editComment: (id: string, cid: string, body: string) => req<ReviewComment>("PATCH", `/changes/${id}/comments/${cid}`, { body }),
  deleteComment: (id: string, cid: string) => req<{ ok: true }>("DELETE", `/changes/${id}/comments/${cid}`),
  selectComment: (id: string, cid: string, selected: boolean) => req<ReviewComment>("PATCH", `/changes/${id}/comments/${cid}`, { selected }),
  dismissComment: (id: string, cid: string) => req<ReviewComment>("PATCH", `/changes/${id}/comments/${cid}`, { dismissed: true }),
  githubStatus: (id: string) => req<GithubStatus>("GET", `/changes/${id}/comments/github-status`),
  refreshGithubComments: (id: string) => req<GithubStatus & { comments: ReviewComment[] }>("POST", `/changes/${id}/github-comments/refresh`),
  resolveDisputes: (id: string, decision: "rewrite" | "keep", note: string) => req<Change>("POST", `/changes/${id}/disputes`, { decision, note }),
  sendReview: (id: string, note: string) => req<Change>("POST", `/changes/${id}/review`, { note }),
  openPr: (id: string) => req<{ url: string; created: boolean; change: Change }>("POST", `/changes/${id}/pr`),
  deleteChange: (id: string, o: { deleteBranch: boolean; removeSpec: boolean }) =>
    req("DELETE", `/changes/${id}?deleteBranch=${o.deleteBranch ? 1 : 0}&removeSpec=${o.removeSpec ? 1 : 0}`),
  override: (id: string, text: string) => req("POST", `/decisions/${id}/override`, { text }),
  markReviewed: (id: string) => req<Decision>("POST", `/decisions/${id}/reviewed`),
  inbox: (projectId?: string) => req<Inbox>("GET", `/inbox${projectId ? `?${new URLSearchParams({ projectId })}` : ""}`),
  insights: (f: InsightsFilters) =>
    req<Insights>("GET", `/insights?${new URLSearchParams({ project: f.projectId, type: f.type, period: f.period })}`),
  open: (body: { changeId?: string; projectId?: string; file?: string }) => req("POST", "/open", body),
};

/** Board-level live updates: patches the changes list in the query cache. */
export function useBoardStream() {
  const qc = useQueryClient();
  useEffect(() => {
    const es = new EventSource("/api/stream");
    es.onmessage = (e) => {
      const msg = JSON.parse(e.data) as StreamMessage;
      if (msg.type !== "change") return;
      qc.setQueryData<Change[]>(["changes"], (old) => {
        if (!old) return old;
        const prev = old.find((c) => c.id === msg.change.id);
        const rest = old.filter((c) => c.id !== msg.change.id);
        // The stream doesn't carry the live line; keep the last one while the change still runs.
        const next = { ...msg.change, lastStep: msg.change.status === "running" ? (prev?.lastStep ?? null) : null };
        return [next, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
      });
    };
    return () => es.close();
  }, [qc]);
}

/**
 * Live event feed for a change, with replay, and what its agent is doing (undefined until the first message).
 * Invalidates detail queries as things happen.
 */
export function useChangeStream(id: string) {
  const qc = useQueryClient();
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [step, setStep] = useState<LastStep | null | undefined>(undefined);
  const lastId = useRef(0);
  useEffect(() => {
    setEvents([]);
    setStep(undefined);
    lastId.current = 0;
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending: AgentEvent[] = [];
    const flush = () => {
      timer = undefined;
      if (!pending.length) return;
      const batch = pending.splice(0);
      setEvents((prev) => [...prev, ...batch]);
    };
    const connect = () => {
      es = new EventSource(`/api/stream?changeId=${id}&after=${lastId.current}`);
      es.onmessage = (e) => {
        const msg = JSON.parse(e.data) as StreamMessage;
        if (msg.type === "event") {
          if (msg.event.id <= lastId.current) return;
          lastId.current = msg.event.id;
          pending.push(msg.event);
          timer ??= setTimeout(flush, 60);
          if (msg.event.kind === "status" || msg.event.kind === "test" || msg.event.kind === "warning")
            void qc.invalidateQueries({ queryKey: ["change", id] });
        } else if (msg.type === "step") setStep(msg.step);
        else {
          qc.setQueryData<ChangeDetail>(["change", id], (old) => (old ? { ...old, change: msg.change } : old));
          void qc.invalidateQueries({ queryKey: ["change", id] });
          void qc.invalidateQueries({ queryKey: ["docs", id] });
        }
      };
    };
    connect();
    return () => {
      es?.close();
      if (timer) clearTimeout(timer);
    };
  }, [id, qc]);
  return { events, step };
}
