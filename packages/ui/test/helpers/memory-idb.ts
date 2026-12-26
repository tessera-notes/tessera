// The device's IndexedDB stores, in memory: IndexedDB is not there in tests.
// Use as `vi.mock("../src/sync/idb-sync-state", async () => (await import("./helpers/memory-idb")).memoryIdb())`.

import { MemoryKeyringVersionStore, type VaultSyncState } from "@tessera-notes/sync";

export function memoryIdb() {
  const connections = new Map<string, unknown>();
  const seenVersions = new Map<string, MemoryKeyringVersionStore>();
  const seenNotices = new Set<string>();
  /** Sync states by folder, as one device keeps them. */
  const states = new Map<string, Map<string, string>>();
  return {
    loadConnection: async (p: string) => connections.get(p) ?? null,
    saveConnection: async (p: string, c: unknown) => void (c === null ? connections.delete(p) : connections.set(p, c)),
    IdbSyncState: class {
      private readonly inner: Map<string, string>;
      constructor(vaultPath: string) {
        if (!states.has(vaultPath)) states.set(vaultPath, new Map());
        this.inner = states.get(vaultPath)!;
      }
      async load(vaultId: string): Promise<VaultSyncState | null> {
        const raw = this.inner.get(vaultId);
        return raw ? (JSON.parse(raw) as VaultSyncState) : null;
      }
      async save(state: VaultSyncState) {
        this.inner.set(state.vaultId, JSON.stringify(state));
      }
      async forget(vaultId: string) {
        this.inner.delete(vaultId);
      }
    },
    IdbKeyringVersionStore: class {
      private readonly store: MemoryKeyringVersionStore;
      constructor(userId: string) {
        if (!seenVersions.has(userId)) seenVersions.set(userId, new MemoryKeyringVersionStore());
        this.store = seenVersions.get(userId)!;
      }
      get() {
        return this.store.get();
      }
      set(v: number) {
        return this.store.set(v);
      }
      clear() {
        return this.store.clear();
      }
    },
    markKeyNoticeSeen: async (key: string) => {
      if (seenNotices.has(key)) return false;
      seenNotices.add(key);
      return true;
    },
  };
}
