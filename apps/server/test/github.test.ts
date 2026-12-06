import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFakeGh, jsonl } from "./fake-gh.js";

const root = mkdtempSync(join(tmpdir(), "specloop-github-test-"));
process.env.SPECLOOP_DATA = root;
const gh = installFakeGh(root);

const { listIssues, getIssue, commentOnIssue, fetchPrFeedback } = await import("../src/github.js");
const { PrError } = await import("../src/pr.js");

const repo = root;
const PR = "https://github.com/acme/demo/pull/7";

describe("issues", () => {
  it("lists open issues, with --search only when a query is given", async () => {
    gh.reset();
    gh.answer(
      "issue-list",
      JSON.stringify([{ number: 42, title: "Slugs drop accents", labels: [{ name: "bug" }, { name: "good first issue" }], url: "https://github.com/acme/demo/issues/42", updatedAt: "2026-11-01T10:00:00Z" }]),
    );
    expect(await listIssues(repo)).toEqual([
      { number: 42, title: "Slugs drop accents", labels: ["bug", "good first issue"], url: "https://github.com/acme/demo/issues/42", updatedAt: "2026-11-01T10:00:00Z" },
    ]);
    await listIssues(repo, "  accents ");
    expect(gh.calls()).toEqual([
      ["issue", "list", "--state", "open", "--limit", "50", "--json", "number,title,labels,url,updatedAt"],
      ["issue", "list", "--state", "open", "--limit", "50", "--json", "number,title,labels,url,updatedAt", "--search", "accents"],
    ]);
  });

  it("composes the request from the body, the comments with their authors, then the link", async () => {
    gh.reset();
    gh.answer(
      "issue-view",
      JSON.stringify({
        number: 42,
        title: "Slugs drop accents",
        body: "slugify('Café') returns 'caf'.\n",
        url: "https://github.com/acme/demo/issues/42",
        comments: [
          { author: { login: "ana" }, body: "Same for ñ." },
          { author: { login: "bo" }, body: "Should map to ASCII." },
        ],
      }),
    );
    const issue = await getIssue(repo, 42);
    expect(gh.calls()).toEqual([["issue", "view", "42", "--json", "number,title,body,url,comments"]]);
    expect(issue).toEqual({
      number: 42,
      title: "Slugs drop accents",
      url: "https://github.com/acme/demo/issues/42",
      request:
        "slugify('Café') returns 'caf'.\n\n## Comments on the issue\n\n**@ana:** Same for ñ.\n\n**@bo:** Should map to ASCII.\n\nGitHub issue #42: https://github.com/acme/demo/issues/42",
    });
  });

  it("comments on an issue", async () => {
    gh.reset();
    await commentOnIssue(repo, 42, "Work started");
    expect(gh.calls()).toEqual([["issue", "comment", "42", "--body", "Work started"]]);
  });
});

describe("pull request feedback", () => {
  it("reads line comments and summaries, skipping resolved threads and empty reviews", async () => {
    gh.reset();
    gh.answer(
      "api-comments",
      jsonl([
        { id: 101, path: "src/slugify.js", line: 12, original_line: 12, side: "RIGHT", subject_type: "line", body: "Trim first", diff_hunk: "@@ -1,3 +1,12 @@\n context\n+  return s.trim();", user: "ana", created_at: "2026-11-02T10:00:00Z" },
        { id: 102, path: "src/slugify.js", line: null, original_line: 5, side: "RIGHT", subject_type: "line", body: "Outdated one", diff_hunk: "@@ -1 +1,5 @@\n+  const x = 1;", user: "bo", created_at: "2026-11-02T10:01:00Z" },
        { id: 103, path: "src/old.js", line: 4, original_line: 4, side: "LEFT", subject_type: "line", body: "Why remove this?", diff_hunk: "@@ -1,4 +1 @@\n-gone", user: "ana", created_at: "2026-11-02T10:02:00Z" },
        { id: 104, path: "src/slugify.js", line: 3, original_line: 3, side: "RIGHT", subject_type: "line", body: "Resolved already", diff_hunk: "@@\n+x", user: "ana", created_at: "2026-11-02T10:03:00Z" },
        { id: 105, path: "README.md", line: null, original_line: null, side: null, subject_type: "file", body: "Document it", diff_hunk: "@@\n+x", user: "cy", created_at: "2026-11-02T10:04:00Z" },
      ]),
    );
    gh.answer(
      "graphql",
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [
                  { isResolved: true, comments: { nodes: [{ databaseId: 104 }] } },
                  { isResolved: false, comments: { nodes: [{ databaseId: 101 }] } },
                ],
              },
            },
          },
        },
      }),
    );
    // `--jq select(.body != "")` already drops the approval with no text; a blank body is dropped too.
    gh.answer(
      "pr-reviews",
      jsonl([
        { id: "PRR_1", author: "ana", body: "Please add tests for empty input", state: "CHANGES_REQUESTED", submittedAt: "2026-11-02T11:00:00Z" },
        { id: "PRR_2", author: "bo", body: "  ", state: "APPROVED", submittedAt: "2026-11-02T11:01:00Z" },
      ]),
    );

    const { comments } = await fetchPrFeedback(repo, PR);
    expect(comments).toEqual([
      { githubId: "comment:101", file: "src/slugify.js", line: 12, lineText: "  return s.trim();", body: "Trim first", author: "ana", createdAt: Date.parse("2026-11-02T10:00:00Z") },
      { githubId: "comment:102", file: "src/slugify.js", line: 5, lineText: "  const x = 1;", body: "Outdated one", author: "bo", createdAt: Date.parse("2026-11-02T10:01:00Z") },
      { githubId: "comment:103", file: "src/old.js", line: 0, lineText: "", body: "Why remove this?", author: "ana", createdAt: Date.parse("2026-11-02T10:02:00Z") },
      { githubId: "comment:105", file: "README.md", line: 0, lineText: "", body: "Document it", author: "cy", createdAt: Date.parse("2026-11-02T10:04:00Z") },
      { githubId: "review:PRR_1", file: "", line: 0, lineText: "", body: "Please add tests for empty input", author: "ana", createdAt: Date.parse("2026-11-02T11:00:00Z") },
    ]);

    const [api, graphql, reviews] = gh.calls();
    expect(api).toEqual([
      "api",
      "--hostname",
      "github.com",
      "--paginate",
      "repos/acme/demo/pulls/7/comments?per_page=100",
      "--jq",
      ".[] | {id, path, line, original_line, side, subject_type, body, diff_hunk, user: .user.login, created_at}",
    ]);
    expect(graphql.slice(0, 10)).toEqual(["api", "graphql", "--hostname", "github.com", "-F", "owner=acme", "-F", "name=demo", "-F", "number=7"]);
    expect(graphql[10]).toBe("-f");
    expect(graphql[11]).toMatch(/^query=query\(\$owner:String!,\$name:String!,\$number:Int!\)\{repository.*reviewThreads\(first:100\)\{nodes\{isResolved comments\(first:100\)\{nodes\{databaseId\}/);
    expect(reviews).toEqual(["pr", "view", PR, "--json", "reviews", "--jq", '.reviews[] | select(.body != "") | {id, author: .author.login, body, state, submittedAt}']);
  });

  it("refuses a URL that isn't a pull request", async () => {
    await expect(fetchPrFeedback(repo, "https://example.com/x")).rejects.toBeInstanceOf(PrError);
  });
});

describe("without a usable gh", () => {
  it("says gh is missing when it isn't on PATH", async () => {
    const saved = process.env.PATH;
    const empty = join(root, "empty-bin");
    mkdirSync(empty, { recursive: true });
    process.env.PATH = empty;
    try {
      for (const call of [() => listIssues(repo), () => getIssue(repo, 1), () => commentOnIssue(repo, 1, "x"), () => fetchPrFeedback(repo, PR)]) {
        const err = await call().catch((e) => e);
        expect(err).toBeInstanceOf(PrError);
        expect(err.message).toMatch(/^GitHub CLI \(gh\) not found/);
      }
    } finally {
      process.env.PATH = saved;
    }
  });

  it("says to log in when gh is logged out", async () => {
    gh.fail("*", "not logged in\n");
    try {
      for (const call of [() => listIssues(repo), () => getIssue(repo, 1), () => commentOnIssue(repo, 1, "x"), () => fetchPrFeedback(repo, PR)]) {
        const err = await call().catch((e) => e);
        expect(err).toBeInstanceOf(PrError);
        expect(err.message).toMatch(/^GitHub CLI is not logged in/);
      }
    } finally {
      gh.unfail("*");
    }
  });
});
