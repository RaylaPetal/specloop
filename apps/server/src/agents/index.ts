import type { AgentKind } from "@specloop/shared";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { fakeAdapter } from "./fake.js";
import type { AgentAdapter } from "./types.js";

export const adapters: Record<AgentKind, AgentAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  fake: fakeAdapter,
};

export * from "./types.js";
