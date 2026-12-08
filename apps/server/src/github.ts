// Every GitHub call Specloop makes besides pushing and opening the PR (pr.ts): issues for the New change form,
// comments on a change's issue, and the review comments of its pull request. All go through `gh` (pr.ts), so a
// missing or logged-out CLI reads the same everywhere.
import type { IssueSummary } from "@specloop/shared";
import { gh, ghWithBody, PrError } from "./pr.js";

/** The project's open issues, newest activity first as gh lists them; `search` filters with GitHub's search. */
export async function listIssues(repo: string, search = ""): Promise<IssueSummary[]> {
  const args = ["issue", "list", "--state", "open", "--limit", "50", "--json", "number,title,labels,url,updatedAt"];
  if (search.trim()) args.push("--search", search.trim());
  const raw = JSON.parse((await gh(repo, args)) || "[]") as { number: number; title: string; labels?: { name: string }[]; url: string; updatedAt: string }[];
  return raw.map((i) => ({ number: i.number, title: i.title, labels: (i.labels ?? []).map((l) => l.name), url: i.url, updatedAt: i.updatedAt }));
}

/** One issue, with the request a change started from it gets: body, comments with their authors, then a link. */
export async function getIssue(repo: string, n: number): Promise<{ number: number; title: string; url: string; request: string }> {
  const raw = JSON.parse(await gh(repo, ["issue", "view", String(n), "--json", "number,title,body,url,comments"])) as {
    number: number;
    title: string;
    body?: string;
    url: string;
    comments?: { author?: { login?: string } | null; body?: string }[];
  };
  const parts: string[] = [];
  if (raw.body?.trim()) parts.push(raw.body.trim());
  const comments = (raw.comments ?? []).filter((c) => c.body?.trim());
  if (comments.length) parts.push(["## Comments on the issue", ...comments.map((c) => `**@${c.author?.login || "ghost"}:** ${c.body!.trim()}`)].join("\n\n"));
  parts.push(`GitHub issue #${raw.number}: ${raw.url}`);
  return { number: raw.number, title: raw.title, url: raw.url, request: parts.join("\n\n") };
}

export async function commentOnIssue(repo: string, n: number, body: string): Promise<void> {
  await ghWithBody(repo, ["issue", "comment", String(n)], body);
}

/** A review comment or review summary read from a pull request. */
export interface GithubComment {
  /** `comment:<id>` for a review comment, `review:<id>` for a review summary. */
  githubId: string;
  /** "" for a review summary. */
  file: string;
  /** Line on the new side; 0 for a whole-file comment, a comment on a removed line, or a summary. */
  line: number;
  lineText: string;
  body: string;
  author: string;
  createdAt: number;
}

/** host, owner, repo and number of a pull request URL (`https://<host>/<owner>/<repo>/pull/<n>`). */
export function parsePrUrl(url: string) {
  const m = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url.trim());
  if (!m) throw new PrError(`Not a GitHub pull request URL: ${url}`);
  return { host: m[1], owner: m[2], name: m[3], number: Number(m[4]) };
}

const THREADS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved comments(first:100){nodes{databaseId}}}}}}}";

/** One JSON value per line, as `--jq` prints them. */
const jsonLines = <T>(out: string): T[] =>
  out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);

/**
 * The pull request's review comments (outside resolved threads) and non-empty review summaries. Conversation-tab
 * comments are not read.
 */
export async function fetchPrFeedback(repo: string, prUrl: string): Promise<{ comments: GithubComment[] }> {
  const pr = parsePrUrl(prUrl);
  const lineOut = await gh(repo, [
    "api",
    "--hostname",
    pr.host,
    "--paginate",
    `repos/${pr.owner}/${pr.name}/pulls/${pr.number}/comments?per_page=100`,
    "--jq",
    ".[] | {id, path, line, original_line, side, subject_type, body, diff_hunk, user: .user.login, created_at}",
  ]);
  const threadsOut = await gh(repo, [
    "api",
    "graphql",
    "--hostname",
    pr.host,
    "-F",
    `owner=${pr.owner}`,
    "-F",
    `name=${pr.name}`,
    "-F",
    `number=${pr.number}`,
    "-f",
    `query=${THREADS_QUERY}`,
  ]);
  const reviewsOut = await gh(repo, [
    "pr",
    "view",
    prUrl,
    "--json",
    "reviews",
    "--jq",
    '.reviews[] | select(.body != "") | {id, author: .author.login, body, state, submittedAt}',
  ]);

  type Thread = { isResolved: boolean; comments?: { nodes?: { databaseId: number }[] } };
  const threads = ((JSON.parse(threadsOut || "{}") as { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: Thread[] } } } } }).data
    ?.repository?.pullRequest?.reviewThreads?.nodes ?? []) as Thread[];
  const resolved = new Set(threads.filter((t) => t.isResolved).flatMap((t) => (t.comments?.nodes ?? []).map((c) => c.databaseId)));

  type Raw = {
    id: number;
    path: string;
    line: number | null;
    original_line: number | null;
    side?: string | null;
    subject_type?: string | null;
    body: string;
    diff_hunk?: string | null;
    user?: string | null;
    created_at: string;
  };
  const comments: GithubComment[] = [];
  for (const c of jsonLines<Raw>(lineOut)) {
    if (resolved.has(c.id) || !c.body?.trim()) continue;
    const onNewSide = c.side !== "LEFT" && c.subject_type !== "file";
    const line = onNewSide ? (c.line ?? c.original_line ?? 0) : 0;
    const last = (c.diff_hunk ?? "").split("\n").filter((l) => l !== "").pop() ?? "";
    comments.push({
      githubId: `comment:${c.id}`,
      file: c.path,
      line,
      lineText: line ? last.replace(/^[+ ]/, "") : "",
      body: c.body,
      author: c.user ?? "",
      createdAt: Date.parse(c.created_at) || Date.now(),
    });
  }
  for (const r of jsonLines<{ id: string; author?: string | null; body: string; submittedAt?: string }>(reviewsOut)) {
    if (!r.body?.trim()) continue;
    comments.push({
      githubId: `review:${r.id}`,
      file: "",
      line: 0,
      lineText: "",
      body: r.body,
      author: r.author ?? "",
      createdAt: (r.submittedAt && Date.parse(r.submittedAt)) || Date.now(),
    });
  }
  return { comments };
}
