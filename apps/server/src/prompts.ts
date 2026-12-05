import type { AgentPhase, Change, Decision, Project } from "@specloop/shared";
import type { EngineState } from "./db.js";

export const changeDir = (c: Pick<Change, "slug">) => `specs/changes/${c.slug}`;

export const SYSTEM_PROMPT = `You are one stage of Specloop, an automated spec-driven development pipeline.
No human is available during this run. Do not ask questions and do not stop to wait for confirmation.

When you meet ambiguity, conflicts or inconsistencies (between the request, the spec documents, the existing code,
docs, configs or other repositories you can read), investigate the codebase yourself to resolve them:
read the relevant code, search for usages, check tests, git history and configuration. Pick the option best
supported by evidence, then record it in \`decisions\` with a confidence between 0 and 1. Low confidence is fine;
it will be surfaced for human review later. Only record non-trivial decisions.

Follow the repository's existing conventions (style, structure, frameworks, CLAUDE.md / AGENTS.md if present).
Your final answer must be JSON matching the provided schema.`;

interface Ctx {
  project: Project;
  change: Change;
  state: EngineState;
  decisions: Decision[];
  baseCommit: string;
}

function header({ project, change, decisions }: Ctx) {
  const overrides = decisions.filter((d) => d.override.trim());
  const extra = project.extraRepos.length
    ? `\nOther repositories you may read for context:\n${project.extraRepos.map((r) => `- ${r}`).join("\n")}\n`
    : "";
  return `# Change: ${change.title}

## Original request
${change.request.trim()}

## Spec folder
\`${changeDir(change)}/\` (proposal.md, design.md, tasks.md)
${extra}${project.notes.trim() ? `\n## Project notes (from the maintainer, always follow)\n${project.notes.trim()}\n` : ""}${
    overrides.length
      ? `\n## Human overrides (these supersede earlier decisions)\n${overrides
          .map((d) => `- On "${d.question}": ${d.override.trim()} (previously decided: ${d.decision})`)
          .join("\n")}\n`
      : ""
  }`;
}

const NO_CODE = "Do NOT modify source code or tests in this phase; only write the spec document.";

export function buildPrompt(phase: AgentPhase, ctx: Ctx): string {
  const h = header(ctx);
  const dir = changeDir(ctx.change);
  const { state, project } = ctx;

  switch (phase) {
    case "propose":
      return `${h}
## Your job: proposal
Explore the codebase to understand where this change fits. Then write \`${dir}/proposal.md\` with sections:
Why, What changes, Impact (affected modules, APIs, data, users), Out of scope, Open risks.
Look actively for conflicts between the request and the current code or docs and resolve them in decisions.
${NO_CODE}`;

    case "design":
      return `${h}
## Your job: technical design
Read \`${dir}/proposal.md\`, then study the code it touches. Write \`${dir}/design.md\` with:
approach, files and modules to change or add, data flow / interfaces, error handling, alternatives considered and why
they were rejected, migration or compatibility notes. If the proposal conflicts with the codebase, the design wins
and you must say so in a decision. ${NO_CODE}`;

    case "tasks":
      return `${h}
## Your job: task breakdown
Read proposal.md and design.md. Write \`${dir}/tasks.md\` as a checklist of small, independently verifiable tasks
(\`- [ ] T1 …\`). Every task needs concrete acceptance criteria that an automated test can check.
Return the same tasks in the JSON. ${NO_CODE}`;

    case "tests":
      return `${h}
## Your job: acceptance tests (written BEFORE implementation)
Read tasks.md and write automated tests that encode every acceptance criterion, using the project's existing test
framework and layout. These test files will be LOCKED after this phase: the implementer cannot change them,
so make them correct, specific and non-trivial. No placeholder asserts, no tests that pass without the feature.
Do not implement the feature itself. Minimal scaffolding (an empty module or stub export) is allowed only if the tests
cannot otherwise load.

Provide \`testCommand\`: a shell command run from the repo root that executes the FULL suite (existing + new tests).
${project.testCommand ? `The project's configured test command is \`${project.testCommand}\`; reuse or extend it.` : "Infer it from the project."}
If possible make it write a JUnit XML report and return its path in \`junitPath\`${project.junitPath ? ` (configured: \`${project.junitPath}\`)` : ""}.
Run the command once to confirm the new tests fail only because the feature is missing.
List every test file you created or modified in \`testFiles\`.`;

    case "implement":
      return `${h}
## Your job: implementation (iteration ${ctx.change.iteration})
Implement the tasks in \`${dir}/tasks.md\` following \`${dir}/design.md\`.

Locked test files (any edit is reverted automatically and wastes the attempt):
${state.testFiles.map((f) => `- ${f}`).join("\n") || "- (none)"}

Test command: \`${state.testCommand}\`
Run it yourself before finishing and iterate until it passes. Fix the code, not the tests.
Update the checkboxes in tasks.md as you complete tasks.
${state.feedback ? `\n## Feedback from the previous iteration (address all of it)\n${state.feedback}` : ""}`;

    case "review":
      return `${h}
## Your job: review (read-only)
Review the full change with \`git diff ${ctx.baseCommit}...HEAD\` against proposal.md, design.md and tasks.md.
The locked acceptance tests already pass consistently. Check for:
- acceptance criteria that are not really satisfied, or satisfied only for the tested inputs;
- tests that were weakened, skipped or special-cased in production code;
- scope creep, dead code, security problems, broken conventions, missing error handling.
Use \`request_changes\` only for blocking issues. Put nits under severity "minor". Do not modify any files.`;
  }
}
