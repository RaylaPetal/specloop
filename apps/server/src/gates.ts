import type { GateId, GateMode, Project } from "@specloop/shared";
import type { EngineState } from "./db.js";
import { sh, TEST_TIMEOUT_MS, type ShellResult } from "./shell.js";

export const GATE_LABEL: Record<GateId, string> = { lint: "Lint", typecheck: "Typecheck" };

/** The project's command for a gate; "" when the project has no such gate. */
export function gateCommand(project: Pick<Project, "lintCommand" | "typecheckCommand">, gate: GateId): string {
  return (gate === "lint" ? project.lintCommand : project.typecheckCommand).trim();
}

/** Runs a gate command once; only its exit code counts. */
export function runGate(command: string, cwd: string, signal: AbortSignal): Promise<ShellResult> {
  return sh(command, { cwd, signal, timeoutMs: TEST_TIMEOUT_MS });
}

/**
 * How a gate's failure counts for a change: blocking only when it passed on the change's baseline and the project
 * wants it blocking. Otherwise advisory, with the reason shown next to its result.
 */
export function gateMode(project: Pick<Project, "gateModes">, baseline: EngineState["gateBaseline"], gate: GateId): { mode: GateMode; reason: string } {
  if (baseline[gate] === false) return { mode: "advisory", reason: "failed before this change" };
  if (baseline[gate] === undefined) return { mode: "advisory", reason: "no baseline (command added after the tests step)" };
  if (project.gateModes[gate] === "advisory") return { mode: "advisory", reason: "set to advisory on the project" };
  return { mode: "blocking", reason: "" };
}
