import { serve, type ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type MiddlewareHandler } from "hono";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { api, removeOrphanChanges } from "./api.js";
import { DeliveryWatcher } from "./delivery.js";
import { openDb } from "./db.js";
import { Engine } from "./engine.js";
import { WEB_DIST } from "./paths.js";
import { killAllCommands } from "./shell.js";
import { Store } from "./store.js";

export interface RunningServer {
  url: string;
  port: number;
  engine: Engine;
  store: Store;
  close: () => Promise<void>;
}

/**
 * Opens the database, starts the engine and serves the API plus the built web UI. Used by the CLI entry
 * (`index.ts`) and by the desktop app. Rejects with the listen error (e.g. EADDRINUSE) instead of exiting.
 */
export function startServer(o: { port: number; hostname?: string; webDist?: string }): Promise<RunningServer> {
  const store = new Store(openDb());
  const engine = new Engine(store);
  const delivery = new DeliveryWatcher(store, engine);
  const hostname = o.hostname ?? "127.0.0.1";
  const app = new Hono();
  app.use("*", localOnly(hostname));
  app.route("/", api(store, engine, delivery));

  const web = o.webDist ?? WEB_DIST;
  if (existsSync(web)) {
    const root = relative(process.cwd(), web) || ".";
    app.use("/*", serveStatic({ root }));
    const index = readFileSync(join(web, "index.html"), "utf8");
    app.get("*", (c) => c.html(index)); // SPA fallback
  }

  return new Promise((resolve, reject) => {
    let server: ServerType;
    const onError = (err: Error) => reject(err);
    server = serve({ fetch: app.fetch, port: o.port, hostname }, (info) => {
      server.off("error", onError);
      // Recovery and the delivery watcher start whatever the cleanup of old changes does.
      void removeOrphanChanges(store, engine)
        .then((n) => n && console.log(`Removed ${n} change(s) whose project was deleted`))
        .catch((e: Error) => console.warn(`Cleaning up old changes failed: ${e.message}`))
        .finally(() => {
          engine.recover();
          delivery.start();
        });
      resolve({
        url: `http://${hostname}:${info.port}`,
        port: info.port,
        engine,
        store,
        close: async () => {
          delivery.stop();
          // Agents first (their runs end as "queued", resumed on the next start), then any command still running:
          // test servers, watchers and builds would otherwise outlive Specloop.
          await engine.shutdown();
          killAllCommands();
          // Open event streams would keep close() waiting forever.
          (server as import("node:http").Server).closeAllConnections?.();
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
    server.once("error", onError);
  });
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const hostOf = (h: string) => (h.startsWith("[") ? h.slice(0, h.indexOf("]") + 1) : h.split(":")[0]).toLowerCase();

/**
 * Only this computer's own pages may use the API. The server listens on 127.0.0.1, but a website open in the user's
 * browser can still send it requests: a form-style POST needs no CORS permission (it could start agent runs that
 * cost money, or installs), and a site whose DNS name is re-pointed at 127.0.0.1 could even read the answers.
 * So, when listening on loopback, the Host must be loopback; and a request that changes something must not come
 * from another site's page (its Origin, which browsers always send for those, must be a loopback address).
 */
function localOnly(bound: string): MiddlewareHandler {
  const loopbackOnly = LOOPBACK.has(bound);
  return async (c, next) => {
    if (loopbackOnly && !LOOPBACK.has(hostOf(c.req.header("host") ?? ""))) return c.text("Forbidden host", 403);
    const origin = c.req.header("origin");
    if (origin && !["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      let ok = false;
      try {
        const u = new URL(origin);
        ok = LOOPBACK.has(hostOf(u.host)) || (!loopbackOnly && u.host === c.req.header("host"));
      } catch {}
      if (!ok) return c.json({ error: "Requests from other websites are not allowed" }, 403);
    }
    await next();
  };
}
