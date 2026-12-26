// Sync state and the vault's connection, kept in IndexedDB on this device
// (never inside the vault).

import type { KeyringVersionStore, Role, SyncOptions, SyncState, VaultSyncState } from "@tessera-notes/sync";

export interface Connection {
  serverUrl: string;
  vaultId: string;
  vaultName: string;
  options: SyncOptions;
  /** This account's role as last verified, so a reader's editor is
   * read-only from the start, before the keys load (or while offline). */
  role?: Role | "pending";
}

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const r = indexedDB.open("tessera-sync", 3);
    r.onupgradeneeded = () => {
      // Version 2 adds "keyring-seen", version 3 "keyNoticesSeen"; stores
      // made before are kept, with their data.
      const have = r.result.objectStoreNames;
      for (const name of ["connections", "state", "keyring-seen", "keyNoticesSeen"]) {
        if (!have.contains(name)) r.result.createObjectStore(name);
      }
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbPromise;
}

async function get<T>(store: string, key: string): Promise<T | null> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const r = db.transaction(store).objectStore(store).get(key);
    r.onsuccess = () => resolve((r.result as T | undefined) ?? null);
    r.onerror = () => reject(r.error);
  });
}

async function put(store: string, key: string, value: unknown | null): Promise<void> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    if (value === null) tx.objectStore(store).delete(key);
    else tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export const loadConnection = (vaultPath: string) => get<Connection>("connections", vaultPath);
export const saveConnection = (vaultPath: string, c: Connection | null) => put("connections", vaultPath, c);

/** One local folder's sync state per remote vault. */
export class IdbSyncState implements SyncState {
  constructor(private readonly vaultPath: string) {}
  load(vaultId: string) {
    return get<VaultSyncState>("state", `${this.vaultPath}|${vaultId}`);
  }
  save(state: VaultSyncState) {
    // Structured clone of plain data; JSON round trip drops anything else.
    return put("state", `${this.vaultPath}|${state.vaultId}`, JSON.parse(JSON.stringify(state)) as VaultSyncState);
  }
  forget(vaultId: string) {
    return put("state", `${this.vaultPath}|${vaultId}`, null);
  }
}

/** The newest keyring version this device has seen for an account, so that
 * the server cannot hand it an older keyring later. Kept per user id, for
 * every vault on this device. */
export class IdbKeyringVersionStore implements KeyringVersionStore {
  constructor(private readonly userId: string) {}
  async get(): Promise<number> {
    return (await get<number>("keyring-seen", this.userId)) ?? 0;
  }
  async set(version: number): Promise<void> {
    // Read and write in one transaction, so the version never goes down.
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("keyring-seen", "readwrite");
      const store = tx.objectStore("keyring-seen");
      const r = store.get(this.userId);
      r.onsuccess = () => {
        const seen = typeof r.result === "number" ? r.result : 0;
        if (version > seen) store.put(version, this.userId);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async clear(): Promise<void> {
    await put("keyring-seen", this.userId, null);
  }
}

/** Record a member's key change as shown on this device (keyed by their
 * user id and new sign key, see `keyNoticeKey`). Returns whether it was not
 * shown before; read and written in one transaction, so that two windows
 * never both show it. */
export async function markKeyNoticeSeen(key: string): Promise<boolean> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("keyNoticesSeen", "readwrite");
    const store = tx.objectStore("keyNoticesSeen");
    let first = false;
    const r = store.get(key);
    r.onsuccess = () => {
      first = r.result === undefined;
      if (first) store.put(Date.now(), key);
    };
    tx.oncomplete = () => resolve(first);
    tx.onerror = () => reject(tx.error);
  });
}
