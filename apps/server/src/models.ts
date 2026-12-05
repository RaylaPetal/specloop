import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { EFFORTS, type AgentModels, type Effort, type ModelCatalog } from "@specloop/shared";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const isEffort = (e: unknown): e is Effort => EFFORTS.includes(e as Effort);

/**
 * Claude models available to this login, straight from the Agent SDK. Opens a session without sending a message
 * (so no tokens are spent), asks for the model list, and closes it.
 */
async function claudeModels(): Promise<AgentModels> {
  // A prompt stream that never yields: the session starts but nothing is sent to the model.
  const idle: AsyncIterable<SDKUserMessage> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
  const q = query({ prompt: idle, options: { cwd: homedir(), settingSources: [] } });
  try {
    const list = await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timed out")), 30_000)),
    ]);
    // The SDK lists a "default" row; it becomes the label of our own Default option instead of a model.
    const def = list.find((m) => m.value === "default");
    return {
      defaultLabel: def?.description.split("·")[0].trim() ?? "",
      models: list
        .filter((m) => m.value !== "default")
        .map((m) => ({
          value: m.value,
          label: m.displayName || m.value,
          description: [m.description, m.resolvedModel && m.resolvedModel !== m.value ? `(${m.resolvedModel})` : ""].filter(Boolean).join(" "),
          efforts: (m.supportedEffortLevels ?? []).filter(isEffort),
        })),
    };
  } finally {
    q.close();
  }
}

/** Codex models from the CLI's own cache of what this account can use (models the picker lists, not hidden ones). */
async function codexModels(): Promise<AgentModels> {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  const file = join(home, "models_cache.json");
  const j = JSON.parse(await readFile(file, "utf8")) as {
    models: {
      slug: string;
      display_name?: string;
      description?: string;
      visibility?: string;
      priority?: number;
      supported_reasoning_levels?: { effort: string }[];
    }[];
  };
  const models = j.models
    .filter((m) => m.visibility !== "hide")
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((m) => ({
      value: m.slug,
      label: m.display_name || m.slug,
      description: m.description ?? "",
      efforts: (m.supported_reasoning_levels ?? []).map((r) => r.effort).filter(isEffort),
    }));
  // Default = the top-level `model = "…"` in config.toml, if set.
  const toml = await readFile(join(home, "config.toml"), "utf8").catch(() => "");
  const configured = toml.split(/^\[/m)[0].match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1] ?? "";
  return { defaultLabel: configured ? (models.find((m) => m.value === configured)?.label ?? configured) : "", models };
}

let cache: { at: number; catalog: ModelCatalog } | null = null;

/** Per-agent model lists; an agent whose list can't be read gets an empty list (the UI then offers free text). */
export async function modelCatalog(fresh = false): Promise<ModelCatalog> {
  if (!fresh && cache && Date.now() - cache.at < 10 * 60_000) return cache.catalog;
  const none: AgentModels = { defaultLabel: "", models: [] };
  const [claude, codex] = await Promise.all([claudeModels().catch(() => none), codexModels().catch(() => none)]);
  const catalog: ModelCatalog = { claude, codex, fake: none };
  // Don't cache an empty answer: the CLI may just not be logged in yet.
  cache = claude.models.length || codex.models.length ? { at: Date.now(), catalog } : null;
  return catalog;
}
