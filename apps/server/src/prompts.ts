import { presetOf, type AgentPhase, type Capability, type Change, type ChangeType, type Decision, type GateResult, type Project, type ReviewComment } from "@specloop/shared";
import type { EngineState } from "./db.js";
import { GATE_LABEL } from "./gates.js";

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
  /** Quality gate results of the latest Verify round (review only). */
  gates?: GateResult[];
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
Change type: ${presetOf(change.type).label}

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

/** The OS the tests run on, which tests have to work on, and what trips them up there. */
export function platformBlock(platform: NodeJS.Platform = process.platform): string {
  const name = platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : platform;
  const notes =
    platform === "win32"
      ? `
- A file that is open can't be read, moved, replaced or deleted by anyone else, the same process included, until it
  is closed: an exclusive lock really is exclusive. Close or dispose every stream, file handle and watcher before the
  code or the test touches that file again, and before cleaning up temporary folders.
- Paths use backslashes and drive letters, and are compared without regard to case; build them with the platform's
  path functions rather than by joining strings with "/".
- Line endings may be CRLF; don't compare raw file text against strings with "\\n" unless the code writes it that way.`
      : "";
  return `\n## Platform\nTests and commands run on ${name}, so they must pass there.${notes}\n`;
}

const NO_CODE = "Do NOT modify source code or tests in this phase; only write the OpenSpec artifacts named above.";

/**
 * The maintainer's code review as implement feedback: their overall note first, then the review summaries left on
 * the pull request, then each line comment with where it is and the line it was written on (a comment on a whole
 * file or a removed line has no line). GitHub comments name their author.
 */
export function reviewFeedback(
  note: string,
  comments: (Pick<ReviewComment, "file" | "line" | "lineText" | "body"> & Partial<Pick<ReviewComment, "source" | "author">>)[],
): string {
  const parts: string[] = [];
  if (note.trim()) parts.push(note.trim());
  const fromGithub = (c: (typeof comments)[number]) => c.source === "github";
  for (const c of comments.filter((c) => fromGithub(c) && !c.file)) parts.push(`From @${c.author || "ghost"} on the pull request:\n${c.body.trim()}`);
  for (const c of comments.filter((c) => c.file)) {
    const who = fromGithub(c) ? ` (from @${c.author || "ghost"} on GitHub)` : "";
    parts.push(
      c.line > 0
        ? `### ${c.file}:${c.line}${who}\n> ${c.lineText.trim() || "(empty line)"}\n\n${c.body.trim()}`
        : `### ${c.file}${who}\n\n${c.body.trim()}`,
    );
  }
  return parts.join("\n\n");
}

function gatesBlock(gates: GateResult[] | undefined) {
  if (!gates?.length) return "";
  const failing = gates.filter((g) => !g.passed && g.mode === "advisory");
  return `

## Quality gates (last Verify round)
${gates
  .map((g) => `- ${GATE_LABEL[g.gate]} \`${g.command}\`: ${g.passed ? "passed" : `failed (exit ${g.exitCode})`}, ${g.mode}${g.reason ? ` (${g.reason})` : ""}`)
  .join("\n")}${
    failing.length
      ? `\nAdvisory gates failed; they do not block on their own. Judge whether the change caused problems worth a blocking issue:\n${failing
          .map((g) => `### ${GATE_LABEL[g.gate]} output (tail)\n\`\`\`\n${g.outputTail.slice(-2500)}\n\`\`\``)
          .join("\n")}`
      : ""
  }`;
}

const NO_DELTAS = "This change type writes no delta specs (its OpenSpec change is marked `skip_specs`)";

/** What each change type adds to a step's job. A Feature adds nothing. */
const TYPE_RULES: Record<ChangeType, Partial<Record<AgentPhase, string>>> = {
  feature: {},
  bugfix: {
    propose: `This change fixes a bug. Describe the observed behaviour and the expected behaviour, how to reproduce it, and the suspected cause. List the capability whose behaviour is fixed under Capabilities.`,
    tasks: `This bugfix has no design step, so you also write the delta spec: \`specs/<capability>/spec.md\` with a scenario for the buggy case describing the correct behaviour (ADDED, or MODIFIED when the capability already exists in \`openspec/specs/\`). Write no design.md. The first task reproduces the bug with a test.`,
    tests: `This change fixes a bug: at least one test labelled \`new\` must reproduce the bug, so it FAILS on the current code. Without one the tests are sent back.`,
    implement: `Fix the root cause with the smallest change that does it. No unrelated refactors.`,
    review: `Check that the fix addresses the root cause, not just the symptom, and that the reproducing test really exercises the bug.`,
  },
  refactor: {
    propose: `This change is a refactor: state the structural goal. Observable behaviour must not change. List no capabilities: ${NO_DELTAS}.`,
    design: `${NO_DELTAS}: write \`design.md\` only, no \`specs/\`.`,
    tasks: `${NO_DELTAS}; don't write any.`,
    tests: `This change is a refactor: pin today's behaviour of the code being restructured. Every test is held to \`keeps\` and must PASS on the current code. ${NO_DELTAS}, so leave \`capability\` and \`requirement\` empty and put the task's acceptance criterion in \`criterion\`.`,
    implement: `This change is a refactor: no observable behaviour may change (outputs, errors, public interfaces, side effects).`,
    review: `This change is a refactor: any change in observable behaviour (outputs, errors, public interfaces, side effects) is a blocking issue.`,
  },
  upgrade: {
    propose: `This change is a dependency upgrade. Write a minimal proposal: the dependency, the version it goes from and the version it goes to, why, and the breaking changes found in its changelog or migration guide (use Context7 when it is available). List no capabilities; write no delta specs and no design: ${NO_DELTAS}.`,
    tasks: `This change is a dependency upgrade: tasks are bumping the dependency, fixing each breaking change found, and updating the lockfile. ${NO_DELTAS}; don't write any, and no design.md.`,
    tests: `This change is a dependency upgrade: pin the behaviour the project relies on from the dependency. Every test is held to \`keeps\` and must PASS before the bump. ${NO_DELTAS}, so leave \`capability\` and \`requirement\` empty and put the task's acceptance criterion in \`criterion\`.`,
    implement: `This change is a dependency upgrade: bump the dependency and fix what breaks, nothing else.`,
    review: `This change is a dependency upgrade: anything beyond the bump and the fixes it needs is a blocking issue.`,
  },
  spike: {
    explore: `This change is a spike: the exploration is the deliverable and nothing is built after it. Be concrete about the evidence (files, measurements, docs) and the approaches.`,
  },
};

/** The change type's instructions for one step, or "" (always "" for a Feature). */
export function typeBlock(type: ChangeType, phase: AgentPhase): string {
  const rule = TYPE_RULES[type]?.[phase];
  return rule ? `\n\n## ${presetOf(type).label}\n${rule}` : "";
}

export function buildPrompt(phase: AgentPhase, ctx: Ctx): string {
  return jobPrompt(phase, ctx) + typeBlock(ctx.change.type, phase);
}

function jobPrompt(phase: AgentPhase, ctx: Ctx): string {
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
${platformBlock()}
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
List every test file you created or modified in \`testFiles\`.

Label every test you wrote in \`tests\`, one entry per test:
- \`file\`: its repo-relative test file; \`name\`: the test's name exactly as the test runner reports it;
- \`capability\` and \`requirement\`: what it covers, as named in the change's delta specs; \`criterion\`: the acceptance criterion or scenario it checks;
- \`expectation\`: \`new\` when it checks behaviour this change adds (it must FAIL before implementation), \`keeps\` when it
  checks existing behaviour the change must not break (it must PASS before implementation).
Provide \`fileCommand\`: a shell command run from the repo root that runs ONLY the given test files, with \`{files}\`
standing for their space-separated, shell-quoted repo-relative paths, writing the same report as \`testCommand\` when it
can; an empty string if the stack cannot run single files.
Before the tests are locked, Specloop runs them in the worktree as it is now (no feature code) and checks each test
against its label: a \`new\` test that passes or is skipped, or a \`keeps\` test that fails, sends the tests back to you.
With a JUnit/TRX report each test is checked by name; without one, by running its file alone, so put \`new\` and
\`keeps\` tests in separate files when the project writes no report.${
        state.feedback ? `\n\n## Fix this first\n${state.feedback}` : ""
      }`;

    case "implement":
      return `${h}
${platformBlock()}
## Your job: implementation (iteration ${ctx.change.iteration})
Implement the tasks in \`${dir}/tasks.md\` following the delta specs and \`${dir}/design.md\`.

Locked test files (any edit is reverted automatically and wastes the attempt):
${state.testFiles.map((f) => `- ${f}`).join("\n") || "- (none)"}

Full test command: \`${state.testCommand}\`
While iterating, run only the locked acceptance tests and the tests nearest to the code you change (filter them, e.g.
\`dotnet test --filter\`, \`vitest run <files>\`, \`pytest <files>\`), building once per attempt. Specloop runs the full
suite itself, several times, right after you finish, so run it yourself at most once at the end. Fix the code, not the tests.
Tick each task in tasks.md (\`- [x]\`) as you complete it.

If, and only if, a locked test cannot pass with ANY correct implementation, report it in \`testDisputes\` (file, test
name, and the evidence: the failure, the line of the test at fault, what the spec says). For example, a test that
contradicts the spec, depends on something the platform doesn't allow, or checks something it can't observe.
Specloop then stops and asks the maintainer to rewrite the test or keep it. Don't dispute a test because it is hard
to pass, and still do your best on everything else. Leave \`testDisputes\` empty otherwise.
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
Use \`request_changes\` only for blocking issues. Put nits under severity "minor". Do not modify any files.${gatesBlock(ctx.gates)}`;
  }
}
