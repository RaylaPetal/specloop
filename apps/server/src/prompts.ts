import type { AgentPhase, Capability, Change, Decision, Project, ReviewComment } from "@specloop/shared";
import type { EngineState } from "./db.js";

/** OpenSpec change folder (moves to openspec/changes/archive/<date>-<slug> once archived). */
export const changeDir = (c: Pick<Change, "slug">) => `openspec/changes/${c.slug}`;

export const SYSTEM_PROMPT = `You are one stage of Specloop, an automated spec-driven development pipeline.
No human is available during this run. Do not ask questions and do not stop to wait for confirmation.

When you meet ambiguity, conflicts or inconsistencies (between the request, the spec documents, the existing code,
docs, configs or other repositories you can read), investigate the codebase yourself to resolve them:
read the relevant code, search for usages, check tests, git history and configuration. Pick the option best
supported by evidence, then record it in \`decisions\` with a confidence between 0 and 1. Low confidence is fine;
it will be surfaced for human review later. Only record non-trivial decisions.

Specs follow OpenSpec (openspec/). Where OpenSpec instructions say to ask the user, you decide instead and record a
decision. Follow the repository's existing conventions (style, structure, frameworks, CLAUDE.md / AGENTS.md if present).

Work economically: every tool call resends this whole conversation, so the number of steps is what costs most.
Batch related shell commands into one call, filter long output (grep, tail, quiet/minimal verbosity flags), read only
the parts of files you need, and don't re-read what you have already seen.
Your final answer must be JSON matching the provided schema.`;

interface Ctx {
  project: Project;
  change: Change;
  state: EngineState;
  decisions: Decision[];
  baseCommit: string;
  /** Instructions and project context from the OpenSpec CLI for this phase. */
  guide: string;
  /** The finished change this one follows up on. */
  parent?: ParentContext;
  /** Existing capabilities that look related to the request (explore and propose only). */
  related?: Capability[];
}

function relatedBlock(related: Capability[] | undefined) {
  if (!related) return "";
  if (!related.length)
    return "\n## Related capabilities\nNo existing capability looked related to this request by name. You may still search `openspec/specs/` yourself.\n";
  return `
## Related capabilities
Existing specs that look related to this request, picked by name. Read the ones that matter before writing; you may also search \`openspec/specs/\` yourself.
${related
  .map((c) => `- \`openspec/specs/${c.path}/spec.md\`${c.purpose ? `: ${c.purpose.replace(/\s+/g, " ").slice(0, 300)}` : ""}${c.requirements.length ? `\n  Requirements: ${c.requirements.join("; ")}` : ""}`)
  .join("\n")}
`;
}

export interface ParentContext {
  title: string;
  summary: string;
  files: string[];
  /** Where the parent's OpenSpec documents are, said in words the agent can act on. */
  docs: string;
  /** This change's branch starts from the parent's (unshipped) branch. */
  onParentBranch: boolean;
}

function parentBlock(p: ParentContext) {
  return `
## Follows up on: ${p.title}
This change continues an earlier, finished change. Build on what it did; don't redo it.${p.summary.trim() ? `\nWhat it did: ${p.summary.trim()}` : ""}
Files it changed: ${p.files.length ? p.files.map((f) => `\`${f}\``).join(", ") : "(none recorded)"}
Its spec documents: ${p.docs}
${p.onParentBranch ? "Its commits are already on this branch (it hasn't shipped yet).\n" : ""}`;
}

function header({ project, change, state, decisions, guide, parent }: Ctx) {
  const overrides = decisions.filter((d) => d.override.trim());
  const extra = project.extraRepos.length
    ? `\nOther repositories you may read for context:\n${project.extraRepos.map((r) => `- ${r}`).join("\n")}\n`
    : "";
  return `# Change: ${change.title}

## Original request
${change.request.trim()}

## OpenSpec change
Name \`${change.slug}\`, folder \`${changeDir(change)}/\`: proposal.md, specs/<capability>/spec.md (delta specs), design.md, tasks.md.
Existing specs of the system live in \`openspec/specs/\` (\`openspec list --specs\`).
${parent ? parentBlock(parent) : ""}${extra}${project.notes.trim() ? `\n## Project notes (from the maintainer, always follow)\n${project.notes.trim()}\n` : ""}${
    overrides.length
      ? `\n## Human overrides (these supersede earlier decisions)\n${overrides
          .map((d) => `- On "${d.question}": ${d.override.trim()} (previously decided: ${d.decision})`)
          .join("\n")}\n`
      : ""
  }${
    state.instruction.trim()
      ? `\n## Maintainer's instruction for this rerun (always follow; it supersedes earlier work)\n${state.instruction.trim()}\n`
      : ""
  }${
    state.exploreNotes.trim()
      ? `\n## Maintainer's answers to the exploration (always follow; they supersede the exploration)\n${state.exploreNotes.trim()}\n`
      : ""
  }${guide.trim() ? `\n## From OpenSpec\n${guide.trim()}\n` : ""}`;
}

const NO_CODE = "Do NOT modify source code or tests in this phase; only write the OpenSpec artifacts named above.";

/**
 * The maintainer's code review as implement feedback: their overall note first, then each line comment with where it
 * is and the line it was written on.
 */
export function reviewFeedback(note: string, comments: Pick<ReviewComment, "file" | "line" | "lineText" | "body">[]): string {
  const parts: string[] = [];
  if (note.trim()) parts.push(note.trim());
  for (const c of comments) {
    parts.push(`### ${c.file}:${c.line}\n> ${c.lineText.trim() || "(empty line)"}\n\n${c.body.trim()}`);
  }
  return parts.join("\n\n");
}

export function buildPrompt(phase: AgentPhase, ctx: Ctx): string {
  const h = header(ctx);
  const dir = changeDir(ctx.change);
  const { state, project } = ctx;

  switch (phase) {
    case "explore":
      return `${h}${relatedBlock(ctx.related)}
## Your job: exploration (before any proposal)
A human reads your exploration and answers it before the proposal is written. Investigate; do not design in detail yet.
Study the code, the existing specs, docs, tests and git history the request touches. Then write \`${dir}/exploration.md\`:
- \`## Context\`: what exists today that matters, with file references;
- \`## Findings\`: constraints, conflicts between the request and the code or specs, risks, unknowns;
- \`## Approaches\`: two or three viable ways to do it, each with its tradeoffs;
- \`## Recommendation\`: the approach you would take and why;
- \`## Open questions\`: what the maintainer should decide, each with the answer you would assume.
Keep it short and concrete. Return the same content in the JSON. Do not write proposal.md or any other OpenSpec artifact.
${NO_CODE.replace("only write the OpenSpec artifacts named above", "only write exploration.md")}`;

    case "propose":
      return `${h}${relatedBlock(ctx.related)}
## Your job: proposal
${
        ctx.change.explore
          ? `Start from \`${dir}/exploration.md\` and its recommendation, applying the maintainer's answers above where they differ.
Check anything it left open in the codebase and the existing specs. Then write \`${dir}/proposal.md\``
          : `Explore the codebase and the existing specs to understand where this change fits. Then write \`${dir}/proposal.md\``
      }
following the OpenSpec instructions above (Why, What Changes, Capabilities, Impact).
Look actively for conflicts between the request, the existing specs and the current code, and resolve them in decisions.
A human reviews the proposal before anything else happens: keep it short and plain, and put \`summary\` in one or two sentences.
${NO_CODE}${
        state.feedback
          ? `\n\n## The maintainer asked for changes to the proposal\nRevise the existing \`${dir}/proposal.md\` (it may include their own edits; keep them) so it addresses all of this:\n${state.feedback}`
          : ""
      }`;

    case "design":
      return `${h}
## Your job: delta specs and technical design
Read \`${dir}/proposal.md\`, then study the code it touches.
1. Write one delta spec per capability listed in the proposal at \`${dir}/specs/<capability>/spec.md\`
   (## ADDED / MODIFIED / REMOVED Requirements, each requirement with at least one "#### Scenario:" in WHEN/THEN form).
   Scenarios become the acceptance tests later, so make them concrete and testable.
2. Write \`${dir}/design.md\`: approach, files and modules to change, interfaces, error handling, alternatives.
If the proposal conflicts with the codebase, the design wins and you must say so in a decision. ${NO_CODE}`;

    case "tasks":
      return `${h}
## Your job: task breakdown
Read the proposal, delta specs and design. Write \`${dir}/tasks.md\` in OpenSpec format (numbered \`## N.\` groups of
\`- [ ] N.M\` checkboxes). Every task needs concrete acceptance criteria an automated test can check, traced to the
spec scenarios. Return the same tasks in the JSON (id = "N.M"). ${NO_CODE}${
        state.feedback ? `\n\n## Fix this first\n${state.feedback}` : ""
      }`;

    case "tests":
      return `${h}
## Your job: acceptance tests (written BEFORE implementation)
Read the delta specs and tasks.md, then write automated tests that encode every scenario and acceptance criterion,
using the project's existing test framework and layout. These test files will be LOCKED after this phase: the
implementer cannot change them, so make them correct, specific and non-trivial. No placeholder asserts, no tests that
pass without the feature. Do not implement the feature itself. Minimal scaffolding (an empty module or stub export) is
allowed only if the tests cannot otherwise load. If the repo has no test project yet, create one in its conventions.

Provide \`testCommand\`: a shell command run from the repo root that executes the FULL suite (existing + new tests).
${project.testCommand ? `The detected test command is \`${project.testCommand}\`; reuse or extend it.` : "Infer it from the project."}
Make it write a JUnit XML (or, for .NET, TRX) report and return its path in \`junitPath\`${project.junitPath ? ` (detected: \`${project.junitPath}\`; a trailing slash means a folder of reports)` : ""}.
Run only the new tests (filter to them) to confirm they compile and fail only because the feature is missing; don't
run the whole suite over and over.
List every test file you created or modified in \`testFiles\`.`;

    case "implement":
      return `${h}
## Your job: implementation (iteration ${ctx.change.iteration})
Implement the tasks in \`${dir}/tasks.md\` following the delta specs and \`${dir}/design.md\`.

Locked test files (any edit is reverted automatically and wastes the attempt):
${state.testFiles.map((f) => `- ${f}`).join("\n") || "- (none)"}

Full test command: \`${state.testCommand}\`
While iterating, run only the locked acceptance tests and the tests nearest to the code you change (filter them, e.g.
\`dotnet test --filter\`, \`vitest run <files>\`, \`pytest <files>\`), building once per attempt. Specloop runs the full
suite itself, several times, right after you finish, so run it yourself at most once at the end. Fix the code, not the tests.
Tick each task in tasks.md (\`- [x]\`) as you complete it.
${
  state.feedback
    ? state.reviewRound
      ? `\n## The maintainer reviewed the code (round ${state.reviewRound}): address every comment\nComments point at lines of the current code (file:line, then the line as it was when commented). Change what they ask; keep the rest of the behaviour and the locked tests passing.\n\n${state.feedback}`
      : `\n## Feedback from the previous iteration (address all of it)\n${state.feedback}`
    : ""
}`;

    case "review":
      return `${h}
## Your job: review (read-only)
Review the full change with \`git diff ${ctx.baseCommit}...HEAD\` against the change's proposal, delta specs, design and tasks.
The locked acceptance tests already pass consistently. Check for:
- spec scenarios or acceptance criteria that are not really satisfied, or satisfied only for the tested inputs;
- tests that were weakened, skipped or special-cased in production code;
- scope creep, dead code, security problems, broken conventions, missing error handling.
Use \`request_changes\` only for blocking issues. Put nits under severity "minor". Do not modify any files.`;
  }
}
