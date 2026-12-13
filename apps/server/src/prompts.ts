import { AGENT_ROLE_INFO, presetOf, type AgentPhase, type AgentRole, type Capability, type Change, type ChangeType, type Decision, type Depth, type GateResult, type Project, type ReviewComment } from "@specloop/shared";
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

/**
 * A step's system prompt: Specloop's, then the maintainer's standing instructions for the agent and its skills. Skills
 * are listed by path rather than loaded, the same for Claude and Codex.
 */
export function systemPromptFor(role: AgentRole, p: { global: string; project: string; skills: { name: string; description: string; path: string }[] }): string {
  const parts = [SYSTEM_PROMPT];
  if (p.global || p.project)
    parts.push(
      [
        `## Maintainer's standing instructions for the ${AGENT_ROLE_INFO[role].label.toLowerCase()}`,
        p.global,
        p.project && p.global ? `### For this project (these win where they disagree with the above)\n${p.project}` : p.project,
        "Follow them in how you do the job. They don't change the pipeline's rules: locked tests stay as they are, a read-only step changes nothing, and the answer has the required format.",
      ]
        .filter(Boolean)
        .join("\n\n"),
    );
  if (p.skills.length)
    parts.push(
      `## Skills\nGuides for particular kinds of work. When one fits what you are doing, read its file first and follow it; leave the others.\n${p.skills
        .map((s) => `- **${s.name}**${s.description ? `: ${s.description.replace(/\s+/g, " ").slice(0, 400)}` : ""} (\`${s.path}\`)`)
        .join("\n")}`,
    );
  return parts.join("\n\n");
}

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
  /** The change's documents, ready for the prompt (tests, implement and review; see context.ts). */
  docs?: string;
  /** The change's diff or its changed files, ready for the prompt (review only). */
  diff?: string;
  /** Documents this spec step writes that are already in the change's folder, from an earlier pass. */
  existing?: string[];
  /** The step continues the previous spec step's session, so it already knows its notes. */
  continued?: boolean;
  /** The reviewer's latest request for changes (review only): the review is a follow-up of it. */
  previousReview?: PreviousReview;
}

export interface PreviousReview {
  issues: { file: string; description: string }[];
  /** How many times the reviewer has sent the change back so far. */
  round: number;
}

/** Steps whose notes are about the spec; each replaces the one before. */
const SPEC_NOTES: AgentPhase[] = ["tasks", "design", "propose"];

/** Notes the earlier steps left. `without` is the step being run: its own old notes are no news to it. */
function notesBlock({ state, continued }: Ctx, without?: AgentPhase) {
  if (continued) return "";
  const spec = SPEC_NOTES.filter((p) => p !== without).map((p) => state.handoff[p]).find((n) => n?.trim());
  const notes = [spec, without === "tests" ? "" : state.handoff.tests].filter((n): n is string => !!n?.trim());
  return notes.length ? `\n## Notes from the earlier steps\n${notes.map((n) => n.trim()).join("\n\n")}\n` : "";
}

function existingBlock({ existing, state }: Ctx, dir: string) {
  if (!existing?.length || state.feedback) return "";
  return `\n\n## Documents already written\n${existing.map((f) => `- \`${dir}/${f}\``).join("\n")}\nThey are your starting point (they may include the maintainer's edits): read them, keep what is right and improve the rest instead of starting over.`;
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

/** What each change type adds to the spec run of a Quick change, which writes every document. */
const QUICK_SPEC_RULES: Partial<Record<ChangeType, string>> = {
  bugfix: `This change fixes a bug. In the proposal describe the observed behaviour and the expected behaviour, how to reproduce it, and the suspected cause, and list the capability whose behaviour is fixed. The delta spec has a scenario for the buggy case describing the correct behaviour. Write no design.md. The first task reproduces the bug with a test.`,
  refactor: `This change is a refactor: state the structural goal. Observable behaviour must not change. List no capabilities: ${NO_DELTAS}.`,
  upgrade: `This change is a dependency upgrade: the proposal names the dependency, the version it goes from and the version it goes to, why, and the breaking changes found in its changelog or migration guide (use Context7 when it is available). List no capabilities; write no delta specs and no design.md: ${NO_DELTAS}. Tasks are bumping the dependency, fixing each breaking change found, and updating the lockfile.`,
};

/** The change type's instructions for one step, or "" (always "" for a Feature). */
export function typeBlock(type: ChangeType, phase: AgentPhase, depth: Depth = "full"): string {
  const rule = depth === "quick" && phase === "propose" ? QUICK_SPEC_RULES[type] : TYPE_RULES[type]?.[phase];
  return rule ? `\n\n## ${presetOf(type).label}\n${rule}` : "";
}

export function buildPrompt(phase: AgentPhase, ctx: Ctx): string {
  return jobPrompt(phase, ctx) + typeBlock(ctx.change.type, phase, ctx.change.depth);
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
      if (ctx.change.depth === "quick") return quickSpecPrompt(ctx, h, dir);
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
      }${existingBlock(ctx, dir)}`;

    case "design":
      return `${h}${notesBlock(ctx, phase)}
## Your job: delta specs and technical design
Read \`${dir}/proposal.md\`, then study the code it touches.
1. Write one delta spec per capability listed in the proposal at \`${dir}/specs/<capability>/spec.md\`
   (## ADDED / MODIFIED / REMOVED Requirements, each requirement with at least one "#### Scenario:" in WHEN/THEN form).
   Scenarios become the acceptance tests later, so make them concrete and testable.
2. Write \`${dir}/design.md\`: approach, files and modules to change, interfaces, error handling, alternatives.
If the proposal conflicts with the codebase, the design wins and you must say so in a decision. ${NO_CODE}${existingBlock(ctx, dir)}`;

    case "tasks":
      return `${h}${notesBlock(ctx, phase)}
## Your job: task breakdown
Read the proposal, delta specs and design. Write \`${dir}/tasks.md\` in OpenSpec format (numbered \`## N.\` groups of
\`- [ ] N.M\` checkboxes). Every task needs concrete acceptance criteria an automated test can check, traced to the
spec scenarios, as indented lines under it. Don't repeat the tasks in the JSON. ${NO_CODE}${
        state.feedback ? `\n\n## Fix this first\n${state.feedback}` : ""
      }${existingBlock(ctx, dir)}`;

    case "tests":
      return `${h}${ctx.docs ?? ""}${notesBlock(ctx, phase)}
${platformBlock()}
## Your job: acceptance tests (written BEFORE implementation)
Write automated tests that encode every scenario of the delta specs and every acceptance criterion in tasks.md,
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
      return `${h}${ctx.docs ?? ""}${notesBlock(ctx)}
${platformBlock()}
## Your job: implementation (iteration ${ctx.change.iteration})
${state.startedOutside ? "Part of this change was implemented before: the ticked tasks (`- [x]`) in tasks.md are done. Check that code quickly, then continue with the unticked ones.\n" : ""}Implement the tasks in \`${dir}/tasks.md\` following the delta specs and the design, when it has them.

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
      if (ctx.previousReview?.issues.length) return followUpReviewPrompt(ctx, h, dir, ctx.previousReview);
      return `${h}${ctx.docs ?? ""}${notesBlock(ctx)}${ctx.diff ?? ""}
## Your job: review (read-only)
Review the full change (\`git diff ${ctx.baseCommit}...HEAD\`) against the change's proposal, delta specs, design and tasks.
Open other files only where the diff alone doesn't settle a question.
The locked acceptance tests already pass consistently. Check for:
- spec scenarios or acceptance criteria that are not really satisfied, or satisfied only for the tested inputs;
- tests that were weakened, skipped or special-cased in production code;
- scope creep, dead code, security problems, broken conventions, missing error handling.
Use \`request_changes\` only for blocking issues. Put nits under severity "minor". Do not modify any files.

This is the only full review the change gets: find every blocking issue now. Go through each requirement and scenario
of the delta specs, and each changed file, before you answer; don't stop at the first problems you find. Later rounds
only check that the issues you report were fixed and that the fixes broke nothing, so code you don't flag now is
accepted as it is.${gatesBlock(ctx.gates)}`;
  }
}

/**
 * A review after the reviewer asked for changes: check its own earlier issues and the code changed since, and leave
 * the code it already accepted alone. A fresh full review each round finds new things every time and never settles.
 */
function followUpReviewPrompt(ctx: Ctx, h: string, dir: string, prev: PreviousReview): string {
  return `${h}${ctx.diff ?? ""}
## Your job: follow-up review, round ${prev.round + 1} (read-only)
You reviewed this change before and asked for these blocking fixes:
${prev.issues.map((i) => `- [${i.file}] ${i.description}`).join("\n")}

The implement agent has worked on them since. The change's documents are in \`${dir}/\`; open them only if a question needs them.
Your job is to check those fixes, not to review the change again:
1. For each issue above, check whether it is fixed. One that isn't is still blocking: report it again.
2. Check that the code changed since your last review didn't break something while fixing them. A problem that change
   introduces is blocking.
Nothing else is blocking. The rest of the change you already reviewed and accepted: something new you notice there,
however serious it looks, goes under severity "minor", for the maintainer to judge.
Approve once the issues above are fixed and the fixes broke nothing. Do not modify any files.${gatesBlock(ctx.gates)}`;
}

/** The spec run of a Quick change: every document the type needs, in one go. */
function quickSpecPrompt(ctx: Ctx, h: string, dir: string): string {
  const { state, change } = ctx;
  const preset = presetOf(change.type);
  const deltas = preset.deltaSpecs !== "none";
  const design = !preset.skip.includes("design");
  const docs = ["proposal", ...(deltas ? ["delta specs"] : []), "tasks"].join(", ");
  return `${h}${relatedBlock(ctx.related)}
## Your job: the whole spec, in one go
This is a small change. Read only what you need to place it in the codebase, then write its documents following the
OpenSpec instructions above:
${[
  `\`${dir}/proposal.md\`: Why, What Changes, Capabilities, Impact. At most one page.`,
  ...(deltas
    ? [
        `\`${dir}/specs/<capability>/spec.md\`, one delta spec per capability listed in the proposal (## ADDED / MODIFIED / REMOVED Requirements, each requirement with at least one "#### Scenario:" in WHEN/THEN form). Scenarios become the acceptance tests later, so make them concrete and testable.`,
      ]
    : []),
  ...(design ? [`\`${dir}/design.md\`, ONLY if there is a real technical decision to record. Most small changes have none: then don't write the file.`] : []),
  `\`${dir}/tasks.md\`: at most 8 tasks in numbered \`## N.\` groups of \`- [ ] N.M\` checkboxes, with the acceptance criteria an automated test can check as indented lines under each.`,
]
  .map((l, i) => `${i + 1}. ${l}`)
  .join("\n")}
Resolve conflicts between the request, the existing specs and the current code in decisions.
A human may review this before anything is built: keep it short and plain, and put \`summary\` in one or two sentences.
Don't repeat the documents in the JSON. ${NO_CODE}${
    state.feedback
      ? state.feedbackFrom === "validation"
        ? `\n\n## Fix this first\n${state.feedback}`
        : `\n\n## The maintainer asked for changes to the spec\nRevise the existing documents together (${docs}), so they address all of this and still agree with each other. They may include the maintainer's own edits; keep them:\n${state.feedback}`
      : ""
  }${existingBlock(ctx, dir)}`;
}
