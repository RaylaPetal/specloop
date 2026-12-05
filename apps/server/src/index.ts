import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { api } from "./api.js";
import { openDb } from "./db.js";
import { Engine } from "./engine.js";
import { WEB_DIST } from "./paths.js";
import { Store } from "./store.js";

const store = new Store(openDb());
const engine = new Engine(store);

const app = new Hono();
app.route("/", api(store, engine));

if (existsSync(WEB_DIST)) {
  const root = relative(process.cwd(), WEB_DIST) || ".";
  app.use("/*", serveStatic({ root }));
  const index = readFileSync(join(WEB_DIST, "index.html"), "utf8");
  app.get("*", (c) => c.html(index)); // SPA fallback
}

const port = Number(process.env.PORT ?? 4317);
const hostname = process.env.HOST ?? "127.0.0.1";
const server = serve({ fetch: app.fetch, port, hostname }, () => {
  console.log(`Specloop is running at http://${hostname}:${port}`);
  engine.recover();
});
server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") console.error(`Port ${port} is already in use. Is Specloop already running? Set PORT to use another one.`);
  else console.error(err);
  process.exit(1);
});
