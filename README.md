# Specloop

A local orchestrator for spec-driven AI development. You describe a change; Claude and/or Codex agents write the
proposal, design and task list, write acceptance tests that then get **locked**, and implement in a loop until
the locked tests pass several times in a row and a second agent approves the diff. Agents work in a dedicated git
worktree, never in your checkout, and the code stays on its own branch. Only the change's spec is committed to your local
base branch, so you can read and edit the plan there; that is [a setting](#specs-on-the-base-branch), and nothing is pushed.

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
that writes OpenSpec artifacts, labels its five acceptance tests as `new` (they pass the red-before-green check:
their file fails to load before `src/slugify.js` exists), ships a bug in round 1, tries to weaken a locked test in round 2 (Specloop
reverts it and escalates), fixes it in round 3, and gets archived. (`pnpm demo` still seeds the project from the CLI.)

## Desktop app

Specloop also ships as a desktop app (Electron) that runs without a terminal: the same server and UI in a window,
a tray icon while changes run, native notifications, and the Claude Code and Codex runtimes bundled.

```bash
pnpm desktop        # build it and open it from source
pnpm desktop:dist   # installers for this platform in apps/desktop/release
```

Linux gives an AppImage and a .deb, macOS a .dmg and a .zip, Windows an NSIS installer. Each platform builds on
itself; `.github/workflows/desktop.yml` builds all three when you push a tag like `v0.2.0` and, once all three
succeed, publishes them as the latest GitHub release; run by hand, it uploads them as workflow artifacts. Before publishing, set `homepage` and `author.email` in
`apps/desktop/package.json`.

What the app does differently from `pnpm start`:

- data lives in the app's own folder (`~/.config/Specloop` on Linux, `~/Library/Application Support/Specloop` on
  macOS, `%APPDATA%/Specloop` on Windows); **File → Open data folder / Open logs** in the menu;
- **View → Inbox** (Ctrl+I, Cmd+I on macOS) opens the inbox, **View → Insights** the Insights page, **View → Specs** the Specs page and **View → Agents** the Agents page;
- it loads PATH from your login shell, since apps started from a menu don't get it (so `git`, `dotnet`, `gh` and
  nvm's `node` are found), and falls back to Electron's own Node when there is no `node` at all, and to the npm
  bundled with the app when there is no `npm` (so project setup can install its tools on a machine without Node.js);
- it refuses to start without Git, with a link to install it;
- closing the window while changes run keeps them running in the tray; quitting asks first, and running changes
  resume from their current step next time;
- it updates itself from GitHub Releases (`electron-updater`). It checks at launch and every 6 hours, and from
  **File → Check for updates…**. Windows, the AppImage and the .deb download the update in the background, then
  offer a restart, or install it on the next quit; while changes run, they only notify. macOS only installs updates
  into a signed app, so until the build is signed it points to the download page instead. Only published releases
  count; CI publishes each tagged release once all three platforms are built, and installed apps pick it up.

Unsigned builds work, but macOS and Windows warn on first launch: on macOS right-click the app and choose **Open**
(or `xattr -cr /Applications/Specloop.app`); on Windows choose **More info → Run anyway**. To sign, add the
certificate secrets listed in the workflow. Windows support is lightly tested: test and setup commands run through
`cmd.exe` there, and `.cmd` programs such as `npm`, `openspec` and `code` are started through it too.

`SPECLOOP_SMOKE_TEST=1 ./Specloop.AppImage` checks a build without opening a window (UI served, database, both
agents' executables start) and exits non-zero on failure; CI runs it on Linux.

## Project setup

Adding a project runs a setup in the background (rerun it any time from the project card):

1. **Detect**: stack, install command and test command, plus where test reports land (JUnit, or TRX for .NET,
   so no logger package is added to the repo), and the lint and typecheck commands for the
   [quality gates](#quality-gates): Node `lint` / `typecheck` (or `type-check`) scripts, else ESLint, Biome or
   `tsc --noEmit` (TypeScript with a `tsconfig.json`); Python Ruff and mypy when configured; Rust `cargo clippy` and
   `cargo check`; Go `go vet` and `go build`; .NET `dotnet format --verify-no-changes` and `dotnet build`.
   Values you set by hand are kept. If the repo has no tests yet, the tests agent picks the command later.
2. **Tools**: installs what's missing: [OpenSpec](https://github.com/Fission-AI/OpenSpec) (required),
   [CodeGraph](https://github.com/colbymchenry/codegraph), [RTK](https://github.com/rtk-ai/rtk) and
   [Context7](https://github.com/upstash/context7). They are wired into Specloop's agent sessions only:
   CodeGraph and Context7 as MCP servers for Claude and Codex, RTK as a Bash hook for Claude and as
   instructions for Codex. Your `~/.claude` and `~/.codex` configuration is not modified. See Settings → AI tools.
   The npm tools are installed into Specloop's own folder (`<data>/tools`, with `npm install --prefix`), not
   globally, so no administrator rights or `sudo` are needed and your global packages are left alone; a copy you
   installed yourself is used first. **Settings → This computer** (and a warning on the Projects page) shows
   whether Git, npm, the GitHub CLI and Rust are found, and how to get what's missing.
3. **OpenSpec**: `openspec init --tools claude,codex` on a `specloop/setup` branch (in its own worktree), with the
   detected stack written to `openspec/config.yaml` as project context.
4. **PR**: pushes the branch and opens a PR with `gh`. Without a remote or `gh`, merge `specloop/setup` locally.

Changes don't wait for that PR: until it's merged, each change merges `specloop/setup` into its own branch and keeps its
spec there (see [Specs on the base branch](#specs-on-the-base-branch)).

For development with hot reload: `pnpm dev` (UI on :5317, API on :4317).

## How a change runs

These are the steps of a **Full** change. A **Quick** one merges the spec steps; see [Quick and Full](#quick-and-full).

| Step | Default agent | What happens |
|---|---|---|
| *Explore (optional)* | Claude, high | An option of a Feature, ticked in "New change" (a Spike always explores). Writes `exploration.md`: findings, approaches, a recommendation and open questions, then **pauses** so you can answer before the proposal |
| Proposal | Claude, high | Writes `openspec/changes/<slug>/proposal.md` (from the exploration and your answers, if any) |
| *Proposal review* | you | On by default. A short summary of the proposal: **accept**, **edit** it (committed with the spec), or **request changes** (the agent revises it), until you accept |
| Specs & design | Claude, high | Delta specs (`specs/<capability>/spec.md`, requirements + scenarios) and `design.md` |
| Tasks | Claude, medium | `tasks.md` with testable acceptance criteria; must pass `openspec validate --strict` (2 automatic fixes, then you) |
| *(optional spec approval)* | you | Pause to read the full spec and override decisions |
| Acceptance tests | Codex, high | The change gets its branch. Writes tests for every criterion and labels each one (`new` or `keeps`). Specloop runs them **red-before-green** (no feature code yet): mismatches go back to the agent (2 automatic retries, then *Needs you*). Then it commits them and **locks** them by hash |
| Implement | Claude, medium | Writes code until the tests pass. Edits to locked tests are reverted and reported back |
| Verify | runner | Runs the setup command, then the full suite N times (default 3), then the project's lint and typecheck commands once. All runs must pass, and no blocking gate may fail |
| Review | Codex, high | Read-only review of `git diff base...HEAD` against the spec |
| Archive | runner | `openspec archive` applies the delta specs to `openspec/specs/`; part of the branch and PR |

Every phase gets OpenSpec's own guidance from the CLI: `openspec instructions <artifact>` for spec phases,
`openspec instructions apply` for implementation, and the project context and rules from
`openspec/config.yaml` for tests and review.

**What each step is given**, so agents don't spend turns looking it up:

- Acceptance tests, Implement and Review get the text of the change's tasks, delta specs, design and proposal in the
  prompt. Past 60,000 characters, whole documents are included while they fit and the rest are listed by path.
- Review also gets the code diff, or the changed files with line counts when the diff is longer than 60,000 characters.
- The spec steps and Acceptance tests leave short notes for later steps (which files matter, what to reuse, how to build
  and test), at most 3,000 characters each. **Rerun from…** drops the notes of the steps it runs again.
- The tasks shown in Specloop and the pull request are read from `tasks.md`; agents don't repeat them in their answer.

Sessions carry only what the step uses. Claude gets tools for reading, searching, running commands and (except Review)
editing, plus Specloop's tools, the MCP servers in the repository's `.mcp.json` (`${VAR}` and `${VAR:-default}` are
expanded; a broken file is a warning) and the skills in its `.claude/skills`. Codex gets the same MCP servers (not SSE
ones) and the repository's own skills. Your personal connectors, plugins, MCP servers and skills aren't passed on, and
neither are the `openspec-*` workflow skills, whose job the steps already do. Your global configuration isn't changed.

Failures loop back to Implement with compact feedback: failing test names, assertion messages, an output tail,
flaky tests, failing blocking gates and the reviewer's blocking issues. If the same failure fingerprint repeats, the change **escalates**
to the configured escalation agent (default Codex at xhigh effort). A repeat after that, or running out of
rounds, hands the change to you as *Needs you*.

Sometimes a locked test is itself wrong: it contradicts the spec, or relies on something the platform doesn't allow
(on Windows, reading a file the test still holds locked). The implement agent can't edit it, so instead of burning
rounds it **disputes** it, with its reason and evidence. If the disputed test still fails in Verify, the change stops
right away with a **Disputed tests** card:

- **Rewrite the test** reruns from Acceptance tests, telling the tests agent to rewrite only the disputed tests and
  keep the others as they are; they are locked again.
- **Keep it, fix the code** sends implementation back with the test as written; disputes of that test are ignored
  from then on.

Both take an optional note for the agent. The tests and implement prompts also say which OS the tests run on, with
Windows' rules for open files, so tests that only pass on Linux or macOS are less likely in the first place.

All steps run unattended. Whenever an agent hits an ambiguity or a conflict, it is told to investigate the
codebase and decide, recording each call with evidence and a confidence score. Low-confidence calls are
highlighted in the Decisions tab, where you can override them. Overrides are fed into every later prompt.

Agent, model, effort and budget are configurable per step: globally ([Agents](#agents)), per project, or per change.

### Agents

Four agents do the work, each with its own steps. The **Agents** page sets who they run on and what they should always know.

| Agent | Steps |
| --- | --- |
| Spec writer | Explore, Proposal, Specs & design, Tasks, and a Quick change's whole spec |
| Tester | Acceptance tests |
| Implementer | Implement, and the escalation when it is stuck |
| Reviewer | Review |

- **Model, effort and budget** per step. New changes start with them; existing changes keep theirs.
- **Standing instructions**, up to 8,000 characters, go to that agent only. They apply from the next step it starts, in
  running changes too. Pick a project in the menu to add instructions for it: the agent gets the ones for all projects
  first, then the project's, which win where they disagree.
- **Skills** are folders with a `SKILL.md`. The repository's own (`.claude/skills`, `.agents/skills`) are on for every
  agent, and can be turned off per agent in a project. Yours (`~/.claude/skills`, `~/.codex/skills`, `~/.agents/skills`)
  are off until you give them to an agent, for all projects or one. Claude and Codex get them the same way: a list with
  each skill's description and where to read it. One that can't be found gives a warning, and the step runs without it.
  OpenSpec's workflow skills aren't listed, since the steps already do that work.
- **Built-in instructions** shows what Specloop itself tells each step. You can't edit it.

Instructions and skills can't unlock the acceptance tests or skip a check or a checkpoint: edits to locked tests are still
reverted. A step that used them says so in its Activity.

### Quick and Full

"New change" also asks how much process the change gets. It starts on **Quick** and remembers your last choice on this
computer. Through the API a change is Full unless the request says `"depth": "quick"`.

| | Quick | Full |
|---|---|---|
| Spec | one run writes the proposal, the delta specs the type needs, the tasks, and `design.md` only for a real decision | Proposal, Specs & design and Tasks as separate steps |
| Explore | no | an option of a Feature |
| Stops for you before code | once, for the whole spec, when the proposal review or the spec approval is on | at each one that is on |
| Effort | capped at medium, and at low for Review | as configured |
| Passing runs in Verify | at most 2 | as configured |
| Acceptance tests, red-before-green, lock, gates, Review | the same | the same |

The caps only lower settings, never raise them, and don't touch agents chosen for that change only. The spec must pass
`openspec validate --strict` as in Full; problems go back to the spec agent twice, then to you. **Request changes** at
the stop revises all the documents together. A Spike is always Full: it only explores.

If a change turns out bigger than it looked, **Rerun from… → Spec → Run as Full** runs the separate steps with the
settings it would have had, starting from the documents already written. A Full change can't become Quick.

### Specs on the base branch

A change is planned on the project's base branch and built on its own. After each spec step, Specloop commits
`openspec/changes/<slug>/` to your **local** base branch (`main`, say). It never pushes, and the commit holds nothing
else: staged, unstaged and untracked work in your checkout stays as it is, whichever branch is checked out. The change page
says **planning on main** until Acceptance tests start; then the change's branch is made from that commit, and everything
after (tests, code, ticked tasks, the archive) happens there.

- **Edit the spec in your editor** whenever you like. Before its next step, Specloop commits your edits of that folder and
  works from them. A file you edit *while* a step runs is kept, uncommitted, and the change warns you.
- **During a merge, rebase, cherry-pick or revert** of the base branch nothing is committed to it. The change goes on and
  publishes its spec at a later step.
- **Pull requests:** spec commits your remote doesn't have yet would be part of a new pull request, so its page tells you to
  push the base branch first. If you **squash-merge**, push the base branch before opening the pull request: your local
  branch and the remote then agree on the spec, and the next pull is clean. Either way, once the merged change is in your
  local base branch, Specloop removes the open copy of a spec whose archived copy arrived, with a commit of its own.
- **Deleting or stopping** a change offers to remove its spec from the base branch. Otherwise it stays, and a deleted
  change's spec is listed as [a change in the repository](#changes-in-the-repository).
- **Names** don't collide: a second "Add slugify" becomes `add-slugify-2`. Spec commits don't make other changes look
  behind the base branch.

Specs stay on the change's branch when the project's **Keep specs on main** setting is off (it is on by default, and applies
to changes created afterwards), and when the base branch has no OpenSpec setup yet. A repository that git-ignores
`openspec/` keeps them in your checkout, outside git. A Spike isn't published unless you continue it as a feature. Changes
from before this feature finish the way they started.

### Changes in the repository

OpenSpec changes you start yourself, with `/opsx:propose` in your editor for example, show on the board under **Open in
the repository**: every folder in `openspec/changes/` that isn't archived and that no Specloop change owns, from your
checkout (committed or not) and from the base branch. A card shows its documents, ticked tasks, when it was last edited and
whether it is committed, and follows your edits within 15 seconds. A project whose repository can't be read is named below
the list. Click a card to read the documents.

**Implement with Specloop** hands it to the agents: choose its type, depth and agents. Uncommitted documents are committed
to the base branch first. It starts at the first step whose documents are missing:

| It has | Full | Quick |
|---|---|---|
| no proposal | Proposal | Spec |
| a proposal only | your review of it, then Specs & design | Spec, completing what is there |
| specs, no tasks | Tasks | Spec, completing what is there |
| everything, and it validates | Acceptance tests, documents unchanged | the same |
| everything, but it doesn't validate | Tasks, with the problems | Spec, with the problems |

If tasks are already ticked, code for them may exist. Commit it to the base branch first. The new tests are then locked
**without** the red-before-green check, which the change says, and Implement goes on with the unticked tasks. A change can
be taken over once, and not as a Spike.

### Change types

Every change has a **type**, picked in "New change". A type is a preset on the same pipeline: it skips some steps,
sets what the acceptance tests must prove, and adds its own instructions to every prompt. The type shows on the
board card, the change page and its step strip (with the steps it skips); **Rerun from…** offers only the steps it runs.

| Type | Skips | Acceptance tests | Notes |
|---|---|---|---|
| **Feature** (default) | nothing; Explore is optional | as labelled (`new` fails before, `keeps` passes before) | Today's full pipeline |
| **Bugfix** | Explore, Specs & design | at least one `new` test that reproduces the bug (fails on the current code) | The Tasks step also writes the delta spec: a scenario for the buggy case. No `design.md`. The proposal checkpoint stops before Tasks |
| **Refactor** | Explore | every test held to `keeps`: it must pass on the current code, whatever its label | Writes `design.md` but no delta specs. The reviewer treats any change in observable behaviour as blocking |
| **Dependency upgrade** | Explore, Specs & design | every test held to `keeps` | A minimal proposal: the dependency, from and to which version, why, and the breaking changes in its changelog (the proposal step gets Context7). No delta specs, no design |
| **Spike** | everything but Explore | none | Ends as done once `exploration.md` is written: no proposal, code or archive, and nothing to deliver (push, PR, apply, ship, sync and follow-ups are refused) |

A test that misses its type's expectation, or a bugfix without a `new` test, counts as a red-before-green mismatch:
back to the tests agent twice, then *Needs you*.

A finished spike shows its exploration with **Continue as feature** (also in the command palette): with your optional
answers, the same change becomes a Feature that explored and goes on to the proposal, exactly like answering a
Feature's Explore pause. Its branch, worktree and history stay, and its documents go to the base branch from then on.

### Inbox

The **Inbox** (first in the sidebar) lists everything waiting on you, across all projects, oldest first:

- every open **checkpoint**: an exploration ready, a proposal ready for review, a spec ready for approval, sync
  conflicts left for you, or a change stopped as *Needs you*;
- every **low-confidence decision** (below 60 %) that nobody has reviewed yet, even while its change keeps running;
- **new PR comments**: one item per change with comments imported from its pull request that you haven't included or
  dismissed yet (see [Reviewing the code](#reviewing-the-code)). It opens the change on Code changes.

Items of cancelled, shipped or deleted changes, or of removed projects, aren't listed. A finished spike isn't waiting on
anything, so it isn't either. Each item shows its change, its project and how long it has waited. Simple items can be
answered from the list: **Accept** a proposal, **Approve** a spec, **Mark reviewed** a decision. Every item has
**Open**, which goes to the change page (a decision opens on its Decisions tab); explorations, sync conflicts and
*Needs you* are answered there. The project menu filters the list (**All projects** by default).

The sidebar's Inbox entry and the tab title show how many items wait, whatever the filter. With notifications on, a new
item raises a desktop notification (new decisions of one change are grouped into one); items already there when the
app opens don't.

A decision counts as reviewed once you **Mark reviewed** it (in the inbox or the Decisions tab, which then tags it
"Reviewed") or save an override for it. Each checkpoint is stored with when it opened and what answered it (accepted,
changes requested, resumed, rerun, synced, paused, cancelled…); the change's details list them.

Refactors and upgrades change no spec-level behaviour, so Specloop marks their OpenSpec change with
`skip_specs: true` in its `.openspec.yaml`: `openspec validate --strict` then passes without delta specs, and
`openspec archive` leaves `openspec/specs/` untouched. This needs a recent OpenSpec CLI (checked with 1.14.3); the project
setup installs the latest. With an older one, validation fails and the change stops at *Needs you* with OpenSpec's message.

## Working with your editor

Each change lives in `data/worktrees/<id>`, on branch `specloop/<slug>-<id>` once it is being built. While it is planned
you can also read and edit its spec in your own checkout, in `openspec/changes/<slug>/`. **Open in editor** opens that folder
(and the clicked file from the diff view) with the command set in Settings (`code`, `zed`, `rider`, …).

When a change is done, **Push & open PR** pushes the branch (to `origin`, or the repo's only remote) and opens a
pull request against the project's base branch with the [GitHub CLI](https://cli.github.com) (`gh auth login`
first). The description is built from the spec: summary, tasks, final test runs, locked test files, the review and
every agent decision with its confidence. If an open PR for the branch already exists, it is reused; after a
"Rerun from", **Push updates** sends the new commits to the same PR.

### Starting from a GitHub issue

In the New change form, **From a GitHub issue** lists the project's open issues (number, title and labels), read with
`gh` from the project's repository; the search box narrows them with GitHub's search. Picking one fills the title with
the issue's title and the request with its body, its comments (each with its author) and a link to the issue. Both
stay editable. The **Issue #N** chip shows the link; its **×** removes it and keeps the text. Follow-ups are never
linked to their parent's issue. Without `gh`, or logged out, the picker shows the same message as **Push & open PR**
and the form works as usual. The command palette's **New change from GitHub issue** opens the form with the picker
open.

A linked change shows **Issue #N** next to its branch. Its pull request description starts with `Closes #N`, so
merging it closes the issue. With **Issue comments** ticked in the project's settings (off by default), Specloop also
comments on the issue when the change starts (its title and branch) and when **Push & open PR** opens its pull request
(the PR's URL); **Push updates** posts nothing. A comment that fails is logged as a warning on the change, which keeps
running.

**Apply to main (uncommitted)** (named after the base branch) brings the change into your checkout of the base
branch as staged, uncommitted edits (a squash merge), for you to review and commit yourself. No branch moves and
nothing is pushed. The base branch must be checked out; if the change would conflict with it, nothing is touched.

### After a change is done

A finished change shows where its work stands: **Not delivered**, **PR open**, **Applied** or **Shipped** (on its
page and its board card). Specloop marks it **Shipped** by itself when the work reaches the base branch:

- **PR open:** when `gh` reports the pull request merged. It checks every few minutes, and when you open the change.
  A pull request closed without merging is shown, not shipped. This, and reading the pull request's review comments
  (see [Reviewing the code](#reviewing-the-code)), needs the [GitHub CLI](https://cli.github.com) logged in
  (`gh auth login`); without it the merge isn't seen and the change stays as it is.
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

**Comments from the pull request.** While a change has an open pull request and hasn't shipped, Specloop reads the
review comments and review summaries left on it on GitHub: every 10 minutes, when you open the change (at most once a
minute), and when you press **Check now** under **From the pull request**, which also shows when it last checked.
Comments in threads resolved on GitHub are skipped, and an unsent one disappears once its thread is resolved or the
comment is deleted. Plain comments on the PR's Conversation tab aren't read. A line comment shows on its line in Code
changes with a GitHub mark, its author and a link to it on GitHub, under the same **Outdated** rules; a comment on a
whole file or a removed line is listed under the review bar as a **File comment**. A review's summary text becomes an
**Overall note** in the review bar; an approval with no text brings nothing.

Imported comments start unselected and dimmed, and aren't counted as waiting to be sent (the bar says how many GitHub
comments are not included). Tick **Include in review** to send one with the next **Send review**, together with your
own comments; GitHub notes reach the agent after your overall note, and each GitHub comment names its author. Their
text is GitHub's: edit it there and the next check updates it. **Dismiss** hides a comment for good. A comment that
was sent or dismissed is never offered again, even if it is edited on GitHub. A change with new, unhandled GitHub
comments has one **N new PR comments** item in the Inbox, which opens Code changes. When the round finishes,
**Push updates** sends its commits to the same pull request. If `gh` is missing or logged out, the review bar shows
the same message as **Push & open PR**, the problem is logged on the change once, and nothing else changes.

### Keeping costs down

Most of a change's cost is the acceptance tests and implementation: every agent step resends the whole conversation,
so cost grows with the number of steps and the model's price. Specloop:

- runs small changes as **[Quick](#quick-and-full)**: one spec run instead of three, and lighter settings;
- offers **cost profiles** on the Agents page (Economy: Sonnet everywhere; Balanced: Opus only for specs & design; Max);
- has implementation run only the locked tests while iterating, since Verify runs the full suite anyway;
- continues one agent session across Proposal → Specs & design → Tasks when they use the same agent, model and effort
  and the step before ended less than 50 minutes ago. After that the provider's cache is gone, and a new session that
  reads the documents costs less than sending the old one again. Explore's session is never continued;
- gives each phase only the tools it needs (no web tools, subagents or personal connectors; Context7 for the spec steps,
  tests and implementation), and puts the documents and the diff in the prompt;
- runs only the steps a change's type needs (a bugfix skips Explore and Specs & design, a spike runs Explore only);
- lets review settle: after the reviewer asks for changes, the next review checks those issues and the code changed
  since, not the whole change again (a fresh full review finds something new every round). After **Review rounds**
  (Settings, default 2) the change finishes with the reviewer's open issues left on the diff as comments: send them as a
  review round, or ship as is. A change that uses all its **Fix rounds** stops with what you can do about it: *Finish
  as is* when its tests pass (the last review's issues become diff comments), *One more round* (with an optional
  instruction), or *Cancel*;
- can stop after planning when the task list is longer than the **Task limit** (Settings), so a change too big for one
  run can be split; resuming builds it as one;
- can stop a change at a **cost cap** (Settings → Cost cap per change; resuming allows another cap's worth);
- offers a **Lean** usage profile in Settings for Pro and other usage plans (3 fix rounds, 1 review round, a 12-task
  limit, an $8 cap); pair it with the Economy cost profile;
- shows cost, tokens, steps and time per phase in the Activity tab.

**How tokens are counted.** New input (including what is written to the cache), input read from the cache, and output are
shown apart, since cached input costs about a tenth of new input. Runs from before this was recorded show one input
total. When a step continues a session, agents report the session's running total; Specloop charges the step only for its
own part. Versions before this charged the whole total to each step, so costs and estimates based on older changes can be
high until newer ones replace them. Stored figures aren't corrected.

### Watching runs

A change's page shows its steps as a flow: which are done, which one runs, what is still to come, and the checkpoints
where it stops for you, with each step's time and cost over all its runs. Once the fix loop starts, the way back to
Implement shows the round, e.g. **Round 2 of 5**. Choose a step that has run to see only its activity; **Show all** brings
the rest back. Below it, **3 of 8 tasks** opens the task list.

While an agent works, a bar stays in view with the step, what the agent is doing right now, how long the step has been
running, and the five latest actions (**Latest** hides them).

**Activity** has one group per run, newest first; only the latest is open. Three or more commands, file edits and tool
calls in a row fold into one line such as "12 commands, 3 files". Messages, tests, warnings and errors always have their
own line, and the **Files and commands** filter shows every action. Switch to **Oldest first** if you prefer; it is
remembered on that computer.

The tab title counts the items in your [inbox](#inbox), e.g. `(2) Specloop`. Turn on notifications in the sidebar to
get a desktop notification when something lands in the inbox (exploration, proposal, spec approval, sync conflicts, a
problem, low-confidence decisions) or a change finishes or fails. A finished change opens with a
**What was done** summary; the **Code changes** tab lists files with line counts, opens any of them in your editor,
and lets you tick them off as reviewed. **Rerun from…** takes an optional instruction that every step of the rerun follows.

### Finding your way

The **Changes** board has a search box (title, request, slug and branch), a status filter, and a project menu with
**All projects**. The filters live in the URL, so a filtered board survives a reload and can be bookmarked.
**Finished** holds done changes that haven't shipped. Shipped and cancelled changes go in a collapsed **Shipped and
cancelled** section, newest first, 20 at a time. An unfinished card counts its steps (4 of 7 steps), and a running one shows what its agent is doing now (the latest tool
call, command or file edit).

The sidebar starts with the **Inbox**, with its count, then Changes, Insights, Specs, Agents, Projects and Settings.

**Ctrl+K** (**Cmd+K** on macOS) opens the command palette: go to a change, a project or a page (the Inbox, Insights and
Specs too), start a **New change from GitHub issue**, or act on the change you're looking at (approve, pause, resume, follow up, continue a spike as a feature,
rerun, switch tabs). Once you type, it also lists every capability as `<project> · <path>`; picking one opens it on
the Specs page.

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
- **Specs** (in the sidebar, the command palette and the desktop app's View menu) lists every project's OpenSpec
  capabilities, grouped by project, with a search over paths, purposes and requirement names and a project filter
  (both kept in the URL). They show as cards by folder; opening one puts it beside a list of names. Capabilities are read from the base branch, or from your checkout when `openspec/` is
  git-ignored. Each project on the Projects page links to its own (**Specs · N capabilities**, or **No specs yet**).
  Explore and propose are given the capabilities whose names, requirements or purpose match the request.
  Opening a capability shows its purpose, how many requirements have no tests, and each requirement with its text and
  scenarios, then:
  - **Changes**: the Specloop changes whose delta specs added, modified or renamed it, newest first, with their status
    or delivery state (Not delivered, PR open, Applied, Shipped) and their pull request. A requirement no change
    touched says **Added outside Specloop**.
  - **Tests**: the acceptance tests labelled with it (file, name, criterion, new or keeps, and the change that wrote
    them), with each test's result in the latest round of that change: Passed, Failed, Flaky, Skipped, **No result**
    (the report doesn't have it) or **Not run**, marked **per suite** when there was no per-test report. A
    requirement no labelled test covers shows **No tests**.

  A change is matched to a requirement by capability path plus requirement name, ignoring case and spacing. Changes
  are applied in the order they were created: a `## RENAMED Requirements` entry (FROM/TO) carries the history over to
  the new name (rewording a requirement without it starts a new history), and a `## REMOVED Requirements` entry drops
  it. Cancelled changes are left out. A change's delta specs are read from its worktree, the copy kept when its
  worktree was removed, your checkout (local specs) or its branch.
- The new-change form shows an **estimated cost** range. It counts only the steps the chosen type and depth run, and updates when
  you change them. A Quick spec run and a Full proposal keep separate histories. Each step's range comes from what it cost this project's
  finished changes with the same agent and model (any type), or all projects' when there are fewer than 3. Steps with no history
  are named and left out. The form warns when the range goes past the cost cap. A finished change's summary shows the
  estimate next to what it spent.

### Insights

**Insights** (in the sidebar, the command palette and the desktop app's View menu) shows figures across changes, all
computed on the server from what Specloop already records:

- **totals**: changes finished, shipped and cancelled, spend and tokens (new input, cached input and output), and the median cost and time (created to
  finished, waiting included) of the changes finished in the period;
- **cost per week** (weeks start Monday, local time; empty weeks show as zero) and **cost per step** (agent steps only,
  each with its share);
- **agents and models per step**: runs, success rate, median cost and tokens per change, and escalation rate;
- **rounds to green** and **stops for you** with the time spent waiting at checkpoints;
- **estimate against actual** for finished changes that had an estimate;
- **flaky tests**.

Filter by project, change type and period (last 7, 30 or 90 days, or all time; by default all projects, all types and
the last 30 days). The filters live in the URL; an unknown value falls back to its default. Each figure is placed in the
period by one time: spend and agent figures by when the run started; finished changes by their finish time (the end
of their last run); shipped changes by when they shipped; cancelled changes by their last update (nothing records the
cancel itself, so a later cleanup can move one); checkpoints by when they opened; test results by when they were
recorded. A change's median cost is its whole cost, runs outside the period included.

- **Codex reports no cost.** Its runs (tokens but $0) count as *unpriced*: they count in runs, tokens and success
  rates, add nothing to costs and are left out of median costs. The page says how many runs were unpriced and how many
  finished changes include one; a row with only unpriced runs shows its median cost as "not reported".
- **Success rate** is succeeded runs over succeeded and failed ones; runs stopped by a pause or cancel don't count.
  Verify and the red-before-green check run no agent and aren't in the table.
- **Escalation rate** (implement rows only): the share of the row's changes where the engine switched to the escalation
  agent after the same failure repeated, counted against the change's latest implement run before the switch.
- **Rounds to green**: how many verifications (Verify runs that passed or failed; paused or cancelled ones don't count)
  a change needed before its locked tests first passed, 1 to 5 or more, or *not green*. A change counts in the period
  of its first verification; a running change not green yet isn't counted.
- **Stops for you**: checkpoints opened in the period, per kind and in total, against the changes active in it (a run
  started or a checkpoint opened). The waiting time is the median from opening to answer; checkpoints still open are
  shown apart, with the longest current wait.
- **Estimate against actual**: below, within (ends included) or above the range, the median of actual cost over the
  middle of the range, and a chart of the newest 100. Changes without an estimate are counted, not charted.
- **Flaky tests**: a test that both passed and failed across the test runs of one verification (not across different
  verifications), listed by project and name with how often. Without a JUnit report it's the whole suite.

With nothing run yet in the filters, the page says so instead of drawing empty charts.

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

## Trusting the tests

Locked tests only prove something if they failed before the feature existed. The tests agent labels every test it
writes with its file, its name as the runner reports it, the capability, requirement and criterion it covers, and an
expectation: **`new`** (behaviour this change adds: must fail before implementation) or **`keeps`** (existing
behaviour: must pass before implementation). The labels are stored with the change and shown in the Tests tab.

Before the lock, Specloop runs the new tests on the worktree as it is then (tests written, no feature code), with the
agent's `fileCommand` (only the labelled files) or else the full test command:

- **Per test**, with a JUnit/TRX report: a `new` test must fail (skipped proves nothing); a `keeps` test must pass.
- **Per file**, for tests the report doesn't list (no report, or the file failed to load): each such file runs alone.
  A file of only `new` tests must fail, one of only `keeps` tests must pass. A mixed file must fail; its `keeps` tests
  are then *unconfirmed* (never blocking), so the agent is told to keep `new` and `keeps` tests in separate files when
  there is no report. Results judged this way are marked "by file".
- Without a way to run a file alone, those tests are *unchecked*: a warning, not a block.

Mismatches (a `new` test that passes, a `keeps` test that fails) go back to the tests agent with names and reasons,
twice at most; then the change stops as *Needs you*. On "Rerun from" after an implementation round the feature code
is still on the branch, so the check is skipped with a warning.

## Quality gates

Each project can set a **lint command** and a **typecheck command** next to its test command (setup detects them;
empty means none). At the start of the tests step, each one runs once on the change's worktree as the **baseline**;
then every Verify round runs it again. Only exit codes are compared, not individual problems.

- **Blocking** (default): a failure fails the round and goes back to Implement as feedback, like a failing test; the
  same failure twice escalates like a stalled test.
- **Advisory**: shown in the Tests tab and given to the reviewer, never blocks.

A gate that already failed on the baseline is advisory for that change, whatever the project says, and so is a gate
added after the baseline was taken; the Tests tab says why. Cost: each configured gate runs once per change for the
baseline and once per Verify round.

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
