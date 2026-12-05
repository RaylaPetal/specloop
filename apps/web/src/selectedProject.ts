import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

/** The project the Changes page shows, remembered across visits. */
const KEY = "specloop.project";
const listeners = new Set<() => void>();

export function selectProject(id: string) {
  localStorage.setItem(KEY, id);
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Selected project, falling back to the first one when nothing (or a removed project) is stored. */
export function useSelectedProject() {
  const { data: projects = [], isLoading } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const stored = useSyncExternalStore(subscribe, () => localStorage.getItem(KEY) ?? "");
  const project = projects.find((p) => p.id === stored) ?? projects[0];
  return { project, projects, isLoading };
}
