// Per-vault sync state kept in app data, never inside the vault (design 8.1).

export interface SyncedFile {
  path: string;
  /** 0 after a restore lost the file on the server (see
   * `SyncEngine.recoverAfterRestore`): what this device holds of it is
   * uploaded again, under the same file id. */
  version: number;
  /** b64u SHA-256 of the synced plaintext; "" for folders and deletions. */
  sha256: string;
  kind: "file" | "folder";
  /** Synced plaintext of Markdown and JSON settings files: the merge base. */
  base?: string;
  deleted?: boolean;
  mtime?: number;
  /** Known on the server but not written here (its category or folder is
   * off). */
  absent?: boolean;
  /** On an `absent` file this device still has: what it last synced for it,
   * the starting point once it syncs here again. */
  here?: { path: string; version: number; sha256: string; base?: string };
  /** Left out by this device's sync choices: not compared with the disk, so
   * nothing done to it here meanwhile is uploaded. */
  outOfScope?: boolean;
}

/** A change from the server that failed a signature or key check and was
 * not applied. */
export interface RejectedChange {
  seq: number;
  fileId: string;
  reason: string;
}

/** The most rejected changes kept in the state: the latest ones. */
export const MAX_REJECTED = 200;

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
  /** Changes rejected here, oldest first (at most `MAX_REJECTED`). */
  rejected?: RejectedChange[];
  /** The highest membership version and epoch verified for the vault, and
   * the hash of the record at that version: keys from the server behind
   * either, or with another record there, are refused. */
  chainHead?: { membershipVersion: number; epoch: number; headHash?: string };
  /** The server generation this state synced with: another one means the
   * server was restored from a backup since. Absent until first seen. */
  generation?: string;
  /** The highest seq the server gave one of this device's commits, when
   * past the cursor: a restore to a head below it lost that commit, even
   * before a pull moved the cursor there. */
  committedSeq?: number;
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
