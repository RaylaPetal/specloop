import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { existsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { isInside, isUncPath, removeDir, samePath, splitCommand, toPosix, userPath } from "./fsutil.js";
import {
  AGENT_KINDS,
  AGENT_PHASES,
  AGENT_ROLES,
  AgentProfileSchema,
  CHANGE_TYPE_PRESETS,
  CHANGE_TYPES,
  changePhases,
  depthFor,
  DEPTHS,
  quickPipeline,
  deliveryRefusal,
  exploreFor,
  INSIGHT_PERIODS,
  PHASE_LABEL,
  PIPELINE,
  PipelineConfigSchema,
  TOOL_IDS,
  type AgentAvailability,
  type AgentProfilesView,
  type ChangeDetail,
  type InsightsFilters,
  type StreamMessage,
} from "@specloop/shared";
import { adapters } from "./agents/index.js";
import { DEMO_PIPELINE, seedDemo } from "./demo.js";
import { branchOf, freeSlug, newChangeRow, takenNames, type Engine } from "./engine.js";
import { modelCatalog } from "./models.js";
import { DATA_DIR, WORKTREES_DIR } from "./paths.js";
import { isSetupRunning, SETUP_BRANCH, startSetup } from "./setup.js";
import { globalProfiles, listSkills, projectProfiles, saveProfile } from "./profiles.js";
import { samplePrompt } from "./sample-prompt.js";
import { installTool, machineStatus, toolStatus } from "./tools.js";
import { PrError, pushAndOpenPr } from "./pr.js";
import { commentOnIssue, getIssue, listIssues } from "./github.js";
import { applyToBase } from "./merge.js";
import type { DeliveryWatcher } from "./delivery.js";
import { AdoptError, adoptChange, listRepoChanges, readRepoChange } from "./repo-changes.js";
import { baseSpecCommits, behindBase, unpushed } from "./sync.js";
import { changeDocsSource, readDocs, SPEC_DIFF_EXCLUDES, taskProgress } from "./openspec.js";
import { allSpecs, listCapabilities, readCapability, traceCapability } from "./specs.js";
import { estimateCost } from "./estimate.js";
import { buildInbox } from "./inbox.js";
import { computeInsights } from "./insights.js";
import { envName, LIMIT_KEYS, LIMIT_MAX, LIMIT_MIN, readLimits } from "./limits.js";
import { git, gitRun, spawnProgram } from "./shell.js";
import type { Store } from "./store.js";
import type { Change } from "@specloop/shared";

const ProjectInput = z.object({
  name: z.string().default(""),
  repoPath: z.string().min(1),
  baseBranch: z.string().default(""),
  setupCommand: z.string().default(""),
  testCommand: z.string().default(""),
  junitPath: z.string().default(""),
  lintCommand: z.string().default(""),
  typecheckCommand: z.string().default(""),
  gateModes: z.object({ lint: z.enum(["blocking", "advisory"]), typecheck: z.enum(["blocking", "advisory"]) }).partial().optional(),
  // Typed by hand: "~/other-repo", quoted paths and relative paths all become absolute.
  extraRepos: z.array(z.string()).default([]).transform((a) => a.map((r) => r.trim()).filter(Boolean).map(userPath)),
  notes: z.string().default(""),
  pipeline: PipelineConfigSchema.nullable().default(null),
  /** Optional with no default, so a PATCH that leaves it out keeps the saved value. */
  issueComments: z.boolean().optional(),
  specsOnBase: z.boolean().optional(),
});

const ChangeInput = z.object({
  projectId: z.string(),
  title: z.string().min(1),
  request: z.string().min(1),
  pipeline: PipelineConfigSchema.optional(),
  /** Explore and pause for the human before writing the proposal (a Feature's option; other types decide it). */
  explore: z.boolean().default(false),
  /** What kind of work it is: sets the steps it runs. */
  type: z.enum(CHANGE_TYPES).default("feature"),
  /** Quick (the whole spec in one run, lighter settings) or Full. */
  depth: z.enum(DEPTHS).default("full"),
  /** Follow up on this finished change. */
  parentId: z.string().optional(),
  /** Indices into the parent's leftover review issues, added to the request. */
  issues: z.array(z.number().int().nonnegative()).default([]),
  /** The GitHub issue the change starts from (not `issues`, which are the parent's leftover review issues). */
  issueNumber: z.number().int().positive().optional(),
  issueUrl: z.string().default(""),
});

export function api(store: Store, engine: Engine, delivery?: DeliveryWatcher) {
  const app = new Hono().basePath("/api");

  app.onError((err, c) => {
    if (err instanceof z.ZodError) return c.json({ error: z.prettifyError(err) }, 400);
    console.error(err);
    return c.json({ error: err.message }, 500);
  });

  // ---- agents & settings
  app.get("/agents", async (c) => {
    const list: AgentAvailability[] = await Promise.all(
      AGENT_KINDS.map(async (agent) => ({ agent, ...(await adapters[agent].availability()) })),
    );
    return c.json(list);
  });
  app.get("/models", async (c) => c.json(await modelCatalog(c.req.query("fresh") === "1")));
  app.get("/settings", (c) => c.json({ pipeline: store.defaultPipeline(), editor: store.getSetting("editor", "code") }));
  app.put("/settings", async (c) => {
    const body = z.object({ pipeline: PipelineConfigSchema.optional(), editor: z.string().optional() }).parse(await c.req.json());
    if (body.pipeline) store.setSetting("pipeline", body.pipeline);
    if (body.editor !== undefined) store.setSetting("editor", body.editor);
    return c.json({ pipeline: store.defaultPipeline(), editor: store.getSetting("editor", "code") });
  });

  // ---- agents: instructions and skills, global and per project
  app.get("/agent-profiles", (c) => {
    const id = c.req.query("projectId");
    const project = id ? store.getProject(id) : null;
    if (project === undefined) return c.json({ error: "project not found" }, 404);
    const view: AgentProfilesView = { global: globalProfiles(store), project: project && projectProfiles(project), skills: listSkills(store, project) };
    return c.json(view);
  });
  app.put("/agent-profiles", async (c) => {
    const body = z.object({ projectId: z.string().optional(), role: z.enum(AGENT_ROLES), profile: AgentProfileSchema }).parse(await c.req.json());
    const project = body.projectId ? store.getProject(body.projectId) : null;
    if (project === undefined) return c.json({ error: "project not found" }, 404);
    // Includes given skills that are gone, so the rest of the profile can still be saved.
    const known = listSkills(store, project);
    const unknown = [...body.profile.skills.filter((id) => !known.some((s) => s.id === id && s.source === "user"))];
    if (unknown.length) return c.json({ error: `No such skill: ${unknown.map((id) => id.replace(/^\w+:/, "")).join(", ")}` }, 400);
    saveProfile(store, project, body.role, body.profile);
    return c.json({ global: globalProfiles(store), project: project && projectProfiles(store.getProject(project.id)!) });
  });
  /** What Specloop itself tells a step, with placeholders for what depends on the change. */
  app.get("/agent-prompts/:phase", (c) => {
    const phase = z.enum(AGENT_PHASES).parse(c.req.param("phase"));
    return c.json(samplePrompt(phase, z.enum(DEPTHS).default("full").parse(c.req.query("depth") || undefined)));
  });

  app.get("/settings/limits", (c) => c.json(readLimits(store)));
  app.put("/settings/limits", async (c) => {
    const n = z.number().int().min(LIMIT_MIN).max(LIMIT_MAX);
    const body = z.object({ changes: n.optional(), claude: n.optional(), codex: n.optional() }).parse(await c.req.json());
    const now = readLimits(store);
    for (const k of LIMIT_KEYS) {
      if (body[k] === undefined) continue;
      if (now[k].source === "env") return c.json({ error: `${envName(k)} is set, so this limit can't be changed here` }, 409);
    }
    for (const k of LIMIT_KEYS) if (body[k] !== undefined) store.setSetting(`limits.${k}`, body[k]);
    engine.applyLimits();
    return c.json(readLimits(store));
  });

  // ---- projects
  app.get("/projects", (c) => c.json(store.listProjects()));
  app.post("/projects", async (c) => {
    const body = ProjectInput.parse(await c.req.json());
    const repoPath = userPath(body.repoPath);
    if (process.platform === "win32" && isUncPath(repoPath))
      return c.json({ error: `${repoPath} is a network or WSL folder, which Windows can't run commands in. Map it to a drive letter, or clone the repository to a local folder (for a WSL repository, run Specloop inside WSL).` }, 400);
    if (!existsSync(repoPath)) return c.json({ error: `Path does not exist: ${repoPath}` }, 400);
    let gitError = "";
    // On Windows git prints C:/… paths: make them native so they compare and join like the rest.
    const top = await git(repoPath, ["rev-parse", "--show-toplevel"]).then(
      (t) => resolve(t),
      (e: Error) => ((gitError = e.message), ""),
    );
    if (!top) {
      const hint = /dubious ownership|safe\.directory/i.test(gitError)
        ? ` Git doesn't trust this folder (it's owned by another user, or on a network or WSL drive). To allow it, run: git config --global --add safe.directory "${toPosix(repoPath)}"`
        : "";
      return c.json({ error: `Not a git repository: ${repoPath}.${hint}` }, 400);
    }
    if (store.listProjects().some((p) => samePath(p.repoPath, top))) return c.json({ error: `Already added: ${top}` }, 409);
    const baseBranch = body.baseBranch || (await defaultBranch(top));
    const project = store.createProject({ ...body, gateModes: { lint: body.gateModes?.lint ?? "blocking", typecheck: body.gateModes?.typecheck ?? "blocking" }, name: body.name.trim() || basename(top), repoPath: top, baseBranch });
    startSetup(store, project.id);
    return c.json(store.getProject(project.id));
  });
  app.post("/projects/:id/setup", (c) => {
    if (!store.getProject(c.req.param("id"))) return c.json({ error: "not found" }, 404);
    startSetup(store, c.req.param("id"));
    return c.json(store.getProject(c.req.param("id")));
  });

  // ---- AI tools
  app.get("/system", async (c) => c.json(await machineStatus()));
  app.get("/tools", async (c) => c.json(await toolStatus(c.req.query("fresh") === "1")));
  app.post("/tools/:id/install", async (c) => {
    const id = z.enum(TOOL_IDS).parse(c.req.param("id"));
    try {
      return c.json(await installTool(id));
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  // ---- token-free demo: demo project (through the real setup) + a scripted change
  app.post("/demo", async (c) => {
    const project = await seedDemo(store, join(DATA_DIR, "demo-repo"));
    if (project.setup?.status !== "ready") startSetup(store, project.id);
    const row = newChangeRow(project, "Add slugify utility", "Add a slugify(text, { maxLength }) helper that turns titles into URL-safe ASCII slugs.", DEMO_PIPELINE);
    const taken = await takenNames(project);
    row.slug = freeSlug(store, project.id, row.title, taken);
    store.insertChange(row);
    store.addEvent(row.id, null, "status", "Waiting for the demo project's setup to finish");
    // Queue once setup is done, so the run starts from the branch setup prepared.
    void waitForSetup(store, project.id)
      // The sample repository has no pull request to merge its setup with. Fails harmlessly when that was done before.
      .then(() => gitRun(project.repoPath, ["merge", "--ff-only", "-q", SETUP_BRANCH]))
      .then(() => engine.enqueue(row.id));
    return c.json({ projectId: project.id, changeId: row.id });
  });
  app.patch("/projects/:id", async (c) => {
    const raw = await c.req.json();
    const parsed = ProjectInput.partial().parse(raw);
    // `.partial()` still fills in each field's default, which would blank every field the request left out:
    // keep only the keys that were sent.
    const sent = new Set(raw && typeof raw === "object" ? Object.keys(raw) : []);
    const { gateModes, ...body } = Object.fromEntries(Object.entries(parsed).filter(([k]) => sent.has(k))) as typeof parsed;
    const current = store.getProject(c.req.param("id"));
    if (!current) return c.json({ error: "not found" }, 404);
    const p = store.updateProject(c.req.param("id"), { ...body, ...(gateModes ? { gateModes: { ...current.gateModes, ...gateModes } } : {}) });
    return p ? c.json(p) : c.json({ error: "not found" }, 404);
  });
  // Removes the project with its changes and their worktrees. Branches stay in the repo, so no work is lost.
  app.delete("/projects/:id", async (c) => {
    const id = c.req.param("id");
    for (const change of store.listChanges(id)) await removeChange(store, engine, change, false);
    const project = store.getProject(id);
    const setupWt = join(WORKTREES_DIR, `setup-${id}`);
    if (project && existsSync(setupWt)) await git(project.repoPath, ["worktree", "remove", "--force", setupWt]).catch(() => removeDir(setupWt));
    store.deleteProject(id);
    return c.json({ ok: true });
  });

  // ---- changes
  app.get("/changes", (c) =>
    c.json(store.listChanges(c.req.query("projectId") || undefined).map((ch) => ({ ...ch, lastStep: ch.status === "running" ? engine.lastStep(ch.id) : null }))),
  );
  app.post("/changes", async (c) => {
    const body = ChangeInput.parse(await c.req.json());
    const project = store.getProject(body.projectId);
    if (!project) return c.json({ error: "project not found" }, 404);
    const pipeline = body.pipeline ?? project.pipeline ?? store.defaultPipeline();
    let request = body.request;
    if (body.parentId) {
      const parent = store.getChange(body.parentId);
      if (!parent || parent.projectId !== project.id) return c.json({ error: "The change to follow up on isn't in this project" }, 400);
      if (deliveryRefusal(parent)) return c.json({ error: deliveryRefusal(parent) }, 409);
      if (parent.status !== "done") return c.json({ error: "Follow up on a change once it is done" }, 409);
      const leftovers = store.leftoverIssues(parent.id);
      const picked = [...new Set(body.issues)].map((i) => leftovers[i]).filter(Boolean);
      if (picked.length)
        request += `\n\nAlso address these issues the review of "${parent.title}" left open:\n${picked.map((i) => `- ${i.file ? `\`${i.file}\`: ` : ""}${i.description}`).join("\n")}`;
    }
    const issue = body.issueNumber ? { number: body.issueNumber, url: body.issueUrl } : undefined;
    const fresh = newChangeRow(project, body.title, request, pipeline, body.explore, body.type, issue, body.depth, !!body.pipeline);
    const taken = await takenNames(project);
    const row = { ...fresh, slug: freeSlug(store, project.id, body.title, taken), parentId: body.parentId ?? "", estimate: estimateCost(store, project.id, fresh.pipeline, fresh) };
    store.insertChange(row);
    engine.enqueue(row.id);
    if (issue && project.issueComments) {
      // Not awaited: a failed comment is a warning on the change, never a reason not to start it.
      const text = `Specloop started work on this issue: **${row.title}** (branch \`${branchOf(row)}\`).`;
      void commentOnIssue(project.repoPath, issue.number, text).catch((e) =>
        store.addEvent(row.id, null, "warning", `Couldn't comment on issue #${issue.number}`, e instanceof Error ? e.message : String(e)),
      );
    }
    return c.json(store.getChange(row.id));
  });
  app.get("/changes/:id", async (c) => {
    const change = store.getChange(c.req.param("id"));
    if (!change) return c.json({ error: "not found" }, 404);
    if (!store.getProject(change.projectId)) return c.json({ error: "This change's project was removed" }, 404);
    delivery?.checkSoon(change.id);
    const detail: ChangeDetail = {
      change,
      project: store.getProject(change.projectId)!,
      runs: store.listRuns(change.id),
      testRuns: store.listTestRuns(change.id),
      decisions: store.listDecisions(change.id),
      lockedFiles: store.getChangeRow(change.id)!.state.testFiles,
      testLabels: store.getChangeRow(change.id)!.state.testLabels,
      disputes: change.status === "needs_attention" ? store.getChangeRow(change.id)!.state.disputes : [],
      roundLimit: engine.roundLimit(change.id),
      gateBaseline: store.getChangeRow(change.id)!.state.gateBaseline,
      checkpoints: store.listCheckpoints(change.id),
      behind: await behindBase(change, store.getProject(change.projectId)!).catch(() => null),
      lastStep: change.status === "running" ? engine.lastStep(change.id) : null,
      taskProgress: await taskProgress(await changeDocsSource(change, store.getProject(change.projectId))).catch(() => null),
      baseSpecCommits: await baseSpecCommits(store.getProject(change.projectId)!).catch(() => 0),
      unpushed: await unpushed(change, store.getProject(change.projectId)!.repoPath),
      parent: change.parentId ? store.link(change.parentId) : null,
      followUps: store.followUps(change.id),
    };
    return c.json(detail);
  });
  app.get("/changes/:id/events", (c) =>
    c.json(store.listEvents(c.req.param("id"), Number(c.req.query("after") ?? 0))),
  );
  /** Where the change's own work starts: its base commit, or the base branch commit its last sync merged in. */
  const diffFrom = (change: Change) => store.getChangeRow(change.id)?.state.syncBase || change.baseCommit;
  /** Where to read a change's code from: its worktree, or once that is gone, its branch in the main repository. */
  const codeRef = (change: Change) => {
    if (!change.baseCommit) return null;
    if (change.worktreePath && existsSync(change.worktreePath)) return { cwd: change.worktreePath, ref: "HEAD" };
    const repo = store.getProject(change.projectId)?.repoPath;
    return repo && change.branch && existsSync(repo) ? { cwd: repo, ref: change.branch } : null;
  };
  app.get("/changes/:id/docs", async (c) => {
    const change = store.getChange(c.req.param("id"));
    if (!change) return c.json({});
    const source = await changeDocsSource(change, store.getProject(change.projectId), true);
    return c.json(source ? await readDocs(source) : {});
  });
  app.get("/changes/:id/diff", async (c) => {
    const change = store.getChange(c.req.param("id"));
    const where = change && codeRef(change);
    if (!change || !where) return c.text("");
    const runId = c.req.query("run");
    let range = [diffFrom(change), where.ref];
    if (runId) {
      const run = store.listRuns(change.id).find((r) => r.id === runId);
      if (run?.commit) range = [`${run.commit}~1`, run.commit];
    }
    const file = c.req.query("file");
    const paths = file ? [file] : [".", ...SPEC_DIFF_EXCLUDES];
    const diff = await git(where.cwd, ["diff", "--no-color", ...range, "--", ...paths]).catch(() => "");
    return c.text(diff);
  });
  // Files the change touches (code and tests, not the OpenSpec documents), with line counts.
  app.get("/changes/:id/files", async (c) => {
    const change = store.getChange(c.req.param("id"));
    const where = change && codeRef(change);
    if (!change || !where) return c.json([]);
    const out = await git(where.cwd, ["diff", "--numstat", diffFrom(change), where.ref, "--", ".", ...SPEC_DIFF_EXCLUDES]).catch(() => "");
    const lockedSet = new Set((store.getChangeRow(change.id)?.state.testFiles ?? []).map(toPosix));
    return c.json(
      out.split("\n").filter(Boolean).map((l) => {
        const [a, r, ...f] = l.split("\t");
        const path = f.join("\t");
        return { path, added: a === "-" ? 0 : Number(a), removed: r === "-" ? 0 : Number(r), test: lockedSet.has(path) };
      }),
    );
  });

  const action = (name: string, fn: (id: string, body: Record<string, unknown>) => void | Promise<void>) =>
    app.post(`/changes/:id/${name}`, async (c) => {
      const id = c.req.param("id");
      if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
      try {
        await fn(id, await c.req.json().catch(() => ({})));
      } catch (e) {
        if (e instanceof z.ZodError) throw e;
        return c.json({ error: (e as Error).message }, 409);
      }
      return c.json(store.getChange(id));
    });
  action("pause", (id) => engine.pause(id));
  action("resume", (id) => engine.resume(id));
  action("finish", (id) => engine.finishAsIs(id));
  action("one-more-round", (id, body) => engine.oneMoreRound(id, typeof body.instruction === "string" ? body.instruction : ""));
  action("cancel", (id, body) => engine.cancel(id, body.removeSpec === true));
  action("approve", (id, body) => engine.approve(id, typeof body.notes === "string" ? body.notes : ""));
  // A finished spike goes on as a Feature that explored; its estimate becomes the Feature's (Explore included).
  action("continue", (id, body) => {
    engine.continueAsFeature(id, typeof body.notes === "string" ? body.notes : "");
    const change = store.getChange(id)!;
    store.updateChange(id, { estimate: estimateCost(store, change.projectId, change.pipeline, { type: "feature", explore: true }) });
  });
  action("request-changes", (id, body) => {
    const feedback = z.string().trim().min(1, "Say what should change").parse(body.feedback);
    engine.requestProposalChanges(id, feedback);
  });
  app.put("/changes/:id/docs", async (c) => {
    const id = c.req.param("id");
    if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
    const body = z.object({ file: z.string().min(1), content: z.string() }).parse(await c.req.json());
    try {
      await engine.saveDoc(id, body.file, body.content);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
    return c.json({ ok: true });
  });
  /** Cost range for a new change; `pipeline` (JSON) defaults to the project's, then the global one. */
  app.get("/projects/:id/estimate", (c) => {
    const project = store.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const raw = c.req.query("pipeline");
    const type = z.enum(CHANGE_TYPES).default("feature").parse(c.req.query("type") || undefined);
    const depth = depthFor(type, z.enum(DEPTHS).default("full").parse(c.req.query("depth") || undefined));
    const inherited = project.pipeline ?? store.defaultPipeline();
    const pipeline = raw ? PipelineConfigSchema.parse(JSON.parse(raw)) : depth === "quick" ? quickPipeline(inherited) : inherited;
    return c.json({ estimate: estimateCost(store, project.id, pipeline, { type, depth, explore: exploreFor(type, c.req.query("explore") === "1", depth) }) });
  });

  // ---- a project's GitHub issues (New change form)
  /** Open issues; when gh can't list them, `unavailable` says why (status 200, shown in place of the list). */
  app.get("/projects/:id/issues", async (c) => {
    const project = store.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    try {
      return c.json({ issues: await listIssues(project.repoPath, c.req.query("q") ?? ""), unavailable: "" });
    } catch (e) {
      if (e instanceof PrError) return c.json({ issues: [], unavailable: e.message });
      throw e;
    }
  });
  /** One issue, with the request a change started from it gets. */
  app.get("/projects/:id/issues/:number", async (c) => {
    const project = store.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const n = z.coerce.number().int().positive().parse(c.req.param("number"));
    try {
      return c.json(await getIssue(project.repoPath, n));
    } catch (e) {
      if (e instanceof PrError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  });

  // ---- open changes in the repositories that Specloop didn't make
  app.get("/repo-changes", async (c) => {
    const id = c.req.query("projectId");
    return c.json(await listRepoChanges(store, store.listProjects().filter((p) => !id || p.id === id)));
  });
  app.get("/projects/:id/repo-changes/:slug", async (c) => {
    const project = store.getProject(c.req.param("id"));
    const found = project && (await readRepoChange(store, project, c.req.param("slug")));
    return found ? c.json(found) : c.json({ error: "No such open change in the repository" }, 404);
  });
  app.post("/projects/:id/repo-changes/:slug/adopt", async (c) => {
    const project = store.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const body = z
      .object({ type: z.enum(CHANGE_TYPES).default("feature"), depth: z.enum(DEPTHS).default("full"), pipeline: PipelineConfigSchema.optional() })
      .parse(await c.req.json());
    try {
      return c.json(await adoptChange(store, engine, project, c.req.param("slug"), body));
    } catch (e) {
      if (e instanceof AdoptError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  });

  // ---- a project's OpenSpec capabilities
  app.get("/projects/:id/specs", async (c) => {
    const project = store.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    return c.json(await listCapabilities(project));
  });
  app.get("/projects/:id/specs/*", async (c) => {
    const project = store.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const path = decodeURIComponent(c.req.path.replace(/^.*?\/specs\//, ""));
    const text = await readCapability(project, path);
    return text === null ? c.json({ error: "No such capability" }, 404) : c.json({ path, text });
  });
  /** One capability's requirements with the changes and labelled tests behind each. */
  app.get("/projects/:id/trace/*", async (c) => {
    const project = store.getProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const path = decodeURIComponent(c.req.path.replace(/^.*?\/trace\//, ""));
    const trace = await traceCapability(store, project, path);
    return trace ? c.json(trace) : c.json({ error: "No such capability" }, 404);
  });
  /** Every project's capabilities, for the Specs page. */
  app.get("/specs", async (c) => c.json(await allSpecs(store.listProjects())));
  app.get("/changes/:id/leftover-issues", (c) => c.json(store.leftoverIssues(c.req.param("id"))));

  // ---- diff review
  app.get("/changes/:id/comments", (c) => c.json(store.listComments(c.req.param("id"))));
  app.post("/changes/:id/comments", async (c) => {
    const id = c.req.param("id");
    if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
    const b = z
      .object({ file: z.string().min(1), line: z.number().int().positive(), lineText: z.string().default(""), body: z.string().trim().min(1, "Write a comment") })
      .parse(await c.req.json());
    return c.json(store.addComment({ changeId: id, ...b }));
  });
  // `{ body }` edits a pending Specloop comment; `{ selected }` / `{ dismissed: true }` handle an unsent GitHub comment.
  app.patch("/changes/:id/comments/:cid", async (c) => {
    const b = z
      .union([
        z.object({ body: z.string().trim().min(1, "Write a comment") }).strict(),
        z.object({ selected: z.boolean() }).strict(),
        z.object({ dismissed: z.literal(true) }).strict(),
      ])
      .parse(await c.req.json());
    if ("body" in b) {
      const out = store.updateComment(c.req.param("id"), c.req.param("cid"), b.body);
      if (out === "github") return c.json({ error: "A GitHub comment can't be edited here; edit it on GitHub" }, 409);
      return out ? c.json(out) : c.json({ error: "Only pending comments can be edited" }, 409);
    }
    const out = store.flagGithubComment(c.req.param("id"), c.req.param("cid"), b);
    return out ? c.json(out) : c.json({ error: "Only GitHub comments not yet sent or dismissed can be selected or dismissed" }, 409);
  });
  app.delete("/changes/:id/comments/:cid", (c) => {
    const out = store.deleteComment(c.req.param("id"), c.req.param("cid"));
    if (out === "github") return c.json({ error: "A GitHub comment can't be deleted; dismiss it instead" }, 409);
    return out ? c.json({ ok: true }) : c.json({ error: "Only pending comments can be deleted" }, 409);
  });
  /** "Check now": reads the pull request's review comments right away. */
  app.post("/changes/:id/github-comments/refresh", async (c) => {
    const id = c.req.param("id");
    if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
    if (!delivery) return c.json({ error: "Not watching pull requests" }, 409);
    await delivery.checkComments(id, true);
    return c.json({ ...delivery.commentsStatus(id), comments: store.listComments(id) });
  });
  /** When the PR's comments were last read, and why that failed if it did. */
  app.get("/changes/:id/comments/github-status", (c) => {
    const id = c.req.param("id");
    if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
    return c.json(delivery?.commentsStatus(id) ?? { checkedAt: null, problem: "" });
  });
  action("disputes", (id, body) => {
    const decision = body.decision === "rewrite" || body.decision === "keep" ? body.decision : null;
    if (!decision) throw new Error('decision must be "rewrite" or "keep"');
    return engine.resolveDisputes(id, decision, typeof body.note === "string" ? body.note : "");
  });
  action("review", (id, body) => engine.sendReview(id, typeof body.note === "string" ? body.note : ""));

  app.post("/changes/:id/sync", async (c) => {
    const id = c.req.param("id");
    if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
    const { mode } = z.object({ mode: z.enum(["merge", "manual", "agent"]) }).parse(await c.req.json().catch(() => ({})));
    try {
      await engine.syncWithBase(id, mode);
      return c.json({ change: store.getChange(id) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
  });
  app.post("/changes/:id/retry", async (c) => {
    const id = c.req.param("id");
    const change = store.getChange(id);
    if (!change) return c.json({ error: "not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const phase = z.enum(PIPELINE).parse(body.phase ?? change.phase);
    // Only the steps the type runs; rerunning a Feature from Explore turns Explore on.
    if (!changePhases(change).includes(phase) && !(phase === "explore" && change.type === "feature" && change.depth === "full"))
      return c.json({ error: `A ${CHANGE_TYPE_PRESETS[change.type].label.toLowerCase()} doesn't run ${PHASE_LABEL[phase]}` }, 400);
    const depth = z.enum(DEPTHS).optional().parse(body.depth);
    if (depth === "quick" && change.depth !== "quick") return c.json({ error: "A Full change can't become Quick" }, 400);
    const asFull = depth === "full" && change.depth === "quick";
    if (asFull && phase !== changePhases(change)[0]) return c.json({ error: "Rerun from the first step to run the change as Full" }, 400);
    engine.retryFrom(id, phase, typeof body.instruction === "string" ? body.instruction : "", asFull);
    if (asFull) {
      const full = store.getChange(id)!;
      store.updateChange(id, { estimate: estimateCost(store, full.projectId, full.pipeline, full) });
    }
    return c.json(store.getChange(id));
  });

  app.post("/changes/:id/apply", async (c) => {
    const id = c.req.param("id");
    if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
    try {
      const res = await applyToBase(store, id);
      return c.json({ ...res, change: store.getChange(id) });
    } catch (e) {
      if (e instanceof PrError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  });
  app.post("/changes/:id/ship", async (c) => {
    const id = c.req.param("id");
    if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
    try {
      await engine.ship(id, "manual");
      return c.json({ change: store.getChange(id) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
  });
  app.post("/changes/:id/unship", (c) => {
    const id = c.req.param("id");
    if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
    engine.unship(id);
    return c.json({ change: store.getChange(id) });
  });

  // ---- worktrees on disk
  const worktreeUsage = async () => {
    const rows = await Promise.all(
      store
        .listChanges()
        .filter((ch) => ch.worktreePath && existsSync(ch.worktreePath))
        .map(async (ch) => ({ changeId: ch.id, title: ch.title, status: ch.status, delivery: ch.delivery, path: ch.worktreePath, bytes: await dirSize(ch.worktreePath) })),
    );
    return { totalBytes: rows.reduce((n, r) => n + r.bytes, 0), worktrees: rows.sort((a, b) => b.bytes - a.bytes) };
  };
  app.get("/worktrees/usage", async (c) => c.json(await worktreeUsage()));
  /** Removes the worktrees of shipped and cancelled changes; ones with uncommitted edits are kept and reported. */
  app.post("/worktrees/cleanup", async (c) => {
    const removed: string[] = [];
    const kept: { changeId: string; title: string; files: string[] }[] = [];
    let freedBytes = 0;
    for (const ch of store.listChanges()) {
      if (!(ch.delivery === "shipped" || ch.status === "cancelled") || !ch.worktreePath || !existsSync(ch.worktreePath)) continue;
      const bytes = await dirSize(ch.worktreePath);
      const r = await engine.removeWorktree(ch.id).catch(() => ({ removed: false, kept: [] as string[] }));
      if (r.removed) {
        removed.push(ch.id);
        freedBytes += bytes;
      } else if (r.kept.length) kept.push({ changeId: ch.id, title: ch.title, files: r.kept });
    }
    return c.json({ removed, kept, freedBytes, usage: await worktreeUsage() });
  });

  app.post("/changes/:id/archive-spec", async (c) => {
    const id = c.req.param("id");
    if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
    try {
      const archive = await engine.archiveSpec(id);
      return c.json({ archive, change: store.getChange(id) });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      store.addEvent(id, null, "error", "Archiving the OpenSpec change failed", msg);
      return c.json({ error: msg }, 409);
    }
  });
  app.post("/changes/:id/pr", async (c) => {
    const id = c.req.param("id");
    if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
    try {
      const pr = await pushAndOpenPr(store, id);
      return c.json({ ...pr, change: store.getChange(id) });
    } catch (e) {
      if (e instanceof PrError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  });

  app.delete("/changes/:id", async (c) => {
    const change = store.getChange(c.req.param("id"));
    if (change && c.req.query("removeSpec") === "1") {
      try {
        await engine.refuseIfBusy(change.id);
        await engine.cancel(change.id);
        await engine.settled(change.id);
        await engine.removeSpec(change.id);
      } catch (e) {
        return c.json({ error: (e as Error).message }, 409);
      }
    }
    if (change) await removeChange(store, engine, change, c.req.query("deleteBranch") === "1");
    return c.json({ ok: true });
  });

  app.post("/decisions/:id/override", async (c) => {
    const { text } = z.object({ text: z.string() }).parse(await c.req.json());
    const d = store.setOverride(c.req.param("id"), text.trim());
    return d ? c.json(d) : c.json({ error: "not found" }, 404);
  });
  app.post("/decisions/:id/reviewed", (c) => {
    const d = store.markReviewed(c.req.param("id"));
    return d ? c.json(d) : c.json({ error: "not found" }, 404);
  });

  // ---- inbox
  app.get("/inbox", (c) => c.json(buildInbox(store, c.req.query("projectId") || undefined)));

  // ---- insights
  /** Figures across changes; an unknown project simply matches no changes. */
  app.get("/insights", (c) => {
    const period = c.req.query("period") || "30";
    const type = c.req.query("type") || "all";
    if (!(INSIGHT_PERIODS as readonly string[]).includes(period)) return c.json({ error: "Unknown period" }, 400);
    if (type !== "all" && !(CHANGE_TYPES as readonly string[]).includes(type)) return c.json({ error: "Unknown change type" }, 400);
    const filters = { projectId: c.req.query("project") || "all", type, period } as InsightsFilters;
    return c.json(computeInsights(store, filters));
  });

  // ---- open in IDE
  app.post("/open", async (c) => {
    const body = z.object({ changeId: z.string().optional(), projectId: z.string().optional(), file: z.string().optional() }).parse(await c.req.json());
    let root = "";
    if (body.changeId) {
      // A shipped change's worktree is gone: open the project's own checkout instead.
      const ch = store.getChange(body.changeId);
      root = ch?.worktreePath && existsSync(ch.worktreePath) ? ch.worktreePath : (ch && store.getProject(ch.projectId)?.repoPath) || "";
    }
    else if (body.projectId) root = store.getProject(body.projectId)?.repoPath ?? "";
    if (!root) return c.json({ error: "nothing to open" }, 404);
    let target = root;
    if (body.file) {
      target = join(root, body.file);
      if (isAbsolute(body.file) || !isInside(root, target)) return c.json({ error: "bad path" }, 400);
    }
    if (!existsSync(target)) return c.json({ error: `Not found on disk: ${target}` }, 404);
    // Quotes are honoured, so a path with spaces works: "C:\Program Files\…\code.cmd" --wait
    const editor = splitCommand(store.getSetting("editor", "code"));
    if (!editor.length) return c.json({ error: "Set the editor command in Settings" }, 400);
    // Open the folder too so the editor gets the workspace context, then the file.
    const args = [...editor.slice(1), ...(body.file ? [root, target] : [root])];
    const result = await launchEditor(editor[0], args);
    if (!result.ok) return c.json({ error: result.error }, 500);
    return c.json({ ok: true, opened: target, editor: editor[0] });
  });

  // ---- live stream (all changes, or one change with replay)
  app.get("/stream", (c) => {
    const changeId = c.req.query("changeId");
    const after = Number(c.req.query("after") ?? 0);
    return streamSSE(c, async (stream) => {
      const queue: StreamMessage[] = [];
      let wake: (() => void) | null = null;
      const onMsg = (m: StreamMessage) => {
        if (changeId) {
          const cid = m.type === "event" ? m.event.changeId : m.type === "step" ? m.changeId : m.change.id;
          if (cid !== changeId) return;
        } else if (m.type !== "change") return; // board only needs change updates
        queue.push(m);
        wake?.();
      };
      store.bus.on("message", onMsg);
      stream.onAbort(() => {
        store.bus.off("message", onMsg);
        wake?.();
      });
      if (changeId) for (const event of store.listEvents(changeId, after)) queue.push({ type: "event", event });
      while (!stream.aborted) {
        while (queue.length) await stream.writeSSE({ data: JSON.stringify(queue.shift()) });
        await Promise.race([new Promise<void>((r) => (wake = r)), stream.sleep(15_000)]);
        wake = null;
        if (!queue.length) await stream.writeSSE({ event: "ping", data: "" });
      }
    });
  });

  return app;
}

/**
 * Starts the editor CLI and waits briefly for it. Editor launchers like `code` hand off to the running app and
 * exit quickly, so a non-zero exit or a missing binary is reported instead of silently swallowed. Launchers that
 * keep running past the grace period are left alone and counted as success.
 */
function launchEditor(cmd: string, args: string[], graceMs = 5000): Promise<{ ok: true } | { ok: false; error: string }> {
  return new Promise((resolveLaunch) => {
    const child = spawnProgram(cmd, args, { detached: true, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let settled = false;
    const done = (r: { ok: true } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr?.removeAllListeners("data");
      child.stderr?.destroy();
      child.unref();
      resolveLaunch(r);
    };
    const timer = setTimeout(() => done({ ok: true }), graceMs);
    child.stderr?.on("data", (d) => (stderr = (stderr + d).slice(-2000)));
    child.on("error", (e: NodeJS.ErrnoException) =>
      done({ ok: false, error: e.code === "ENOENT" ? `Editor command "${cmd}" not found. Set the editor command in Settings.` : e.message }),
    );
    child.on("exit", (code) =>
      done(code === 0 ? { ok: true } : { ok: false, error: `"${cmd}" exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}` }),
    );
  });
}

/** The branch new work should start from: the remote's default branch if known, else the current one. */
async function defaultBranch(repo: string) {
  const remoteHead = await git(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).catch(() => "");
  if (remoteHead) {
    const name = remoteHead.replace(/^origin\//, "");
    if (await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]).then(() => true, () => false)) return name;
  }
  return git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "main");
}

async function waitForSetup(store: Store, projectId: string, ms = 5 * 60_000) {
  const start = Date.now();
  while (isSetupRunning(projectId) && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 200));
}

/** Bytes on disk under a folder (symlinks not followed). */
async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isFile()) continue;
    total += await lstat(join(e.parentPath, e.name)).then((s) => s.size, () => 0);
  }
  return total;
}

/** Stops a change and deletes it with its worktree; optionally its branch too. */
export async function removeChange(store: Store, engine: Engine, change: Change, deleteBranch: boolean) {
  engine.cancel(change.id);
  // The repo is known from the project, or, for an orphan, from the worktree's own git metadata.
  const repo =
    store.getProject(change.projectId)?.repoPath ??
    (change.worktreePath && existsSync(change.worktreePath)
      ? await git(change.worktreePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((d) => resolve(d, ".."), () => "")
      : "");
  if (change.worktreePath) {
    const removed = repo ? await git(repo, ["worktree", "remove", "--force", change.worktreePath]).then(() => true, () => false) : false;
    // A file still open (a dev server, a test, the antivirus) makes this fail on Windows: carry on and say so, so the
    // change is still removed and the folder can be deleted by hand.
    const left = removed ? null : await removeDir(change.worktreePath);
    if (left) console.warn(`Could not delete ${change.worktreePath}: ${left}`);
    if (repo) await git(repo, ["worktree", "prune"]).catch(() => {});
  }
  if (deleteBranch && repo && change.branch) await git(repo, ["branch", "-D", change.branch]).catch(() => {});
  store.deleteChange(change.id);
}

/** Deletes changes whose project no longer exists (left behind by older versions). Returns how many. */
export async function removeOrphanChanges(store: Store, engine: Engine) {
  const projects = new Set(store.listProjects().map((p) => p.id));
  const orphans = store.listChanges().filter((c) => !projects.has(c.projectId));
  for (const c of orphans) {
    await removeChange(store, engine, c, false).catch((e: Error) => console.warn(`Could not remove orphan change ${c.id}: ${e.message}`));
  }
  return orphans.length;
}
