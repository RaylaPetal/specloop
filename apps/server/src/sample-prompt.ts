// What a step's agent is told by Specloop, for the Agents page: the real prompt built for a change of placeholders.
import { DEFAULT_PIPELINE, depthFor, quickPipeline, type AgentPhase, type Change, type Depth, type Project } from "@specloop/shared";
import { emptyState } from "./db.js";
import { buildPrompt, SYSTEM_PROMPT } from "./prompts.js";

export function samplePrompt(phase: AgentPhase, asked: Depth): { system: string; prompt: string } {
  const depth = depthFor("feature", asked);
  const project = { name: "<project>", notes: "<the project's notes>", extraRepos: [], testCommand: "<test command>", junitPath: "<test report>" } as unknown as Project;
  const change = {
    title: "<title>",
    request: "<what you asked for>",
    slug: "<name>",
    type: "feature",
    depth,
    explore: false,
    iteration: 1,
    pipeline: depth === "quick" ? quickPipeline(DEFAULT_PIPELINE) : DEFAULT_PIPELINE,
  } as unknown as Change;
  const state = { ...emptyState(), testFiles: ["<locked test file>"], testCommand: "<test command>" };
  const later = phase === "tests" || phase === "implement" || phase === "review";
  return {
    system: SYSTEM_PROMPT,
    prompt: buildPrompt(phase, {
      project,
      change,
      state,
      decisions: [],
      baseCommit: "<base commit>",
      guide: "<OpenSpec's own instructions for this step, with the context and rules of openspec/config.yaml>",
      docs: later ? "\n## The change's documents\n<the text of its tasks, delta specs, design and proposal>\n" : undefined,
      diff: phase === "review" ? "\n## The diff\n<the code change>\n" : undefined,
    }),
  };
}
