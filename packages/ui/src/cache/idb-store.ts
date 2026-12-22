// The metadata cache kept in IndexedDB between sessions, one database per vault.

import type { MetadataStore, StoredMetadata } from "@tessera-notes/core";
import { METADATA_VERSION } from "@tessera-notes/markdown";

const STORE = "meta";

function hash(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export class IdbMetadataStore implements MetadataStore {
  private db: Promise<IDBDatabase> | null = null;

  constructor(private readonly vaultPath: string) {}

  private open(): Promise<IDBDatabase> {
    // The metadata version is part of the database version, so a new parser starts fresh.
    this.db ??= new Promise((resolve, reject) => {
      const r = indexedDB.open(`tessera-cache-${hash(this.vaultPath)}`, METADATA_VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (db.objectStoreNames.contains(STORE)) db.deleteObjectStore(STORE);
        db.createObjectStore(STORE);
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return this.db;
  }

  async load(): Promise<Map<string, StoredMetadata>> {
    const db = await this.open();
    const tx = db.transaction(STORE, "readonly");
    const store = tx.objectStore(STORE);
    const [keys, values] = await Promise.all([req(store.getAllKeys()), req(store.getAll())]);
    const out = new Map<string, StoredMetadata>();
    keys.forEach((k, i) => out.set(String(k), values[i] as StoredMetadata));
    return out;
  }

  async save(entries: Map<string, StoredMetadata | null>): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    for (const [path, value] of entries) {
      if (value) store.put(value, path);
      else store.delete(path);
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}
