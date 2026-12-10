import childProcess, { spawn, type ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { delimiter } from "node:path";
// Starts `.cmd`/`.bat` programs on Windows (npm, openspec, code…), which child_process can't run without a shell,
// quoting each argument safely. Elsewhere it is child_process.spawn.
import crossSpawn from "cross-spawn";
import { isUncPath } from "./fsutil.js";
import { WORKTREES_DIR } from "./paths.js";

/** Like child_process.spawn (same signature), but also starts `.cmd`/`.bat` programs on Windows. */
export const spawnProgram = crossSpawn as unknown as typeof spawn;

const win = process.platform === "win32";

/**
 * Windows: every process Specloop starts gets no console window unless asked otherwise. The desktop app is a GUI
 * process, so each console program it starts (the Codex binary, MCP servers, git, test runners) would otherwise open
 * a visible console, and closing that window would kill the agent. Libraries spawn without `windowsHide` (the Codex
 * SDK does), so the default is changed at the source, ESM named imports of `spawn` included.
 */
if (win && !(childProcess.spawn as { specloopHidden?: boolean }).specloopHidden) {
  const original = childProcess.spawn;
  const hidden = ((cmd: string, args?: unknown, opts?: unknown) => {
    if (Array.isArray(args)) return original(cmd, args, { windowsHide: true, ...(opts as object) });
    return original(cmd, { windowsHide: true, ...(args as object) });
  }) as typeof spawn;
  Object.assign(hidden, { specloopHidden: true });
  childProcess.spawn = hidden;
  syncBuiltinESMExports();
}

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
  output: string; // interleaved
  durationMs: number;
}

/** Timeout for test, setup and gate commands (`SPECLOOP_TEST_TIMEOUT_MS`, 15 minutes by default). */
export const TEST_TIMEOUT_MS = Number(process.env.SPECLOOP_TEST_TIMEOUT_MS ?? 15 * 60_000);

// ---- process trees

/** Every command still running, so they can all be stopped when Specloop quits (otherwise test servers live on). */
const live = new Set<ChildProcess>();

function track(child: ChildProcess) {
  live.add(child);
  child.once("close", () => live.delete(child));
  child.once("error", () => live.delete(child));
}

/**
 * Kills a command with everything it started: its process group on Unix (it was started `detached`, so it leads one),
 * `taskkill /T` on Windows. Killing only the direct child would leave npm, a test runner or the node behind a `.cmd`
 * launcher running, holding the output pipes open, so the command would never be seen to finish.
 */
export function killTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (win) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

/** Stops every command Specloop started that is still running. Called when the server closes. */
export function killAllCommands() {
  for (const child of live) killTree(child);
  live.clear();
}

/** Collects a stream as UTF-8 text, decoding characters split across chunks correctly. */
function collect(stream: NodeJS.ReadableStream | null, onText: (s: string) => void) {
  if (!stream) return;
  stream.setEncoding("utf8");
  stream.on("data", (s: string) => onText(s));
}

// ---- shell commands (test, setup, gate commands written by the user or an agent)

export function sh(
  command: string,
  opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; onChunk?: (s: string) => void },
): Promise<ShellResult> {
  if (win && isUncPath(opts.cwd)) {
    const msg = `[specloop] Windows can't run commands in a network or WSL folder: ${opts.cwd}\n`;
    opts.onChunk?.(msg);
    return Promise.resolve({ code: 1, stdout: "", stderr: msg, output: msg, durationMs: 0 });
  }
  return new Promise((resolve) => {
    const started = Date.now();
    // Windows has no bash by default: run through cmd.exe there. On Unix a plain (non-login) bash: the environment is
    // already the user's (the desktop app loads it from the login shell once), and a login profile could print to
    // stdout, reorder PATH or exec another shell before every command.
    const child = spawn(win ? command : "bash", win ? [] : ["-c", command], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, CI: "1", FORCE_COLOR: "0" },
      detached: !win,
      shell: win,
      windowsHide: true,
      // Nothing answers prompts: a command waiting for input sees end of input instead of hanging until the timeout.
      stdio: ["ignore", "pipe", "pipe"],
    });
    track(child);
    let stdout = "";
    let stderr = "";
    let output = "";
    const cap = (s: string) => (s.length > 2_000_000 ? s.slice(-2_000_000) : s);
    collect(child.stdout, (s) => {
      stdout = cap(stdout + s);
      output = cap(output + s);
      opts.onChunk?.(s);
    });
    collect(child.stderr, (s) => {
      stderr = cap(stderr + s);
      output = cap(output + s);
      opts.onChunk?.(s);
    });
    let settled = false;
    const finish = (r: Omit<ShellResult, "durationMs">) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", stop);
      resolve({ ...r, durationMs: Date.now() - started });
    };
    const stop = () => killTree(child);
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          output += `\n[specloop] command timed out after ${opts.timeoutMs}ms\n`;
          stop();
          // Something it started may still hold the pipes: don't wait for them to close.
          setTimeout(() => finish({ code: 124, stdout, stderr, output }), 5000).unref();
        }, opts.timeoutMs)
      : null;
    opts.signal?.addEventListener("abort", stop, { once: true });
    child.on("close", (code) => finish({ code: code ?? 1, stdout, stderr, output }));
    child.on("error", (err) => finish({ code: 127, stdout, stderr: String(err), output: output + String(err) }));
  });
}

// ---- programs run with argv (git, gh, npm, openspec…)

/**
 * Run a program with argv (no shell interpolation), never prompting for input.
 * Resolves with trimmed stdout; throws on non-zero exit, timeout, abort or a missing binary.
 */
export function exec(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<string> {
  return run(cmd, args, opts).then(({ code, out, err, why }) => {
    if (code === 0) return out.trimEnd();
    if (code === 127 && why === "ENOENT") throw Object.assign(new Error(`${cmd}: command not found`), { code: "ENOENT" });
    throw new Error(`${cmd} ${args.join(" ")}: ${why || [err.trim(), out.trim()].filter(Boolean).join("\n") || `exit code ${code}`}`);
  });
}

/** Like exec, but reports the exit code and both streams instead of throwing (127 when the program is missing). */
export function execCode(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return run(cmd, args, opts).then(({ code, out, err, why }) => ({ code, stdout: out, stderr: err || (why === "ENOENT" ? `${cmd}: command not found` : why) }));
}

function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<{ code: number; out: string; err: string; why: string }> {
  return new Promise((resolve) => {
    const child = spawnProgram(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group on Unix, so a timeout can kill what it started too.
      detached: !win,
      windowsHide: true,
    });
    track(child);
    let out = "";
    let err = "";
    let why = "";
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
      resolve({ code, out, err, why });
    };
    const giveUp = (reason: string) => {
      why = reason;
      killTree(child);
      // A grandchild may keep the pipes open after the kill: settle when the process exits, not when pipes close.
      child.once("exit", () => finish(124));
      setTimeout(() => finish(124), 5000).unref();
    };
    const abort = () => giveUp("stopped");
    const timer = opts.timeoutMs ? setTimeout(() => giveUp(`timed out after ${opts.timeoutMs}ms`), opts.timeoutMs) : null;
    opts.signal?.addEventListener("abort", abort, { once: true });
    collect(child.stdout, (s) => (out += s));
    collect(child.stderr, (s) => (err += s));
    child.on("close", (code) => finish(code ?? 1));
    child.on("error", (e: NodeJS.ErrnoException) => {
      why = e.code === "ENOENT" ? "ENOENT" : e.message;
      finish(127);
    });
  });
}

// ---- git

/**
 * Options every git call gets:
 * - file names unquoted (`core.quotePath=false`), so names with accents or other non-ASCII letters come back as they
 *   are and can be passed back to git as paths;
 * - git may not climb out of Specloop's worktrees folder: if a worktree was half deleted (its `.git` file gone),
 *   git fails there instead of finding and changing whatever repository contains the data folder.
 */
const GIT_ARGS = ["-c", "core.quotePath=false", ...(win ? ["-c", "core.longpaths=true"] : [])];
const gitEnv = (): NodeJS.ProcessEnv => {
  const ceilings = [process.env.GIT_CEILING_DIRECTORIES, WORKTREES_DIR].filter(Boolean).join(delimiter);
  return { GIT_CEILING_DIRECTORIES: ceilings };
};

/** Run git with argv (no shell interpolation). Throws on non-zero exit. */
export function git(cwd: string, args: string[], timeoutMs?: number, env?: NodeJS.ProcessEnv): Promise<string> {
  return exec("git", [...GIT_ARGS, ...args], { cwd, timeoutMs, env: { ...gitEnv(), ...env } });
}

/** The repository's worktrees, the main checkout included, with the branch each has checked out ("" when detached). */
export async function worktreesOf(repo: string): Promise<{ path: string; branch: string }[]> {
  const list = await git(repo, ["worktree", "list", "--porcelain"]);
  return list.split("\n\n").flatMap((block) => {
    const path = block.match(/^worktree (.+)$/m)?.[1];
    return path ? [{ path, branch: block.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? "" }] : [];
  });
}

/** Worktree that has `branch` checked out, if any (the main checkout counts). */
export async function checkoutOf(repo: string, branch: string): Promise<string | null> {
  return (await worktreesOf(repo)).find((w) => w.branch === branch)?.path ?? null;
}

/** Run git with argv and report its exit code instead of throwing (for commands whose exit code is the answer). */
export function gitRun(cwd: string, args: string[], timeoutMs = 60_000): Promise<{ code: number; stdout: string }> {
  return run("git", [...GIT_ARGS, ...args], { cwd, timeoutMs, env: gitEnv() }).then(({ code, out }) => ({ code, stdout: out }));
}

/**
 * Identity and options for the commits and merges Specloop makes itself: never signed (a signing prompt or a missing
 * key would make an unattended commit hang or fail). Pass `--no-verify` with them too: the repository's commit hooks
 * (lint-staged, husky…) are for the maintainer's commits, and an intermediate step of a run isn't meant to pass them.
 */
export const COMMIT_ID = ["-c", "user.name=Specloop", "-c", "user.email=specloop@localhost", "-c", "commit.gpgsign=false"];
