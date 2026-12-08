import { startServer, type RunningServer } from "./server.js";
import { killAllCommands } from "./shell.js";

const port = Number(process.env.PORT ?? 4317);
let running: RunningServer | null = null;
startServer({ port, hostname: process.env.HOST ?? "127.0.0.1" }).then(
  (s) => {
    running = s;
    console.log(`Specloop is running at ${s.url}`);
  },
  (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") console.error(`Port ${port} is already in use. Is Specloop already running? Set PORT to use another one.`);
    else console.error(err);
    process.exit(1);
  },
);

// Ctrl+C or a stop request: stop the agents and the commands runs started (test servers, builds) before exiting.
// Running changes stay queued and resume on the next start. A second signal exits at once.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(sig, () => {
    process.once(sig, () => process.exit(130));
    console.log("Stopping Specloop…");
    const hard = setTimeout(() => {
      killAllCommands();
      process.exit(130);
    }, 10_000);
    hard.unref();
    void (running?.close() ?? Promise.resolve()).finally(() => {
      killAllCommands();
      process.exit(0);
    });
  });
}
