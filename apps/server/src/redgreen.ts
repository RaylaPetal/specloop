import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { presetOf, typeTestIssues, type ChangeType, type TestCaseResult, type TestCheck, type TestExpectation, type TestLabel } from "@specloop/shared";
import { readReports, resultsFor } from "./junit.js";
import { sh, TEST_TIMEOUT_MS } from "./shell.js";

/**
 * Red-before-green: compares each labelled test's result before implementation with its expectation. A test with
 * entries in the report is judged by them; one without is judged by running its file alone (`fileFails`: file →
 * exit code ≠ 0), and stays `unchecked` when that wasn't possible. Pure: the runner passes the results in.
 * No labels at all (the tests phase wrote test files without labelling them) is one synthetic mismatch.
 */
export function judge(
  labels: TestLabel[],
  expectationOf: (l: TestLabel) => TestExpectation,
  report: TestCaseResult[] | null,
  fileFails: Map<string, boolean> | null,
): TestCheck[] {
  if (!labels.length)
    return [{ file: "", name: "(no labels)", expectation: "new", result: "mismatch", by: "none", reason: "no tests labelled: return one label per test you wrote in `tests`" }];

  const byFile = new Map<string, TestExpectation[]>();
  for (const l of labels) byFile.set(l.file, [...(byFile.get(l.file) ?? []), expectationOf(l)]);

  return labels.map((l): TestCheck => {
    const expectation = expectationOf(l);
    const base = { file: l.file, name: l.name, expectation };
    const matches = report ? resultsFor(report, l.name) : [];
    if (matches.length) {
      const passed = matches.some((m) => m.status === "passed");
      const failed = matches.some((m) => m.status === "failed");
      if (!passed && !failed) return { ...base, by: "test", result: "mismatch", reason: "skipped, proves nothing" };
      if (expectation === "new")
        return passed
          ? { ...base, by: "test", result: "mismatch", reason: "passes without the feature" }
          : { ...base, by: "test", result: "met", reason: "" };
      return matches.every((m) => m.status === "passed")
        ? { ...base, by: "test", result: "met", reason: "" }
        : { ...base, by: "test", result: "mismatch", reason: "existing behaviour it should confirm fails before implementation" };
    }

    const fails = fileFails?.get(l.file);
    if (fails === undefined)
      return { ...base, by: "none", result: "unchecked", reason: "no result in the report and no command to run its file alone" };
    const kinds = new Set(byFile.get(l.file));
    if (kinds.size > 1) {
      // Mixed file: it must fail (new behaviour is missing), which can't show that its kept tests pass.
      if (expectation === "new")
        return fails
          ? { ...base, by: "file", result: "met", reason: "" }
          : { ...base, by: "file", result: "mismatch", reason: "file passes without the feature" };
      return fails
        ? { ...base, by: "file", result: "unconfirmed", reason: "its file fails because of the new tests, so this test can't be shown to pass" }
        : { ...base, by: "file", result: "met", reason: "" };
    }
    if (expectation === "new")
      return fails ? { ...base, by: "file", result: "met", reason: "" } : { ...base, by: "file", result: "mismatch", reason: "file passes without the feature" };
    return fails ? { ...base, by: "file", result: "mismatch", reason: "file fails before implementation" } : { ...base, by: "file", result: "met", reason: "" };
  });
}

/**
 * The change type's rules on top of the per-test checks: a kept test of a refactor or upgrade that fails says why in
 * the type's words, and a problem with the labels as a whole (a bugfix without a `new` test) is one more mismatch.
 */
export function withTypeRules(type: ChangeType, labels: TestLabel[], checks: TestCheck[]): TestCheck[] {
  const preset = presetOf(type);
  const typed =
    preset.testExpectation === "all-keeps"
      ? checks.map((c) =>
          c.result === "mismatch" && c.expectation === "keeps" && c.reason !== "skipped, proves nothing"
            ? { ...c, reason: `${preset.label.toLowerCase()} tests must pass on the current code` }
            : c,
        )
      : checks;
  const issues = labels.length ? typeTestIssues(type, labels) : [];
  return [
    ...typed,
    ...issues.map((reason): TestCheck => ({ file: "", name: "(reproducing test)", expectation: "new", result: "mismatch", by: "none", reason })),
  ];
}

/**
 * Shell-quotes repo-relative paths for `{files}`: single quotes for bash; double quotes for cmd.exe, with forward
 * slashes (which every test runner accepts on Windows) instead of backslashes that JSON-style escaping would double.
 */
export function quoteFiles(files: string[], platform: NodeJS.Platform = process.platform): string {
  const q = (f: string) =>
    platform === "win32" ? `"${f.replace(/\\/g, "/").replace(/"/g, "")}"` : `'${f.replace(/'/g, `'\\''`)}'`;
  return files.map(q).join(" ");
}

export interface RedGreenInput {
  cwd: string;
  labels: TestLabel[];
  expectationOf: (l: TestLabel) => TestExpectation;
  /** Test files the tests phase wrote (with or without labels). */
  testFiles: string[];
  testCommand: string;
  /** Runs only the given files (`{files}`); "" when the stack can't. */
  fileCommand: string;
  junitPath: string;
  signal: AbortSignal;
  /** Called before each command, for the activity feed. */
  onCommand?: (command: string) => void;
}

/**
 * Runs the new tests in the worktree as it is (tests written, no feature code) and judges them: one main run
 * (`fileCommand` with every labelled file, else the full test command), then each file with a label the report
 * doesn't cover, alone. Returns no checks when aborted; the caller checks the signal.
 */
export async function runRedGreen(i: RedGreenInput): Promise<{ checks: TestCheck[]; report: TestCaseResult[] | null }> {
  if (!i.labels.length) return { checks: i.testFiles.length ? judge([], i.expectationOf, null, null) : [], report: null };
  const files = [...new Set(i.labels.map((l) => l.file))];
  const junit = i.junitPath ? join(i.cwd, i.junitPath) : "";
  const run = async (command: string) => {
    if (junit) await rm(junit, { force: true, recursive: true });
    i.onCommand?.(command);
    const r = await sh(command, { cwd: i.cwd, signal: i.signal, timeoutMs: TEST_TIMEOUT_MS });
    let results: TestCaseResult[] = [];
    if (junit && existsSync(junit)) {
      results = await readReports(junit).catch(() => []);
      await rm(junit, { force: true, recursive: true });
    }
    return { code: r.code, results };
  };

  const fileCommand = i.fileCommand.trim();
  const main = await run(fileCommand ? fileCommand.replaceAll("{files}", quoteFiles(files)) : i.testCommand);
  if (i.signal.aborted) return { checks: [], report: null };
  const report = main.results.length ? main.results : null;

  let fileFails: Map<string, boolean> | null = null;
  if (fileCommand) {
    fileFails = new Map();
    const unmatched = files.filter((f) => i.labels.some((l) => l.file === f && !(report && resultsFor(report, l.name).length)));
    for (const f of unmatched) {
      const r = await run(fileCommand.replaceAll("{files}", quoteFiles([f])));
      if (i.signal.aborted) return { checks: [], report: null };
      fileFails.set(f, r.code !== 0);
    }
  }
  return { checks: judge(i.labels, i.expectationOf, report, fileFails), report };
}
