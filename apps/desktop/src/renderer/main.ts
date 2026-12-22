// Desktop renderer: connects the Tessera UI to the local disk and the Electron main process.

import type { RecentVault } from "@tessera-notes/ui";
import { startTessera } from "@tessera-notes/ui";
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

startTessera(document.getElementById("app")!, {
  isMobile: false,
  os: "linux",
  pickVaultFolder: () => ipcRenderer.invoke("vault:pick") as Promise<string | null>,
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
  onBeforeClose: (save) => {
    ipcRenderer.on("app:before-close", () => {
      void save().finally(() => ipcRenderer.send("app:ready-to-close"));
    });
  },
});
