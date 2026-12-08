import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isInside, isUncPath, samePath, splitCommand, toPosix, userPath } from "../src/fsutil.js";
import { quoteFiles } from "../src/redgreen.js";
import { execCode, gitRun, sh } from "../src/shell.js";
import { parseGitVersion } from "../src/tools.js";

describe("paths typed by people and printed by tools", () => {
  it("expands ~, strips quotes and spaces, resolves relative paths", () => {
    expect(userPath("~")).toBe(homedir());
    expect(userPath("  '~/code/app'  ")).toBe(join(homedir(), "code", "app"));
    expect(userPath('"rel/dir"')).toBe(resolve("rel/dir"));
  });

  it("keeps a sibling with a common prefix outside", () => {
    expect(isInside("/a/repo", "/a/repo/src/x.ts")).toBe(true);
    expect(isInside("/a/repo", "/a/repo")).toBe(false); // strictly inside: the folder itself is not a file in it
    expect(isInside("/a/repo", "/a/repo-other/x.ts")).toBe(false);
    expect(isInside("/a/repo", "/a/repo/../secret")).toBe(false);
  });

  it("compares paths the way the platform does", () => {
    expect(samePath("/a/b/", "/a/b")).toBe(true);
    expect(samePath("/a/B", "/a/b")).toBe(process.platform !== "linux");
  });

  it("normalises Windows separators", () => {
    expect(toPosix("tests\\unit\\a.test.ts")).toBe("tests/unit/a.test.ts");
  });

  it("recognises network and WSL folders, not long-path prefixes", () => {
    expect(isUncPath("\\\\server\\share\\repo")).toBe(true);
    expect(isUncPath("\\\\wsl$\\Ubuntu\\home\\me\\repo")).toBe(true);
    expect(isUncPath("\\\\?\\C:\\repo")).toBe(false);
    expect(isUncPath("C:\\repo")).toBe(false);
    expect(isUncPath("/home/me/repo")).toBe(false);
  });

  it("splits an editor command, keeping quoted program paths whole", () => {
    expect(splitCommand("code --wait")).toEqual(["code", "--wait"]);
    expect(splitCommand('"C:\\Program Files\\Editor\\ed.exe" -n')).toEqual(["C:\\Program Files\\Editor\\ed.exe", "-n"]);
  });
});

describe("command lines", () => {
  it("quotes {files} for bash and for cmd.exe", () => {
    expect(quoteFiles(["a b.ts", "it's.ts"], "linux")).toBe(`'a b.ts' 'it'\\''s.ts'`);
    expect(quoteFiles(["tests\\a b.ts"], "win32")).toBe(`"tests/a b.ts"`);
  });

  it("reads git versions from every platform's build", () => {
    expect(parseGitVersion("git version 2.43.0.windows.1")).toEqual([2, 43]);
    expect(parseGitVersion("git version 2.39.3 (Apple Git-146)")).toEqual([2, 39]);
    expect(parseGitVersion("nope")).toBeNull();
  });
});

describe("running commands", () => {
  it("decodes UTF-8 split across chunks and gives commands no stdin", async () => {
    const r = await sh(`node -e "process.stdout.write(Buffer.from('é€😀')); process.stdin.on('data',()=>{}).on('end',()=>console.log(' eof'))"`, { cwd: process.cwd(), timeoutMs: 20_000 });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("é€😀 eof\n");
  });

  it("kills what a timed-out command started and returns promptly", async () => {
    const started = Date.now();
    // The grandchild keeps stdout open: only killing the process group ends the command.
    const r = await sh(`node -e "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'inherit'}); setTimeout(()=>{},60000)"`, { cwd: process.cwd(), timeoutMs: 500 });
    expect(r.code).not.toBe(0);
    expect(r.output).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it("reports a missing program instead of throwing", async () => {
    const r = await execCode("specloop-no-such-program", [], { cwd: process.cwd() });
    expect(r.code).toBe(127);
    expect(r.stderr).toContain("not found");
  });

  it("stops git from climbing out of a deleted worktree into an enclosing repository", async () => {
    const { WORKTREES_DIR } = await import("../src/paths.js");
    const { mkdirSync } = await import("node:fs");
    const dir = join(WORKTREES_DIR, "ceiling-test");
    mkdirSync(dir, { recursive: true });
    const r = await gitRun(dir, ["rev-parse", "--show-toplevel"]);
    (await import("node:fs")).rmSync(dir, { recursive: true, force: true });
    expect(r.code).not.toBe(0);
  });
});

describe("locked tests", () => {
  it("are unchanged when only their line endings changed (Windows editors, autocrlf)", async () => {
    process.env.SPECLOOP_DATA ??= (await import("node:fs")).mkdtempSync(join((await import("node:os")).tmpdir(), "specloop-test-"));
    const { lockHash } = await import("../src/engine.js");
    const lf = Buffer.from("it('works', () => {\n  expect(1).toBe(1);\n});\n");
    const crlf = Buffer.from("it('works', () => {\r\n  expect(1).toBe(1);\r\n});\r\n");
    expect(lockHash(crlf)).toBe(lockHash(lf));
    expect(lockHash(Buffer.from("it('works', () => {\n  expect(1).toBe(2);\n});\n"))).not.toBe(lockHash(lf));
    // Non-ASCII content hashes stably too.
    expect(lockHash(Buffer.from("// é\r\n"))).toBe(lockHash(Buffer.from("// é\n")));
  });
});
