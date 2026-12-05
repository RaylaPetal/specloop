import { z } from "zod";
import { PHASE_OUTPUT, type AgentPhase } from "@specloop/shared";

/**
 * OpenAI structured outputs require strict schemas: every object closed and every
 * property required. Claude accepts the same shape, so we generate one for both.
 */
function strictify(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictify);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "$schema") continue;
    out[k] = strictify(v);
  }
  if (out.type === "object" && out.properties && typeof out.properties === "object") {
    out.additionalProperties = false;
    out.required = Object.keys(out.properties as object);
  }
  return out;
}

const cache = new Map<AgentPhase, Record<string, unknown>>();

export function outputJsonSchema(phase: AgentPhase): Record<string, unknown> {
  let s = cache.get(phase);
  if (!s) {
    s = strictify(z.toJSONSchema(PHASE_OUTPUT[phase], { target: "draft-7" })) as Record<string, unknown>;
    cache.set(phase, s);
  }
  return s;
}

export function parseOutput<P extends AgentPhase>(phase: P, raw: unknown) {
  return PHASE_OUTPUT[phase].parse(raw) as z.infer<(typeof PHASE_OUTPUT)[P]>;
}
