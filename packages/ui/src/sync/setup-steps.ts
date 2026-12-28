// Steps shared by the ways a device joins a vault it does not hold yet: an
// invite link, and "Open vault from Tessera Sync" on the start page.

import type { DataAdapter } from "@tessera-notes/core";
import { DEFAULT_SYNC_OPTIONS, normalizeServerUrl, shouldSync, SyncAccount, SyncApi, type Keyring } from "@tessera-notes/sync";
import type { TesseraApp } from "../app.svelte";
import type { Platform } from "../platform";
import { loadConnection } from "./idb-sync-state";
import type { KeyringSaveResult } from "./keyring-tools";

export const FOLDER_SYNCS_ELSEWHERE = "This folder already syncs with another vault. Choose another folder.";

export interface SetupHooks {
  /** The vault open now, if any. */
  current(): TesseraApp | null;
  /** Open a folder as the vault, closing the current one. */
  open(path: string): Promise<TesseraApp | null>;
}

/** Files in a folder that joining a vault would upload to its members: the
 * ones the default sync choices sync, outside hidden folders (settings
 * files in the config folder are not counted). */
export async function countSharedFiles(adapter: DataAdapter): Promise<number> {
  let n = 0;
  const walk = async (dir: string) => {
    if (!(await adapter.exists(dir))) return;
    const listed = await adapter.list(dir);
    for (const f of listed.files) if (shouldSync(f, "file", DEFAULT_SYNC_OPTIONS, ".obsidian")) n++;
    for (const sub of listed.folders) if (shouldSync(sub, "folder", DEFAULT_SYNC_OPTIONS, ".obsidian")) await walk(sub);
  };
  await walk("/");
  return n;
}

/** This device, as the server's devices list shows it. */
export function deviceOf(platform: Platform) {
  return { name: platform.deviceName ?? (platform.isMobile ? "Phone" : "Desktop"), platform: platform.os };
}

/** An account signed in to `serverUrl`: the open vault's, or the one saved on
 * this device. Null when there is none, or it cannot be restored. */
export async function findSignedInAccount(platform: Platform, current: TesseraApp | null, serverUrl: string): Promise<SyncAccount | null> {
  const sync = current?.sync;
  if (sync?.account && sync.accountState === "active" && normalizeServerUrl(sync.account.api.baseUrl) === serverUrl) {
    return sync.account;
  }
  const secrets = platform.secrets;
  if (!secrets) return null;
  try {
    const saved = await SyncAccount.savedServer(secrets);
    if (!saved || normalizeServerUrl(saved) !== serverUrl) return null;
    return await SyncAccount.restore(new SyncApi(saved), secrets);
  } catch {
    return null;
  }
}

/** Whether a picked folder can hold the vault: refused when it syncs with
 * another vault or cannot be read, else how many of its files would be
 * shared with the vault's members. */
export async function checkFolder(platform: Platform, path: string, vaultId: string): Promise<{ error: string } | { count: number }> {
  const existing = await loadConnection(path).catch(() => null);
  if (existing && existing.vaultId !== vaultId) return { error: FOLDER_SYNCS_ELSEWHERE };
  try {
    return { count: await countSharedFiles(platform.createAdapter(path)) };
  } catch {
    return { error: "Could not read that folder. Choose another folder." };
  }
}

/** The question asked before sharing a folder's files with a vault's members. */
export function shareFilesQuestion(count: number, vaultName: string): string {
  return `${count} ${count === 1 ? "file" : "files"} here will be shared with the members of "${vaultName}". Continue?`;
}

/** Open the folder and connect it to the vault. Returns an error message, or
 * null once it is connected. */
export async function openAndJoin(
  hooks: SetupHooks,
  path: string,
  account: SyncAccount,
  keyring: Keyring,
  vault: { id: string; name: string },
  conflicts: KeyringSaveResult[],
): Promise<string | null> {
  const app = await hooks.open(path);
  if (!app) return "Could not open that folder.";
  for (const r of conflicts.splice(0)) app.sync.keyringConflicts(r);
  const joined = await app.sync.joinAccepted(account, keyring, vault);
  if (!joined) return app.sync.error ?? "Could not connect the folder to the vault.";
  return null;
}
