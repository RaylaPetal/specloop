import { spawn } from "node:child_process";
// Starts `.cmd`/`.bat` programs on Windows (npm, openspec, code…), which child_process can't run without a shell,
// quoting each argument safely. Elsewhere it is child_process.spawn.
import crossSpawn from "cross-spawn";

/** Like child_process.spawn (same signature), but also starts `.cmd`/`.bat` programs on Windows. */
export const spawnProgram = crossSpawn as unknown as typeof spawn;

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
  output: string; // interleaved
  durationMs: number;
}

/** Timeout for test, setup and gate commands (`SPECLOOP_TEST_TIMEOUT_MS`, 15 minutes by default). */
export const TEST_TIMEOUT_MS = Number(process.env.SPECLOOP_TEST_TIMEOUT_MS ?? 15 * 60_000);

export function sh(
  command: string,
  opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; onChunk?: (s: string) => void },
): Promise<ShellResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    // Windows has no bash by default: run through cmd.exe there.
    const win = process.platform === "win32";
    const child = spawn(win ? command : "bash", win ? [] : ["-lc", command], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, CI: "1", FORCE_COLOR: "0" },
      detached: !win,
      shell: win,
    });
    let stdout = "";
    let stderr = "";
    let output = "";
    const cap = (s: string) => (s.length > 2_000_000 ? s.slice(-2_000_000) : s);
    child.stdout.on("data", (d: Buffer) => {
      const s = d.toString();
      stdout = cap(stdout + s);
      output = cap(output + s);
      opts.onChunk?.(s);
    });
    child.stderr.on("data", (d: Buffer) => {
      const s = d.toString();
      stderr = cap(stderr + s);
      output = cap(output + s);
      opts.onChunk?.(s);
    });
    const kill = () => {
      try {
        // The whole process group on Unix; on Windows, taskkill /T takes the child's tree.
        if (!child.pid) return;
        if (win) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
        else process.kill(-child.pid, "SIGKILL");
      } catch {}
    };
    const timer = opts.timeoutMs ? setTimeout(() => {
      output += `\n[specloop] command timed out after ${opts.timeoutMs}ms\n`;
      kill();
    }, opts.timeoutMs) : null;
    opts.signal?.addEventListener("abort", kill, { once: true });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", kill);
      resolve({ code: code ?? 1, stdout, stderr, output, durationMs: Date.now() - started });
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: String(err), output: output + String(err), durationMs: Date.now() - started });
    });
  });
}

/**
 * Run a program with argv (no shell interpolation), never prompting for input.
 * Resolves with trimmed stdout; throws on non-zero exit, timeout or a missing binary.
 */
export function exec(cmd: string, args: string[], opts: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnProgram(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : null;
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) return resolve(out.trimEnd());
      const why = timedOut ? `timed out after ${opts.timeoutMs}ms` : [err.trim(), out.trim()].filter(Boolean).join("\n") || `exit code ${code}`;
      reject(new Error(`${cmd} ${args.join(" ")}: ${why}`));
    });
    child.on("error", (e: NodeJS.ErrnoException) => {
      if (timer) clearTimeout(timer);
      reject(e.code === "ENOENT" ? Object.assign(new Error(`${cmd}: command not found`), { code: "ENOENT" }) : e);
    });
  });
}


/** Run git with argv (no shell interpolation). Throws on non-zero exit. */
export function git(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
  return exec("git", args, { cwd, timeoutMs });
}

/** Run git with argv and report its exit code instead of throwing (for commands whose exit code is the answer). */
export function gitRun(cwd: string, args: string[], timeoutMs = 60_000): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: out });
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: 127, stdout: out });
    });
  });
}
