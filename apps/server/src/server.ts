import { serve, type ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { api, removeOrphanChanges } from "./api.js";
import { DeliveryWatcher } from "./delivery.js";
import { openDb } from "./db.js";
import { Engine } from "./engine.js";
import { WEB_DIST } from "./paths.js";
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
  const app = new Hono();
  app.route("/", api(store, engine, delivery));

  const web = o.webDist ?? WEB_DIST;
  if (existsSync(web)) {
    const root = relative(process.cwd(), web) || ".";
    app.use("/*", serveStatic({ root }));
    const index = readFileSync(join(web, "index.html"), "utf8");
    app.get("*", (c) => c.html(index)); // SPA fallback
  }

  const hostname = o.hostname ?? "127.0.0.1";
  return new Promise((resolve, reject) => {
    let server: ServerType;
    const onError = (err: Error) => reject(err);
    server = serve({ fetch: app.fetch, port: o.port, hostname }, (info) => {
      server.off("error", onError);
      void removeOrphanChanges(store, engine).then((n) => {
        if (n) console.log(`Removed ${n} change(s) whose project was deleted`);
        engine.recover();
        delivery.start();
      });
      resolve({
        url: `http://${hostname}:${info.port}`,
        port: info.port,
        engine,
        store,
        close: () => {
          delivery.stop();
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
    server.once("error", onError);
  });
}
