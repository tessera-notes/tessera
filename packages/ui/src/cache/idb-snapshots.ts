// File recovery snapshots in IndexedDB, one database per vault.

import type { Snapshot, SnapshotStore } from "@tessera-notes/core";

function hash(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export class IdbSnapshotStore implements SnapshotStore {
  private db: Promise<IDBDatabase> | null = null;
  constructor(private readonly vaultPath: string) {}

  private open() {
    this.db ??= new Promise((resolve, reject) => {
      const r = indexedDB.open(`tessera-recovery-${hash(this.vaultPath)}`, 1);
      r.onupgradeneeded = () => {
        const store = r.result.createObjectStore("snapshots", { autoIncrement: true });
        store.createIndex("path", "path");
        store.createIndex("ts", "ts");
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return this.db;
  }

  async add(s: Snapshot) {
    const db = await this.open();
    const tx = db.transaction("snapshots", "readwrite");
    tx.objectStore("snapshots").add(s);
    await done(tx);
  }

  async list(path: string) {
    const db = await this.open();
    const all = (await req(
      db.transaction("snapshots").objectStore("snapshots").index("path").getAll(path),
    )) as Snapshot[];
    return all.sort((a, b) => b.ts - a.ts);
  }

  async paths() {
    const db = await this.open();
    const all = (await req(
      db.transaction("snapshots").objectStore("snapshots").getAll(),
    )) as Snapshot[];
    return [...new Set(all.map((s) => s.path))].sort();
  }

  async pruneBefore(ts: number) {
    const db = await this.open();
    const tx = db.transaction("snapshots", "readwrite");
    const index = tx.objectStore("snapshots").index("ts");
    const range = IDBKeyRange.upperBound(ts, true);
    await new Promise<void>((resolve, reject) => {
      const cur = index.openCursor(range);
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return resolve();
        c.delete();
        c.continue();
      };
      cur.onerror = () => reject(cur.error);
    });
    await done(tx);
  }
}
