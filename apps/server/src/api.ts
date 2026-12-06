import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, resolve } from "node:path";
import {
  AGENT_KINDS,
  PIPELINE,
  PipelineConfigSchema,
  TOOL_IDS,
  type AgentAvailability,
  type ChangeDetail,
  type StreamMessage,
} from "@specloop/shared";
import { adapters } from "./agents/index.js";
import { DEMO_PIPELINE, seedDemo } from "./demo.js";
import { newChangeRow, type Engine } from "./engine.js";
import { modelCatalog } from "./models.js";
import { DATA_DIR, DOCS_DIR, WORKTREES_DIR } from "./paths.js";
import { isSetupRunning, startSetup } from "./setup.js";
import { installTool, toolStatus } from "./tools.js";
import { PrError, pushAndOpenPr } from "./pr.js";
import { applyToBase } from "./merge.js";
import type { DeliveryWatcher } from "./delivery.js";
import { behindBase, unpushed } from "./sync.js";
import { changeDocsDir, SPEC_DIFF_EXCLUDES } from "./openspec.js";
import { listCapabilities, readCapability } from "./specs.js";
import { estimateCost } from "./estimate.js";
import { envName, LIMIT_KEYS, LIMIT_MAX, LIMIT_MIN, readLimits } from "./limits.js";
import { git } from "./shell.js";
import type { Store } from "./store.js";
import type { Change } from "@specloop/shared";

const ProjectInput = z.object({
  name: z.string().default(""),
  repoPath: z.string().min(1),
  baseBranch: z.string().default(""),
  setupCommand: z.string().default(""),
  testCommand: z.string().default(""),
  junitPath: z.string().default(""),
  extraRepos: z.array(z.string()).default([]),
  notes: z.string().default(""),
  pipeline: PipelineConfigSchema.nullable().default(null),
});

const ChangeInput = z.object({
  projectId: z.string(),
  title: z.string().min(1),
  request: z.string().min(1),
  pipeline: PipelineConfigSchema.optional(),
  /** Explore and pause for the human before writing the proposal. */
  explore: z.boolean().default(false),
  /** Follow up on this finished change. */
  parentId: z.string().optional(),
  /** Indices into the parent's leftover review issues, added to the request. */
  issues: z.array(z.number().int().nonnegative()).default([]),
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
    const repoPath = resolve(body.repoPath.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
    if (!existsSync(repoPath)) return c.json({ error: `Path does not exist: ${repoPath}` }, 400);
    const top = await git(repoPath, ["rev-parse", "--show-toplevel"]).catch(() => "");
    if (!top) return c.json({ error: `Not a git repository: ${repoPath}` }, 400);
    if (store.listProjects().some((p) => p.repoPath === top)) return c.json({ error: `Already added: ${top}` }, 409);
    const baseBranch = body.baseBranch || (await defaultBranch(top));
    const project = store.createProject({ ...body, name: body.name.trim() || basename(top), repoPath: top, baseBranch });
    startSetup(store, project.id);
    return c.json(store.getProject(project.id));
  });
  app.post("/projects/:id/setup", (c) => {
    if (!store.getProject(c.req.param("id"))) return c.json({ error: "not found" }, 404);
    startSetup(store, c.req.param("id"));
    return c.json(store.getProject(c.req.param("id")));
  });

  // ---- AI tools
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
    store.insertChange(row);
    store.addEvent(row.id, null, "status", "Waiting for the demo project's setup to finish");
    // Queue once setup is done, so the run starts from the branch setup prepared.
    void waitForSetup(store, project.id).then(() => engine.enqueue(row.id));
    return c.json({ projectId: project.id, changeId: row.id });
  });
  app.patch("/projects/:id", async (c) => {
    const body = ProjectInput.partial().parse(await c.req.json());
    const p = store.updateProject(c.req.param("id"), body);
    return p ? c.json(p) : c.json({ error: "not found" }, 404);
  });
  // Removes the project with its changes and their worktrees. Branches stay in the repo, so no work is lost.
  app.delete("/projects/:id", async (c) => {
    const id = c.req.param("id");
    for (const change of store.listChanges(id)) await removeChange(store, engine, change, false);
    const project = store.getProject(id);
    const setupWt = join(WORKTREES_DIR, `setup-${id}`);
    if (project && existsSync(setupWt)) await git(project.repoPath, ["worktree", "remove", "--force", setupWt]).catch(() => rm(setupWt, { recursive: true, force: true }));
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
      if (parent.status !== "done") return c.json({ error: "Follow up on a change once it is done" }, 409);
      const leftovers = store.leftoverIssues(parent.id);
      const picked = [...new Set(body.issues)].map((i) => leftovers[i]).filter(Boolean);
      if (picked.length)
        request += `\n\nAlso address these issues the review of "${parent.title}" left open:\n${picked.map((i) => `- ${i.file ? `\`${i.file}\`: ` : ""}${i.description}`).join("\n")}`;
    }
    const row = {
      ...newChangeRow(project, body.title, request, pipeline, body.explore),
      parentId: body.parentId ?? "",
      estimate: estimateCost(store, project.id, pipeline, body.explore),
    };
    store.insertChange(row);
    engine.enqueue(row.id);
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
      behind: await behindBase(change, store.getProject(change.projectId)!).catch(() => null),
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
  /** The change's OpenSpec documents: in its worktree, or the copy kept when it shipped. */
  const docsDirOf = async (change: Change) => {
    if (change.worktreePath && existsSync(change.worktreePath)) {
      const dir = await changeDocsDir(change.worktreePath, change.slug);
      if (dir) return dir;
    }
    const kept = join(DOCS_DIR, change.id);
    return existsSync(kept) ? kept : null;
  };
  app.get("/changes/:id/docs", async (c) => {
    const change = store.getChange(c.req.param("id"));
    if (!change) return c.json({});
    const dir = await docsDirOf(change);
    const docs: Record<string, string> = {};
    if (dir) {
      // exploration → proposal → specs → design → tasks, the order they are written in.
      const rank = (f: string) => ["exploration.md", "proposal.md", "specs/", "design.md", "tasks.md"].findIndex((p) => f.startsWith(p));
      const files = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith(".md"));
      files.sort((a, b) => (rank(a) === -1 ? 9 : rank(a)) - (rank(b) === -1 ? 9 : rank(b)) || a.localeCompare(b));
      for (const f of files) docs[f] = await readFile(join(dir, f), "utf8");
    }
    return c.json(docs);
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
    const lockedSet = new Set(store.getChangeRow(change.id)?.state.testFiles ?? []);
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
  action("cancel", (id) => engine.cancel(id));
  action("approve", (id, body) => engine.approve(id, typeof body.notes === "string" ? body.notes : ""));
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
    const pipeline = raw ? PipelineConfigSchema.parse(JSON.parse(raw)) : (project.pipeline ?? store.defaultPipeline());
    return c.json({ estimate: estimateCost(store, project.id, pipeline, c.req.query("explore") === "1") });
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
  app.patch("/changes/:id/comments/:cid", async (c) => {
    const { body } = z.object({ body: z.string().trim().min(1, "Write a comment") }).parse(await c.req.json());
    const out = store.updateComment(c.req.param("id"), c.req.param("cid"), body);
    return out ? c.json(out) : c.json({ error: "Only pending comments can be edited" }, 409);
  });
  app.delete("/changes/:id/comments/:cid", (c) =>
    store.deleteComment(c.req.param("id"), c.req.param("cid")) ? c.json({ ok: true }) : c.json({ error: "Only pending comments can be deleted" }, 409),
  );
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
  action("retry", (id, body) => {
    const phase = z.enum(PIPELINE).parse(body.phase ?? store.getChange(id)!.phase);
    engine.retryFrom(id, phase, typeof body.instruction === "string" ? body.instruction : "");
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
    if (change) await removeChange(store, engine, change, c.req.query("deleteBranch") === "1");
    return c.json({ ok: true });
  });

  app.post("/decisions/:id/override", async (c) => {
    const { text } = z.object({ text: z.string() }).parse(await c.req.json());
    const d = store.setOverride(c.req.param("id"), text.trim());
    return d ? c.json(d) : c.json({ error: "not found" }, 404);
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
      if (isAbsolute(body.file) || normalize(body.file).startsWith("..")) return c.json({ error: "bad path" }, 400);
      target = join(root, body.file);
    }
    if (!existsSync(target)) return c.json({ error: `Not found on disk: ${target}` }, 404);
    const editor = store.getSetting("editor", "code").trim().split(/\s+/);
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
          const cid = m.type === "event" ? m.event.changeId : m.change.id;
          if (cid !== changeId) return;
        } else if (m.type === "event") return; // board only needs change updates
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
    const child = spawn(cmd, args, { detached: true, stdio: ["ignore", "ignore", "pipe"] });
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
    if (!removed) await rm(change.worktreePath, { recursive: true, force: true });
    if (repo) await git(repo, ["worktree", "prune"]).catch(() => {});
  }
  if (deleteBranch && repo && change.branch) await git(repo, ["branch", "-D", change.branch]).catch(() => {});
  store.deleteChange(change.id);
}

/** Deletes changes whose project no longer exists (left behind by older versions). Returns how many. */
export async function removeOrphanChanges(store: Store, engine: Engine) {
  const projects = new Set(store.listProjects().map((p) => p.id));
  const orphans = store.listChanges().filter((c) => !projects.has(c.projectId));
  for (const c of orphans) await removeChange(store, engine, c, false);
  return orphans.length;
}
