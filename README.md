# Specloop

A local orchestrator for spec-driven AI development. You describe a change; Claude and/or Codex agents write the
proposal, design and task list, write acceptance tests that then get **locked**, and implement in a loop until
the locked tests pass several times in a row and a second agent approves the diff. Everything happens on a
dedicated git worktree and branch, so your own checkout is never touched.

Runs only on your machine: the server binds to `127.0.0.1`, state lives in a SQLite file under `data/`, and the
agents use the Claude Code / Codex logins you already have.

## Requirements

- Node 22+, pnpm 10+, git
- At least one agent:
  - **Claude**: logged in with Claude Code (`claude` → `/login`) or `ANTHROPIC_API_KEY` set
  - **Codex**: `codex login` or `OPENAI_API_KEY` / `CODEX_API_KEY` set

The SDKs bundle their own CLI binaries, so you don't need a separate install for them.

## Quick start

```bash
pnpm install
pnpm start          # builds the UI and serves everything on http://127.0.0.1:4317
```

Then add a project (any local git repo) on the Projects page and create a change.

To try it without spending tokens, seed the demo project, which uses a scripted agent:

```bash
pnpm demo && pnpm start
```

Create a change like "Add slugify utility" in the demo project. The scripted agent ships a bug in round 1,
tries to weaken a locked test in round 2 (Specloop reverts it and escalates), and fixes it in round 3.

For development with hot reload: `pnpm dev` (UI on :5317, API on :4317).

## How a change runs

| Step | Default agent | What happens |
|---|---|---|
| Proposal | Claude, high | Explores the repo, writes `specs/changes/<slug>/proposal.md` |
| Design | Claude, high | Writes `design.md` against the real code |
| Tasks | Claude, medium | Writes `tasks.md` with testable acceptance criteria |
| *(optional approval gate)* | you | Pause to read the spec and override decisions |
| Acceptance tests | Codex, high | Writes tests for every criterion; Specloop commits them and **locks** them by hash |
| Implement | Claude, medium | Writes code until the tests pass. Edits to locked tests are reverted and reported back |
| Verify | runner | Runs the setup command, then the full suite N times (default 3). All runs must pass |
| Review | Codex, high | Read-only review of `git diff base...HEAD` against the spec |

Failures loop back to Implement with compact feedback: failing test names, assertion messages, an output tail,
flaky tests and the reviewer's blocking issues. If the same failure fingerprint repeats, the change **escalates**
to the configured escalation agent (default Codex at xhigh effort). A repeat after that, or running out of
rounds, hands the change to you as *Needs you*.

All steps run unattended. Whenever an agent hits an ambiguity or a conflict, it is told to investigate the
codebase and decide, recording each call with evidence and a confidence score. Low-confidence calls are
highlighted in the Decisions tab, where you can override them. Overrides are fed into every later prompt.

Agent, model, effort and budget are configurable per step: globally (Settings), per project, or per change.

## Working with your editor

Each change lives in `data/worktrees/<id>` on branch `specloop/<slug>-<id>`. **Open in editor** opens that folder
(and the clicked file from the diff view) with the command set in Settings (`code`, `zed`, `rider`, …).
When a change is done, merge the branch from your repo or push it and open a PR.

Each prompt also includes the project's notes, plus read access to any extra repositories you list on the
project (shared libraries, sibling plugins). Agents load the repo's `CLAUDE.md` / `AGENTS.md`.

## Per-test results

Give the project a JUnit XML path (or let the tests agent pick one) to get a per-test matrix across rounds and
runs. Examples:

- vitest: `vitest run --reporter=default --reporter=junit --outputFile.junit=junit.xml`
- node:test: `node --test --test-reporter=junit --test-reporter-destination=junit.xml --test-reporter=spec --test-reporter-destination=stdout`
- pytest: `pytest --junitxml=junit.xml`
- .NET: `dotnet test --logger "junit;LogFilePath=junit.xml"` (JunitXml.TestLogger package)

Without a report, the matrix shows one pass/fail cell per suite run.

## Safety

Agents run without approval prompts (Claude in `bypassPermissions`, Codex in `workspace-write` with
`approvalPolicy: never`), because nobody is there to click "allow". The worktree is the boundary for file edits,
but commands still run as your user. Only point Specloop at repos you'd let an agent work in unsupervised.

## Configuration

| Env var | Default | |
|---|---|---|
| `PORT` / `HOST` | `4317` / `127.0.0.1` | |
| `SPECLOOP_DATA` | `./data` | DB and worktrees |
| `SPECLOOP_MAX_CHANGES` | `3` | changes running in parallel |
| `SPECLOOP_MAX_CLAUDE` / `_CODEX` | `2` | concurrent sessions per agent |
| `SPECLOOP_TEST_TIMEOUT_MS` | `900000` | per test or setup command |

## Layout

```
packages/shared   types, pipeline config, zod schemas for every agent's structured output
apps/server       Hono API + SSE, SQLite (Drizzle), engine, Claude/Codex/scripted adapters
apps/web          React 19, TanStack Router/Query, Tailwind v4
```

`pnpm test` runs the engine end to end against the demo repo with the scripted agent.
