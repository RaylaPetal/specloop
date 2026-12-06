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
  resume from their current step next time;
- it updates itself from GitHub Releases (`electron-updater`). It checks at launch and every 6 hours, and from
  **File → Check for updates…**. Windows, the AppImage and the .deb download the update in the background, then
  offer a restart, or install it on the next quit; while changes run, they only notify. macOS only installs updates
  into a signed app, so until the build is signed it points to the download page instead. Only published releases
  count: publish the draft CI makes, and installed apps pick it up.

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

### After a change is done

A finished change shows where its work stands: **Not delivered**, **PR open**, **Applied** or **Shipped** (on its
page and its board card). Specloop marks it **Shipped** by itself when the work reaches the base branch:

- **PR open:** when `gh` reports the pull request merged. It checks every few minutes, and when you open the change.
  A pull request closed without merging is shown, not shipped.
- **Applied:** when you commit the applied edits on the base branch. Specloop checks that the files the change touched
  match its branch. If you changed them before committing, use **Mark shipped**.

**Mark shipped** covers anything else, such as a cherry-pick or a merge by hand. **Not shipped** undoes it, and
automatic shipping then stays off for that change until you ship it again.

When a change ships:
- its OpenSpec change is archived (in your checkout, for repositories that git-ignore `openspec/`);
- its documents are kept in `data/docs/<id>`;
- its worktree is removed.

The branch stays, and the change's documents, diff and activity stay readable. A worktree with uncommitted edits is
kept, and the page lists those edits. **Settings → Worktrees on disk** shows the space used by each change, and
removes the worktrees of shipped and cancelled changes in one go.

### Sync with base

When the base branch moves on, a change that isn't running shows how many commits it is behind, and whether merging
them would conflict (and in which files).

- **Sync with main** merges the base into the change's branch, then runs the acceptance tests again (with their
  consistency runs). The spec steps and the review don't rerun. If the tests fail, the change enters its normal
  fix loop.
- **On conflicts**, choose:
  - **Resolve myself:** the merge waits in the worktree with conflict markers. Resolve the files, then
    `git add` and `git commit`, and press **Resolved, continue**.
  - **Let the agent resolve:** the implement agent gets the conflicting files and both sides' commits. It isn't
    offered when a conflict touches a locked acceptance test.
- **With an open pull request**, the page then points out that **Push updates** has new commits to send.

It's a merge, not a rebase, so a branch with an open pull request is never rewritten.

### Reviewing the code

In **Code changes**, with **Whole change** selected and **Side by side** off, click a line number to comment on that
line. Added and unchanged lines take comments; removed lines don't. Comments are saved as you write them, and you can
edit or delete them until you send them.

**Send review** sends every pending comment to the implement agent as a new round, with each comment's file, line and
line text. **Add an overall note** adds a message the agent reads before the line comments. The round then runs
verify and review as usual. It doesn't rerun the spec steps, and the acceptance tests stay locked, even if a comment
asks to change one. A review round doesn't count against the automatic fix-round limit.

Send review works on a change that is done, waiting for you, or needs attention, and that hasn't shipped. A comment
whose line has changed is marked **Outdated**. It sits on the nearest line that still reads the same, or is listed
under the review bar if that line is gone. Outdated comments are still sent. **Sent reviews** lists past comments by
round.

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

### Finding your way

The **Changes** board has a search box (title, request, slug and branch), a status filter, and a project menu with
**All projects**. The filters live in the URL, so a filtered board survives a reload and can be bookmarked.
**Finished** holds done changes that haven't shipped. Shipped and cancelled changes go in a collapsed **Shipped and
cancelled** section, newest first, 20 at a time. A running card shows what its agent is doing now (the latest tool
call, command or file edit).

**Ctrl+K** (**Cmd+K** on macOS) opens the command palette: go to a change, a project or a page, or act on the change
you're looking at (approve, pause, resume, follow up, rerun, switch tabs).

| Key | Does |
| --- | --- |
| Ctrl+K | Command palette (Cmd+K on macOS) |
| N | New change |
| J | Next file in the diff |
| K | Previous file in the diff |
| R | Mark the file reviewed (or not) |
| ? | Show these shortcuts |

Shortcuts don't fire while you type in a field.

### Follow-ups, specs and estimates

- **Follow up** on a done change starts a new change that builds on it. It keeps the same agents. Every step is told
  what the first change did, which files it touched, and where its spec is. You can tick issues its review left open
  to add them to the request. If the first change hasn't shipped, the follow-up starts from its branch and includes
  its commits. Delivering the follow-up delivers both. The two pages link to each other.
- **Projects → Specs** lists the project's OpenSpec capabilities. They are read from the base branch, or from your
  checkout when `openspec/` is git-ignored. Click one to read it. Explore and propose are given the capabilities whose
  names, requirements or purpose match the request.
- The new-change form shows an **estimated cost** range. Each step's range comes from what it cost this project's
  finished changes with the same agent and model, or all projects' when there are fewer than 3. Steps with no history
  are named and left out. The form warns when the range goes past the cost cap. A finished change's summary shows the
  estimate next to what it spent.

### Light and dark

Pick **Light**, **Dark** or **System default** from the theme menu at the bottom of the sidebar, or in **Settings →
Appearance**. System default follows your operating system, including when it switches while Specloop is open. The
choice is saved on this computer.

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

**Settings → Running at once** sets how many changes run in parallel (**Changes at once**, default 3) and how many
sessions each agent runs across them (**Claude sessions at once** and **Codex sessions at once**, default 2), from 1 to
10. A new value applies to what starts next. Work already running is never stopped. The matching environment
variable, when set, wins: the field shows it and can't be edited.

| Env var | Default | |
|---|---|---|
| `PORT` / `HOST` | `4317` / `127.0.0.1` | |
| `SPECLOOP_DATA` | `./data` | DB and worktrees |
| `SPECLOOP_MAX_CHANGES` | Settings (`3`) | changes running in parallel; overrides the setting |
| `SPECLOOP_MAX_CLAUDE` / `_CODEX` | Settings (`2`) | concurrent sessions per agent; overrides the setting |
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
