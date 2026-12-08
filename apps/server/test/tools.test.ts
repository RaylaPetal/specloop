import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// A PATH with only the system's basic commands plus a folder of fakes, set before the tools module loads (it adds
// Specloop's tools folder to PATH when it loads).
const root = mkdtempSync(join(tmpdir(), "specloop-tools-test-"));
const fakes = join(root, "fakes");
mkdirSync(fakes, { recursive: true });
process.env.SPECLOOP_DATA = join(root, "data");
process.env.PATH = [fakes, "/usr/bin", "/bin"].join(delimiter);
delete process.env.SPECLOOP_SKIP_TOOL_INSTALL;
delete process.env.SPECLOOP_BUNDLED_NPM;

const { findOnPath, installTool, machineStatus, toolStatus } = await import("../src/tools.js");
const { TOOLS_BIN, TOOLS_DIR } = await import("../src/paths.js");

function fake(name: string, body: string) {
  const p = join(fakes, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

// npm that "installs" any package by writing its command into <prefix>/node_modules/.bin, and logs its arguments.
const FAKE_NPM = `echo "$@" >> "${join(root, "npm.log")}"
prefix=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--prefix" ]; then prefix="$2"; shift; fi
  shift
done
mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/@fission-ai/openspec"
printf '#!/bin/sh\\necho 9.9.9\\n' > "$prefix/node_modules/.bin/openspec"
chmod +x "$prefix/node_modules/.bin/openspec"`;

describe.skipIf(process.platform === "win32")("tools", () => {
  it("finds a program on PATH by its file, without starting it", () => {
    expect(findOnPath("specloop-nothing-here")).toBeNull();
    const p = fake("specloop-probe", "exit 1");
    expect(findOnPath("specloop-probe")).toBe(p);
  });

  it("puts Specloop's tools folder on PATH, after the user's own entries", () => {
    const parts = process.env.PATH!.split(delimiter);
    expect(parts).toContain(TOOLS_BIN);
    expect(parts.indexOf(fakes)).toBeLessThan(parts.indexOf(TOOLS_BIN));
  });

  it("explains how to get npm when it's missing, instead of offering an install that fails", async () => {
    rmSync(join(fakes, "npm"), { force: true });
    const openspec = (await toolStatus(true)).find((t) => t.id === "openspec")!;
    expect(openspec.installed).toBe(false);
    expect(openspec.canInstall).toBe(false);
    expect(openspec.install).toContain("https://nodejs.org");
    await expect(installTool("openspec")).rejects.toThrow(/npm was not found/);
  });

  it("installs into Specloop's own folder with --prefix, not globally, and then finds the tool", async () => {
    fake("npm", FAKE_NPM);
    const before = (await toolStatus(true)).find((t) => t.id === "openspec")!;
    expect(before.canInstall).toBe(true);
    expect(before.install).toContain(`--prefix ${TOOLS_DIR}`);
    expect(before.install).not.toContain(" -g ");

    const after = await installTool("openspec");
    expect(after).toMatchObject({ installed: true, version: "9.9.9" });
    const args = readFileSync(join(root, "npm.log"), "utf8");
    expect(args).toContain(`install --prefix ${TOOLS_DIR}`);
    expect(args).toContain("@fission-ai/openspec@latest");
    expect(args).not.toMatch(/(^|\s)-g(\s|$)/);
  });

  it("finds Context7 by its command, with no npm needed to check", async () => {
    rmSync(join(fakes, "npm"), { force: true });
    expect((await toolStatus(true)).find((t) => t.id === "context7")!.installed).toBe(false);
    fake("context7-mcp", "sleep 60"); // would hang if it were started
    const c7 = (await toolStatus(true)).find((t) => t.id === "context7")!;
    expect(c7.installed).toBe(true);
  });

  it("reports what this computer has, and the bundled npm as such", async () => {
    rmSync(join(fakes, "npm"), { force: true });
    const missing = (await machineStatus()).find((m) => m.id === "npm")!;
    expect(missing).toMatchObject({ found: false, required: true });
    expect(missing.fix).toContain("https://nodejs.org");

    fake("npm", "exit 0");
    fake("gh", "exit 0");
    process.env.SPECLOOP_BUNDLED_NPM = "1";
    const list = await machineStatus();
    expect(list.find((m) => m.id === "npm")).toMatchObject({ found: true, detail: "bundled with Specloop" });
    expect(list.find((m) => m.id === "gh")).toMatchObject({ found: true, required: false, detail: join(fakes, "gh") });
    delete process.env.SPECLOOP_BUNDLED_NPM;
  });
});
