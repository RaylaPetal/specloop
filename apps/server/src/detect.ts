import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { toPosix } from "./fsutil.js";

export interface Detected {
  /** Human-readable stack labels, e.g. ".NET (Oathbound.slnx)". */
  stack: string[];
  setupCommand: string;
  /** Suite command if the repo already has tests; empty lets the tests agent choose. */
  testCommand: string;
  /** JUnit/TRX report the test command writes, or a folder (trailing slash) of them. */
  junitPath: string;
  /** Linter and type checker commands (quality gates), empty when none was found. */
  lintCommand: string;
  typecheckCommand: string;
}

const SKIP = new Set(["node_modules", ".git", "bin", "obj", "dist", "build", "target", ".venv", "venv", "vendor", ".codegraph"]);

/** Files up to `depth` levels below root, skipping dependency/build folders. */
async function list(root: string, depth = 2): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, d: number) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (d < depth && !SKIP.has(e.name) && !e.name.startsWith(".")) await walk(join(dir, e.name), d + 1);
      } else out.push(toPosix(relative(root, join(dir, e.name))));
    }
  };
  await walk(root, 0);
  return out;
}

/** A repo-relative path for a command line: forward slashes, double quotes only when needed (bash and cmd.exe both accept that). */
const arg = (p: string) => (/[\s&()^%!'"]/.test(p) ? `"${p.replace(/"/g, "")}"` : p);

const read = (p: string) => readFile(p, "utf8").catch(() => "");

/** Deterministic, offline detection of how to install and test a repo. Cheap; no agent involved. */
export async function detectProject(root: string): Promise<Detected> {
  const files = await list(root);
  const at = (f: string) => existsSync(join(root, f));
  const stack: string[] = [];
  const setup: string[] = [];
  let testCommand = "";
  let junitPath = "";
  let lintCommand = "";
  let typecheckCommand = "";

  // ---- .NET
  const projects = files.filter((f) => /\.(cs|fs)proj$/.test(f));
  const solutions = files.filter((f) => /\.slnx?$/.test(f)).sort((a, b) => a.split("/").length - b.split("/").length);
  if (solutions.length || projects.length) {
    const entry = solutions[0] ?? projects.sort((a, b) => a.split("/").length - b.split("/").length)[0];
    const sdks = (await Promise.all(projects.map((p) => read(join(root, p))))).join("\n");
    stack.push(`.NET (${basename(entry)})${/Dalamud\.NET\.Sdk|DalamudPackager/.test(sdks) ? ", Dalamud plugin" : ""}`);
    setup.push(`dotnet restore ${arg(entry)}`);
    if (/Microsoft\.NET\.Test\.Sdk|xunit|NUnit|MSTest/i.test(sdks)) {
      // TRX ships with the SDK: no logger package needed in the repo.
      // One .trx per test project lands in the folder; the engine reads them all.
      testCommand = `dotnet test ${arg(entry)} --logger trx --results-directory .specloop-results`;
      junitPath = ".specloop-results/";
    }
    lintCommand = `dotnet format ${arg(entry)} --verify-no-changes`;
    typecheckCommand = `dotnet build ${arg(entry)} --no-restore`;
  }

  // ---- Node
  if (at("package.json")) {
    const pkg = JSON.parse((await read(join(root, "package.json"))) || "{}") as {
      scripts?: Record<string, string>;
      devDependencies?: Record<string, string>;
      dependencies?: Record<string, string>;
      packageManager?: string;
    };
    const pm = pkg.packageManager?.split("@")[0] ||
      (at("pnpm-lock.yaml") ? "pnpm" : at("yarn.lock") ? "yarn" : at("bun.lockb") || at("bun.lock") ? "bun" : "npm");
    const install = { pnpm: "pnpm install --frozen-lockfile", yarn: "yarn install --frozen-lockfile", bun: "bun install", npm: at("package-lock.json") ? "npm ci" : "npm install" }[pm] ?? "npm install";
    stack.push(`Node (${pm})`);
    setup.push(install);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const x = { pnpm: "pnpm exec", yarn: "yarn", bun: "bunx", npm: "npx" }[pm] ?? "npx";
    if (!testCommand) {
      if (deps.vitest) {
        testCommand = `${x} vitest run --reporter=default --reporter=junit --outputFile.junit=junit.xml`;
        junitPath = "junit.xml";
      } else if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) {
        testCommand = `${pm === "npm" ? "npm" : pm} test`;
      }
    }
    const scripts = pkg.scripts ?? {};
    const eslint = !!deps.eslint || files.some((f) => /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\.\w+)?)$/.test(f));
    const biome = !!deps["@biomejs/biome"] || at("biome.json") || at("biome.jsonc");
    lintCommand ||= scripts.lint ? `${pm} run lint` : eslint ? `${x} eslint .` : biome ? `${x} biome lint .` : "";
    const tcScript = ["typecheck", "type-check"].find((k) => scripts[k]);
    typecheckCommand ||= tcScript ? `${pm} run ${tcScript}` : deps.typescript && at("tsconfig.json") ? `${x} tsc --noEmit` : "";
  }

  // ---- Python
  if (at("pyproject.toml") || at("requirements.txt")) {
    stack.push("Python");
    if (at("uv.lock")) setup.push("uv sync");
    else if (at("poetry.lock")) setup.push("poetry install");
    if (!testCommand && (files.some((f) => /(^|\/)test_.*\.py$|_test\.py$/.test(f)) || (await read(join(root, "pyproject.toml"))).includes("pytest"))) {
      testCommand = `${at("uv.lock") ? "uv run " : at("poetry.lock") ? "poetry run " : ""}pytest --junitxml=junit.xml`;
      junitPath = "junit.xml";
    }
    const run = at("uv.lock") ? "uv run " : at("poetry.lock") ? "poetry run " : "";
    const pyproject = await read(join(root, "pyproject.toml"));
    if (/^\[tool\.ruff[\].]/m.test(pyproject) || at("ruff.toml") || at(".ruff.toml")) lintCommand ||= `${run}ruff check .`;
    if (/^\[tool\.mypy[\].]/m.test(pyproject) || at("mypy.ini")) typecheckCommand ||= `${run}mypy .`;
  }

  // ---- Rust / Go
  if (at("Cargo.toml")) {
    stack.push("Rust");
    setup.push("cargo fetch");
    testCommand ||= "cargo test";
    lintCommand ||= "cargo clippy --all-targets -- -D warnings";
    typecheckCommand ||= "cargo check --all-targets";
  }
  if (at("go.mod")) {
    stack.push("Go");
    setup.push("go mod download");
    testCommand ||= "go test ./...";
    lintCommand ||= "go vet ./...";
    typecheckCommand ||= "go build ./...";
  }

  return { stack, setupCommand: setup.join(" && "), testCommand, junitPath, lintCommand, typecheckCommand };
}
