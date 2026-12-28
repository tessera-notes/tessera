// Electron main process: windows, dialogs, OS trash. All vault work happens in the renderer.

import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, safeStorage, shell } from "electron";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { access } from "node:fs/promises";
import { VaultExistsError } from "@tessera-notes/ui/vault-create";
import { createVaultDir } from "./vault-folders";

// Vault files (images, PDFs, media) are served to the renderer through this scheme,
// because pages loaded from the dev server may not read file:// URLs.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "tessera-file",
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

// Tests (and two instances on one machine) can keep app data apart.
if (process.env["TESSERA_USER_DATA"]) app.setPath("userData", process.env["TESSERA_USER_DATA"]);
if (process.env["TESSERA_DOCUMENTS"]) app.setPath("documents", process.env["TESSERA_DOCUMENTS"]);

const isDev = !app.isPackaged && !!process.env["ELECTRON_RENDERER_URL"];

// ----- invite links (tessera://invite?...) -----
// A link opened by the system starts the app with it on the command line, or
// reaches the running instance through "second-instance". The link holds the
// invite's secret: it is handed to the renderer and never logged.

const inviteArg = (argv: readonly string[]) => argv.find((a) => a.startsWith("tessera://invite"));

/** A link that came before the renderer could take it. */
let pendingInvite: string | null = inviteArg(process.argv) ?? null;

function deliverInvite(url: string) {
  const [win] = BrowserWindow.getAllWindows();
  if (!win || win.webContents.isLoading()) {
    pendingInvite = url;
    return;
  }
  if (win.isMinimized()) win.restore();
  win.focus();
  win.webContents.send("invite:open", url);
}

function isSafeExternal(url: string) {
  return /^(https?:|mailto:)/i.test(url);
}

// ----- app settings (per device, not per vault) -----

interface AppSettings {
  /** "hidden": Tessera draws the window buttons in the tab row, as Obsidian
   * does on Linux; "native": the system's own frame. */
  frameStyle?: "hidden" | "native";
}
const appSettingsFile = () => join(app.getPath("userData"), "app-settings.json");
function readAppSettings(): AppSettings {
  try {
    return JSON.parse(readFileSync(appSettingsFile(), "utf8")) as AppSettings;
  } catch {
    return {};
  }
}
/** The frame chosen at start, read once: a change applies after a restart,
 * and a reload of the window keeps the frame it was opened with. */
let frameAtStart: "hidden" | "native" | null = null;
const frameStyle = (): "hidden" | "native" =>
  (frameAtStart ??= process.platform === "linux" && readAppSettings().frameStyle !== "native" ? "hidden" : "native");

function createWindow(): BrowserWindow {
  const frame = frameStyle();
  const win = new BrowserWindow({
    frame: frame === "native",
    width: 1200,
    height: 800,
    minWidth: 480,
    minHeight: 360,
    show: false,
    title: "Tessera",
    backgroundColor: "#1e1e1e",
    autoHideMenuBar: true,
    webPreferences: {
      // Privileged renderer, as in Obsidian, so community plugins can run unmodified later.
      // Note content is sanitized before it reaches the DOM (see packages/markdown/src/sanitize.ts).
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      webviewTag: false,
      spellcheck: true,
      nodeIntegrationInSubFrames: false,
    },
  });

  win.once("ready-to-show", () => win.show());
  const sendMaximized = () => !win.isDestroyed() && win.webContents.send("window:maximized", win.isMaximized());
  win.on("maximize", sendMaximized);
  win.on("unmaximize", sendMaximized);

  // Let the renderer save unsaved edits before the window closes.
  let readyToClose = false;
  win.on("close", (e) => {
    if (readyToClose || win.webContents.isDestroyed()) return;
    e.preventDefault();
    win.webContents.send("app:before-close");
    // Never hang on a broken renderer.
    setTimeout(() => {
      readyToClose = true;
      if (!win.isDestroyed()) win.close();
    }, 5000);
  });
  ipcMain.on("app:ready-to-close", (event) => {
    if (event.sender !== win.webContents) return;
    readyToClose = true;
    if (!win.isDestroyed()) win.close();
  });
  if (process.env["TESSERA_LOG_RENDERER"]) {
    win.webContents.on("console-message", (e) => console.log(`[renderer] ${e.message}`));
  }

  // Links never open inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternal(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    const devUrl = process.env["ELECTRON_RENDERER_URL"];
    if (devUrl && url.startsWith(devUrl)) return;
    event.preventDefault();
    if (isSafeExternal(url)) void shell.openExternal(url);
  });
  // Deny every permission request (camera, notifications...) unless we add one on purpose.
  win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  if (isDev) void win.loadURL(process.env["ELECTRON_RENDERER_URL"]!);
  else void win.loadFile(join(__dirname, "../renderer/index.html"));
  return win;
}

// ----- secrets: sync keys protected by the system keystore (sync design 8.0) -----

/** True only with a real keystore; Linux's "basic_text" fallback uses a fixed
 * key, so it counts as unavailable and the app asks for the password instead. */
function secretsAvailable(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") return false;
  return true;
}

function secretPath(name: unknown): string {
  if (typeof name !== "string" || !/^[a-z0-9-]{1,64}$/.test(name)) throw new Error("Bad secret name");
  return join(app.getPath("userData"), "secrets", name);
}

function setupSecrets() {
  ipcMain.handle("secret:available", () => secretsAvailable());
  ipcMain.handle("secret:get", async (_e, name: unknown) => {
    const file = secretPath(name);
    if (!secretsAvailable()) return null;
    try {
      return safeStorage.decryptString(await readFile(file));
    } catch {
      return null;
    }
  });
  ipcMain.handle("secret:set", async (_e, name: unknown, value: unknown) => {
    const file = secretPath(name);
    if (typeof value !== "string") throw new Error("Bad secret value");
    if (!secretsAvailable()) throw new Error("No system keystore");
    await mkdir(join(app.getPath("userData"), "secrets"), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, safeStorage.encryptString(value), { mode: 0o600 });
    await rename(tmp, file);
  });
  ipcMain.handle("secret:delete", async (_e, name: unknown) => {
    await rm(secretPath(name), { force: true });
  });
}

/** Make a new, empty folder in `parent` named after `name` ("Notes", then
 * "Notes 2", ...), for the picker to suggest. */
async function newEmptyFolder(parent: string, name: string): Promise<string | null> {
  const safe = [...name].map((c) => (c < " " || '\\/:*?"<>|'.includes(c) ? "-" : c)).join("");
  const base = safe.replace(/^\.+/, "").trim().slice(0, 100) || "Shared vault";
  for (let n = 1; n < 100; n++) {
    const p = join(parent, n === 1 ? base : `${base} ${n}`);
    try {
      await mkdir(p);
      return p;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
    }
  }
  return null;
}

function setupIpc() {
  setupSecrets();
  ipcMain.handle("vault:pick", async (event, suggestedName: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const suggested =
      typeof suggestedName === "string" && suggestedName.trim() ? await newEmptyFolder(app.getPath("documents"), suggestedName) : null;
    const res = await dialog.showOpenDialog(win!, {
      title: "Open folder as vault",
      properties: ["openDirectory", "createDirectory"],
      ...(suggested ? { defaultPath: suggested } : {}),
    });
    const picked = res.canceled ? null : (res.filePaths[0] ?? null);
    // Not taken: the suggestion goes again (only while still empty).
    if (suggested && picked !== suggested) await rmdir(suggested).catch(() => {});
    return picked;
  });
  // Errors lose their class over IPC, so "already exists" comes back as a value.
  ipcMain.handle("vault:create", async (_e, parent: unknown, name: unknown) => {
    if (typeof parent !== "string" || typeof name !== "string") throw new Error("Bad vault:create arguments");
    try {
      return { path: await createVaultDir(parent, name, process.platform === "win32" ? "windows" : process.platform) };
    } catch (e) {
      if (e instanceof VaultExistsError) return { exists: e.path };
      // Sent as a value: a thrown error reaches the renderer wrapped in Electron's prefix.
      const code = (e as NodeJS.ErrnoException).code;
      return { error: code ? `Could not create the folder (${code}).` : (e as Error).message };
    }
  });
  ipcMain.handle("vault:pick-parent", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showOpenDialog(win!, {
      title: "Choose where to create the vault",
      defaultPath: app.getPath("documents"),
      properties: ["openDirectory", "createDirectory"],
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });
  ipcMain.handle("app:documents", () => app.getPath("documents"));
  ipcMain.handle("app:frame-style", () => frameStyle());
  ipcMain.handle("app-settings:set", async (_e, patch: unknown) => {
    if (!patch || typeof patch !== "object") return;
    const next: AppSettings = { ...readAppSettings() };
    const style = (patch as AppSettings).frameStyle;
    if (style === "hidden" || style === "native") next.frameStyle = style;
    await writeFile(appSettingsFile(), JSON.stringify(next, null, 2));
  });
  ipcMain.handle("app-settings:get", () => readAppSettings());
  ipcMain.handle("window:minimize", (event) => BrowserWindow.fromWebContents(event.sender)?.minimize());
  ipcMain.handle("window:toggle-maximize", (event) => {
    const w = BrowserWindow.fromWebContents(event.sender);
    if (!w) return;
    if (w.isMaximized()) w.unmaximize();
    else w.maximize();
  });
  ipcMain.handle("window:close", (event) => BrowserWindow.fromWebContents(event.sender)?.close());
  ipcMain.handle("window:is-maximized", (event) => BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false);
  ipcMain.handle("fs:exists", async (_e, p: unknown) => {
    if (typeof p !== "string") return false;
    return access(p).then(
      () => true,
      () => false,
    );
  });
  ipcMain.handle("app:version", () => app.getVersion());
  ipcMain.handle("shell:trash", async (_e, fullPath: string) => {
    try {
      await shell.trashItem(fullPath);
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.handle("shell:open-external", (_e, url: string) => {
    if (isSafeExternal(url)) void shell.openExternal(url);
  });
  ipcMain.handle("shell:show-item", (_e, fullPath: string) => shell.showItemInFolder(fullPath));
  ipcMain.handle("app:paths", () => ({
    userData: app.getPath("userData"),
    documents: app.getPath("documents"),
  }));
  ipcMain.on("window:new", () => createWindow());
  ipcMain.handle("invite:take", () => {
    const url = pendingInvite;
    pendingInvite = null;
    return url;
  });
  ipcMain.handle(
    "print:pdf",
    async (
      event,
      opts: { name: string; pageSize: string; landscape: boolean; margins: string },
    ) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) return null;
      // Automated tests give the path directly instead of using the dialog.
      const testPath = process.env["TESSERA_TEST_PDF_PATH"];
      const res = testPath
        ? { canceled: false, filePath: testPath }
        : await dialog.showSaveDialog(win, {
            title: "Export to PDF",
            defaultPath: join(app.getPath("documents"), `${opts.name}.pdf`),
            filters: [{ name: "PDF", extensions: ["pdf"] }],
          });
      if (res.canceled || !res.filePath) return null;
      const margin = opts.margins === "none" ? 0 : opts.margins === "small" ? 0.4 : 0.8;
      // PDF margins are painted with the window background, so make it white while printing.
      const bg = win.getBackgroundColor();
      win.setBackgroundColor("#ffffff");
      let data: Buffer;
      try {
        data = await win.webContents.printToPDF({
          pageSize: opts.pageSize as "A4",
          landscape: opts.landscape,
          printBackground: true,
          margins: { top: margin, bottom: margin, left: margin, right: margin },
        });
      } finally {
        win.setBackgroundColor(bg);
      }
      await writeFile(res.filePath, data);
      return res.filePath;
    },
  );
  ipcMain.handle("print:print", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return new Promise<boolean>((resolve) => {
      if (!win) return resolve(false);
      win.webContents.print({ printBackground: true }, (ok) => resolve(ok));
    });
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv) => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    const url = inviteArg(argv);
    if (url) deliverInvite(url);
  });
  // macOS hands links over with this event instead.
  app.on("open-url", (e, url) => {
    if (!url.startsWith("tessera://invite")) return;
    e.preventDefault();
    deliverInvite(url);
  });
  // Only an installed app registers: in development the bare Electron binary
  // would be registered, which cannot open the app.
  if (app.isPackaged) app.setAsDefaultProtocolClient("tessera");

  void app.whenReady().then(() => {
    app.setName("Tessera");
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([{ role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" }]),
    );
    protocol.handle("tessera-file", (request) => {
      const url = new URL(request.url);
      const filePath = decodeURIComponent(url.pathname);
      return net.fetch(pathToFileURL(filePath).toString());
    });
    setupIpc();
    createWindow();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
