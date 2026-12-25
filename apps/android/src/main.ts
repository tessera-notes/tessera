// Android entry: the Tessera UI on top of Capacitor.

import { App as CapApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { launchLinkPair, type RecentVault, startTessera } from "@tessera-notes/ui";
import { CapacitorAdapter } from "./capacitor-adapter";
import { TesseraStorage } from "./native";

const RECENT = "vaults.json";

async function ensureAccess(): Promise<boolean> {
  if ((await TesseraStorage.hasAllFilesAccess()).granted) return true;
  const ok = window.confirm(
    "Tessera keeps your notes as files in your phone's storage, so other apps (like sync tools) can reach them. " +
      'Android will now ask you to allow "All files access" for Tessera.',
  );
  if (!ok) return false;
  await TesseraStorage.requestAllFilesAccess();
  // The user comes back from the settings screen; check again when the app resumes.
  return new Promise((resolve) => {
    const sub = CapApp.addListener("resume", async () => {
      void (await sub).remove();
      resolve((await TesseraStorage.hasAllFilesAccess()).granted);
    });
  });
}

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
  async pickVaultFolder(opts) {
    if (!(await ensureAccess())) return null;
    const docs = (await TesseraStorage.documentsPath()).path;
    const name = window.prompt(
      `Vault folder inside ${docs}.\nType the name of an existing folder to open it, or a new name to create a vault.`,
      opts?.suggestedName ? await newFolderName(docs, opts.suggestedName) : "Tessera",
    );
    if (!name || !name.trim() || /[\\/:]/.test(name)) return null;
    const path = `${docs}/${name.trim()}`;
    await Filesystem.mkdir({ path: `file://${path}`, recursive: true }).catch(() => {});
    return path;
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
  onResume: (cb) => {
    resumeCallbacks.add(cb);
    return () => resumeCallbacks.delete(cb);
  },
});
