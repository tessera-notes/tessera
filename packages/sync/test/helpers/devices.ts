// Simulated devices for engine tests: each has its own in-memory vault,
// sync state and logged-in API client against a real test server.

import { MemoryAdapter, Vault } from "@tessera-notes/core";
import { SyncAccount } from "../../src/account";
import { SyncApi } from "../../src/api";
import { connectExistingVault, connectNewVault, SyncEngine, type SyncOptions } from "../../src/engine";
import { MemorySyncState } from "../../src/state";
import type { TestServer } from "./server";

export const ALL_ON: SyncOptions = {
  categories: { settings: true, themes: true, images: true, audio: true, video: true, pdf: true, other: true },
  excludedFolders: [],
};

export interface Device {
  name: string;
  adapter: MemoryAdapter;
  vault: Vault;
  state: MemorySyncState;
  account: SyncAccount;
  engine: SyncEngine | null;
}

let accounts = 0;

export async function newUser(server: TestServer): Promise<{ email: string; password: string }> {
  const email = `engine${++accounts}-${Date.now()}@example.com`;
  const password = "engine test password";
  // The test file spends the server's setup code on an admin account first.
  await SyncAccount.signUp(new SyncApi(server.url), email, password, undefined, { name: "setup", platform: "test" });
  return { email, password };
}

export async function device(
  server: TestServer,
  user: { email: string; password: string },
  name: string,
  files: Record<string, string> = {},
  fetchImpl?: typeof fetch,
): Promise<Device> {
  const adapter = new MemoryAdapter(files);
  const vault = new Vault(adapter);
  await vault.load();
  const account = await SyncAccount.logIn(new SyncApi(server.url, fetchImpl), user.email, user.password, { name, platform: "test" });
  return { name, adapter, vault, state: new MemorySyncState(), account, engine: null };
}

export const fast = { debounceMs: 20, pollMs: 200 };

export async function createRemote(d: Device, vaultName = "Notes", options = ALL_ON): Promise<string> {
  const { engine, vaultId } = await connectNewVault({
    vault: d.vault, api: d.account.api, account: d.account, state: d.state, deviceName: d.name, options, name: vaultName, ...fast,
  });
  d.engine = engine;
  return vaultId;
}

export async function joinRemote(d: Device, vaultId: string, options = ALL_ON): Promise<void> {
  d.engine = await connectExistingVault({
    vault: d.vault, api: d.account.api, account: d.account, state: d.state, deviceName: d.name, options, vaultId, ...fast,
  });
}

/** Every file in the adapter (hidden ones too, except the per-device
 * .trash folder), path to text. */
export async function snapshot(adapter: MemoryAdapter): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string) => {
    const l = await adapter.list(dir);
    for (const f of l.files) {
      const bytes = new Uint8Array(await adapter.readBinary(f));
      out[f] = Buffer.from(bytes).toString("latin1");
    }
    for (const sub of l.folders) if (sub !== ".trash") await walk(sub);
  };
  await walk("/");
  return out;
}

export async function syncAll(...devices: Device[]): Promise<void> {
  for (let round = 0; round < 2; round++) for (const d of devices) await d.engine!.syncNow();
}
