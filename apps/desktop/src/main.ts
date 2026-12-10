import { app, BrowserWindow, dialog, Menu, nativeImage, nativeTheme, Notification, shell, Tray, type MenuItemConstructorOptions } from "electron";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { cleanAppImageEnv, hasGit, loadShellEnv, provideNodeFallback, provideNpmFallback, setRuntimeVars } from "./env.js";
import { checkForUpdatesNow, startUpdater } from "./updater.js";

const APP_DIR = dirname(fileURLToPath(import.meta.url));
/** Fixed ports, so the UI's origin (and what it keeps in localStorage) stays the same between launches. */
const PORTS = Array.from({ length: 20 }, (_, i) => 47317 + i);
const ICON = join(APP_DIR, "icon.png");

type Server = Awaited<ReturnType<typeof import("../../server/src/server.js").startServer>>;

let server: Server | null = null;
let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let toldAboutTray = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
  app.setAppUserModelId("dev.specloop.app");
  // Any failure while starting shows a dialog and exits: a hidden process would hold the single-instance lock and
  // make every later launch look dead.
  void app.whenReady().then(boot).catch(fatal);
}

function logToFile() {
  const dir = join(app.getPath("userData"), "logs");
  mkdirSync(dir, { recursive: true });
  const out = createWriteStream(join(dir, "specloop.log"), { flags: "a" });
  for (const level of ["log", "info", "warn", "error"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      out.write(`${new Date().toISOString()} ${level.toUpperCase()} ${format(...args)}\n`);
      orig(...args);
    };
  }
}

async function boot() {
  logToFile();
  cleanAppImageEnv();
  setRuntimeVars(APP_DIR);
  loadShellEnv();
  provideNodeFallback(join(app.getPath("userData"), "bin"));
  if (provideNpmFallback(join(app.getPath("userData"), "bin"), APP_DIR)) console.log("No npm on PATH: using the npm bundled with Specloop");
  // Read by the server's modules when they load, so set before importing them.
  process.env.SPECLOOP_DATA ??= join(app.getPath("userData"), "data");
  process.env.SPECLOOP_WEB_DIST ??= join(APP_DIR, "web");
  console.log(`Specloop ${app.getVersion()} starting; data in ${process.env.SPECLOOP_DATA}`);

  if (!hasGit()) {
    const r = await dialog.showMessageBox({
      type: "error",
      title: "Specloop needs Git",
      message: "Git was not found on this computer.",
      detail: "Specloop works in Git branches and worktrees of your repositories. Install Git, then open Specloop again.",
      buttons: ["Get Git", "Quit"],
      defaultId: 0,
    });
    if (r.response === 0) await shell.openExternal("https://git-scm.com/downloads");
    app.quit();
    return;
  }

  let startServer: typeof import("../../server/src/server.js").startServer;
  try {
    ({ startServer } = await import("../../server/src/server.js"));
  } catch (e) {
    return fatal(e);
  }
  for (const port of PORTS) {
    try {
      server = await startServer({ port });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") return fatal(e);
    }
  }
  if (!server) return fatal(new Error(`Ports ${PORTS[0]}–${PORTS.at(-1)} are all in use. Is Specloop already running?`));
  console.log(`Server at ${server.url}`);
  if (process.env.SPECLOOP_SMOKE_TEST) return smokeTest(server.url);

  Menu.setApplicationMenu(buildMenu());
  createTray();
  createWindow();
  app.on("activate", () => showWindow());
  startUpdater({ icon: ICON, runningChanges, allowQuit: () => (quitting = true) });
}

function fatal(e: unknown) {
  console.error(e);
  dialog.showErrorBox("Specloop could not start", e instanceof Error ? e.message : String(e));
  app.exit(1);
}

function runningChanges(): number {
  return server?.store.listChanges().filter((c) => c.status === "running" || c.status === "queued").length ?? 0;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: "Specloop",
    icon: existsSync(ICON) ? ICON : undefined,
    // The page's paper color, so the window doesn't flash the other theme while it loads.
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0e141c" : "#edf1f4",
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.once("ready-to-show", () => win?.show());

  // Links out of the app (pull requests, docs) open in the browser.
  const isApp = (url: string) => !!server && url.startsWith(server.url);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!isApp(url) && /^https?:/.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (isApp(url)) return;
    e.preventDefault();
    if (/^https?:/.test(url)) void shell.openExternal(url);
  });

  // Agents keep working with the window closed: hide to the tray while anything runs.
  win.on("close", (e) => {
    if (quitting) return;
    if (process.platform === "darwin" || (tray && runningChanges() > 0)) {
      e.preventDefault();
      // Where the tray icon may not show (see trayShows), minimize instead: hidden, the window could not come back.
      if (process.platform === "darwin" || trayShows()) win?.hide();
      else win?.minimize();
      if (process.platform !== "darwin" && !toldAboutTray && Notification.isSupported()) {
        toldAboutTray = true;
        const body = trayShows() ? "Your changes keep running. Open Specloop from the tray icon." : "Your changes keep running. Specloop is minimized; open it again from the taskbar or your app menu.";
        new Notification({ title: "Specloop is still running", body, icon: ICON }).show();
      }
    }
  });
  win.on("closed", () => (win = null));
  void win.loadURL(server!.url);
}

function showWindow() {
  if (!server) return;
  if (!win) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

/**
 * Whether a tray icon actually appears. Windows always shows one. On Linux, creating a tray never fails, but plain
 * GNOME (Fedora, Debian…) shows nothing without the AppIndicator extension; Ubuntu's GNOME ships it.
 */
function trayShows(): boolean {
  if (process.platform !== "linux") return process.platform === "win32";
  const desktop = (process.env.XDG_CURRENT_DESKTOP ?? "").toLowerCase();
  return !desktop.includes("gnome") || desktop.includes("ubuntu") || desktop.includes("unity");
}

function createTray() {
  if (process.platform === "darwin" || !existsSync(ICON)) return;
  try {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 22, height: 22 }));
  } catch {
    return; // no tray on this desktop
  }
  tray.setToolTip("Specloop");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open Specloop", click: () => showWindow() },
      { type: "separator" },
      { label: "Quit", click: () => void quit() },
    ]),
  );
  tray.on("click", () => showWindow());
}

async function quit() {
  const n = runningChanges();
  if (n > 0) {
    const r = await dialog.showMessageBox({
      type: "question",
      buttons: ["Quit", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: `${n} change${n === 1 ? " is" : "s are"} still running.`,
      detail: "Quitting stops the agents. Each change picks up again from its current step the next time you open Specloop.",
    });
    if (r.response !== 0) return;
  }
  quitting = true;
  app.quit();
}

app.on("before-quit", (e) => {
  if (quitting) return;
  e.preventDefault();
  void quit();
});

// Closing the window hides it while changes run (see createWindow), so getting here means nothing is running.
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") void quit();
});

// Stop the agents and the commands they started before exiting (a run left going would keep working in its worktree
// and, on Windows, lock files an update needs to replace). Changes still running resume on the next start.
let closing = false;
app.on("will-quit", (e) => {
  if (!server || closing) return;
  closing = true;
  e.preventDefault();
  // Quit again the normal way (not app.exit): the updater installs a downloaded update on the "quit" event.
  const done = () => app.quit();
  setTimeout(() => app.exit(0), 10_000).unref();
  void server.close().catch((err: unknown) => console.error(err)).finally(done);
});

function buildMenu() {
  const mac = process.platform === "darwin";
  const go = (path: string) => () => {
    showWindow();
    void win?.loadURL(server!.url + path);
  };
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" as const }] : []),
    {
      label: "File",
      submenu: [
        { label: "Changes", accelerator: "CmdOrCtrl+1", click: go("/") },
        { label: "Projects", accelerator: "CmdOrCtrl+2", click: go("/projects") },
        { label: "Settings", accelerator: "CmdOrCtrl+,", click: go("/settings") },
        { type: "separator" },
        { label: "Open data folder", click: () => void shell.openPath(process.env.SPECLOOP_DATA!) },
        { label: "Open logs", click: () => void shell.openPath(join(app.getPath("userData"), "logs")) },
        { type: "separator" },
        { label: "Check for updates…", click: () => void checkForUpdatesNow() },
        { type: "separator" },
        mac ? { role: "close" } : { label: "Quit", accelerator: "CmdOrCtrl+Q", click: () => void quit() },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [{ label: "Inbox", accelerator: "CmdOrCtrl+I", click: go("/inbox") }, { label: "Insights", click: go("/insights") }, { label: "Specs", click: go("/specs") }, { label: "Agents", click: go("/agents") }, { type: "separator" }, { role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }],
    },
    { role: "windowMenu" },
  ];
  return Menu.buildFromTemplate(template);
}

/**
 * Checks a packaged build without opening a window: the UI is served, the database (native module) works, and
 * both agents' bundled executables start (the model lists come from running them; no tokens are spent).
 */
async function smokeTest(url: string) {
  const checks: Record<string, unknown> = {};
  try {
    const html = await (await fetch(url)).text();
    checks.ui = html.includes('id="root"');
    checks.db = Array.isArray(await (await fetch(`${url}/api/projects`)).json());
    // Routes added for delivery, board and run limits answer too.
    checks.changes = Array.isArray(await (await fetch(`${url}/api/changes`)).json());
    checks.limits = ((await (await fetch(`${url}/api/settings/limits`)).json()) as { changes?: { value: number } }).changes?.value;
    checks.worktrees = typeof ((await (await fetch(`${url}/api/worktrees/usage`)).json()) as { totalBytes?: number }).totalBytes === "number";
    checks.insights = typeof ((await (await fetch(`${url}/api/insights`)).json()) as { totals?: object }).totals === "object";
    checks.specs = Array.isArray(await (await fetch(`${url}/api/specs`)).json());
    checks.agents = await (await fetch(`${url}/api/agents`)).json();
    const models = (await (await fetch(`${url}/api/models`)).json()) as Record<string, { models: unknown[] }>;
    checks.models = Object.fromEntries(Object.entries(models).map(([k, v]) => [k, v.models.length]));
    checks.path = process.env.PATH;
  } catch (e) {
    checks.error = e instanceof Error ? e.message : String(e);
  }
  console.log(`SMOKE ${JSON.stringify(checks)}`);
  quitting = true;
  app.exit(checks.error || !checks.ui || !checks.db ? 1 : 0);
}
