// Sync state and the vault's connection, kept in IndexedDB on this device
// (never inside the vault).

import type { SyncOptions, SyncState, VaultSyncState } from "@tessera-notes/sync";

export interface Connection {
  serverUrl: string;
  vaultId: string;
  vaultName: string;
  options: SyncOptions;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const r = indexedDB.open("tessera-sync", 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("connections");
      r.result.createObjectStore("state");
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
