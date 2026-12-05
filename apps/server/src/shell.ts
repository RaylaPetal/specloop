import { spawn } from "node:child_process";

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
  output: string; // interleaved
  durationMs: number;
}

export function sh(
  command: string,
  opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; onChunk?: (s: string) => void },
): Promise<ShellResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("bash", ["-lc", command], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, CI: "1", FORCE_COLOR: "0" },
      detached: true,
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
        if (child.pid) process.kill(-child.pid, "SIGKILL");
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

/** Run git with argv (no shell interpolation). Throws on non-zero exit. */
export function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) =>
      code === 0 ? resolve(out.trimEnd()) : reject(new Error(`git ${args.join(" ")}: ${err.trim() || out.trim()}`)),
    );
    child.on("error", reject);
  });
}
