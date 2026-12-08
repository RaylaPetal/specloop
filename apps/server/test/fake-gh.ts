import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A stand-in `gh` put first on PATH: it logs its argv and answers each subcommand with the text of a file in
 * `<dir>/answers` (`issue-list`, `issue-view`, `issue-comment`, `pr-list`, `pr-create`, `api-comments`, `graphql`,
 * `pr-reviews`, `pr-state`), "" when there is none. `fail(key, stderr)` makes that subcommand print to stderr and
 * exit 1 (`*` fails every call).
 */
export function installFakeGh(dir: string) {
  const bin = join(dir, "bin");
  const answers = join(dir, "answers");
  const log = join(dir, "gh-calls.jsonl");
  mkdirSync(bin, { recursive: true });
  mkdirSync(answers, { recursive: true });
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
// Logged as --body <text>: what the user would see, however it was passed.
const bf = args.indexOf("--body-file");
if (bf >= 0) args.splice(bf, 2, "--body", fs.readFileSync(args[bf + 1], "utf8"));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const dir = ${JSON.stringify(answers)};
const key =
  args[0] === "--version" ? "version" :
  args[0] === "api" ? (args[1] === "graphql" ? "graphql" : "api-comments") :
  args[0] === "pr" && args[1] === "view" ? (args.includes("reviews") ? "pr-reviews" : "pr-state") :
  args[0] + "-" + args[1];
for (const f of ["fail-*", "fail-" + key]) {
  const p = path.join(dir, f);
  if (fs.existsSync(p)) { process.stderr.write(fs.readFileSync(p, "utf8")); process.exit(1); }
}
if (key === "version") { console.log("gh version 0.0.0-fake"); process.exit(0); }
if (key === "pr-create") {
  const url = "https://github.com/acme/demo/pull/7";
  fs.writeFileSync(path.join(dir, "pr-list"), JSON.stringify([{ url }]));
  console.log(url);
  process.exit(0);
}
const p = path.join(dir, key);
process.stdout.write(fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  if (!process.env.PATH?.startsWith(`${bin}:`)) process.env.PATH = `${bin}:${process.env.PATH}`;
  return {
    bin,
    answer: (key: string, text: string) => writeFileSync(join(answers, key), text),
    clear: (key: string) => rmSync(join(answers, key), { force: true }),
    fail: (key: string, stderr: string) => writeFileSync(join(answers, `fail-${key}`), stderr),
    unfail: (key: string) => rmSync(join(answers, `fail-${key}`), { force: true }),
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []),
    reset: () => rmSync(log, { force: true }),
  };
}

/** Fake `gh api …/comments --jq` output: one object per line. */
export const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
