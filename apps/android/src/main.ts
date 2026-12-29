// Android entry: the Tessera UI on top of Capacitor.

import { App as CapApp } from "@capacitor/app";
import { Capacitor, SystemBars, SystemBarsStyle } from "@capacitor/core";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { launchLinkPair, type RecentVault, startTessera, validateVaultName, VaultExistsError } from "@tessera-notes/ui";
import { CapacitorAdapter } from "./capacitor-adapter";
import { TesseraStorage } from "./native";

const RECENT = "vaults.json";

/** Show the system screen for "All files access" and resolve with the answer
 * once the user comes back to the app. */
async function requestAccess(): Promise<boolean> {
  await TesseraStorage.requestAllFilesAccess();
  return new Promise((resolve) => {
    const sub = CapApp.addListener("resume", async () => {
      void (await sub).remove();
      resolve((await TesseraStorage.hasAllFilesAccess()).granted);
    });
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await Filesystem.stat({ path: `file://${path}` });
    return true;
  } catch {
    return false;
  }
}

const documentsPath = async () => (await TesseraStorage.documentsPath()).path;

/** A folder name in `parent` after `name` that does not exist yet ("Notes",
 * then "Notes 2", ...): the suggestion for a new, empty folder. */
async function newFolderName(parent: string, name: string): Promise<string> {
  const base = name.replace(/[\\/:]/g, "-").replace(/^\.+/, "").trim() || "Shared vault";
  for (let n = 1; n < 100; n++) {
    const candidate = n === 1 ? base : `${base} ${n}`;
    try {
      await Filesystem.stat({ path: `file://${parent}/${candidate}` });
    } catch {
      return candidate;
    }
  }
  return base;
}

const resumeCallbacks = new Set<() => void>();
void CapApp.addListener("resume", () => resumeCallbacks.forEach((cb) => cb()));

startTessera(document.getElementById("app")!, {
  isMobile: true,
  secrets: {
    get: async (name) => (await TesseraStorage.secretGet({ name })).value ?? null,
    set: (name, value) => TesseraStorage.secretSet({ name, value }),
    delete: (name) => TesseraStorage.secretDelete({ name }),
  },
  deviceName: "Android phone",
  os: "android",
  appVersion: __TESSERA_VERSION__,
  // Only invites and synced vaults ask with a name: a new folder named after
  // the vault, made in Documents once the user agrees. The start page lists
  // folders itself (listFolders).
  async pickVaultFolder(opts) {
    if (!opts?.suggestedName) return null;
    if (!(await TesseraStorage.hasAllFilesAccess()).granted && !(await requestAccess())) {
      window.alert("Tessera needs All files access to keep vaults in Documents.");
      return null;
    }
    const docs = await documentsPath();
    const name = await newFolderName(docs, opts.suggestedName);
    if (!window.confirm(`Create the folder "${name}" in ${docs} for this vault?`)) return null;
    const path = `${docs}/${name}`;
    await Filesystem.mkdir({ path: `file://${path}` });
    return path;
  },
  documentsPath,
  pathExists: exists,
  async createVault(parent, name) {
    const docs = await documentsPath();
    if (parent !== docs) throw new Error("New vaults go in Documents on this device.");
    const problem = validateVaultName(name, "android");
    if (problem) throw new Error(problem);
    const path = `${docs}/${name.trim()}`;
    if (await exists(path)) throw new VaultExistsError(path);
    await Filesystem.mkdir({ path: `file://${path}` });
    return path;
  },
  async listFolders(parent) {
    const { files } = await Filesystem.readdir({ path: `file://${parent}` });
    return files
      .filter((f) => f.type === "directory" && !f.name.startsWith("."))
      .map((f) => f.name)
      .sort((a, b) => a.localeCompare(b));
  },
  storageAccess: {
    granted: async () => (await TesseraStorage.hasAllFilesAccess()).granted,
    request: requestAccess,
  },
  createAdapter: (vaultPath) => new CapacitorAdapter(vaultPath),
  resourceUrl: (vaultPath, filePath) =>
    Capacitor.convertFileSrc(
      `file://${vaultPath}/${filePath.split("/").map(encodeURIComponent).join("/")}`,
    ),
  openExternal: (url) => void window.open(url, "_system"),
  loadRecentVaults: async () => {
    try {
      const r = await Filesystem.readFile({
        path: RECENT,
        directory: Directory.Data,
        encoding: Encoding.UTF8,
      });
      return JSON.parse(String(r.data)) as RecentVault[];
    } catch {
      return [];
    }
  },
  saveRecentVaults: async (list) => {
    await Filesystem.writeFile({
      path: RECENT,
      directory: Directory.Data,
      encoding: Encoding.UTF8,
      data: JSON.stringify(list),
    });
  },
  // Android may stop the app at any time after it goes to the background, so save then.
  onBeforeClose: (save) => {
    void CapApp.addListener("pause", () => void save());
  },
  onShare: (cb) => {
    // Shares arrive while running (listener) or launched the app (pending).
    void TesseraStorage.addListener("shareReceived", (s) => {
      void TesseraStorage.takePendingShare();
      cb(s);
    });
    void TesseraStorage.takePendingShare().then((r) => r.share && cb(r.share));
  },
  onInviteLink: (cb) => {
    // tessera://invite links (the manifest's intent filter): the one that
    // started the app, then any opened while it runs. A cold start can report
    // the launch link both ways; it is shown once, and the same link opened
    // again later is shown again. They hold a secret: never log them.
    const links = launchLinkPair(cb);
    void CapApp.addListener("appUrlOpen", (e) => links.open(e.url));
    void CapApp.getLaunchUrl().then((r) => links.launch(r?.url));
  },
  setSystemBarsDark: (dark) => {
    void SystemBars.setStyle({ style: dark ? SystemBarsStyle.Dark : SystemBarsStyle.Light }).catch(() => {});
  },
  onBackButton: (cb) => {
    void CapApp.addListener("backButton", () => {
      if (!cb()) void CapApp.exitApp();
    });
  },
  onResume: (cb) => {
    resumeCallbacks.add(cb);
    return () => resumeCallbacks.delete(cb);
  },
});
