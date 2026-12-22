// File recovery: periodic snapshots of notes, kept outside the vault, like Obsidian's core plugin.

import type { TFile, Vault } from "./vault";

export interface Snapshot {
  path: string;
  /** Time the snapshot was taken (ms). */
  ts: number;
  content: string;
}

/** Where snapshots live (IndexedDB in the app). */
export interface SnapshotStore {
  add(s: Snapshot): Promise<void>;
  /** Snapshots of one path, newest first. */
  list(path: string): Promise<Snapshot[]>;
  /** Every path that has snapshots. */
  paths(): Promise<string[]>;
  /** Delete snapshots older than `ts`. */
  pruneBefore(ts: number): Promise<void>;
}

export interface RecoverySettings {
  intervalMinutes: number;
  keepDays: number;
}

export const RECOVERY_DEFAULTS: RecoverySettings = { intervalMinutes: 5, keepDays: 7 };

export class FileRecovery {
  private last = new Map<string, { ts: number; content: string }>();
  private unsubscribers: (() => void)[] = [];

  constructor(
    private readonly vault: Vault,
    private readonly store: SnapshotStore,
    private readonly settings: () => RecoverySettings,
    private readonly now = () => Date.now(),
  ) {}

  /** Start taking snapshots when notes change, and prune old ones. */
  start() {
    const ref = this.vault.on("modify", (f) => void this.maybeSnapshot(f));
    this.unsubscribers.push(() => this.vault.offref(ref));
    void this.prune();
  }

  stop() {
    for (const u of this.unsubscribers) u();
    this.unsubscribers = [];
  }

  async prune() {
    const days = Math.max(0, this.settings().keepDays);
    await this.store.pruneBefore(this.now() - days * 86400000).catch(() => {});
  }

  /** Snapshot a note's current content unless one was taken recently or nothing changed. */
  async maybeSnapshot(file: TFile, force = false): Promise<boolean> {
    if (file.extension !== "md") return false;
    const content = await this.vault.cachedRead(file).catch(() => null);
    if (content === null) return false;
    return this.snapshotContent(file.path, content, force);
  }

  async snapshotContent(path: string, content: string, force = false): Promise<boolean> {
    const now = this.now();
    let last = this.last.get(path);
    if (!last) {
      const [latest] = await this.store.list(path);
      if (latest) last = { ts: latest.ts, content: latest.content };
    }
    if (last && last.content === content) return false;
    const interval = Math.max(0, this.settings().intervalMinutes) * 60000;
    if (!force && last && now - last.ts < interval) return false;
    await this.store.add({ path, ts: now, content });
    this.last.set(path, { ts: now, content });
    return true;
  }

  list(path: string) {
    return this.store.list(path);
  }

  paths() {
    return this.store.paths();
  }
}

/** In-memory store for tests. */
export class MemorySnapshotStore implements SnapshotStore {
  items: Snapshot[] = [];
  async add(s: Snapshot) {
    this.items.push(s);
  }
  async list(path: string) {
    return this.items.filter((s) => s.path === path).sort((a, b) => b.ts - a.ts);
  }
  async paths() {
    return [...new Set(this.items.map((s) => s.path))].sort();
  }
  async pruneBefore(ts: number) {
    this.items = this.items.filter((s) => s.ts >= ts);
  }
}
