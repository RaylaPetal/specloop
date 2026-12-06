// Builds the folder electron-builder packages (apps/desktop/stage):
//   main.js + chunks   the Electron main process and the Specloop server, bundled with esbuild
//   web/                the built UI
//   icon.png            window/tray icon
//   package.json        only the dependencies that can't be bundled, installed with npm into a flat node_modules
//                       (native better-sqlite3, and the agent SDKs that ship their own per-platform binaries)
import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "..");
const root = resolve(desktop, "../..");
const stage = join(desktop, "stage");
const serverDir = join(root, "apps/server");
const desktopPkg = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));

/** Packages kept out of the bundle, installed as real dependencies in the staged app. */
const EXTERNAL = ["better-sqlite3", "@anthropic-ai/claude-agent-sdk", "@openai/codex-sdk"];
/** The desktop app's own unbundled dependencies (electron-updater loads parts of itself lazily). */
const DESKTOP_EXTERNAL = ["electron-updater"];

// pnpm's npm_config_* settings confuse the plain npm install below.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toLowerCase().startsWith("npm_config_")));
const run = (cmd, cwd = root) => {
  console.log(`$ ${cmd}`);
  execSync(cmd, { cwd, stdio: "inherit", env: cleanEnv });
};

// Keep node_modules between runs (the agent binaries are large); refresh everything else.
const keep = new Set(["node_modules", "package-lock.json"]);
if (existsSync(stage)) {
  for (const f of (await import("node:fs")).readdirSync(stage)) if (!keep.has(f)) rmSync(join(stage, f), { recursive: true, force: true });
}
mkdirSync(stage, { recursive: true });

run("pnpm --filter @specloop/web build");
cpSync(join(root, "apps/web/dist"), join(stage, "web"), { recursive: true });
cpSync(join(desktop, "build/icon.png"), join(stage, "icon.png"));

await build({
  entryPoints: { main: join(desktop, "src/main.ts") },
  outdir: stage,
  bundle: true,
  splitting: true, // the server loads lazily, after main has set its environment
  format: "esm",
  platform: "node",
  target: "node22",
  outExtension: { ".js": ".js" },
  external: ["electron", ...EXTERNAL, ...DESKTOP_EXTERNAL],
  // Bundled CommonJS packages still call require().
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  sourcemap: "linked",
  logLevel: "info",
});

// Same versions the server is developed and tested with.
const versionOf = (dir, name) => JSON.parse(readFileSync(join(dir, "node_modules", name, "package.json"), "utf8")).version;
const dependencies = Object.fromEntries([
  ...EXTERNAL.map((n) => [n, versionOf(serverDir, n)]),
  ...DESKTOP_EXTERNAL.map((n) => [n, versionOf(desktop, n)]),
  // Not loaded by the app: run through Electron's Node when the machine has no npm, so setup can still install
  // OpenSpec and the other tools. The npm this app is built with.
  ["npm", execSync("npm --version", { env: cleanEnv }).toString().trim()],
]);

writeFileSync(
  join(stage, "package.json"),
  JSON.stringify(
    {
      name: "specloop",
      productName: "Specloop",
      version: desktopPkg.version,
      description: "Spec-driven AI development: proposal, locked tests and implementation on a branch of your repo.",
      // Set homepage and author.email in apps/desktop/package.json before publishing; in GitHub Actions the
      // homepage defaults to the repository.
      homepage: desktopPkg.homepage || (process.env.GITHUB_REPOSITORY ? `https://github.com/${process.env.GITHUB_REPOSITORY}` : "https://github.com"),
      repository: desktopPkg.repository ?? (process.env.GITHUB_REPOSITORY ? `https://github.com/${process.env.GITHUB_REPOSITORY}` : undefined),
      author: { name: desktopPkg.author?.name || "Specloop", email: desktopPkg.author?.email || "noreply@specloop.invalid" },
      desktopName: "specloop.desktop",
      license: "UNLICENSED",
      type: "module",
      main: "main.js",
      dependencies,
    },
    null,
    2,
  ),
);
run("npm install --omit=dev --no-audit --no-fund", stage);
console.log(`\nStaged ${stage}`);
