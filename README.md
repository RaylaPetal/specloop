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

Then add a project on the Projects page: only the repository path is needed, setup does the rest (below).

To watch a full run without spending tokens, press **Run demo (no tokens)** on the Changes or Projects page.
It creates a sample repo, runs it through the real project setup, then starts a change with a scripted agent
that writes OpenSpec artifacts, ships a bug in round 1, tries to weaken a locked test in round 2 (Specloop
reverts it and escalates), fixes it in round 3, and gets archived. (`pnpm demo` still seeds the project from the CLI.)

## Desktop app

Specloop also ships as a desktop app (Electron) that runs without a terminal: the same server and UI in a window,
a tray icon while changes run, native notifications, and the Claude Code and Codex runtimes bundled.

```bash
pnpm desktop        # build it and open it from source
pnpm desktop:dist   # installers for this platform in apps/desktop/release
```

Linux gives an AppImage and a .deb, macOS a .dmg and a .zip, Windows an NSIS installer. Each platform builds on
itself; `.github/workflows/desktop.yml` builds all three when you push a tag like `v0.2.0` (into a draft GitHub
release) or when run by hand (as workflow artifacts). Before publishing, set `homepage` and `author.email` in
`apps/desktop/package.json`.

What the app does differently from `pnpm start`:

- data lives in the app's own folder (`~/.config/Specloop` on Linux, `~/Library/Application Support/Specloop` on
  macOS, `%APPDATA%/Specloop` on Windows); **File → Open data folder / Open logs** in the menu;
- it loads PATH from your login shell, since apps started from a menu don't get it (so `git`, `dotnet`, `gh` and
  nvm's `node` are found), and falls back to Electron's own Node when there is no `node` at all;
- it refuses to start without Git, with a link to install it;
- closing the window while changes run keeps them running in the tray; quitting asks first, and running changes
  resume from their current step next time.

Unsigned builds work, but macOS and Windows warn on first launch: on macOS right-click the app and choose **Open**
(or `xattr -cr /Applications/Specloop.app`); on Windows choose **More info → Run anyway**. To sign, add the
certificate secrets listed in the workflow. Windows support is untested: test and setup commands run through
`cmd.exe` there.

`SPECLOOP_SMOKE_TEST=1 ./Specloop.AppImage` checks a build without opening a window (UI served, database, both
agents' executables start) and exits non-zero on failure; CI runs it on Linux.

## Project setup

Adding a project runs a setup in the background (rerun it any time from the project card):

1. **Detect**: stack, install command and test command, plus where test reports land (JUnit, or TRX for .NET,
   so no logger package is added to the repo). Values you set by hand are kept. If the repo has no tests yet,
   the tests agent picks the command later.
2. **Tools**: installs what's missing: [OpenSpec](https://github.com/Fission-AI/OpenSpec) (required),
   [CodeGraph](https://github.com/colbymchenry/codegraph), [RTK](https://github.com/rtk-ai/rtk) and
   [Context7](https://github.com/upstash/context7). They are wired into Specloop's agent sessions only:
   CodeGraph and Context7 as MCP servers for Claude and Codex, RTK as a Bash hook for Claude and as
   instructions for Codex. Your `~/.claude` and `~/.codex` configuration is not modified. See Settings → AI tools.
3. **OpenSpec**: `openspec init --tools claude,codex` on a `specloop/setup` branch (in its own worktree), with the
   detected stack written to `openspec/config.yaml` as project context.
4. **PR**: pushes the branch and opens a PR with `gh`. Without a remote or `gh`, merge `specloop/setup` locally.

Changes don't wait for that PR: until it's merged, each change merges `specloop/setup` into its own branch.

For development with hot reload: `pnpm dev` (UI on :5317, API on :4317).

## How a change runs

| Step | Default agent | What happens |
|---|---|---|
| *Explore (optional)* | Claude, high | Picked per change in "New change". Writes `exploration.md`: findings, approaches, a recommendation and open questions, then **pauses** so you can answer before the proposal |
| Proposal | Claude, high | Writes `openspec/changes/<slug>/proposal.md` (from the exploration and your answers, if any) |
| *Proposal review* | you | On by default. A short summary of the proposal: **accept**, **edit** it (committed on the branch), or **request changes** (the agent revises it), until you accept |
| Specs & design | Claude, high | Delta specs (`specs/<capability>/spec.md`, requirements + scenarios) and `design.md` |
| Tasks | Claude, medium | `tasks.md` with testable acceptance criteria; must pass `openspec validate --strict` (2 automatic fixes, then you) |
| *(optional spec approval)* | you | Pause to read the full spec and override decisions |
| Acceptance tests | Codex, high | Writes tests for every criterion; Specloop commits them and **locks** them by hash |
| Implement | Claude, medium | Writes code until the tests pass. Edits to locked tests are reverted and reported back |
| Verify | runner | Runs the setup command, then the full suite N times (default 3). All runs must pass |
| Review | Codex, high | Read-only review of `git diff base...HEAD` against the spec |
| Archive | runner | `openspec archive` applies the delta specs to `openspec/specs/`; part of the branch and PR |

Every phase gets OpenSpec's own guidance from the CLI: `openspec instructions <artifact>` for spec phases,
`openspec instructions apply` for implementation, and the project context and rules from
`openspec/config.yaml` for tests and review.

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

When a change is done, **Push & open PR** pushes the branch (to `origin`, or the repo's only remote) and opens a
pull request against the project's base branch with the [GitHub CLI](https://cli.github.com) (`gh auth login`
first). The description is built from the spec: summary, tasks, final test runs, locked test files, the review and
every agent decision with its confidence. If an open PR for the branch already exists, it is reused; after a
"Rerun from", **Push updates** sends the new commits to the same PR.

**Apply to main (uncommitted)** (named after the base branch) brings the change into your checkout of the base
branch as staged, uncommitted edits (a squash merge), for you to review and commit yourself. No branch moves and
nothing is pushed. The base branch must be checked out; if the change would conflict with it, nothing is touched.

### Keeping costs down

Most of a change's cost is the acceptance tests and implementation: every agent step resends the whole conversation,
so cost grows with the number of steps and the model's price. Specloop:

- offers **cost profiles** in Settings (Economy: Sonnet everywhere; Balanced: Opus only for specs & design; Max);
- has implementation run only the locked tests while iterating, since Verify runs the full suite anyway;
- continues one agent session across Explore → Proposal → Specs & design → Tasks when they use the same agent and
  model, instead of re-reading the code in every phase;
- gives each phase only the tools it needs (Context7 only for design, tests and implementation; no web tools or subagents);
- can stop a change at a **cost cap** (Settings → Cost cap per change; resuming allows another cap's worth);
- shows cost, tokens, steps and time per phase in the Activity tab.

### Watching runs

The tab title counts changes waiting on you. Turn on notifications in the sidebar to get a desktop notification when
a change needs you (exploration, proposal, spec approval, a problem) or finishes. A finished change opens with a
**What was done** summary; the **Code changes** tab lists files with line counts, opens any of them in your editor,
and lets you tick them off as reviewed. **Rerun from…** takes an optional instruction that every step of the rerun follows.

### First run

With no agent connected, the Changes page shows a welcome guide. Both agents' runtimes are bundled with Specloop,
so nothing needs installing: log in once with `npx @anthropic-ai/claude-code` (then `/login`) or
`npx @openai/codex login`, or set `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`. The page picks it up on its own.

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
| `SPECLOOP_GIT_NET_TIMEOUT_MS` | `120000` | per `git push` / `gh` call |
| `SPECLOOP_SKIP_TOOL_INSTALL` | unset | setup reports missing tools instead of installing them |

## Layout

```
packages/shared   types, pipeline config, zod schemas for every agent's structured output
apps/server       Hono API + SSE, SQLite (Drizzle), engine, Claude/Codex/scripted adapters
apps/web          React 19, TanStack Router/Query, Tailwind v4
```

`pnpm test` runs the engine end to end against the demo repo with the scripted agent.
