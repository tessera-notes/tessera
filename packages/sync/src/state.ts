// Per-vault sync state kept in app data, never inside the vault (design 8.1).

export interface SyncedFile {
  path: string;
  version: number;
  /** b64u SHA-256 of the synced plaintext; "" for folders and deletions. */
  sha256: string;
  kind: "file" | "folder";
  /** Synced plaintext of Markdown and JSON settings files: the merge base. */
  base?: string;
  deleted?: boolean;
  mtime?: number;
  /** Known on the server but never written here (its category is off). */
  absent?: boolean;
}

export interface PendingChange {
  fileId: string;
  path: string;
  op: "upsert" | "delete";
  queuedAt: number;
}

export interface VaultSyncState {
  vaultId: string;
  serverUrl: string;
  cursor: number;
  files: Record<string, SyncedFile>;
  pending: PendingChange[];
  /** Changes that could not be applied yet, retried every cycle. */
  failed?: number[];
  /** Content hashes of local files by path, with the mtime and size seen. */
  hashes?: Record<string, { mtime: number; size: number; sha: string }>;
  /** Local copies of a reader's edits (`Name (local copy).ext`): kept on
   * this device and never uploaded. */
  localOnly?: string[];
  /** The highest membership version and epoch verified for the vault: keys
   * from the server behind either are refused. */
  chainHead?: { membershipVersion: number; epoch: number };
}

export interface SyncState {
  load(vaultId: string): Promise<VaultSyncState | null>;
  save(state: VaultSyncState): Promise<void>;
}

/** In-memory state for tests; stores deep copies like a real store would. */
export class MemorySyncState implements SyncState {
  private readonly data = new Map<string, string>();
  async load(vaultId: string): Promise<VaultSyncState | null> {
    const raw = this.data.get(vaultId);
    return raw ? (JSON.parse(raw) as VaultSyncState) : null;
  }
  async save(state: VaultSyncState): Promise<void> {
    this.data.set(state.vaultId, JSON.stringify(state));
  }
}
