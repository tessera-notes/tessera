// A vault open in the app, for controller tests against a real server.

import { MemoryAdapter, Vault } from "@tessera-notes/core";
import type { SecretStore } from "@tessera-notes/sync";
import type { TesseraApp } from "../../src/app.svelte";
import { SyncController } from "../../src/sync/sync-controller.svelte";

export class MemorySecrets implements SecretStore {
  private readonly values = new Map<string, string>();
  async get(name: string) {
    return this.values.get(name) ?? null;
  }
  async set(name: string, value: string) {
    this.values.set(name, value);
  }
  async delete(name: string) {
    this.values.delete(name);
  }
}

let apps = 0;
export const nextEmail = (who: string) => `${who}${++apps}-${Date.now()}@example.com`;

/** A controller for a vault holding `files`, on a device with a keystore
 * (`secrets`: the one of an earlier start, to start the app again). Push it
 * to `controllers` to dispose of it after the test. */
export async function appFor(
  name: string,
  files: Record<string, string> = { "Note.md": `from ${name}\n` },
  vaultPath = `/${name}-${++apps}`,
  secrets: SecretStore = new MemorySecrets(),
) {
  const adapter = new MemoryAdapter(files);
  const vault = new Vault(adapter);
  await vault.load();
  const notices: string[] = [];
  const app = {
    vault,
    vaultPath,
    name,
    platform: { isMobile: false, os: "linux", deviceName: name, secrets },
    notice: (text: string) => void notices.push(text),
    config: { configDir: ".obsidian", changedOnDisk: async () => {} },
  } as unknown as TesseraApp;
  const sync = new SyncController(app);
  await sync.init();
  return { app, sync, vault, adapter, notices };
}
