import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publishFolder } from "../src/publish.js";
import { git, gitRun } from "../src/shell.js";

const root = mkdtempSync(join(tmpdir(), "specloop-publish-test-"));
const ID = ["-c", "user.name=t", "-c", "user.email=t@localhost"];
const FOLDER = "openspec/changes/add-x";
const put = (dir: string, rel: string, text: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
async function repo() {
  const dir = mkdtempSync(join(root, "repo-"));
  const at = (...args: string[]) => git(dir, [...ID, ...args]);
  await at("init", "-q", "-b", "main");
  put(dir, "a.txt", "a\n");
  put(dir, "b.txt", "b\n");
  await at("add", "-A");
  await at("commit", "-q", "-m", "init");
  const from = mkdtempSync(join(root, "from-"));
  put(from, "proposal.md", "why\n");
  put(from, "specs/x y/spec.md", "spec\n");
  const publish = (over: Partial<Parameters<typeof publishFolder>[0]> = {}) => publishFolder({ repo: dir, branch: "main", from, folder: FOLDER, message: "spec", ...over });
  const changed = (ref = "main") => at("show", "--name-only", "--format=", ref);
  return { dir, at, from, publish, changed };
}

describe("committing a folder to a branch", () => {
  it("commits only the folder and leaves staged, unstaged and untracked work alone", async () => {
    const { dir, at, publish, changed } = await repo();
    put(dir, "a.txt", "staged\n");
    await at("add", "a.txt");
    put(dir, "b.txt", "unstaged\n");
    put(dir, "new.txt", "untracked\n");
    const before = await at("status", "--porcelain");
    const r = await publish();
    expect(r).toMatchObject({ commit: await at("rev-parse", "main"), skipped: "", kept: [] });
    expect((await changed()).split("\n")).toEqual([`${FOLDER}/proposal.md`, `${FOLDER}/specs/x y/spec.md`]);
    expect(await at("status", "--porcelain")).toBe(before);
    expect(readFileSync(join(dir, FOLDER, "specs/x y/spec.md"), "utf8")).toBe("spec\n");
  });

  it("works with another branch checked out, without touching its files", async () => {
    const { dir, at, publish } = await repo();
    await at("switch", "-q", "-c", "other");
    await publish();
    expect(existsSync(join(dir, "openspec"))).toBe(false);
    expect(await at("status", "--porcelain")).toBe("");
    expect(await at("show", `main:${FOLDER}/proposal.md`)).toBe("why");
  });

  it("makes no commit when nothing changed, drops files that are gone, and can remove the folder", async () => {
    const { dir, at, from, publish, changed } = await repo();
    const { commit } = await publish();
    expect(await publish()).toEqual({ commit: null, skipped: "unchanged", kept: [] });
    expect(await at("rev-parse", "main")).toBe(commit);
    rmSync(join(from, "specs"), { recursive: true });
    await publish();
    expect(await changed()).toBe(`${FOLDER}/specs/x y/spec.md`);
    expect(existsSync(join(dir, FOLDER, "specs"))).toBe(false);
    await publish({ from: null });
    expect(existsSync(join(dir, FOLDER))).toBe(false);
    expect(await at("status", "--porcelain")).toBe("");
  });

  it("keeps both of two commits made at once", async () => {
    const { at, publish } = await repo();
    await Promise.all([publish(), publish({ folder: "openspec/changes/add-y" })]);
    expect((await at("ls-tree", "-d", "--name-only", "main", "openspec/changes/")).split("\n")).toEqual([FOLDER, "openspec/changes/add-y"]);
    expect(await at("rev-list", "--count", "main")).toBe("3");
  });

  it("keeps the maintainer's own uncommitted edits in the folder and names them", async () => {
    const { dir, at, from, publish } = await repo();
    await publish();
    put(dir, `${FOLDER}/proposal.md`, "mine\n");
    put(dir, `${FOLDER}/notes.md`, "my notes\n");
    put(from, "proposal.md", "theirs\n");
    put(from, "design.md", "design\n");
    expect((await publish()).kept).toEqual([`${FOLDER}/proposal.md`]);
    expect(readFileSync(join(dir, FOLDER, "proposal.md"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(dir, FOLDER, "design.md"), "utf8")).toBe("design\n");
    expect(await at("show", `main:${FOLDER}/proposal.md`)).toBe("theirs");
    expect((await at("status", "--porcelain")).split("\n").map((l) => l.trim())).toEqual([`M ${FOLDER}/proposal.md`, `?? ${FOLDER}/notes.md`]);
  });
});

describe("a busy branch", () => {
  const conflict = async () => {
    const r = await repo();
    await r.at("switch", "-q", "-c", "other");
    put(r.dir, "a.txt", "other\n");
    await r.at("commit", "-qam", "other");
    await r.at("switch", "-q", "main");
    put(r.dir, "a.txt", "main\n");
    await r.at("commit", "-qam", "main");
    return r;
  };
  for (const [name, args, abort] of [
    ["merge", ["merge", "other"], ["merge", "--abort"]],
    ["rebase", ["rebase", "other"], ["rebase", "--abort"]],
    ["cherry-pick", ["cherry-pick", "other"], ["cherry-pick", "--abort"]],
  ] as const)
    it(`isn't committed to during a ${name}`, async () => {
      const { dir, at, publish } = await conflict();
      const head = await at("rev-parse", "refs/heads/main");
      expect((await gitRun(dir, [...ID, ...args])).code).not.toBe(0);
      expect(await publish()).toEqual({ commit: null, skipped: "busy", kept: [] });
      expect(await at("rev-parse", "refs/heads/main")).toBe(head);
      await at(...abort);
      expect((await publish()).skipped).toBe("");
    });
});
