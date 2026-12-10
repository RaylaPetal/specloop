// What the maintainer told each agent (Agents page): standing instructions and skills, for all projects and per project.
// Kept apart from the pipeline, which is copied into every change: these apply from the next step that starts.
import { AgentProfilesSchema, EMPTY_PROFILE, type AgentProfile, type AgentProfiles, type AgentRole, type Project, type SkillInfo } from "@specloop/shared";
import { repoSkills, userSkills } from "./skills.js";
import type { Store } from "./store.js";

const KEY = "agents.profiles";

/** Anything missing or unreadable is empty. */
const complete = (raw: unknown): AgentProfiles => {
  const parsed = AgentProfilesSchema.partial().safeParse(raw ?? {});
  const p = parsed.success ? parsed.data : {};
  return { spec: p.spec ?? EMPTY_PROFILE, tests: p.tests ?? EMPTY_PROFILE, implement: p.implement ?? EMPTY_PROFILE, review: p.review ?? EMPTY_PROFILE };
};

export const globalProfiles = (store: Store) => complete(store.getSetting<unknown>(KEY, null));
export const projectProfiles = (project: Project) => complete(project.agentProfiles);

export function saveProfile(store: Store, project: Project | null, role: AgentRole, profile: AgentProfile) {
  if (project) store.updateProject(project.id, { agentProfiles: { ...projectProfiles(project), [role]: profile } });
  else store.setSetting(KEY, { ...globalProfiles(store), [role]: { ...profile, skillsOff: [] } });
}

/** One agent's instructions and skills in a project, from the global and the project's profile together. */
export interface GivenProfile {
  global: string;
  project: string;
  skills: SkillInfo[];
  /** Names of given skills that aren't there any more. */
  missing: string[];
}

/** `repo` is where the repository's skills are read: the change's worktree. */
export function profileFor(store: Store, project: Project, role: AgentRole, repo: string): GivenProfile {
  const all = globalProfiles(store)[role];
  const own = projectProfiles(project)[role];
  const personal = userSkills();
  const given = [...new Set([...all.skills, ...own.skills])];
  const found = given.map((id) => personal.find((s) => s.id === id));
  return {
    global: all.instructions.trim(),
    project: own.instructions.trim(),
    skills: [...repoSkills(repo).filter((s) => !own.skillsOff.includes(s.id)), ...found.filter((s) => !!s)],
    missing: given.filter((_, i) => !found[i]).map((id) => id.replace(/^user:/, "")),
  };
}

/** Every skill the page can offer, and given ones that are gone, marked as missing. */
export function listSkills(store: Store, project: Project | null): SkillInfo[] {
  const list = [...(project ? repoSkills(project.repoPath) : []), ...userSkills()];
  const given = [globalProfiles(store), ...(project ? [projectProfiles(project)] : [])].flatMap((p) => Object.values(p).flatMap((r) => r.skills));
  const gone = [...new Set(given)].filter((id) => !list.some((s) => s.id === id));
  return [...list, ...gone.map((id) => ({ id, name: id.replace(/^user:/, ""), description: "", source: "user" as const, path: "", missing: true }))];
}
