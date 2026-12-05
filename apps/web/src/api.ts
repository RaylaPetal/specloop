import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  AgentAvailability,
  AgentEvent,
  Change,
  ChangeDetail,
  Phase,
  PipelineConfig,
  Project,
  StreamMessage,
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

export type ProjectInput = Omit<Project, "id" | "createdAt">;
export interface Settings {
  pipeline: PipelineConfig;
  editor: string;
}

export const api = {
  agents: () => req<AgentAvailability[]>("GET", "/agents"),
  settings: () => req<Settings>("GET", "/settings"),
  saveSettings: (s: Partial<Settings>) => req<Settings>("PUT", "/settings", s),
  projects: () => req<Project[]>("GET", "/projects"),
  createProject: (p: Partial<ProjectInput>) => req<Project>("POST", "/projects", p),
  updateProject: (id: string, p: Partial<ProjectInput>) => req<Project>("PATCH", `/projects/${id}`, p),
  deleteProject: (id: string) => req("DELETE", `/projects/${id}`),
  changes: () => req<Change[]>("GET", "/changes"),
  createChange: (c: { projectId: string; title: string; request: string; pipeline?: PipelineConfig }) =>
    req<Change>("POST", "/changes", c),
  change: (id: string) => req<ChangeDetail>("GET", `/changes/${id}`),
  docs: (id: string) => req<Record<string, string>>("GET", `/changes/${id}/docs`),
  diff: (id: string, run?: string) => req<string>("GET", `/changes/${id}/diff${run ? `?run=${run}` : ""}`),
  action: (id: string, action: "pause" | "resume" | "cancel" | "approve", body?: unknown) =>
    req<Change>("POST", `/changes/${id}/${action}`, body ?? {}),
  retry: (id: string, phase: Phase) => req<Change>("POST", `/changes/${id}/retry`, { phase }),
  deleteChange: (id: string, deleteBranch: boolean) => req("DELETE", `/changes/${id}?deleteBranch=${deleteBranch ? 1 : 0}`),
  override: (id: string, text: string) => req("POST", `/decisions/${id}/override`, { text }),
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
        const rest = old.filter((c) => c.id !== msg.change.id);
        return [msg.change, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
      });
    };
    return () => es.close();
  }, [qc]);
}

/** Live event feed for a change, with replay. Invalidates detail queries as things happen. */
export function useChangeStream(id: string) {
  const qc = useQueryClient();
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const lastId = useRef(0);
  useEffect(() => {
    setEvents([]);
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
        } else {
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
  return events;
}
