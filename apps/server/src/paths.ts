import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, "../../..");
export const DATA_DIR = resolve(process.env.SPECLOOP_DATA ?? resolve(ROOT, "data"));
export const WORKTREES_DIR = resolve(DATA_DIR, "worktrees");
export const WEB_DIST = resolve(process.env.SPECLOOP_WEB_DIST ?? resolve(ROOT, "apps/web/dist"));
