// Desktop renderer: connects the Tessera UI to the local disk and the Electron main process.

import type { RecentVault, SecretStore } from "@tessera-notes/ui";
import { setNativeUi, startTessera, VaultExistsError } from "@tessera-notes/ui";
import { NodeFsAdapter } from "./node-adapter";
import { electron, env, nodeRequire } from "./node";

const { ipcRenderer } = electron();
const fsp = nodeRequire<typeof import("node:fs/promises")>("node:fs/promises");
const path = nodeRequire<typeof import("node:path")>("node:path");

let userData: string | null = null;
async function recentFile() {
  userData ??= ((await ipcRenderer.invoke("app:paths")) as { userData: string }).userData;
  return path.join(userData, "vaults.json");
}

const os = nodeRequire<typeof import("node:os")>("node:os");

const secrets: SecretStore = {
  get: (name) => ipcRenderer.invoke("secret:get", name) as Promise<string | null>,
  set: (name, value) => ipcRenderer.invoke("secret:set", name, value) as Promise<void>,
  delete: (name) => ipcRenderer.invoke("secret:delete", name) as Promise<void>,
};

// Invite links from the main process; kept until the UI listens. They hold a
// secret: never log them.
let onInvite: ((url: string) => void) | null = null;
const invites: string[] = [];
ipcRenderer.on("invite:open", (_e, url: unknown) => {
  if (typeof url !== "string") return;
  if (onInvite) onInvite(url);
  else invites.push(url);
});

async function main() {
  const hasKeystore = (await ipcRenderer.invoke("secret:available")) as boolean;
  const version = (await ipcRenderer.invoke("app:version")) as string;
  const frame = (await ipcRenderer.invoke("app:frame-style")) as "hidden" | "native";
  const saved = (await ipcRenderer.invoke("app-settings:get")) as { frameStyle?: "hidden" | "native" };
  start(hasKeystore ? secrets : undefined, version, frame, saved.frameStyle ?? frame);
}

const maximizedListeners = new Set<(m: boolean) => void>();
ipcRenderer.on("window:maximized", (_e, m: unknown) => maximizedListeners.forEach((cb) => cb(m === true)));

function start(secretStore: SecretStore | undefined, appVersion: string, frameStyle: "hidden" | "native", savedFrameStyle: "hidden" | "native") {
  // Dev only: the phone layout gets the system bar sizes Obsidian's desktop
  // phone mode simulates (51 px status bar, 34 px home indicator).
  if (env("TESSERA_EMULATE_MOBILE")) {
    document.documentElement.style.setProperty("--safe-area-inset-top", "51px");
    document.documentElement.style.setProperty("--safe-area-inset-bottom", "34px");
  }
  // Dev only: TESSERA_EMULATE_MOBILE=floating is the phone layout with the native interface off.
  if (env("TESSERA_EMULATE_MOBILE") === "floating") setNativeUi(false);
  startTessera(document.getElementById("app")!, {
    // Dev only: TESSERA_EMULATE_MOBILE=1 renders the phone layout, for comparing with Obsidian's phone mode.
    isMobile: !!env("TESSERA_EMULATE_MOBILE"),
    // Dev phone mode: Android's back button, pressed from tests as window.tesseraBack().
    onBackButton: env("TESSERA_EMULATE_MOBILE")
      ? (cb: () => boolean) => void ((window as unknown as { tesseraBack: () => boolean }).tesseraBack = cb)
      : undefined,
    ...(secretStore ? { secrets: secretStore } : {}),
    deviceName: os.hostname() || "Linux desktop",
    os: env("TESSERA_EMULATE_MOBILE") ? "android" : "linux",
    appVersion,
    // Dev and tests only: a stand-in for GitHub's releases API.
    ...(env("TESSERA_UPDATE_URL") ? { updateUrl: env("TESSERA_UPDATE_URL") } : {}),
    frameStyle,
    savedFrameStyle,
    setFrameStyle: (style) => ipcRenderer.invoke("app-settings:set", { frameStyle: style }) as Promise<void>,
    windowControls: {
      minimize: () => void ipcRenderer.invoke("window:minimize"),
      toggleMaximize: () => void ipcRenderer.invoke("window:toggle-maximize"),
      close: () => void ipcRenderer.invoke("window:close"),
      isMaximized: () => ipcRenderer.invoke("window:is-maximized") as Promise<boolean>,
      onMaximizedChange: (cb) => {
        maximizedListeners.add(cb);
        return () => maximizedListeners.delete(cb);
      },
    },
    documentsPath: () => ipcRenderer.invoke("app:documents") as Promise<string>,
    pathExists: (p) => ipcRenderer.invoke("fs:exists", p) as Promise<boolean>,
    createVault: async (parent, name) => {
      const res = (await ipcRenderer.invoke("vault:create", parent, name)) as { path: string } | { exists: string } | { error: string };
      if ("exists" in res) throw new VaultExistsError(res.exists);
      if ("error" in res) throw new Error(res.error);
      return res.path;
    },
    pickParentFolder: () => ipcRenderer.invoke("vault:pick-parent") as Promise<string | null>,
    pickVaultFolder: (opts) => ipcRenderer.invoke("vault:pick", opts?.suggestedName ?? null) as Promise<string | null>,
    createAdapter: (vaultPath) =>
      new NodeFsAdapter(vaultPath, {
        trash: (p) => ipcRenderer.invoke("shell:trash", p) as Promise<boolean>,
      }),
    resourceUrl: (vaultPath, filePath) => {
      const full = path.join(vaultPath, filePath);
      return `tessera-file://local${full.split(path.sep).map(encodeURIComponent).join("/")}`;
    },
    openExternal: (url) => void ipcRenderer.invoke("shell:open-external", url),
    showInFolder: (vaultPath, filePath) =>
      void ipcRenderer.invoke("shell:show-item", path.join(vaultPath, filePath)),
    loadRecentVaults: async () => {
      try {
        return JSON.parse(await fsp.readFile(await recentFile(), "utf8")) as RecentVault[];
      } catch {
        return [];
      }
    },
    saveRecentVaults: async (list) => {
      await fsp.writeFile(await recentFile(), JSON.stringify(list, null, 2));
    },
    initialVault: () => env("TESSERA_OPEN_VAULT") ?? null,
    exportPdf: (opts) => ipcRenderer.invoke("print:pdf", opts) as Promise<string | null>,
    print: () => ipcRenderer.invoke("print:print") as Promise<boolean>,
    onInviteLink: (cb) => {
      onInvite = cb;
      for (const url of invites.splice(0)) cb(url);
      // A link the app was started with.
      void (ipcRenderer.invoke("invite:take") as Promise<string | null>).then((url) => url && cb(url));
    },
    onBeforeClose: (save) => {
      ipcRenderer.on("app:before-close", () => {
        void save().finally(() => ipcRenderer.send("app:ready-to-close"));
      });
    },
  });
}

void main();
