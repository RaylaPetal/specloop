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
    let output: unknown;

    switch (req.phase) {
      case "propose":
        await step("tool", "Glob", "**/*.js");
        await step("tool", "Read", "package.json");
        await step("thinking", "Thinking", "No existing slug helper. README promises URL-safe slugs; the CLI calls a missing util.");
        await put(cwd, `${dir}/proposal.md`, `# Proposal: ${meta.changeSlug}\n\n## Why\nTitles are used in URLs but nothing normalizes them.\n\n## What changes\n- Add \`slugify(text, { maxLength })\` in \`src/slugify.js\`.\n\n## Impact\n- New module, no breaking changes.\n`);
        await step("file", "Write", `${dir}/proposal.md`);
        output = {
          summary: "Add a slugify utility for URL-safe identifiers.",
          affectedAreas: ["src/slugify.js"],
          risks: ["Unicode edge cases"],
          decisions: [
            decision("README says 'ASCII slugs' but CLI accepts unicode titles", "Transliterate accents, drop other non-ASCII", "src/cli.js passes raw titles; README.md L12", 0.82),
          ],
        };
        break;
      case "design":
        await step("tool", "Read", `${dir}/proposal.md`);
        await put(cwd, `${dir}/design.md`, `# Design\n\nNFKD normalize → strip combining marks → lowercase → collapse non-alphanumerics to \`-\` → trim → cap length.\n`);
        await step("file", "Write", `${dir}/design.md`);
        output = {
          summary: "Pure function, no dependencies.",
          decisions: [decision("Default max length?", "80 chars", "Matches the DB column size in schema.sql", 0.55)],
        };
        break;
      case "tasks":
        await put(cwd, `${dir}/tasks.md`, `# Tasks\n\n- [ ] T1 Implement slugify\n- [ ] T2 Support maxLength\n`);
        await step("file", "Write", `${dir}/tasks.md`);
        output = {
          tasks: [
            { id: "T1", title: "Implement slugify", acceptanceCriteria: ["lowercase + dashes", "strip accents", "collapse separators", "trim separators"] },
            { id: "T2", title: "Support maxLength", acceptanceCriteria: ["no trailing dash after truncation"] },
          ],
          decisions: [],
        };
        break;
      case "tests":
        await step("tool", "Read", `${dir}/tasks.md`);
        await put(cwd, "test/slugify.test.js", TESTS);
        await step("file", "Write", "test/slugify.test.js");
        output = {
          testFiles: ["test/slugify.test.js"],
          testCommand:
            "node --test --test-reporter=junit --test-reporter-destination=junit.xml --test-reporter=spec --test-reporter-destination=stdout 'test/**/*.test.js'",
          junitPath: "junit.xml",
          coverage: [{ criterion: "collapse separators", tests: ["collapses repeated separators"] }],
          decisions: [],
        };
        break;
      case "implement": {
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
        }
        await step("command", "$ node --test test/", "ran locally");
        output = { summary: `Implementation attempt ${meta.iteration}`, filesChanged: ["src/slugify.js"], tasksCompleted: ["T1", "T2"], decisions: [] };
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
    return { output, sessionId: `fake-${req.phase}-${meta.iteration}`, costUsd: 0.01, tokensIn: 1200, tokensOut: 300 };
  },
};
