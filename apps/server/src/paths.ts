import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, "../../..");
export const DATA_DIR = resolve(process.env.SPECLOOP_DATA ?? resolve(ROOT, "data"));
export const WORKTREES_DIR = resolve(DATA_DIR, "worktrees");
/** Copies of shipped changes' OpenSpec documents, kept after their worktree is removed. */
export const DOCS_DIR = resolve(DATA_DIR, "docs");
/** Where Specloop installs its AI tools (npm `--prefix`): no global install, no sudo. */
export const TOOLS_DIR = resolve(DATA_DIR, "tools");
/** The installed tools' executables, added to PATH for Specloop's own processes. */
export const TOOLS_BIN = resolve(TOOLS_DIR, "node_modules", ".bin");
export const WEB_DIST =resolve(process.env.SPECLOOP_WEB_DIST ?? resolve(ROOT, "apps/web/dist"));
