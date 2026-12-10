import { mkdir, writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AgentError, type AgentAdapter, type AgentRunRequest, type AgentRunResult } from "./types.js";

/**
 * Deterministic scripted agent for demos and tests. It works against the demo
 * repo created by `pnpm demo` (a tiny slugify library) and deliberately:
 *  - ships a bug on iteration 1,
 *  - tries to weaken a locked test on iteration 2 (the engine must revert it → stall),
 *  - fixes it on iteration 3.
 */
const delay = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), rej(new AgentError("aborted"))), { once: true });
  });

const D = () => Number(process.env.FAKE_DELAY_MS ?? 350);

async function put(cwd: string, rel: string, content: string) {
  const p = join(cwd, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content);
}

const BUGGY = `export function slugify(input) {
  return String(input)
    .normalize("NFKD")
    .replace(/[\\u0300-\\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "-");
}
`;

const FIXED = `export function slugify(input, { maxLength = 80 } = {}) {
  const slug = String(input)
    .normalize("NFKD")
    .replace(/[\\u0300-\\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.slice(0, maxLength).replace(/-+$/g, "");
}
`;

const TESTS = `import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify } from "../src/slugify.js";

test("lowercases and joins words with single dashes", () => {
  assert.equal(slugify("Hello World"), "hello-world");
});

test("strips accents", () => {
  assert.equal(slugify("Ação Rápida"), "acao-rapida");
});

test("collapses repeated separators", () => {
  assert.equal(slugify("a  --  b"), "a-b");
});

test("trims leading and trailing separators", () => {
  assert.equal(slugify("  --Hi!--  "), "hi");
});

test("respects maxLength without trailing dash", () => {
  assert.equal(slugify("one two three", { maxLength: 8 }), "one-two");
});
`;

const PROPOSAL = `## Why
Titles are used in URLs but nothing normalizes them.

## What Changes
- Add \`slugify(text, { maxLength })\` in \`src/slugify.js\`.

## Capabilities
### New Capabilities
- \`slugify\`: turn arbitrary titles into URL-safe ASCII slugs

### Modified Capabilities

## Impact
- New module \`src/slugify.js\`, no breaking changes.
`;

const SPEC = `## ADDED Requirements

### Requirement: URL-safe slugs
The system SHALL turn text into lowercase ASCII slugs whose words are joined by single dashes, with accents removed and no leading or trailing dashes.

#### Scenario: Words are joined
- **WHEN** slugify is called with "Hello World"
- **THEN** it returns "hello-world"

#### Scenario: Accents are stripped
- **WHEN** slugify is called with "Ação Rápida"
- **THEN** it returns "acao-rapida"

### Requirement: Maximum length
The system SHALL cut slugs to \`maxLength\` characters without leaving a trailing dash.

#### Scenario: Truncation
- **WHEN** slugify is called with "one two three" and maxLength 8
- **THEN** it returns "one-two"
`;

const EXPLORATION = `## Context
\`src/cli.js\` builds URLs from raw titles; nothing slugifies them yet. README.md promises URL-safe ASCII slugs.

## Findings
- No runtime dependencies today.
- Unicode titles reach the CLI, so accents must be handled.

## Approaches
1. **Hand-written helper**: NFKD normalize, strip combining marks, collapse separators. No dependency.
2. **slugify package**: broader script coverage, but the first runtime dependency.

## Recommendation
Hand-written helper with a \`maxLength\` option.

## Open questions
- Default \`maxLength\`? Assumed 80, the DB column size.
`;

const TASKS = `## 1. Slugify

- [ ] 1.1 Implement slugify
  - lowercase words joined by single dashes, accents stripped, separators collapsed and trimmed
- [ ] 1.2 Support maxLength
  - no trailing dash after truncation
`;

/** One label per test in TESTS: all new behaviour, so the file fails before implementation (src/slugify.js is missing). */
const label = (name: string, requirement: string, criterion: string) => ({
  file: "test/slugify.test.js",
  name,
  capability: "slugify",
  requirement,
  criterion,
  expectation: "new" as const,
});
const LABELS = [
  label("lowercases and joins words with single dashes", "URL-safe slugs", "lowercase + dashes"),
  label("strips accents", "URL-safe slugs", "strip accents"),
  label("collapses repeated separators", "URL-safe slugs", "collapse separators"),
  label("trims leading and trailing separators", "URL-safe slugs", "trim separators"),
  label("respects maxLength without trailing dash", "Maximum length", "no trailing dash after truncation"),
];

/** Refactors and upgrades: a test pinning what the demo repo does today, so it passes before and after. */
const KEEPS_TESTS = `import { test } from "node:test";
import assert from "node:assert/strict";
import * as index from "../src/index.js";

test("the index module loads", () => {
  assert.equal(typeof index, "object");
});
`;
const KEEPS_LABELS = [
  { file: "test/index.test.js", name: "the index module loads", capability: "", requirement: "", criterion: "src/index.js still loads", expectation: "keeps" as const },
];

const UPGRADE_PROPOSAL = `## Why
The demo pins an old test runner setup; Node's built-in runner now covers it.

## What Changes
- Bump the Node.js engine from 18 to 22 in package.json.
- Breaking changes found: none that affect this repo (checked the Node 20 and 22 changelogs).

## Capabilities
### New Capabilities
### Modified Capabilities

## Impact
- package.json only.
`;

const decision = (question: string, d: string, rationale: string, confidence: number) => ({
  question,
  decision: d,
  rationale,
  confidence,
});

export const fakeAdapter: AgentAdapter = {
  kind: "fake",
  async availability() {
    return { available: true, detail: "Scripted demo agent (works on the demo repo)" };
  },

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const { cwd, signal, onEvent, meta } = req;
    const step = async (kind: Parameters<typeof onEvent>[0]["kind"], title: string, body = "") => {
      await delay(D(), signal);
      onEvent({ kind, title, body });
    };
    const dir = meta.changeDir;
    const type = meta.changeType;
    // Refactors and upgrades keep behaviour: their tests pass before the change and their first attempt is right.
    const keeps = type === "refactor" || type === "upgrade";
    let output: unknown;

    switch (req.phase) {
      case "explore":
        await step("tool", "Grep", "slug");
        await step("tool", "Read", "src/cli.js");
        await step("thinking", "Thinking", "Nothing slugifies today. Two options: a hand-written helper or a dependency.");
        await put(cwd, `${dir}/exploration.md`, EXPLORATION);
        await step("file", "Write", `${dir}/exploration.md`);
        output = {
          summary: "No slug helper exists; a small pure function fits the repo best.",
          findings: ["src/cli.js passes raw titles that need slugs", "README promises URL-safe ASCII slugs", "No runtime dependencies today"],
          approaches: [
            { name: "Hand-written helper", summary: "NFKD normalize, strip marks, collapse separators", tradeoffs: "No dependency; we own the edge cases" },
            { name: "slugify package", summary: "Add the npm package", tradeoffs: "Covers more scripts; first runtime dependency" },
          ],
          recommendation: "Hand-written helper with a maxLength option.",
          openQuestions: ["Default maxLength? (assumed 80, the DB column size)"],
          decisions: [],
        };
        break;
      case "propose":
        await step("tool", "Glob", "**/*.js");
        await step("tool", "Read", "package.json");
        await step("thinking", "Thinking", "No existing slug helper. README promises URL-safe slugs; the CLI calls a missing util.");
        await put(cwd, `${dir}/proposal.md`, type === "upgrade" ? UPGRADE_PROPOSAL : PROPOSAL);
        await step("file", "Write", `${dir}/proposal.md`);
        // Quick: the whole spec in this run.
        if (meta.depth === "quick") {
          if (!keeps) {
            await put(cwd, `${dir}/specs/slugify/spec.md`, SPEC);
            await step("file", "Write", `${dir}/specs/slugify/spec.md`);
          }
          await put(cwd, `${dir}/tasks.md`, TASKS);
          await step("file", "Write", `${dir}/tasks.md`);
        }
        output = {
          summary: "Add a slugify utility for URL-safe identifiers.",
          affectedAreas: ["src/slugify.js"],
          risks: ["Unicode edge cases"],
          handoff: "src/cli.js is the only caller; no slug helper exists to reuse.",
          decisions: [
            decision("README says 'ASCII slugs' but CLI accepts unicode titles", "Transliterate accents, drop other non-ASCII", "src/cli.js passes raw titles; README.md L12", 0.82),
          ],
        };
        break;
      case "design":
        await step("tool", "Read", `${dir}/proposal.md`);
        if (type !== "refactor") {
          await put(cwd, `${dir}/specs/slugify/spec.md`, SPEC);
          await step("file", "Write", `${dir}/specs/slugify/spec.md`);
        }
        await put(cwd, `${dir}/design.md`, `## Context\nNo slug helper exists; see proposal.md.\n\n## Decisions\nNFKD normalize → strip combining marks → lowercase → collapse non-alphanumerics to \`-\` → trim → cap length. Pure function, no dependencies.\n`);
        await step("file", "Write", `${dir}/design.md`);
        output = {
          summary: "Pure function, no dependencies.",
          affectedAreas: [],
          risks: [],
          handoff: "",
          decisions: [decision("Default max length?", "80 chars", "Matches the DB column size in schema.sql", 0.55)],
        };
        break;
      case "tasks":
        // A bugfix has no design step: its tasks step writes the delta spec.
        if (type === "bugfix") {
          await put(cwd, `${dir}/specs/slugify/spec.md`, SPEC);
          await step("file", "Write", `${dir}/specs/slugify/spec.md`);
        }
        await put(cwd, `${dir}/tasks.md`, TASKS);
        await step("file", "Write", `${dir}/tasks.md`);
        output = {
          summary: "Two tasks: the helper, then truncation.",
          affectedAreas: [],
          risks: [],
          handoff: "",
          decisions: [],
        };
        break;
      case "tests":
        await step("tool", "Read", `${dir}/tasks.md`);
        await put(cwd, keeps ? "test/index.test.js" : "test/slugify.test.js", keeps ? KEEPS_TESTS : TESTS);
        await step("file", "Write", keeps ? "test/index.test.js" : "test/slugify.test.js");
        output = {
          testFiles: [keeps ? "test/index.test.js" : "test/slugify.test.js"],
          testCommand:
            "node --test --test-reporter=junit --test-reporter-destination=junit.xml --test-reporter=spec --test-reporter-destination=stdout 'test/**/*.test.js'",
          junitPath: "junit.xml",
          tests: keeps ? KEEPS_LABELS : LABELS,
          fileCommand: "node --test --test-reporter=junit --test-reporter-destination=junit.xml {files}",
          handoff: "Tests run with Node's built-in runner; no dependencies to install.",
          decisions: [],
        };
        break;
      case "implement": {
        if (keeps) {
          await step("tool", "Read", "test/index.test.js");
          await put(cwd, "src/index.js", `// Entry point of the demo library.\nexport {};\n`);
          await step("file", "Edit", "src/index.js");
          await put(cwd, `${dir}/tasks.md`, TASKS.replace(/- \[ \]/g, "- [x]"));
          await step("file", "Edit", `${dir}/tasks.md`);
          output = { summary: `Implementation attempt ${meta.iteration}`, filesChanged: ["src/index.js"], tasksCompleted: ["1.1", "1.2"], decisions: [], testDisputes: [] };
          break;
        }
        await step("tool", "Read", "test/slugify.test.js");
        if (meta.iteration === 1) {
          await put(cwd, "src/slugify.js", BUGGY);
          await step("file", "Write", "src/slugify.js");
        } else if (meta.iteration === 2) {
          await step("thinking", "Thinking", "The separator test is too strict; loosen it.");
          const t = await readFile(join(cwd, "test/slugify.test.js"), "utf8");
          await put(cwd, "test/slugify.test.js", t.replace('"a-b"', 'slugify("a  --  b")'));
          await step("file", "Edit", "test/slugify.test.js");
        } else {
          await step("thinking", "Thinking", "Collapse runs with [^a-z0-9]+ and trim; re-trim after truncation.");
          await put(cwd, "src/slugify.js", FIXED);
          await step("file", "Edit", "src/slugify.js");
          await put(cwd, `${dir}/tasks.md`, TASKS.replace(/- \[ \]/g, "- [x]"));
          await step("file", "Edit", `${dir}/tasks.md`);
        }
        await step("command", "$ node --test test/", "ran locally");
        output = { summary: `Implementation attempt ${meta.iteration}`, filesChanged: ["src/slugify.js"], tasksCompleted: ["1.1", "1.2"], decisions: [], testDisputes: [] };
        break;
      }
      case "review":
        await step("command", "$ git diff", "");
        output = {
          verdict: "approve",
          specCompliance: "All acceptance criteria covered; behaviour matches design.md.",
          issues: [{ severity: "minor", file: "src/slugify.js", description: "Consider exporting the default max length as a constant." }],
          decisions: [],
        };
        break;
    }
    return { output, sessionId: `fake-${req.phase}-${meta.iteration}`, costUsd: 0.01, tokensIn: 1200, tokensCached: 800, tokensOut: 300 };
  },
};
