import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { matchesTestName, type TestCaseResult } from "@specloop/shared";

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&");

const attr = (tag: string, name: string) => {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? decode(m[1]) : "";
};

/** Minimal JUnit XML parser: enough for vitest, jest-junit, pytest, node:test, dotnet junit logger, gotestsum. */
export function parseJUnit(xml: string): TestCaseResult[] {
  const results: TestCaseResult[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of xml.matchAll(re)) {
    const open = m[1];
    const body = m[3] ?? "";
    const classname = attr(open, "classname");
    const name = attr(open, "name");
    const full = classname && !["test", "tests"].includes(classname) && !name.startsWith(classname) ? `${classname} › ${name}` : name;
    let status: TestCaseResult["status"] = "passed";
    let message: string | undefined;
    const fail = body.match(/<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/);
    if (fail) {
      status = "failed";
      message = (attr(fail[2], "message") || decode(fail[3] ?? "")).trim().slice(0, 1500);
    } else if (/<skipped\b/.test(body)) {
      status = "skipped";
    }
    results.push({ name: full, status, message });
  }
  return results;
}

/** Visual Studio TRX (what `dotnet test --logger trx` writes without extra packages). */
export function parseTrx(xml: string): TestCaseResult[] {
  const results: TestCaseResult[] = [];
  const re = /<UnitTestResult\b([^>]*?)(\/>|>([\s\S]*?)<\/UnitTestResult>)/g;
  for (const m of xml.matchAll(re)) {
    const outcome = attr(m[1], "outcome");
    const status: TestCaseResult["status"] = outcome === "Passed" ? "passed" : /Failed|Error|Timeout|Aborted/.test(outcome) ? "failed" : "skipped";
    const msg = m[3]?.match(/<Message>([\s\S]*?)<\/Message>/)?.[1];
    results.push({ name: attr(m[1], "testName"), status, message: status === "failed" && msg ? decode(msg).trim().slice(0, 1500) : undefined });
  }
  return results;
}

/** Parses a JUnit or TRX report, whichever it is. */
export function parseTestReport(xml: string): TestCaseResult[] {
  return /<UnitTestResult\b/.test(xml) ? parseTrx(xml) : parseJUnit(xml);
}

/** A report file, or every .xml/.trx report in a folder (one per test project). */
export async function readReports(path: string): Promise<TestCaseResult[]> {
  if (!(await stat(path)).isDirectory()) return parseTestReport(await readFile(path, "utf8"));
  const files = (await readdir(path, { recursive: true })).filter((f) => /\.(xml|trx)$/i.test(f)).sort();
  return (await Promise.all(files.map(async (f) => parseTestReport(await readFile(join(path, f), "utf8"))))).flat();
}

/** The report entries of one test, by the name its label gives (see matchesTestName). */
export function resultsFor(results: TestCaseResult[], name: string): TestCaseResult[] {
  return results.filter((r) => matchesTestName(r.name, name));
}

/** Stable fingerprint of a failure, used for stall detection. */
export function failureSignature(results: TestCaseResult[], outputTail: string): string {
  const failed = results.filter((r) => r.status === "failed").map((r) => r.name).sort();
  const basis = failed.length
    ? failed.join("\n")
    : outputTail
        .split("\n")
        .slice(-30)
        .join("\n")
        .replace(/\d+(\.\d+)?\s*m?s\b/g, "") // durations
        .replace(/0x[0-9a-f]+/gi, "")
        .replace(/\d{2,}/g, "#");
  return createHash("sha1").update(basis).digest("hex").slice(0, 12);
}
