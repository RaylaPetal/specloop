// How many changes, and how many sessions per agent, run at once. Settings, unless an environment variable is set.
import type { Store } from "./store.js";

export const LIMIT_KEYS = ["changes", "claude", "codex"] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];
export interface Limit {
  value: number;
  source: "env" | "setting" | "default";
}
export const LIMIT_MIN = 1;
export const LIMIT_MAX = 10;

const ENV: Record<LimitKey, string> = { changes: "SPECLOOP_MAX_CHANGES", claude: "SPECLOOP_MAX_CLAUDE", codex: "SPECLOOP_MAX_CODEX" };
const DEFAULT: Record<LimitKey, number> = { changes: 3, claude: 2, codex: 2 };

const valid = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= LIMIT_MIN;

export function readLimits(store: Store): Record<LimitKey, Limit> {
  const out = {} as Record<LimitKey, Limit>;
  for (const k of LIMIT_KEYS) {
    const env = process.env[ENV[k]];
    const fromEnv = env !== undefined && env !== "" ? Number(env) : NaN;
    const saved = store.getSetting<number | null>(`limits.${k}`, null);
    out[k] = valid(fromEnv) ? { value: fromEnv, source: "env" } : valid(saved) ? { value: saved, source: "setting" } : { value: DEFAULT[k], source: "default" };
  }
  return out;
}

export const envName = (k: LimitKey) => ENV[k];
