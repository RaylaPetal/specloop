import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** A path with forward slashes, as git and the web use them (Windows APIs give backslashes). */
export const toPosix = (p: string) => p.split(sep).join("/").replace(/\\/g, "/");

/** Whether `path` is inside `dir` (not `dir` itself). Works with either separator and with Windows drive letters. */
export function isInside(dir: string, path: string): boolean {
  const rel = relative(resolve(dir), resolve(path));
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel);
}

/** Whether two paths name the same place: case-insensitive on Windows and macOS, whose file systems usually are. */
export function samePath(a: string, b: string): boolean {
  const [x, y] = [resolve(a), resolve(b)];
  return process.platform === "linux" ? x === y : x.toLowerCase() === y.toLowerCase();
}

/**
 * A path typed or pasted by the user: trimmed, without the quotes Windows' "Copy as path" adds, with `~` expanded to
 * the home folder (`~/x` or `~\x`), and made absolute.
 */
export function userPath(input: string): string {
  const p = input.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  return resolve(p.replace(/^~(?=[\\/]|$)/, homedir()));
}

/**
 * Splits a command line into program and arguments, honouring double and single quotes, so
 * `"C:\Program Files\Microsoft VS Code\bin\code.cmd" --wait` works. A whole string naming an existing file (a path
 * with spaces, unquoted) is taken as the program alone. Backslashes are kept as they are (Windows paths).
 */
export function splitCommand(line: string): string[] {
  const s = line.trim();
  if (!s) return [];
  if (existsSync(s)) return [s];
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || cur) out.push(cur);
      cur = "";
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started || cur) out.push(cur);
  return out;
}

/**
 * Removes a folder tree, retrying while Windows reports a file in it as busy (a process or the antivirus still has it
 * open). Resolves to an error message instead of throwing when it still can't, so callers can carry on and report it.
 */
export async function removeDir(path: string): Promise<string | null> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * A network or WSL path (`\\server\share`, `\\wsl$\Ubuntu\…`). cmd.exe can't use one as its working folder: it
 * says so and runs the command in C:\Windows instead, so test and setup commands would run in the wrong place.
 */
export const isUncPath = (p: string) => /^(\\\\|\/\/)(?![?.][\\/])/.test(p);
