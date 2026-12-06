// Updates from GitHub Releases (the `publish` config in electron-builder.yml, baked into the app as app-update.yml).
// Only published releases count: a draft made by CI is invisible to the app until it is published.
//   Windows, Linux (AppImage, deb): download in the background, install on restart.
//   macOS: Squirrel.Mac only installs updates into a signed app, so until the app is signed it offers the download page.
import { app, dialog, Notification, shell } from "electron";
import electronUpdater, { type UpdateInfo } from "electron-updater";

const { autoUpdater } = electronUpdater;
const RELEASES = "https://github.com/RaylaPetal/specloop/releases/latest";
const EVERY = 6 * 60 * 60_000;
/** Squirrel.Mac refuses unsigned apps; flip once the macOS build is signed (CSC_LINK in CI). */
const MANUAL = process.platform === "darwin";

interface Hooks {
  icon: string;
  runningChanges: () => number;
  /** Lets the next app.quit() through without the "changes are running" question. */
  allowQuit: () => void;
}

let hooks: Hooks;
let downloaded: UpdateInfo | null = null;
let offered = "";

/** Whether this build can update itself at all (packaged, and on Linux an AppImage or a deb install). */
function supported() {
  if (!app.isPackaged || process.env.SPECLOOP_SMOKE_TEST) return false;
  if (process.platform === "linux") return !!process.env.APPIMAGE || process.resourcesPath.startsWith("/opt/");
  return true;
}

export function startUpdater(h: Hooks) {
  hooks = h;
  if (!supported()) return;
  autoUpdater.logger = console;
  autoUpdater.autoDownload = !MANUAL;
  autoUpdater.autoInstallOnAppQuit = !MANUAL;

  autoUpdater.on("update-available", (info) => {
    if (MANUAL && offered !== info.version) {
      offered = info.version;
      void offerDownload(info);
    }
  });
  autoUpdater.on("update-downloaded", (info) => {
    downloaded = info;
    void offerRestart(info);
  });
  autoUpdater.on("error", (e) => console.warn("Update check failed:", e.message));

  const check = () => void autoUpdater.checkForUpdates().catch(() => undefined);
  setTimeout(check, 15_000);
  setInterval(check, EVERY).unref();
}

/** File → Check for updates…: same as the background check, but always answers. */
export async function checkForUpdatesNow() {
  if (!supported()) {
    const r = await dialog.showMessageBox({
      type: "info",
      message: "This copy of Specloop can't update itself.",
      detail: app.isPackaged ? "Get the latest version from the releases page." : "Development builds don't update.",
      buttons: ["Open releases", "OK"],
    });
    if (r.response === 0) await shell.openExternal(RELEASES);
    return;
  }
  if (downloaded) return offerRestart(downloaded, true);
  try {
    const r = await autoUpdater.checkForUpdates();
    if (!r?.isUpdateAvailable) {
      await dialog.showMessageBox({ type: "info", message: "Specloop is up to date.", detail: `Version ${app.getVersion()}.` });
    } else if (MANUAL) {
      offered = r.updateInfo.version;
      await offerDownload(r.updateInfo);
    } else {
      await dialog.showMessageBox({ type: "info", message: `Downloading Specloop ${r.updateInfo.version}…`, detail: "You'll be asked to restart when it's ready." });
    }
  } catch (e) {
    await dialog.showMessageBox({ type: "warning", message: "Couldn't check for updates.", detail: e instanceof Error ? e.message : String(e) });
  }
}

async function offerDownload(info: UpdateInfo) {
  const r = await dialog.showMessageBox({
    type: "info",
    message: `Specloop ${info.version} is available.`,
    detail: `You have ${app.getVersion()}. Download it from GitHub and replace the app in Applications.`,
    buttons: ["Download", "Later"],
    defaultId: 0,
    cancelId: 1,
  });
  if (r.response === 0) await shell.openExternal(RELEASES);
}

/** Asks to restart into the downloaded version; while changes run, only says it installs when Specloop quits. */
async function offerRestart(info: UpdateInfo, asked = false) {
  const running = hooks.runningChanges();
  if (running > 0 && !asked) {
    if (Notification.isSupported())
      new Notification({ title: `Specloop ${info.version} is ready`, body: "It installs the next time you quit Specloop.", icon: hooks.icon }).show();
    return;
  }
  const r = await dialog.showMessageBox({
    type: "info",
    message: `Specloop ${info.version} is ready to install.`,
    detail:
      running > 0
        ? `${running} change${running === 1 ? " is" : "s are"} running; restarting stops the agents, and each change picks up again from its current step.`
        : "Restart now to update, or it installs the next time you quit.",
    buttons: ["Restart now", "Later"],
    defaultId: running > 0 ? 1 : 0,
    cancelId: 1,
  });
  if (r.response !== 0) return;
  hooks.allowQuit();
  autoUpdater.quitAndInstall();
}
