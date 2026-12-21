// Temporary bootstrap: open a vault and list its notes. Replaced by the Svelte UI (plan steps 12-13).
import { MetadataCache, Vault } from "@tessera-notes/core";
import { NodeFsAdapter } from "./node-adapter";

import { electron, env } from "./node";

const { ipcRenderer } = electron();

const root = document.getElementById("app")!;
const button = document.createElement("button");
button.textContent = "Open folder as vault";
root.append(button);

async function openVault(dir: string) {
  const adapter = new NodeFsAdapter(dir, {
    trash: (p) => ipcRenderer.invoke("shell:trash", p) as Promise<boolean>,
  });
  const vault = new Vault(adapter);
  const t0 = performance.now();
  await vault.load();
  const cache = new MetadataCache(vault);
  await cache.initialize();
  const ms = Math.round(performance.now() - t0);
  const list = document.createElement("pre");
  list.textContent =
    `${vault.getName()}: ${vault.getMarkdownFiles().length} notes indexed in ${ms} ms\n\n` +
    vault
      .getMarkdownFiles()
      .map((f) => f.path)
      .sort()
      .join("\n");
  root.replaceChildren(list);
  console.log(`opened ${vault.getName()}: ${vault.getMarkdownFiles().length} notes in ${ms} ms`);
}

button.addEventListener("click", async () => {
  const dir = (await ipcRenderer.invoke("vault:pick")) as string | null;
  if (dir) await openVault(dir);
});

// For automated tests and development: open a vault straight away.
const autoOpen = env("TESSERA_OPEN_VAULT");
if (autoOpen) {
  openVault(autoOpen).catch((err: unknown) => {
    const pre = document.createElement("pre");
    pre.className = "tessera-error";
    pre.textContent = String(err instanceof Error ? (err.stack ?? err.message) : err);
    root.append(pre);
  });
}
