import { startServer } from "./server.js";

const port = Number(process.env.PORT ?? 4317);
startServer({ port, hostname: process.env.HOST ?? "127.0.0.1" }).then(
  ({ url }) => console.log(`Specloop is running at ${url}`),
  (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") console.error(`Port ${port} is already in use. Is Specloop already running? Set PORT to use another one.`);
    else console.error(err);
    process.exit(1);
  },
);
