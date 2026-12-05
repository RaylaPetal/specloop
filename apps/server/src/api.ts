import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve } from "node:path";
import {
  AGENT_KINDS,
  PIPELINE,
  PipelineConfigSchema,
  type AgentAvailability,
  type ChangeDetail,
  type StreamMessage,
} from "@specloop/shared";
import { adapters } from "./agents/index.js";
import { newChangeRow, type Engine } from "./engine.js";
import { changeDir } from "./prompts.js";
import { git } from "./shell.js";
import type { Store } from "./store.js";

const ProjectInput = z.object({
  name: z.string().min(1),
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
});

export function api(store: Store, engine: Engine) {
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
  app.get("/settings", (c) => c.json({ pipeline: store.defaultPipeline(), editor: store.getSetting("editor", "code") }));
  app.put("/settings", async (c) => {
    const body = z.object({ pipeline: PipelineConfigSchema.optional(), editor: z.string().optional() }).parse(await c.req.json());
    if (body.pipeline) store.setSetting("pipeline", body.pipeline);
    if (body.editor !== undefined) store.setSetting("editor", body.editor);
    return c.json({ pipeline: store.defaultPipeline(), editor: store.getSetting("editor", "code") });
  });

  // ---- projects
  app.get("/projects", (c) => c.json(store.listProjects()));
  app.post("/projects", async (c) => {
    const body = ProjectInput.parse(await c.req.json());
    const repoPath = resolve(body.repoPath.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
    if (!existsSync(repoPath)) return c.json({ error: `Path does not exist: ${repoPath}` }, 400);
    const top = await git(repoPath, ["rev-parse", "--show-toplevel"]).catch(() => "");
    if (!top) return c.json({ error: `Not a git repository: ${repoPath}` }, 400);
    const baseBranch = body.baseBranch || (await git(top, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "main"));
    return c.json(store.createProject({ ...body, repoPath: top, baseBranch }));
  });
  app.patch("/projects/:id", async (c) => {
    const body = ProjectInput.partial().parse(await c.req.json());
    const p = store.updateProject(c.req.param("id"), body);
    return p ? c.json(p) : c.json({ error: "not found" }, 404);
  });
  app.delete("/projects/:id", (c) => {
    store.deleteProject(c.req.param("id"));
    return c.json({ ok: true });
  });

  // ---- changes
  app.get("/changes", (c) => c.json(store.listChanges(c.req.query("projectId") || undefined)));
  app.post("/changes", async (c) => {
    const body = ChangeInput.parse(await c.req.json());
    const project = store.getProject(body.projectId);
    if (!project) return c.json({ error: "project not found" }, 404);
    const pipeline = body.pipeline ?? project.pipeline ?? store.defaultPipeline();
    const row = newChangeRow(project, body.title, body.request, pipeline);
    store.insertChange(row);
    engine.enqueue(row.id);
    return c.json(store.getChange(row.id));
  });
  app.get("/changes/:id", (c) => {
    const change = store.getChange(c.req.param("id"));
    if (!change) return c.json({ error: "not found" }, 404);
    const detail: ChangeDetail = {
      change,
      project: store.getProject(change.projectId)!,
      runs: store.listRuns(change.id),
      testRuns: store.listTestRuns(change.id),
      decisions: store.listDecisions(change.id),
      lockedFiles: store.getChangeRow(change.id)!.state.testFiles,
    };
    return c.json(detail);
  });
  app.get("/changes/:id/events", (c) =>
    c.json(store.listEvents(c.req.param("id"), Number(c.req.query("after") ?? 0))),
  );
  app.get("/changes/:id/docs", async (c) => {
    const change = store.getChange(c.req.param("id"));
    if (!change?.worktreePath) return c.json({});
    const dir = join(change.worktreePath, changeDir(change));
    const docs: Record<string, string> = {};
    if (existsSync(dir)) {
      for (const f of (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()) {
        docs[f] = await readFile(join(dir, f), "utf8");
      }
    }
    return c.json(docs);
  });
  app.get("/changes/:id/diff", async (c) => {
    const change = store.getChange(c.req.param("id"));
    if (!change?.worktreePath || !change.baseCommit) return c.text("");
    const runId = c.req.query("run");
    let range = [`${change.baseCommit}`, "HEAD"];
    if (runId) {
      const run = store.listRuns(change.id).find((r) => r.id === runId);
      if (run?.commit) range = [`${run.commit}~1`, run.commit];
    }
    const diff = await git(change.worktreePath, ["diff", "--no-color", ...range, "--", ".", ":(exclude)specs/changes"]).catch(() => "");
    return c.text(diff);
  });

  const action = (name: string, fn: (id: string, body: Record<string, unknown>) => void) =>
    app.post(`/changes/:id/${name}`, async (c) => {
      const id = c.req.param("id");
      if (!store.getChange(id)) return c.json({ error: "not found" }, 404);
      fn(id, await c.req.json().catch(() => ({})));
      return c.json(store.getChange(id));
    });
  action("pause", (id) => engine.pause(id));
  action("resume", (id) => engine.resume(id));
  action("cancel", (id) => engine.cancel(id));
  action("approve", (id) => engine.approve(id));
  action("retry", (id, body) => {
    const phase = z.enum(PIPELINE).parse(body.phase ?? store.getChange(id)!.phase);
    engine.retryFrom(id, phase);
  });

  app.delete("/changes/:id", async (c) => {
    const change = store.getChange(c.req.param("id"));
    if (!change) return c.json({ ok: true });
    engine.cancel(change.id);
    const project = store.getProject(change.projectId);
    if (project && change.worktreePath) {
      await git(project.repoPath, ["worktree", "remove", "--force", change.worktreePath]).catch(() => rm(change.worktreePath, { recursive: true, force: true }));
      if (c.req.query("deleteBranch") === "1" && change.branch) await git(project.repoPath, ["branch", "-D", change.branch]).catch(() => {});
    }
    store.deleteChange(change.id);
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
    if (body.changeId) root = store.getChange(body.changeId)?.worktreePath ?? "";
    else if (body.projectId) root = store.getProject(body.projectId)?.repoPath ?? "";
    if (!root) return c.json({ error: "nothing to open" }, 404);
    let target = root;
    if (body.file) {
      if (isAbsolute(body.file) || normalize(body.file).startsWith("..")) return c.json({ error: "bad path" }, 400);
      target = join(root, body.file);
    }
    const editor = store.getSetting("editor", "code").trim().split(/\s+/);
    // Open the folder too so the editor gets the workspace context, then the file.
    const args = [...editor.slice(1), ...(body.file ? [root, target] : [root])];
    const child = spawn(editor[0], args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return c.json({ ok: true, opened: target });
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
