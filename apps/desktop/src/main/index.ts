// Electron main process: windows, dialogs, OS trash. All vault work happens in the renderer.

import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, shell } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Vault files (images, PDFs, media) are served to the renderer through this scheme,
// because pages loaded from the dev server may not read file:// URLs.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "tessera-file",
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

const isDev = !app.isPackaged && !!process.env["ELECTRON_RENDERER_URL"];

function isSafeExternal(url: string) {
  return /^(https?:|mailto:)/i.test(url);
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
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

function setupIpc() {
  ipcMain.handle("vault:pick", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showOpenDialog(win!, {
      title: "Open folder as vault",
      properties: ["openDirectory", "createDirectory"],
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });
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
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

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
