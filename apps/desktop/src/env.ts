import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * Apps launched from a desktop menu or Finder don't get the PATH (and other variables) set up by the user's shell
 * profile, so `git`, `dotnet`, `gh`, `codegraph` or an nvm-installed `node` wouldn't be found. Ask the login shell.
 */
export function loadShellEnv() {
  if (process.platform === "win32") return;
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const mark = "__SPECLOOP_ENV__";
  try {
    const out = execFileSync(shell, ["-ilc", `echo ${mark}; env; echo ${mark}`], {
      encoding: "utf8",
      timeout: 8000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, DISABLE_AUTO_UPDATE: "true" },
    });
    const body = out.split(mark)[1] ?? "";
    for (const line of body.split("\n")) {
      const i = line.indexOf("=");
      if (i <= 0) continue;
      const key = line.slice(0, i);
      if (key === "PATH" || process.env[key] === undefined) process.env[key] = line.slice(i + 1);
    }
  } catch {
    // Keep the environment we were started with.
  }
  // Common install locations, in case the profile didn't add them.
  const extra = ["/usr/local/bin", "/opt/homebrew/bin", join(process.env.HOME ?? "", ".local/bin"), join(process.env.HOME ?? "", ".cargo/bin"), join(process.env.HOME ?? "", ".dotnet/tools")];
  const parts = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const p of extra) if (!parts.includes(p)) parts.push(p);
  process.env.PATH = parts.join(delimiter);
}

/**
 * The demo project and the npm-based tools (openspec, codegraph) need `node`. When the user has none, fall back to
 * Electron's own Node, through a small `node` shim placed last on PATH so a real install always wins.
 */
export function provideNodeFallback(binDir: string) {
  const has = (() => {
    try {
      execFileSync(process.platform === "win32" ? "where" : "which", ["node"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  if (has) return;
  mkdirSync(binDir, { recursive: true });
  if (process.platform === "win32") {
    writeFileSync(join(binDir, "node.cmd"), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n`);
  } else {
    const shim = join(binDir, "node");
    writeFileSync(shim, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "$@"\n`);
    chmodSync(shim, 0o755);
  }
  process.env.PATH = [process.env.PATH, binDir].filter(Boolean).join(delimiter);
}

/** Whether a command is on PATH (`which` / `where`). */
function onPath(cmd: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Project setup installs OpenSpec, CodeGraph and Context7 with npm. When the machine has none, provide the npm
 * bundled with the app (in `appDir/node_modules/npm`), run by Electron's Node, as `npm` / `npx` shims placed last on
 * PATH so a real install always wins. Returns whether the bundled npm is in use.
 */
export function provideNpmFallback(binDir: string, appDir: string): boolean {
  if (onPath("npm")) return false;
  const cli = (name: string) => join(appDir, "node_modules", "npm", "bin", `${name}-cli.js`);
  if (!existsSync(cli("npm"))) return false;
  mkdirSync(binDir, { recursive: true });
  for (const name of ["npm", "npx"]) {
    if (process.platform === "win32") {
      writeFileSync(join(binDir, `${name}.cmd`), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "${cli(name)}" %*\r\n`);
    } else {
      const shim = join(binDir, name);
      writeFileSync(shim, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "${cli(name)}" "$@"\n`);
      chmodSync(shim, 0o755);
    }
  }
  const parts = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  if (!parts.includes(binDir)) process.env.PATH = [...parts, binDir].join(delimiter);
  process.env.SPECLOOP_BUNDLED_NPM = "1";
  return true;
}

export function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}
