import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

const win = process.platform === "win32";

/**
 * Apps launched from a desktop menu or Finder don't get the PATH (and other variables) set up by the user's shell
 * profile, so `git`, `dotnet`, `gh`, `codegraph` or an nvm-installed `node` wouldn't be found. Ask the login shell.
 * The environment comes back as JSON printed by Electron's own Node, so values spanning several lines (exported
 * shell functions, certificates) are read whole, whatever `env` the system has.
 */
export function loadShellEnv() {
  if (win) return;
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const mark = "__SPECLOOP_ENV__";
  const script = `echo ${mark}; "$SPECLOOP_ELECTRON" -e 'process.stdout.write(JSON.stringify(process.env))'; echo ${mark}`;
  const read = (sh: string, args: string[]) => {
    const out = execFileSync(sh, [...args, script], {
      encoding: "utf8",
      // An interactive profile that waits for input (tmux attach, a prompt) must not stall startup for long.
      timeout: 6000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, DISABLE_AUTO_UPDATE: "true", SPECLOOP_ELECTRON: process.execPath, ELECTRON_RUN_AS_NODE: "1" },
    });
    return JSON.parse(out.split(mark)[1]?.trim() || "null") as Record<string, string> | null;
  };
  let env: Record<string, string> | null = null;
  try {
    env = read(shell, ["-ilc"]);
  } catch {
    // A shell that doesn't speak POSIX (nushell, xonsh) or a profile that failed: try the plain login sh.
    try {
      env = read("/bin/sh", ["-lc"]);
    } catch {}
  }
  if (!env) {
    // Last resort: `env` output, one variable per line.
    try {
      const out = execFileSync(shell, ["-ilc", `echo ${mark}; env; echo ${mark}`], { encoding: "utf8", timeout: 6000, stdio: ["ignore", "pipe", "ignore"] });
      env = {};
      for (const line of (out.split(mark)[1] ?? "").split("\n")) {
        const i = line.indexOf("=");
        if (i > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(line.slice(0, i))) env[line.slice(0, i)] = line.slice(i + 1);
      }
    } catch {}
  }
  for (const [key, value] of Object.entries(env ?? {})) {
    if (key === "ELECTRON_RUN_AS_NODE" || key === "SPECLOOP_ELECTRON" || key === "SHLVL" || key === "_") continue;
    if (key === "PATH" || process.env[key] === undefined) process.env[key] = value;
  }
  // Common install locations, in case the profile didn't add them.
  const home = process.env.HOME ?? "";
  const extra = ["/usr/local/bin", "/opt/homebrew/bin", join(home, ".local/bin"), join(home, ".cargo/bin"), join(home, ".dotnet/tools")];
  const parts = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const p of extra) if (!parts.includes(p)) parts.push(p);
  process.env.PATH = parts.join(delimiter);
}

/**
 * The AppImage launcher points library and data paths into its own mount (`LD_LIBRARY_PATH=$APPDIR/usr/lib`…),
 * and every program Specloop starts would inherit them: tests, git and editors would load the AppImage's old
 * libraries, from a folder that disappears when Specloop quits. Electron itself has loaded already.
 */
export function cleanAppImageEnv() {
  const appDir = process.env.APPIMAGE ? process.env.APPDIR : undefined;
  if (!appDir) return;
  for (const key of ["LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR", "PYTHONPATH", "PERLLIB", "QT_PLUGIN_PATH", "GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0", "PATH"]) {
    const value = process.env[key];
    if (value === undefined) continue;
    const kept = value.split(delimiter).filter((p) => p && !resolve(p).startsWith(appDir));
    if (kept.length) process.env[key] = kept.join(delimiter);
    else delete process.env[key];
  }
}

/**
 * Where a command is on PATH, looked up in the folders themselves (no `which`, which minimal Linux installs lack),
 * with Windows' PATHEXT. Folders in `skip` are ignored: Specloop's own shims must not count as a real install.
 */
export function findOnPath(cmd: string, skip: string[] = []): string | null {
  const exts = win ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const skipped = new Set(skip.map((d) => resolve(d).toLowerCase()));
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir || skipped.has(resolve(dir).toLowerCase())) continue;
    for (const ext of exts) {
      const p = join(dir, cmd + ext);
      try {
        if (statSync(p).isFile()) return p;
      } catch {}
    }
  }
  return null;
}

/**
 * Writes a launcher that runs Electron as Node. Its content never names a path: the paths come from variables set
 * on every launch (`setRuntimeVars`), because they change between launches (an AppImage mounts at a new place each
 * time, macOS may run a downloaded app from a random folder, a reinstall can move it). On Windows, `setlocal` keeps
 * ELECTRON_RUN_AS_NODE from leaking into a script that `call`s it, and non-ASCII install paths work because cmd.exe
 * expands them from the environment rather than reading them from the file.
 */
function writeShim(binDir: string, name: string, script: string) {
  if (win) {
    writeFileSync(join(binDir, `${name}.cmd`), `@echo off\r\nsetlocal\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%SPECLOOP_ELECTRON%" ${script ? `"%SPECLOOP_APP_DIR%\\${script.replace(/\//g, "\\")}" ` : ""}%*\r\n`);
  } else {
    const shim = join(binDir, name);
    writeFileSync(shim, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "$SPECLOOP_ELECTRON" ${script ? `"$SPECLOOP_APP_DIR/${script}" ` : ""}"$@"\n`);
    chmodSync(shim, 0o755);
  }
}

function removeShim(binDir: string, name: string) {
  for (const f of [name, `${name}.cmd`]) rmSync(join(binDir, f), { force: true });
}

function addToPathEnd(dir: string) {
  const parts = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  if (!parts.includes(dir)) process.env.PATH = [...parts, dir].join(delimiter);
}

/** Variables the shims read: where this launch's Electron and app files are. */
export function setRuntimeVars(appDir: string) {
  process.env.SPECLOOP_ELECTRON = process.execPath;
  process.env.SPECLOOP_APP_DIR = appDir;
}

/**
 * The demo project and the npm-based tools (openspec, codegraph) need `node`. When the user has none, fall back to
 * Electron's own Node, through a small `node` shim placed last on PATH so a real install always wins.
 */
export function provideNodeFallback(binDir: string) {
  if (findOnPath("node", [binDir])) return removeShim(binDir, "node");
  mkdirSync(binDir, { recursive: true });
  writeShim(binDir, "node", "");
  addToPathEnd(binDir);
}

/**
 * Project setup installs OpenSpec, CodeGraph and Context7 with npm. When the machine has none, provide the npm
 * bundled with the app (in `appDir/node_modules/npm`), run by Electron's Node, as `npm` / `npx` shims placed last on
 * PATH so a real install always wins. Returns whether the bundled npm is in use.
 */
export function provideNpmFallback(binDir: string, appDir: string): boolean {
  const names = ["npm", "npx"];
  if (findOnPath("npm", [binDir])) {
    for (const n of names) removeShim(binDir, n);
    return false;
  }
  if (!existsSync(join(appDir, "node_modules", "npm", "bin", "npm-cli.js"))) return false;
  mkdirSync(binDir, { recursive: true });
  for (const n of names) writeShim(binDir, n, `node_modules/npm/bin/${n}-cli.js`);
  addToPathEnd(binDir);
  process.env.SPECLOOP_BUNDLED_NPM = "1";
  return true;
}

export function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", timeout: 5000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}
