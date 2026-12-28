// The sync engine (design 8): pull remote changes after the cursor, verify
// and apply them, then compare the vault on disk with the synced state and
// upload the differences. The vault on disk stays the source of truth.

import { mergeText, TFile, TFolder, type EventRef, type TAbstractFile, type Vault } from "@tessera-notes/core";
import type { SyncAccount } from "./account";
import { SyncApi, SyncApiError } from "./api";
import { b64u, canonicalJson, encrypt, randomId, sha256, sign } from "./crypto";
import {
  asMember,
  ChainForkError,
  ChainRollbackError,
  checkHead,
  loadEngineKeys,
  ownerDuties,
  RemovedError,
  ServerRestoredError,
  VaultGoneError,
  type RestoreCause,
} from "./engine-sharing";
import {
  KeyChangedError,
  Keyring,
  KeyringRollbackError,
  MemoryKeyringVersionStore,
  safetyCode,
  type KeyNotice,
  type KeyringVersionStore,
  type PublicKeys,
} from "./keyring";
import {
  conflictCopyPath,
  isMergeable,
  localCopyPath,
  numberedPath,
  shouldSync,
  type SyncOptions,
} from "./paths";
import type { ChangeInput, ChangesResponse, RemoteChange } from "./protocol";
import { CHANGE_DOMAIN, type ChangeRecord, type FileMeta } from "./records";
import { MAX_REJECTED, type RejectedChange, type SyncedFile, type SyncState, type VaultSyncState } from "./state";
import { canWrite, createRemoteVault, ForeignKeysError, loadVaultKeys, TrustError, type VaultKeys } from "./vault-keys";
import { requestKeyChange, selfRekey } from "./keychange";
import { openContent, openMeta, verifyRecord } from "./verify";

export type { SyncOptions } from "./paths";
export {
  ChainForkError,
  ChainRollbackError,
  RemovedError,
  ServerRestoredError,
  VaultGoneError,
  type RestoreCause,
} from "./engine-sharing";

/** Shown for a vault whose server went back to a backup (design 5.10). */
export const SERVER_RESTORED_MESSAGE =
  "This server was restored from a backup. Reconnect this vault in Sync settings to sync again. Nothing on this device has been changed.";

/** Shown on a file whose upload the server refused for the vault owner's
 * storage quota; it stays queued and is tried again on each cycle. */
export const QUOTA_EXCEEDED_MESSAGE = "The vault's owner has used up their storage on this server";

export interface SyncStatus {
  /** `removed`: the server no longer has this account in the vault; the
   * engine stopped and every local file stays as it is. `restored`: the
   * server went back to a backup (`restoredBy` says how that showed); the
   * engine stopped without changing or uploading anything, until the vault
   * is reconnected (`reconnectVault`). */
  state: "idle" | "syncing" | "offline" | "error" | "signed-out" | "removed" | "restored";
  restoredBy?: RestoreCause;
  /** The server reported a restore from a backup since this device last
   * synced (also when this device lost nothing, or put back what it had
   * lost), or showed one (`restored`). The log-in page then says that an
   * earlier password may work. */
  serverRestored?: boolean;
  /** This account's role in the vault, from the verified keys; null before
   * they are first loaded. */
  role: VaultKeys["role"] | null;
  pending: number;
  lastSync: number | null;
  errors: { path: string; message: string }[];
}

export interface ConflictCopy {
  path: string;
  copyPath: string;
  time: number;
}

export interface Activity {
  kind: "upload" | "download" | "delete" | "rename" | "conflict" | "warning";
  path: string;
  time: number;
  /** For a warning: what to tell the user. */
  message?: string;
}

/** A sharing problem an owner device found while syncing, for the app to
 * show with names and safety codes. Each distinct one is reported once. */
export type SharingAlert =
  | {
      /** A member's or invitee's keys differ from the pinned ones: nothing
       * was sealed or added for them. */
      kind: "key-changed";
      vaultId: string;
      userId: string;
      /** As the server reports it: unsigned. */
      email?: string;
      /** Of the pinned keys (null when none was pinned). */
      pinnedCode: string | null;
      /** Of the keys the chain or the invite shows now. */
      newCode: string | null;
      /** Those keys, for the user to confirm once they compared the safety
       * code with the person (`Keyring.replacePin`). */
      keys?: PublicKeys;
    }
  | {
      /** A keyring save found disagreements with another of this
       * account's devices (see `Keyring.save`). */
      kind: "keyring-conflict";
      vaultId: string;
      conflicts: string[];
      vaultConflicts: string[];
    };

export interface EngineOptions {
  vault: Vault;
  api: SyncApi;
  account: SyncAccount;
  /** Verified keys; when absent they are loaded (and retried) by the engine,
   * so it can start while the server is unreachable. */
  keys?: VaultKeys;
  /** Needed when `keys` is not given. */
  vaultId?: string;
  state: SyncState;
  deviceName: string;
  options: SyncOptions;
  /** This account's keyring. When given, every sync loads it afresh and the
   * vault's keys with its owner pin (needed for vaults owned by others),
   * keeps that pin current, and does the owner's duties on an owner device.
   * Without it only vaults this account owns load. */
  keyring?: Keyring;
  /** Sync with the keyring as when `keyring` is given, for a caller that
   * could not load one yet (offline at start): the engine loads it on every
   * cycle anyway. Give `keyringSeen` with it. */
  useKeyring?: boolean;
  /** Remembers the newest keyring version seen on this device. Without it
   * the engine keeps one in memory, from the given keyring's version. */
  keyringSeen?: KeyringVersionStore;
  now?: () => number;
  /** Wait this long after the last edit of a file before uploading it. */
  debounceMs?: number;
  /** Check for remote and settings changes this often. */
  pollMs?: number;
}

/** `options` carries the new `SyncOptions` when a local rename moved an
 * excluded folder, for the app to save. `config-written` carries the path of
 * a settings file in the config folder that sync wrote, moved or removed
 * (they are not vault files, so the vault reports nothing), for the app to
 * load again. */
type EngineEvent = "status" | "activity" | "error" | "sharing" | "options" | "config-written";

interface LocalEntry {
  path: string;
  kind: "file" | "folder";
  sha: string;
  mtime: number;
  size: number;
}

interface Op {
  fileId: string;
  path: string;
  kind: "file" | "folder";
  deleted: boolean;
  baseVersion: number;
  local?: LocalEntry;
}

const td = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const te = new TextEncoder();

/** The bytes as text, only when writing that text back gives the exact same
 * bytes (so a byte order mark or odd encoding is never altered). */
function asText(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = td.decode(bytes);
  } catch {
    return null;
  }
  const back = te.encode(text);
  if (back.length !== bytes.length || back.some((b, i) => b !== bytes[i])) return null;
  return text;
}

function isNetwork(e: unknown): boolean {
  return e instanceof SyncApiError && e.code === "network";
}

/** How `e` shows the server went back to a backup, or null when it does
 * not. A chain fork is not that by itself: it takes an owner key to sign,
 * so it keeps its alarm unless a restore of the server explains it (see
 * `cycle`). */
function restoreCause(e: unknown): RestoreCause | null {
  if (e instanceof ServerRestoredError) return e.reason;
  if (e instanceof KeyringRollbackError) return "keyring";
  if (e instanceof ChainRollbackError && !(e instanceof ChainForkError)) return "chain";
  return null;
}

/** A file a restore lost on the server (version 0, see
 * `recoverAfterRestore`): what this device synced of it is no base. Another
 * device may put back an older version under the same id, so a remote
 * change counts as changed on both sides (merged from nothing, or a
 * conflict copy, unless it is the same content), and a remote deletion
 * leaves the file to be uploaded again. */
const untrusted = (e: SyncedFile) => e.version === 0;

/** A restore of the server showed in the middle of a cycle: the cycle ends,
 * and the next one recovers from it (or stops) before anything else. */
class RestoredMidCycleError extends Error {
  constructor() {
    super("The server was restored from a backup during this sync");
    this.name = "RestoredMidCycleError";
  }
}

/** Errors that end the cycle instead of failing one file or change. */
function isFatal(e: unknown): boolean {
  return (
    e instanceof SyncApiError ||
    e instanceof RestoredMidCycleError ||
    e instanceof RemovedError ||
    e instanceof ChainRollbackError ||
    e instanceof ForeignKeysError ||
    restoreCause(e) !== null
  );
}

/** Errors that end the cycle even where a server refusal fails one file:
 * offline, signed out, removed, keys gone back, or a restored server. */
function stopsCycle(e: unknown): boolean {
  return (
    isNetwork(e) ||
    e instanceof RestoredMidCycleError ||
    (e instanceof SyncApiError && e.status === 401) ||
    e instanceof RemovedError ||
    e instanceof ChainRollbackError ||
    e instanceof ForeignKeysError ||
    restoreCause(e) !== null
  );
}

/** A change is encrypted under a verified epoch whose key this account does
 * not hold yet: a pending member receives every key at activation. Not a
 * forgery, so the change is retried instead of rejected. */
class KeyNotHeldError extends Error {
  constructor(epoch: number) {
    super(`The key for epoch ${epoch} has not reached this device yet`);
    this.name = "KeyNotHeldError";
  }
}

const WAITING_FOR_KEYS = "Waiting for the key to this vault's newest changes";

/** The chain still names this account's previous keys (`awaitingRekey`): it
 * reads with them and writes nothing until the owner records the new ones. */
const AWAITING_NEW_KEYS = "Waiting for the owner to accept your new keys";

/** Edits held on this device while an owner, editor or activated member
 * may not write yet (a new epoch is due, or the keys are not owner-issued). */
const heldForKey = (n: number) => `Waiting for the owner's new key; ${n} ${n === 1 ? "change" : "changes"} not uploaded yet`;

const STILL_STALE = "Another device kept changing this file while it uploaded, so it is not uploaded yet. The next sync tries again.";

/** The last push round's commit found the file's uploaded blob deleted on
 * the server (`missing_blob`): the next cycle uploads it again. */
const UPLOAD_LOST = "This file's upload was lost on the server; it will be sent again";

/** A waiting member asks its owner again at least this often (the server
 * keeps the latest request; one may have been lost or deleted). */
const REQUEST_AGAIN_MS = 10 * 60_000;

/** What a key-change request is made from: the verified head and epochs,
 * and this account's keys. */
const requestBasis = (k: VaultKeys, account: SyncAccount) =>
  `${k.membershipVersion}:${k.headHash}:${Math.max(0, ...k.epochSigners.keys())}:${b64u(account.keys.signPublic)}`;

/** Push rounds in one cycle: commits refused as stale pull and try again. */
const PUSH_ROUNDS = 6;

/** Without a keyring, own-vault keys are reloaded at least this often. */
const KEYS_EVERY = 10;

export class SyncEngine {
  status: SyncStatus = { state: "idle", role: null, pending: 0, lastSync: null, errors: [] };
  readonly rejected: RejectedChange[] = [];
  readonly conflicts: ConflictCopy[] = [];
  readonly activity: Activity[] = [];
  /** Sharing problems found by this engine, each once (see `SharingAlert`);
   * every new one is also emitted as a "sharing" event. */
  readonly alerts: SharingAlert[] = [];
  private alertKeys = new Set<string>();

  private readonly vault: Vault;
  private readonly api: SyncApi;
  private readonly account: SyncAccount;
  private vaultKeys: VaultKeys | null;
  readonly vaultId: string;
  private maxFileBytes: number | null = null;
  private readonly store: SyncState;
  private readonly deviceName: string;
  private options: SyncOptions;
  /** Choices set but not applied yet (they apply between cycles). */
  private readonly queuedOptions = new Set<{ options: SyncOptions }>();
  private readonly useKeyring: boolean;
  private readonly keyringSeen: KeyringVersionStore | undefined;
  /** Loaded afresh at the start of every cycle. */
  private ring: Keyring | undefined;
  /** The keys were loaded during the current cycle. */
  private keysFresh = false;
  private cyclesSinceKeys = 0;
  /** Keys given to the constructor, not yet checked against the state. */
  private keysUnchecked: boolean;
  private warnings: string[] = [];
  /** Members' key changes this device's keyring pins followed, oldest
   * first: each change once. */
  readonly keyNotices: KeyNotice[] = [];
  private shownWarnings = new Set<string>();
  private removed = false;
  /** The server went back to a backup: stopped until reconnected. */
  private restored = false;
  /** The last cycle ended on a restore that showed during it: one more
   * cycle recovers from it; another such end in a row stops as restored. */
  private restoredMidCycle = false;
  /** Paths whose commit this cycle was refused for a blob the server no
   * longer has: uploaded again once, under a new blob id. (A new file gets
   * a new file id each round, so the path names it.) */
  private reuploaded = new Set<string>();
  private readonly now: () => number;
  private readonly debounceMs: number;
  private readonly pollMs: number;
  private readonly configDir: string;

  private st!: VaultSyncState;
  private chain: Promise<void> = Promise.resolve();
  private listeners = new Map<EngineEvent, Set<(...a: unknown[]) => void>>();
  private refs: EventRef[] = [];
  private lastEdit = new Map<string, number>();
  private hashCache = new Map<string, { mtime: number; size: number; sha: string }>();
  private hashesDirty = false;
  private oversized = new Map<string, string>();
  /** Some change this cycle waits for a key this account is still to be
   * granted. */
  private waitingForKeys = false;
  /** Local changes the last push held back until the keys allow writing. */
  private heldForKey = 0;
  /** Paths whose last commit the server refused, reported in `fileErrors`. */
  private refused = new Set<string>();
  private fileErrors = new Map<string, string>();
  private applying = false;
  private started = false;
  private stopped = false;
  private socketOpen = false;
  private running = false;
  /** The highest seq a push notice named, once the server's head covers it
   * (see `pull`). */
  private noticeSeq = 0;
  /** Push notices received so far. */
  private notices = 0;
  /** A push notice said an invite was accepted or a member asked for a key
   * change: an owner device activates or records it in the next cycle. */
  private ownerEvent = false;
  /** The verified chain named this account with keys it does not hold: the
   * engine stopped for good, showing the alarm. */
  private foreignKeys = false;
  /** Why this cycle's step towards the account's new keys failed (the own
   * rekey or the key-change request), shown until one succeeds. */
  private keyChangeError: string | null = null;
  /** The last key-change request this engine posted: the keys it was made
   * from and when. Not posted again until they change or it is due. */
  private requested: { keys: string; at: number } | null = null;
  /** Names for conflict copies, looked up at most once per cycle. */
  private copyNames: { devices?: Map<string, string>; members?: Map<string, string> } = {};
  private unsubscribe: (() => void) | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: EngineOptions) {
    this.vault = opts.vault;
    this.api = opts.api;
    this.account = opts.account;
    this.vaultKeys = opts.keys ?? null;
    const vaultId = opts.keys?.vaultId ?? opts.vaultId;
    if (!vaultId) throw new Error("SyncEngine needs keys or a vault id");
    this.vaultId = vaultId;
    this.store = opts.state;
    this.deviceName = opts.deviceName;
    this.options = opts.options;
    this.useKeyring = !!opts.keyring || !!opts.useKeyring;
    // Without a store of its own, the engine remembers the newest version
    // itself, starting from the given keyring's, so that a replayed older
    // keyring (one without a revocation mark, say) is refused.
    this.keyringSeen =
      opts.keyringSeen ?? (this.useKeyring ? new MemoryKeyringVersionStore(opts.keyring?.loadedVersion ?? 0) : undefined);
    this.keysUnchecked = !!opts.keys;
    if (opts.keys) this.status.role = opts.keys.role;
    this.now = opts.now ?? Date.now;
    this.debounceMs = opts.debounceMs ?? 2000;
    this.pollMs = opts.pollMs ?? 60_000;
    this.configDir = opts.vault.configDir;
  }

  on(event: EngineEvent, cb: (...args: unknown[]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(cb);
    return () => set.delete(cb);
  }

  private emit(event: EngineEvent, ...args: unknown[]) {
    for (const cb of this.listeners.get(event) ?? []) {
      try {
        cb(...args);
      } catch (e) {
        console.error("sync listener failed", e);
      }
    }
  }

  private setStatus(patch: Partial<SyncStatus>) {
    this.status = { ...this.status, ...patch };
    this.emit("status", this.status);
  }

  private log(kind: Activity["kind"], path: string) {
    const a = { kind, path, time: this.now() };
    this.activity.unshift(a);
    if (this.activity.length > 200) this.activity.length = 200;
    this.emit("activity", a);
  }

  // ----- lifecycle -----

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.st = (await this.store.load(this.vaultId)) ?? {
      vaultId: this.vaultId,
      serverUrl: this.api.baseUrl,
      cursor: 0,
      files: {},
      pending: [],
    };
    this.rejected.push(...(this.st.rejected ?? []));
    this.markOutOfScope();
    // Hashes from the last session, so a restart does not re-read every file.
    for (const [path, h] of Object.entries(this.st.hashes ?? {})) this.hashCache.set(path, h);
    const v = this.vault;
    this.refs.push(
      v.on("create", (f) => this.onLocalEvent(f.path)),
      v.on("modify", (f, info) => {
        if (!info.fromSync) this.onLocalEvent(f.path);
      }),
      v.on("delete", (f) => {
        this.forgetLocalOnly(f.path);
        this.onLocalEvent(f.path);
      }),
      v.on("rename", (f, old) => this.onLocalRename(f, old)),
    );
    this.unsubscribe = this.api.subscribe(
      [this.vaultId],
      (_vault, seq, event) => {
        this.notices++;
        if (event === "invite-accepted" || event === "key-change") {
          // Only an owner device acts on these: every member hears them too,
          // its own key-change request included, and a cycle there would
          // only post the request again.
          const k = this.vaultKeys;
          if (!k || k.role !== "owner" || k.ownerId !== this.account.userId) return;
          // The head did not move: a cycle is wanted all the same.
          this.ownerEvent = true;
          if (!this.running) void this.enqueue(false);
          return;
        }
        if (event !== undefined) return;
        this.noticeSeq = Math.max(this.noticeSeq, seq);
        if (seq > this.st.cursor && !this.running) void this.enqueue(false);
      },
      (state) => {
        const wasOpen = this.socketOpen;
        this.socketOpen = state === "open";
        // Reconnected: catch up. Dropped: find out whether the server is
        // reachable, so the status shows offline without waiting for a poll.
        if (state === "open" || (state === "closed" && wasOpen)) void this.enqueue(false);
        if (state === "revoked") {
          this.account.state = "signed-out";
          this.setStatus({ state: "signed-out" });
        }
      },
      { checkSession: () => this.account.checkSession() },
    );
    this.pollTimer = setInterval(() => void this.enqueue(false), this.pollMs);
    await this.syncNow();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.halt();
    await this.chain.catch(() => {});
    if (this.st) await this.store.save(this.st);
  }

  /** Stop listening and polling; a cycle running now still finishes. */
  private halt() {
    this.stopped = true;
    for (const r of this.refs) this.vault.offref(r);
    this.refs = [];
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
  }

  /** Run a full sync now, uploading every change without waiting for the
   * edit debounce (also used when the app closes). */
  syncNow(): Promise<void> {
    return this.enqueue(true);
  }

  /** Change this device's sync choices (design 8.6), between cycles. Files
   * of a category or folder switched on are downloaded; files newly left
   * out stay on disk and are no longer uploaded, whatever is done to them. */
  setOptions(options: SyncOptions): Promise<void> {
    const queued = { options };
    this.queuedOptions.add(queued);
    this.chain = this.chain.then(() => {
      this.queuedOptions.delete(queued);
      const before = this.options;
      this.options = queued.options;
      this.markOutOfScope(before);
    });
    return this.enqueue(false);
  }

  /** Flag the files the choices leave out. `before`: the choices replaced,
   * so a file moved here into a folder excluded just now is flagged too. */
  private markOutOfScope(before?: SyncOptions) {
    if (!this.st) return;
    for (const [id, e] of Object.entries(this.st.files)) {
      if (e.deleted || e.absent) continue;
      const lp = this.localPathOf(id);
      if (!this.syncable(e.path, e.kind) || (before && !this.syncable(lp, e.kind) && shouldSync(lp, e.kind, before, this.configDir))) {
        e.outOfScope = true;
      }
    }
  }

  /** Whether a tracked file syncs here: both where the server has it and
   * where it is on this device. */
  private inScope(id: string, e: SyncedFile): boolean {
    return this.syncable(e.path, e.kind) && this.syncable(this.localPathOf(id), e.kind);
  }

  /** Excluded folders follow a rename made here, so that nothing in them
   * starts uploading under the new name. */
  private followExcludedFolders(from: string, to: string) {
    const follow = (options: SyncOptions): SyncOptions => {
      let moved = false;
      const excludedFolders = options.excludedFolders.map((f) => {
        const folder = f.replace(/\/+$/, "");
        if (folder !== from && !folder.startsWith(from + "/")) return f;
        moved = true;
        return to + folder.slice(from.length);
      });
      return moved ? { ...options, excludedFolders } : options;
    };
    for (const q of this.queuedOptions) q.options = follow(q.options);
    const next = follow(this.options);
    if (next === this.options) return;
    this.markOutOfScope();
    this.options = next;
    // The newest choices, for the app to save.
    this.emit("options", [...this.queuedOptions].at(-1)?.options ?? next);
  }

  private enqueue(flush: boolean): Promise<void> {
    if (this.stopped && !flush) return this.chain;
    this.chain = this.chain.then(() => this.cycle(flush)).catch((e) => console.error("sync cycle failed", e));
    return this.chain;
  }

  private onLocalEvent(path: string) {
    if (this.applying) return;
    this.lastEdit.set(path, this.now());
    this.schedule();
  }

  private onLocalRename(file: TAbstractFile, oldPath: string) {
    // Whatever else is going on: sync itself never renames a folder.
    if (file instanceof TFolder) this.followExcludedFolders(oldPath, file.path);
    if (this.applying || !this.st) return;
    // A local copy keeps its exclusion under its new name.
    if (this.st.localOnly) {
      this.st.localOnly = this.st.localOnly.map((p) =>
        p === oldPath ? file.path : p.startsWith(oldPath + "/") ? file.path + p.slice(oldPath.length) : p,
      );
    }
    for (const [id, e] of Object.entries(this.st.files)) {
      if (e.deleted && !e.here) continue;
      const lp = this.localPathOf(id);
      if (lp === oldPath) this.setPendingPath(id, file.path);
      else if (lp.startsWith(oldPath + "/")) this.setPendingPath(id, file.path + lp.slice(oldPath.length));
    }
    this.lastEdit.set(file.path, this.now());
    void this.store.save(this.st);
    this.schedule();
  }

  private schedule(delay = this.debounceMs) {
    if (this.stopped) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.enqueue(false);
    }, delay + 10);
  }

  // ----- state helpers -----

  private pendingPathOf(fileId: string): string | undefined {
    return this.st.pending.find((p) => p.fileId === fileId)?.path;
  }

  private localPathOf(fileId: string): string {
    const e = this.st.files[fileId]!;
    return this.pendingPathOf(fileId) ?? e.here?.path ?? e.path;
  }

  private setPendingPath(fileId: string, path: string) {
    this.st.pending = this.st.pending.filter((p) => p.fileId !== fileId);
    const entry = this.st.files[fileId];
    if (entry && (entry.here?.path ?? entry.path) === path) return;
    this.st.pending.push({ fileId, path, op: "upsert", queuedAt: this.now() });
  }

  private clearPending(fileId: string) {
    this.st.pending = this.st.pending.filter((p) => p.fileId !== fileId);
  }

  private isConfigPath(path: string) {
    return path.startsWith(this.configDir + "/");
  }

  private syncable(path: string, kind: "file" | "folder") {
    return shouldSync(path, kind, this.options, this.configDir);
  }

  private isLocalOnly(path: string): boolean {
    return (this.st.localOnly ?? []).includes(path);
  }

  /** A local copy deleted here no longer needs excluding. */
  private forgetLocalOnly(path: string) {
    if (this.applying || !this.st?.localOnly) return;
    this.st.localOnly = this.st.localOnly.filter((p) => p !== path && !p.startsWith(path + "/"));
  }

  private get k(): VaultKeys {
    return this.vaultKeys!;
  }

  /** The vault's keys as last verified (null before they first load): for
   * the members list, sharing calls and history, so nothing loads them
   * again unpinned. Never encrypt with them unless `canWrite`. */
  get keys(): VaultKeys | null {
    return this.vaultKeys;
  }

  /** The keyring as the last cycle loaded it (with a keyring only), for
   * reading: never saved through. */
  get keyring(): Keyring | undefined {
    return this.ring;
  }

  /** The id of the synced file at this vault path (following a move not
   * uploaded yet), or null for a file never synced here: what version
   * history is asked about. */
  fileIdOf(path: string): string | null {
    if (!this.st) return null;
    const id = this.trackedAt(path);
    return id !== undefined && !this.st.files[id]!.absent ? id : null;
  }

  // ----- the cycle -----

  private async cycle(flush: boolean): Promise<void> {
    if (this.removed || this.foreignKeys || this.restored) return;
    if (this.account.state === "signed-out") {
      this.setStatus({ state: "signed-out" });
      return;
    }
    this.running = true;
    let ok = false;
    let again = false;
    this.copyNames = {};
    this.ownerEvent = false;
    this.reuploaded.clear();
    this.setStatus({ state: "syncing" });
    try {
      // Before anything else: nothing is written to a server that went back,
      // unless what it lost is put back first (and the keys did not go back).
      const { restore, listed, res } = await this.checkNotRestored();
      try {
        await this.refreshKeys();
      } catch (e) {
        // A restore listed since this state's generation explains a chain
        // that forks from the one seen: an owner device did a membership
        // change again on the restored server (spec 5.3). The manual
        // Reconnect decides, with its warning. Without a listed restore a
        // fork keeps its alarm.
        if (listed && e instanceof ChainForkError) throw new ServerRestoredError("chain");
        throw e;
      }
      // Only once the keys passed: a fork a restore explains still shows as
      // one after a restart.
      if (!restore && res) await this.adoptGeneration(res);
      if (restore) await this.recoverAfterRestore(restore);
      await this.followKeyChange();
      await this.ownerDuties();
      if (this.maxFileBytes === null) {
        const h = await this.api.health();
        this.maxFileBytes = h.maxFileMB ? h.maxFileMB * 1024 * 1024 : Number.POSITIVE_INFINITY;
      }
      this.waitingForKeys = false;
      this.heldForKey = 0;
      await this.retryFailed();
      await this.downloadReenabled();
      await this.pull();
      if (this.k.role === "reader") await this.putBackReaderEdits(flush);
      let stuck: string[] = [];
      let lost = new Set<string>();
      for (let round = 0; round < PUSH_ROUNDS; round++) {
        const { stale, lostBlobs, deferred, committed } = await this.push(flush);
        if (deferred) this.schedule();
        // Pull again to move the cursor past our own commits (and anything
        // that raced them), so their push notices need no extra cycle.
        if (stale.length || committed) await this.pull();
        stuck = stale;
        lost = lostBlobs;
        if (!stale.length) break;
      }
      // Still stale (or its blob lost) after the last round: reported
      // (until it uploads or needs no upload) rather than shown as synced.
      for (const path of stuck) {
        this.fileErrors.set(path, lost.has(path) ? UPLOAD_LOST : STILL_STALE);
        this.refused.add(path);
      }
      this.status.errors = [
        ...[...this.fileErrors].map(([path, message]) => ({ path, message })),
        ...this.warnings.map((message) => ({ path: "", message })),
        ...(this.waitingForKeys ? [{ path: "", message: WAITING_FOR_KEYS }] : []),
        ...(this.keyChangeError !== null ? [{ path: "", message: this.keyChangeError }] : []),
        // Held edits wait for the owner's acceptance then, not for an epoch.
        // An owner waits for nobody unless its own rekey failed.
        ...(this.k.awaitingRekey && (this.k.ownerId !== this.account.userId || this.keyChangeError !== null)
          ? [{ path: "", message: AWAITING_NEW_KEYS }]
          : this.heldForKey > 0
            ? [{ path: "", message: heldForKey(this.heldForKey) }]
            : []),
      ];
      this.setStatus({ state: this.status.errors.length ? "error" : "idle", lastSync: this.now() });
      ok = true;
      this.restoredMidCycle = false;
    } catch (e) {
      const midCycle = e instanceof RestoredMidCycleError;
      const restoredBy = midCycle && this.restoredMidCycle ? "changes" : restoreCause(e);
      if (midCycle && !this.restoredMidCycle) {
        this.restoredMidCycle = again = true;
      } else if (restoredBy) {
        // The server went back to a backup: stop, touching no file and
        // uploading nothing, until the user reconnects the vault. No alarm:
        // a hostile server could only stop syncing this way, which it can
        // always do.
        this.restored = true;
        this.halt();
        this.noteServerRestored();
        this.setStatus({ state: "restored", restoredBy, errors: [{ path: "", message: SERVER_RESTORED_MESSAGE }] });
      } else if (e instanceof RemovedError) {
        // Removed from the vault (or the invite was withdrawn): stop for
        // good, touching no file and leaving the sync state as it is.
        this.removed = true;
        this.halt();
        this.setStatus({ state: "removed", pending: 0, errors: [] });
      } else if (e instanceof ForeignKeysError) {
        // Someone else changed this account's keys in the vault: stop for
        // good with the alarm, touching no file. Syncing again would only
        // raise it again; signing in afresh starts a new engine.
        this.foreignKeys = true;
        this.halt();
        this.emit("error", e);
        this.setStatus({ state: "error", errors: [{ path: "", message: e.message }] });
      } else if (isNetwork(e)) {
        this.setStatus({ state: "offline" });
      } else if (e instanceof SyncApiError && e.status === 401) {
        this.account.noteError(e);
        this.setStatus({ state: "signed-out" });
      } else {
        this.emit("error", e);
        const message = e instanceof Error ? e.message : String(e);
        this.setStatus({ state: "error", errors: [...this.status.errors.filter((x) => x.path !== ""), { path: "", message }] });
      }
    } finally {
      this.running = false;
      if (this.hashesDirty) {
        this.st.hashes = Object.fromEntries(this.hashCache);
        this.hashesDirty = false;
      }
      await this.store.save(this.st);
      // Only after a successful cycle: a failing one (offline) retries on
      // the poll timer, never in a tight loop.
      if ((again || (ok && (this.noticeSeq > this.st.cursor || this.ownerEvent))) && !this.stopped) void this.enqueue(false);
    }
  }

  // ----- keys and roles -----

  /** Load the vault's keys (with the keyring's pin), refusing any behind the
   * highest chain version and epoch verified before, and use them. With a
   * keyring, its pins follow the members' verified key changes, whose
   * notices go into `keyNotices`. */
  private async reloadKeys(): Promise<void> {
    const { keys, head } = await loadEngineKeys(this.api, this.account, this.vaultId, this.ring, this.st.chainHead, this.keyNotices);
    this.st.chainHead = head;
    this.vaultKeys = keys;
    this.keysFresh = true;
    this.cyclesSinceKeys = 0;
    this.setStatus({ role: keys.role });
  }

  /** Whether the keys can be loaded again: with a keyring always, without
   * one only for a vault this account owns (no other owner is pinned). */
  private canReload(): boolean {
    return this.useKeyring || this.k.ownerId === this.account.userId;
  }

  /** With a keyring: load it and the keys afresh on every cycle, so a role
   * change, a removal or a new epoch is seen at once. Without one: keys
   * given to the engine are checked against the state first, then reloaded
   * every few cycles, when a change needs them, and before uploading. */
  private async refreshKeys(): Promise<void> {
    this.keysFresh = false;
    if (this.useKeyring) {
      this.ring = await Keyring.load(this.api, this.account, this.keyringSeen);
      this.ring.onConflicts = (r) => this.alert({ kind: "keyring-conflict", vaultId: this.vaultId, ...r });
      await this.reloadKeys();
      return;
    }
    if (this.vaultKeys && this.keysUnchecked) {
      this.keysUnchecked = false;
      try {
        this.st.chainHead = checkHead(this.vaultKeys, this.st.chainHead);
      } catch (e) {
        // Behind what this device verified before: load them again instead.
        this.vaultKeys = null;
        throw e;
      }
    }
    if (!this.vaultKeys || (++this.cyclesSinceKeys >= KEYS_EVERY && this.canReload())) await this.reloadKeys();
  }

  /** On every key load, move this account's chain entry towards its keys
   * (spec: any device of the account finishes the change on its next
   * cycle) while the chain names this account's previous keys
   * (`awaitingRekey`), or has no commitment for it while the account has a
   * verified next key (the bootstrap of a vault from before next keys). In
   * a vault this account owns, record its own `rekey` or `commit-next`
   * (`selfRekey`, with the keyring, which also revokes the invites and
   * rotates after a rekey) and load the keys again; in one owned by someone
   * else, ask its owner (`requestKeyChange`; the server keeps the latest
   * request) once per change of the keys, and again when due. A failure is
   * shown and retried on the next cycle, never in a loop. */
  private async followKeyChange(): Promise<void> {
    this.keyChangeError = null;
    const keys = this.vaultKeys;
    const uncommitted = !!keys && keys.members.get(this.account.userId)?.nextSignHash === undefined && !!this.account.nextSignHash;
    if (!keys || !(keys.awaitingRekey || uncommitted) || !this.ring || keys.role === "pending") {
      this.requested = null;
      return;
    }
    try {
      if (keys.role === "owner" && keys.ownerId === this.account.userId) {
        await selfRekey(this.api, this.account, this.ring, keys, this.keyNotices);
        await this.reloadKeys();
      } else {
        // Once per change of the keys, and again when due: a quiet vault
        // does not post on every poll.
        const basis = requestBasis(keys, this.account);
        const r = this.requested;
        if (r && r.keys === basis && this.now() - r.at < REQUEST_AGAIN_MS) return;
        await requestKeyChange(this.api, this.account, keys);
        this.requested = { keys: basis, at: this.now() };
      }
    } catch (e) {
      // Offline, signed out, removed, keys gone back or changed by someone
      // else: the cycle ends as for any other step. Anything else is shown.
      if (stopsCycle(e)) throw e;
      this.keyChangeError = e instanceof Error ? e.message : String(e);
    }
  }

  /** On an owner device with a keyring: record members' key changes, make a
   * missing epoch, add accepted invitees, and show what went wrong as
   * warnings (once in the activity list). A failure here never stops the
   * vault from syncing, except keys someone else changed. */
  private async ownerDuties(): Promise<void> {
    this.warnings = [];
    if (!this.ring || !this.vaultKeys) return;
    let warnings: string[];
    let changed = false;
    try {
      let keyChanges;
      ({ warnings, changed, keyChanges } = await ownerDuties(this.api, this.account, this.ring, this.vaultKeys, this.keyNotices));
      for (const k of keyChanges) this.keyChanged(k.userId, k, k.email);
    } catch (e) {
      if (isNetwork(e) || (e instanceof SyncApiError && e.status === 401) || e instanceof ForeignKeysError || restoreCause(e)) throw e;
      // A rotation refused for a member's changed keys.
      if (e instanceof KeyChangedError) this.keyChanged(e.userId, e.keys ?? this.vaultKeys.members.get(e.userId) ?? null);
      warnings = [e instanceof Error ? e.message : String(e)];
    }
    if (changed) await this.reloadKeys();
    this.warnings = warnings;
    for (const w of warnings) {
      if (this.shownWarnings.has(w)) continue;
      const a: Activity = { kind: "warning", path: "", time: this.now(), message: w };
      this.activity.unshift(a);
      if (this.activity.length > 200) this.activity.length = 200;
      this.emit("activity", a);
    }
    this.shownWarnings = new Set(warnings);
  }

  private keyChanged(userId: string, now: PublicKeys | null, email?: string) {
    const pinned = this.ring?.pins.get(userId);
    this.alert({
      kind: "key-changed",
      vaultId: this.vaultId,
      userId,
      ...(email !== undefined && { email }),
      pinnedCode: pinned ? safetyCode(pinned.boxPublic, pinned.signPublic) : null,
      newCode: now ? safetyCode(now.boxPublic, now.signPublic) : null,
      ...(now && { keys: { boxPublic: now.boxPublic, signPublic: now.signPublic } }),
    });
  }

  /** Record and emit a sharing alert, once per distinct one. */
  private alert(a: SharingAlert) {
    const key = JSON.stringify(a);
    if (this.alertKeys.has(key)) return;
    this.alertKeys.add(key);
    this.alerts.push(a);
    this.emit("sharing", a);
  }

  /** A file left out by the choices that syncs again: compared with the disk
   * as before, unless it is gone from here, which is no deletion: it is
   * downloaded again. */
  private async takeBackIntoScope(): Promise<void> {
    for (const [id, e] of Object.entries(this.st.files)) {
      if (!e.outOfScope) continue;
      if (!e.deleted) {
        if (!this.inScope(id, e)) continue;
        if (!(await this.readLocal(this.localPathOf(id)))) {
          e.absent = true;
          this.clearPending(id);
        }
      }
      delete e.outOfScope;
    }
  }

  /** Files not written here because their category or folder was off: once
   * synced again, fetch the newest version that verifies. One this device
   * still has takes it as any change since what was last synced here. */
  private async downloadReenabled(): Promise<void> {
    await this.takeBackIntoScope();
    for (const [id, e] of Object.entries(this.st.files)) {
      if (!e.absent || !this.inScope(id, e)) continue;
      if (e.deleted && !e.here) {
        delete e.absent;
        continue;
      }
      const stale = new Set<string>();
      let done = false;
      try {
        // Never older than the version already seen: the cursor is past it.
        const versions = (await this.api.versions(this.vaultId, id))
          .filter((c) => c.fileId === id && c.version >= e.version)
          .sort((a, b) => b.version - a.version);
        for (const ch of versions) {
          if (e.here) this.st.files[id] = { ...e.here, kind: e.kind };
          else delete this.st.files[id];
          try {
            done = await this.applyRemote(ch, stale);
          } finally {
            if (!done) this.st.files[id] = e;
          }
          if (done) break;
        }
        if (done) this.fileErrors.delete(e.path);
        else this.fileErrors.set(e.path, "No version of this file from the server could be verified, so it was not downloaded");
      } catch (err) {
        // One file's history failing never stops the rest: it stays absent.
        if (stopsCycle(err)) throw err;
        this.applying = false;
        this.fileErrors.set(e.path, `Could not download this file: ${err instanceof Error ? err.message : String(err)}`);
      }
      await this.removeEmptyFolders(stale);
    }
  }

  // ----- pulling -----

  /** The highest seq this device knows the server had: its change cursor,
   * or one of its own commits past it (made before a pull moved the cursor
   * there). */
  private knownSeq(): number {
    return Math.max(this.st.cursor, this.st.committedSeq ?? 0);
  }

  /** What a changes answer says about restores of the server since this
   * state last synced (`ServerRestoredError` when this device cannot tell
   * what was lost; see `restorePoint`), and the restore to recover from, if
   * any. A vault the server does not know (404) is the vault of a removed
   * member, unless the keyring went back too: a vault created after the
   * backup the server was restored from, which the keyring pinned. So with a
   * keyring, that read-only check comes first (`KeyringRollbackError`).
   * `listed`: the answer lists a restore since this state's generation.
   * `res`: the answer, whose generation the cycle takes once the keys are
   * loaded, when there is nothing to recover. */
  private async checkNotRestored(): Promise<{
    restore: { from: number; generation: string } | null;
    listed: boolean;
    res: ChangesResponse | null;
  }> {
    if (this.knownSeq() === 0) return { restore: null, listed: false, res: null };
    let res;
    try {
      res = await asMember(() => this.api.changes(this.vaultId, this.st.cursor, 1, this.st.generation));
    } catch (e) {
      if (e instanceof RemovedError && this.useKeyring) await Keyring.load(this.api, this.account, this.keyringSeen);
      throw e;
    }
    const listed =
      res.generation !== undefined &&
      this.st.generation !== undefined &&
      res.generation !== this.st.generation &&
      (res.restores?.length ?? 0) > 0;
    const from = this.restorePoint(res);
    return { restore: from === null ? null : { from, generation: res.generation! }, listed, res };
  }

  /** Take the server's generation as the one this state syncs with. */
  private async adoptGeneration(res: ChangesResponse): Promise<void> {
    if (res.generation === undefined || res.generation === this.st.generation) return;
    this.st.generation = res.generation;
    await this.store.save(this.st);
  }

  /** The seq to recover from when the server lost changes this device has
   * seen, null when it lost none. Among the restores since the generation
   * this state synced with (`res.restores`), those that went back to a head
   * below what this device saw (`knownSeq`) lost something, and the
   * smallest such head is where this device's view and the server's last
   * agree. Other devices may since have pushed the head past the cursor
   * with new changes under the same seqs, so the head alone cannot show
   * it. A device that is new, never synced past a backup, or syncs a vault
   * made after the restore (no head at it) is never taken for one that
   * did: it takes the new generation silently, as does a state that never
   * saw one. Throws `ServerRestoredError`, for the manual Reconnect, when
   * the server's head is below the cursor and no restore since this
   * state's generation explains it, or when the server lists no restores
   * (one from before milestone 3b) but its latest restore went back past
   * this device. */
  private restorePoint(res: ChangesResponse): number | null {
    const seen = this.knownSeq();
    const behind = res.headSeq < seen;
    if (res.generation === undefined || res.generation === this.st.generation || this.st.generation === undefined) {
      if (behind) throw new ServerRestoredError("changes");
      return null;
    }
    this.noteServerRestored();
    if (!res.restores) {
      if (behind || (res.restoredHead !== undefined && seen > res.restoredHead)) throw new ServerRestoredError("changes");
      return null;
    }
    const heads = res.restores.flatMap((r) => (r.restoredHead !== undefined && r.restoredHead < seen ? [r.restoredHead] : []));
    if (heads.length === 0) {
      if (behind) throw new ServerRestoredError("changes");
      return null;
    }
    return Math.min(...heads);
  }

  /** The server reported a restore: shown in the status and on the account
   * (for the log-in page). */
  private noteServerRestored() {
    this.account.serverRestored = true;
    if (!this.status.serverRestored) this.setStatus({ serverRestored: true });
  }

  /** Put back what a restore of the server lost (spec "notes never get
   * lost", 5.2), from `from`, the head where this device's view and the
   * restored server's last agree. Only while the vault's members and keys
   * did not go back: the keys are loaded afresh from the restored server
   * and must reach this device's chain-head floor (`checkHead` refuses
   * them otherwise, `ChainRollbackError`: the manual Reconnect). Any doubt
   * (no floor kept, keys that cannot be loaded again here, a change that
   * does not verify or whose key is not here) also stops with the manual
   * Reconnect, as before, having changed nothing.
   *
   * The file index is set back to what the restored server holds at
   * `from`, file by file, matching by file id and content hash (a version
   * number the restored server reissued for other content is never taken
   * for this device's), and the cursor goes back to `from`. The rest of
   * the cycle then does the work with its usual steps, which never
   * overwrite a local file: the pull applies what other devices committed
   * since the restore, merging with what this device holds (three-way text
   * merge, or a conflict copy), and the push uploads what this device
   * holds on disk now and the server lacks:
   * - a file the server lacks (made after the backup) is kept with version
   *   0, so it goes up again under its file id, or its deletion does when
   *   it is no longer here; one deleted here, or not on this device, is
   *   dropped from the index;
   * - a file whose version at `from` is not the one this device synced
   *   (older, or other content) is set to that version, with its content
   *   as the merge base, so this device's content is committed on top of
   *   it, and a deletion made here after the backup is committed again;
   * - a file the server holds a newer version of than this device saw is
   *   left as it is.
   * Nothing here writes to the disk or the server. The new index, cursor
   * and generation are saved together. */
  private async recoverAfterRestore(restore: { from: number; generation: string }): Promise<void> {
    const { from, generation } = restore;
    if (!this.st.chainHead) throw new ServerRestoredError("changes");
    if (!this.keysFresh) {
      if (!this.canReload()) throw new ServerRestoredError("changes");
      await this.reloadKeys();
    }
    // The newest change of each file up to `from`.
    const atFrom = new Map<string, RemoteChange>();
    for (let since = 0; since < from; ) {
      const res = await asMember(() => this.api.changes(this.vaultId, since, 500));
      if (res.generation !== generation) throw new RestoredMidCycleError();
      for (const ch of res.changes) if (ch.seq <= from) atFrom.set(ch.fileId, ch);
      const last = res.changes.at(-1)?.seq;
      if (last === undefined || last >= from || last >= res.headSeq) break;
      since = last;
    }
    const keys = this.k;
    const files: Record<string, SyncedFile> = {};
    const moved: [string, string][] = [];
    for (const [id, e] of Object.entries(this.st.files)) {
      const ch = atFrom.get(id);
      if (!ch) {
        // Made after the backup: what this device holds goes up again. What
        // it last synced is no merge base any more: another device may put
        // back an older version under the same id (see `untrusted`).
        if (e.deleted || e.absent) continue;
        const entry: SyncedFile = { ...e, version: 0 };
        delete entry.base;
        files[id] = entry;
        continue;
      }
      // Newer than what this device has: only a change it never applied (not
      // reached yet, failed, or rejected) can be that. One it applied would
      // mean the server's history is not the one this device saw.
      if (ch.version > e.version) {
        const unapplied =
          ch.seq > this.st.cursor || (this.st.failed ?? []).includes(ch.seq) || this.rejected.some((r) => r.seq === ch.seq);
        if (!unapplied) throw new ServerRestoredError("changes");
        files[id] = e;
        continue;
      }
      const key = keys.epochs.get(ch.epoch);
      if (!key) throw new ServerRestoredError("changes");
      let meta: FileMeta;
      try {
        meta = openMeta(this.vaultId, key, ch);
      } catch {
        throw new ServerRestoredError("changes");
      }
      const deleted = !!e.deleted;
      const same =
        ch.version === e.version &&
        ch.deleted === deleted &&
        meta.kind === e.kind &&
        meta.path === e.path &&
        (ch.deleted || meta.kind === "folder" || meta.sha256 === e.sha256);
      if (same) {
        files[id] = e;
        continue;
      }
      // The version this device synced, with other content (or kind, path,
      // or deletion): not the history this device saw. Committing over it
      // could lose it, so the manual Reconnect decides.
      if (ch.version === e.version || meta.kind !== e.kind) throw new ServerRestoredError("changes");
      // The restored server's version, checked as any change, with its
      // content as the merge base for text.
      let verified;
      try {
        verified = await this.verifyChange(ch);
      } catch (err) {
        if (err instanceof KeyNotHeldError) throw new ServerRestoredError("changes");
        throw err;
      }
      if (!verified) throw new ServerRestoredError("changes");
      const text = verified.content && isMergeable(meta.path) ? asText(verified.content) : null;
      const back: SyncedFile = {
        path: meta.path,
        version: ch.version,
        sha256: ch.deleted ? "" : (meta.sha256 ?? ""),
        kind: meta.kind,
        mtime: meta.mtime,
        ...(ch.deleted ? { deleted: true } : {}),
        ...(text !== null ? { base: text } : {}),
      };
      if (e.absent) {
        // Not written here: it follows the server. A copy this device still
        // has starts from the restored version once it syncs here again.
        files[id] = {
          ...back,
          absent: true,
          ...(e.here && { here: { path: e.here.path, version: back.version, sha256: back.sha256, ...(text !== null && { base: text }) } }),
          ...(e.outOfScope && { outOfScope: true }),
        };
        continue;
      }
      files[id] = { ...back, ...(e.outOfScope && { outOfScope: true }) };
      // Where it is on this device, which the upload then records.
      moved.push([id, this.localPathOf(id)]);
    }
    this.st.files = files;
    this.st.pending = this.st.pending.filter((p) => files[p.fileId]);
    for (const [id, lp] of moved) {
      if (this.pendingPathOf(id) === undefined) this.setPendingPath(id, lp);
    }
    this.st.cursor = Math.min(this.st.cursor, from);
    // Seqs past `from` now name other changes.
    this.st.failed = (this.st.failed ?? []).filter((seq) => seq <= from);
    const rejected = this.rejected.filter((r) => r.seq <= from);
    this.rejected.splice(0, this.rejected.length, ...rejected);
    this.st.rejected = [...rejected];
    delete this.st.committedSeq;
    this.st.generation = generation;
    await this.store.save(this.st);
  }

  private async pull(): Promise<void> {
    const notices = this.notices;
    for (;;) {
      const res = await asMember(() => this.api.changes(this.vaultId, this.st.cursor, 500, this.st.generation));
      // A restore since the cycle began: the next cycle recovers from it.
      if (this.restorePoint(res) !== null) throw new RestoredMidCycleError();
      await this.adoptGeneration(res);
      // A notice of a seq beyond the head the server reports, received
      // before this pull, names nothing to fetch: it is dropped, so it does
      // not start cycle after cycle. One received since may be newer.
      if (this.notices === notices) this.noticeSeq = Math.min(this.noticeSeq, res.headSeq);
      const staleFolders = new Set<string>();
      for (const ch of res.changes) {
        await this.applySafely(ch, staleFolders);
        this.st.cursor = ch.seq;
      }
      if ((this.st.committedSeq ?? 0) <= this.st.cursor) delete this.st.committedSeq;
      await this.removeEmptyFolders(staleFolders);
      await this.store.save(this.st);
      if (res.changes.length === 0 || this.st.cursor >= res.headSeq) return;
    }
  }

  /** Apply one change; a failure other than the network or the session is
   * recorded and retried later instead of stopping all sync. */
  private async applySafely(ch: RemoteChange, staleFolders: Set<string>): Promise<boolean> {
    try {
      await this.applyRemote(ch, staleFolders);
      this.st.failed = (this.st.failed ?? []).filter((x) => x !== ch.seq);
      this.fileErrors.delete(`change ${ch.seq}`);
      return true;
    } catch (e) {
      if (isFatal(e)) throw e;
      this.applying = false;
      if (!(this.st.failed ?? []).includes(ch.seq)) this.st.failed = [...(this.st.failed ?? []), ch.seq];
      // Waiting for the keys is what a member not granted them yet does
      // (pending, or added but not granted): one note for all, no error.
      if (e instanceof KeyNotHeldError && this.k.pendingKeys) {
        this.fileErrors.delete(`change ${ch.seq}`);
        this.waitingForKeys = true;
      } else this.fileErrors.set(`change ${ch.seq}`, `Could not apply a change from another device: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  private async retryFailed(): Promise<void> {
    for (const seq of [...(this.st.failed ?? [])]) {
      const res = await asMember(() => this.api.changes(this.vaultId, seq - 1, 1));
      const ch = res.changes[0];
      if (!ch || ch.seq !== seq) {
        this.st.failed = (this.st.failed ?? []).filter((x) => x !== seq);
        continue;
      }
      const stale = new Set<string>();
      await this.applySafely(ch, stale);
      await this.removeEmptyFolders(stale);
    }
  }

  private reject(ch: RemoteChange, reason: string) {
    if (this.rejected.some((r) => r.seq === ch.seq)) return;
    this.rejected.push({ seq: ch.seq, fileId: ch.fileId, reason });
    if (this.rejected.length > MAX_REJECTED) this.rejected.splice(0, this.rejected.length - MAX_REJECTED);
    this.st.rejected = [...this.rejected];
    this.emit("error", new TrustError(`Rejected change ${ch.seq}: ${reason}`));
  }

  /** Check a change's signature, author role, epoch and hashes (design
   * 6.3a). Returns its decrypted meta and content, or null if rejected.
   * Throws `KeyNotHeldError` for a verified epoch whose key is not here. */
  private async verifyChange(ch: RemoteChange): Promise<{ meta: FileMeta; content: Uint8Array | null } | null> {
    // Keys loaded this cycle that know the epoch but not its key: a reload
    // would not bring the key (it comes with activation), so none is made
    // for each held-back change.
    const heldBack = this.keysFresh && this.k.membersAt.has(ch.membershipVersion) && this.k.epochSigners.has(ch.epoch);
    if (!heldBack && (!this.k.membersAt.has(ch.membershipVersion) || !this.k.epochs.has(ch.epoch))) {
      try {
        await this.reloadKeys();
      } catch (e) {
        if (!(e instanceof TrustError) || e instanceof ChainRollbackError || e instanceof ForeignKeysError) throw e;
        this.reject(ch, e.message);
        return null;
      }
    }
    // One set of keys for every check, whatever happens while the content
    // downloads.
    const keys = this.k;
    if (keys.epochSigners.has(ch.epoch) && !keys.epochs.has(ch.epoch)) throw new KeyNotHeldError(ch.epoch);
    const record = await verifyRecord(keys, ch, (blobId) => this.api.getBlob(this.vaultId, blobId));
    if (!record.ok) return this.reject(ch, record.reason), null;
    const opened = openContent(keys, ch, record.meta, record.contentCt);
    if (!opened.ok) return this.reject(ch, opened.reason), null;
    return { meta: record.meta, content: opened.content };
  }

  /** Apply one change; false when it was rejected. */
  private async applyRemote(ch: RemoteChange, staleFolders: Set<string>): Promise<boolean> {
    let prev = this.st.files[ch.fileId];
    if (prev && prev.version >= ch.version) return true;
    const verified = await this.verifyChange(ch);
    if (!verified) return false;
    const { meta, content } = verified;
    // The copy here is in what is left out: it stays as it is, whatever the
    // server's path says. That is a file moved here into what is left out,
    // and then one held back with its copy, through every change.
    const held =
      !!prev &&
      (prev.absent ? !!prev.here : !!prev.outOfScope && this.localPathOf(ch.fileId) !== prev.path) &&
      !this.syncable(this.localPathOf(ch.fileId), prev.kind);
    const absent = prev;
    this.applying = true;
    try {
      if (held || (!this.syncable(meta.path, meta.kind) && !(prev && this.syncable(prev.path, prev.kind)))) {
        // Switched off on this device: track it, never touch it, and keep
        // what was last synced for a file still here.
        let here = prev?.absent ? prev.here : undefined;
        if (prev && !prev.absent && !prev.deleted && prev.kind === "file" && (await this.readLocal(this.localPathOf(ch.fileId)))?.kind === "file") {
          here = { path: prev.path, version: prev.version, sha256: prev.sha256, ...(prev.base !== undefined ? { base: prev.base } : {}) };
        }
        this.st.files[ch.fileId] = {
          path: meta.path,
          version: ch.version,
          sha256: meta.sha256 ?? "",
          kind: meta.kind,
          deleted: ch.deleted,
          absent: true,
          ...(here ? { here } : {}),
          ...(held ? { outOfScope: true } : {}),
        };
        return true;
      }
      // The copy here syncs, though the path held for it did not: apply the
      // change to that copy.
      if (prev?.absent && prev.here) prev = this.st.files[ch.fileId] = { ...prev.here, kind: prev.kind };
      // A local copy in the way of a remote file moves aside.
      if (!ch.deleted && this.isLocalOnly(meta.path)) await this.keepLocalOnly(meta.path);
      if (this.k.role === "reader") await this.keepLocalEdits(ch, meta, prev);
      if (ch.deleted) await this.applyDelete(ch, meta, prev, staleFolders);
      else if (meta.kind === "folder") await this.applyFolder(ch, meta, prev, staleFolders);
      else await this.applyFile(ch, meta, content!, prev);
    } catch (e) {
      if (absent?.here) this.st.files[ch.fileId] = absent;
      throw e;
    } finally {
      this.applying = false;
    }
    return true;
  }

  /** A reader's edits never upload (design 8.3). Before a remote change is
   * written, the reader's own text on the paths it touches moves to a local
   * copy kept only on this device, and a local move is undone (the moved
   * file holds only synced text, which the server has), so the normal steps
   * below just write the remote version and the device converges. */
  private async keepLocalEdits(ch: RemoteChange, meta: FileMeta, prev: SyncedFile | undefined) {
    const synced = prev && !prev.deleted && !prev.absent && prev.kind === "file" ? prev : null;
    if (synced) {
      const lp = this.localPathOf(ch.fileId);
      const here = await this.readLocal(lp);
      if (here && here.kind === "file") {
        const ownText = (untrusted(synced) || here.sha !== synced.sha256) && (ch.deleted || here.sha !== meta.sha256);
        if (ownText) await this.keepLocalOnly(lp);
        // Moved here, with text the server has (synced, or the incoming one).
        else if (lp !== synced.path) await this.deleteLocal(lp);
      }
      this.clearPending(ch.fileId);
    }
    // Text of the reader's own where the steps below read or write: the
    // synced path, and where the remote version goes.
    const targets = new Set<string>();
    if (prev && !prev.absent && (synced || !ch.deleted)) targets.add(prev.path);
    if (!ch.deleted && meta.kind === "file") targets.add(meta.path);
    for (const p of targets) {
      const owner = this.trackedAt(p);
      if (owner !== undefined && owner !== ch.fileId) continue;
      const here = await this.readLocal(p);
      if (!here || here.kind !== "file") continue;
      if (synced && !untrusted(synced) && here.sha === synced.sha256) continue;
      if (!ch.deleted && here.sha === meta.sha256) continue;
      await this.keepLocalOnly(p);
    }
  }

  /** A reader's device equals the server (design 8.3): on every cycle, a
   * tracked file changed here moves to its local copy and the synced version
   * is written back (from the stored base when it is that text, otherwise
   * downloaded and verified); one moved or deleted here comes back to its
   * synced path. Edits younger than the debounce wait, as uploads would. A
   * vault folder that looks empty (an unmounted drive) is left alone, and so
   * are files in the config folder. */
  private async putBackReaderEdits(flush: boolean): Promise<void> {
    const all = Object.entries(this.st.files).filter(
      ([, e]) => !e.deleted && !e.absent && !e.outOfScope && e.kind === "file" && this.syncable(e.path, "file"),
    );
    const local = await this.scanLocal();
    if (all.length >= 3 && ![...local.values()].some((l) => l.kind === "file")) return;
    // A file moved while no event reached the engine (stopped, or removed
    // from the vault) is found by its content, so the move is undone below
    // instead of the synced version being downloaded beside it.
    this.reconcile(local);
    // Settings stay as the reader set them on this device, and are not
    // uploaded while it is a reader (once it can write they upload like any
    // edit); a remote change to one still keeps the reader's text as a local
    // copy.
    const live = all.filter(([id]) => !this.isConfigPath(this.localPathOf(id)) && !this.isConfigPath(this.st.files[id]!.path));
    const now = this.now();
    this.applying = true;
    try {
      for (const [id, e] of live) {
        const lp = this.localPathOf(id);
        const t = this.lastEdit.get(lp);
        if (!flush && t !== undefined && now - t < this.debounceMs) {
          this.schedule();
          continue;
        }
        try {
          if (await this.putBack(id, e, lp)) this.fileErrors.delete(e.path);
        } catch (err) {
          if (stopsCycle(err)) throw err;
          this.fileErrors.set(e.path, `Could not restore the synced version: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      this.applying = false;
    }
  }

  /** Put the synced version of one file back at its path; true when done.
   * The synced bytes are obtained first: if they cannot be (no version, one
   * that does not verify, a server error), nothing here is moved and the
   * caller records the error, so the reader's text stays at its path and a
   * later promotion never sees a missing file to delete. */
  private async putBack(id: string, e: SyncedFile, lp: string): Promise<boolean> {
    const here = await this.readLocal(lp);
    if (lp === e.path && here?.kind === "file" && here.sha === e.sha256) return true;
    if (here?.kind === "file" && here.sha === e.sha256 && !(await this.vault.adapter.exists(e.path))) {
      // Only moved here: move it back.
      await this.moveLocal(lp, e.path);
      this.clearPending(id);
      this.log("rename", e.path);
      return true;
    }
    const synced = await this.syncedBytes(id, e);
    // Read again: the user may have written meanwhile.
    const now = await this.readLocal(lp);
    if (now?.kind === "file") {
      if (now.sha !== e.sha256) await this.keepLocalOnly(lp);
      else if (lp !== e.path) await this.deleteLocal(lp);
    }
    this.clearPending(id);
    const at = await this.readLocal(e.path);
    if (at?.kind === "folder") {
      this.fileErrors.set(e.path, "A folder is where this file belongs, so its synced version was not restored");
      return false;
    }
    if (at?.kind === "file") {
      if (at.sha === e.sha256) return true;
      const other = Object.keys(this.st.files).some((o) => o !== id && !this.st.files[o]!.deleted && this.localPathOf(o) === e.path);
      if (other) {
        this.fileErrors.set(e.path, "Another synced file is where this file belongs, so its synced version was not restored");
        return false;
      }
      await this.keepLocalOnly(e.path);
    }
    await this.writeLocal(e.path, synced.bytes, synced.text);
    this.log("download", e.path);
    return true;
  }

  /** The synced version of a file: the stored base when it hashes to the
   * synced content, otherwise that version from the server, verified and
   * checked against the synced hash. Throws when neither is available. */
  private async syncedBytes(id: string, e: SyncedFile): Promise<{ bytes: Uint8Array; text: string | null }> {
    if (e.base !== undefined) {
      const bytes = te.encode(e.base);
      if (b64u(sha256(bytes)) === e.sha256) return { bytes, text: e.base };
    }
    const ch = (await this.api.versions(this.vaultId, id)).find((c) => c.fileId === id && c.version === e.version);
    if (!ch) throw new Error("the server no longer has it");
    const verified = await this.verifyChange(ch);
    if (!verified?.content || verified.meta.sha256 !== e.sha256 || b64u(sha256(verified.content)) !== e.sha256) {
      throw new Error("it could not be verified");
    }
    const bytes = verified.content;
    return { bytes, text: isMergeable(e.path) ? asText(bytes) : null };
  }

  /** Move a file to `Name (local copy).ext` (the first free such name) and
   * keep it out of uploads for good. */
  private async keepLocalOnly(path: string) {
    if (!(await this.vault.adapter.exists(path))) {
      this.st.localOnly = (this.st.localOnly ?? []).filter((p) => p !== path);
      return;
    }
    let copy = localCopyPath(path);
    for (let n = 2; this.pathTaken(copy) || (await this.vault.adapter.exists(copy)); n++) copy = localCopyPath(path, n);
    await this.moveLocal(path, copy);
    this.st.localOnly = [...(this.st.localOnly ?? []).filter((p) => p !== path), copy];
    this.noteConflict(path, copy);
  }

  private async applyDelete(ch: RemoteChange, meta: FileMeta, prev: SyncedFile | undefined, staleFolders: Set<string>) {
    if (!prev || prev.deleted) {
      this.st.files[ch.fileId] = { path: meta.path, version: ch.version, sha256: "", kind: meta.kind, deleted: true };
      return;
    }
    const lp = this.localPathOf(ch.fileId);
    const local = await this.readLocal(lp);
    // A reader's own text was already kept aside: what is left is synced.
    const changedHere =
      this.k.role !== "reader" &&
      (lp !== prev.path || (local && local.kind === "file" && (untrusted(prev) || local.sha !== prev.sha256)));
    if (local && changedHere) {
      // Local edit wins over a remote delete: keep the file, upload it again.
      this.st.files[ch.fileId] = { ...prev, version: ch.version, deleted: true };
      return;
    }
    if (local) {
      if (local.kind === "folder") staleFolders.add(lp);
      else {
        await this.deleteLocal(lp);
        this.log("delete", lp);
      }
    }
    this.clearPending(ch.fileId);
    this.st.files[ch.fileId] = { path: meta.path, version: ch.version, sha256: "", kind: meta.kind, deleted: true };
  }

  private async applyFolder(ch: RemoteChange, meta: FileMeta, prev: SyncedFile | undefined, staleFolders: Set<string>) {
    const renamedHere = prev && !prev.deleted && this.pendingPathOf(ch.fileId) !== undefined;
    const out = renamedHere ? this.localPathOf(ch.fileId) : meta.path;
    const here = await this.readLocal(out);
    if (here && here.kind === "file") {
      // A file of the same name is here: it moves aside, as on the other device.
      const aside = numberedPath(out, (p) => this.pathTaken(p));
      const owner = this.trackedAt(out);
      await this.moveLocal(out, aside);
      if (owner) this.setPendingPath(owner, aside);
    }
    if (prev && !prev.deleted && prev.path !== out) staleFolders.add(this.localPathOf(ch.fileId));
    await this.ensureLocalFolder(out);
    this.st.files[ch.fileId] = { path: meta.path, version: ch.version, sha256: "", kind: "folder" };
    if (out === meta.path) this.clearPending(ch.fileId);
    else this.setPendingPath(ch.fileId, out);
  }

  private async applyFile(ch: RemoteChange, meta: FileMeta, content: Uint8Array, prev: SyncedFile | undefined) {
    const remoteSha = meta.sha256!;
    const mergeable = isMergeable(meta.path);
    const remoteText = mergeable ? asText(content) : null;
    const record = (out: string) => {
      const entry: SyncedFile = { path: meta.path, version: ch.version, sha256: remoteSha, kind: "file", mtime: meta.mtime };
      if (remoteText !== null) entry.base = remoteText;
      this.st.files[ch.fileId] = entry;
      if (out === meta.path) this.clearPending(ch.fileId);
      else this.setPendingPath(ch.fileId, out);
    };

    if (!prev) {
      let out = meta.path;
      const occupant = this.trackedAt(out);
      if (occupant && occupant !== ch.fileId) {
        // Two files claim one path: the larger file id moves aside, on every
        // device the same way.
        if (ch.fileId > occupant) {
          out = numberedPath(meta.path, (p) => this.pathTaken(p));
        } else {
          const aside = numberedPath(meta.path, (p) => this.pathTaken(p));
          await this.moveLocal(out, aside);
          this.setPendingPath(occupant, aside);
        }
      }
      let local = out === meta.path && !occupant ? await this.readLocal(out) : null;
      if (local && local.kind === "folder") {
        // A folder of the same name is here: the file moves aside.
        out = numberedPath(meta.path, (p) => this.pathTaken(p));
        local = null;
      }
      if (local && local.kind === "file") {
        if (local.sha !== remoteSha) await this.resolveBoth(ch, out, local, "", content, remoteText, meta);
      } else {
        await this.writeLocal(out, content, remoteText);
        this.log("download", out);
      }
      record(out);
      return;
    }

    const lp = prev.deleted ? prev.path : this.localPathOf(ch.fileId);
    const local = await this.readLocal(lp);
    if (!local || local.kind !== "file") {
      // Deleted here (or never had it): the remote edit wins.
      const out = this.pathTaken(meta.path) && this.trackedAt(meta.path) !== ch.fileId ? numberedPath(meta.path, (p) => this.pathTaken(p)) : meta.path;
      await this.writeLocal(out, content, remoteText);
      this.log("download", out);
      record(out);
      return;
    }
    const renamedHere = !prev.deleted && lp !== prev.path;
    let out = renamedHere ? lp : meta.path;
    if (out !== lp) {
      if (this.pathTaken(out)) out = numberedPath(out, (p) => this.pathTaken(p));
      await this.moveLocal(lp, out);
      this.log("rename", out);
    }
    const changedHere = prev.deleted || untrusted(prev) || local.sha !== prev.sha256;
    if (!changedHere) {
      if (local.sha !== remoteSha) {
        await this.writeLocal(out, content, remoteText);
        this.log("download", out);
      }
    } else if (local.sha !== remoteSha) {
      await this.resolveBoth(ch, out, local, prev.deleted ? "" : (prev.base ?? ""), content, remoteText, meta);
    }
    record(out);
  }

  /** Both sides changed the file at `path` (design 8.3). A conflict copy is
   * named after whoever wrote what it holds: the author of `ch` for the
   * remote version, this device for its own. */
  private async resolveBoth(
    ch: RemoteChange,
    path: string,
    local: LocalEntry,
    base: string,
    content: Uint8Array,
    remoteText: string | null,
    meta: FileMeta,
  ) {
    const localBytes = new Uint8Array(await this.vault.adapter.readBinary(path));
    const localText = remoteText !== null ? asText(localBytes) : null;
    const copyFor = (name: string) => conflictCopyPath(path, name, new Date(this.now()), (p) => this.pathTaken(p));
    if (remoteText !== null && localText !== null) {
      const merged = mergeText(base, localText, remoteText);
      if (merged.clean) {
        if (merged.text !== localText) await this.writeLocal(path, te.encode(merged.text), merged.text);
        this.log("download", path);
        return;
      }
      const copy = copyFor(await this.authorName(ch));
      await this.writeLocal(copy, content, remoteText);
      this.noteConflict(path, copy);
      return;
    }
    const remoteWins = meta.mtime > local.mtime;
    const copy = copyFor(remoteWins ? this.deviceName : await this.authorName(ch));
    if (remoteWins) {
      await this.writeLocal(copy, localBytes, null);
      await this.writeLocal(path, content, null);
    } else {
      await this.writeLocal(copy, content, null);
    }
    this.noteConflict(path, copy);
  }

  /** Who wrote a remote change, for a conflict copy's name: another member
   * by the name part of their email (as the server reports it), or the
   * first characters of their user id; another device of this account by
   * its name. Falls back to this device's name. */
  private async authorName(ch: RemoteChange): Promise<string> {
    const own = ch.userId === this.account.userId;
    try {
      if (own) {
        if (ch.deviceId === this.account.deviceId) return this.deviceName;
        this.copyNames.devices ??= new Map((await this.api.devices()).map((d) => [d.id, d.name]));
        return this.copyNames.devices.get(ch.deviceId)?.trim() || this.deviceName;
      }
      this.copyNames.members ??= new Map(
        (await this.api.members(this.vaultId)).filter((m) => typeof m.email === "string").map((m) => [m.userId, m.email]),
      );
      const email = this.copyNames.members.get(ch.userId) ?? "";
      const at = email.indexOf("@");
      return (at >= 0 ? email.slice(0, at) : email).trim() || ch.userId.slice(0, 6);
    } catch {
      // Only a name: the copy is made all the same, and the lookup is not
      // tried again this cycle (a server that hangs would cost every
      // conflict the full timeout).
      if (own) this.copyNames.devices ??= new Map();
      else this.copyNames.members ??= new Map();
      return own ? this.deviceName : ch.userId.slice(0, 6);
    }
  }

  private noteConflict(path: string, copyPath: string) {
    this.conflicts.unshift({ path, copyPath, time: this.now() });
    this.log("conflict", copyPath);
  }

  private trackedAt(path: string): string | undefined {
    for (const [id, e] of Object.entries(this.st.files)) {
      if (!e.deleted && this.localPathOf(id) === path) return id;
    }
    return undefined;
  }

  private pathTaken(path: string): boolean {
    if (this.vault.getAbstractFileByPath(path)) return true;
    return this.trackedAt(path) !== undefined || this.isLocalOnly(path);
  }

  private async removeEmptyFolders(paths: Set<string>) {
    const sorted = [...paths].sort((a, b) => b.length - a.length);
    this.applying = true;
    try {
      for (const p of sorted) {
        if (this.trackedAt(p)) continue;
        const f = this.vault.getAbstractFileByPath(p);
        if (f instanceof TFolder && f.children.length === 0) await this.vault.delete(f);
      }
    } finally {
      this.applying = false;
    }
  }

  // ----- local file access -----

  private async readLocal(path: string): Promise<LocalEntry | null> {
    const st = await this.vault.adapter.stat(path);
    if (!st) return null;
    if (st.type === "folder") return { path, kind: "folder", sha: "", mtime: st.mtime, size: 0 };
    return { path, kind: "file", sha: await this.hashOf(path, st.mtime, st.size), mtime: st.mtime, size: st.size };
  }

  private async hashOf(path: string, mtime: number, size: number): Promise<string> {
    const c = this.hashCache.get(path);
    if (c && c.mtime === mtime && c.size === size) return c.sha;
    const bytes = new Uint8Array(await this.vault.adapter.readBinary(path));
    const sha = b64u(sha256(bytes));
    this.hashCache.set(path, { mtime, size: bytes.length, sha });
    this.hashesDirty = true;
    return sha;
  }

  private async ensureAdapterParents(path: string) {
    const dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (dir && !(await this.vault.adapter.exists(dir))) await this.vault.adapter.mkdir(dir);
  }

  private async ensureLocalFolder(path: string) {
    if (this.isConfigPath(path)) {
      if (!(await this.vault.adapter.exists(path))) await this.vault.adapter.mkdir(path);
      return;
    }
    if (!this.vault.getAbstractFileByPath(path)) await this.vault.createFolder(path);
  }

  /** Write bytes received from sync. Text goes through the vault as a string
   * only when it round-trips exactly, so bytes on disk match the sender's. */
  private async writeLocal(path: string, bytes: Uint8Array, text: string | null) {
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    if (this.isConfigPath(path)) {
      await this.ensureAdapterParents(path);
      if (text !== null) await this.vault.adapter.write(path, text);
      else await this.vault.adapter.writeBinary(path, buf);
      this.emit("config-written", path);
    } else {
      await this.vault.writeFromSync(path, text ?? buf);
    }
    this.hashCache.delete(path);
  }

  private async moveLocal(from: string, to: string) {
    const f = this.vault.getAbstractFileByPath(from);
    if (f && !this.isConfigPath(from) && !this.isConfigPath(to)) {
      await this.vault.rename(f, to);
    } else {
      await this.ensureAdapterParents(to);
      await this.vault.adapter.rename(from, to);
      for (const p of [from, to]) if (this.isConfigPath(p)) this.emit("config-written", p);
    }
    this.hashCache.delete(from);
  }

  /** Remote deletions move files to the trash (system trash, or the vault's
   * .trash folder), never removing them outright. That includes a file the
   * vault tree does not list (where nothing watches the disk, as on
   * Android). */
  private async deleteLocal(path: string) {
    const f = this.vault.getAbstractFileByPath(path);
    const st = f ? null : await this.vault.adapter.stat(path);
    if (f instanceof TFile) await this.vault.trash(f, true);
    else if (st?.type === "file") await this.trashUnlisted(path);
    else if (st) await this.vault.adapter.remove(path);
    this.hashCache.delete(path);
  }

  /** Trash a file that is not a vault file: a settings file, or one the tree
   * does not list. A note tries the system trash first, as the vault does;
   * otherwise the file moves to the vault's .trash folder under its
   * vault-relative path (`.trash/.obsidian/app.json`), numbered when taken
   * (`app 1.json`). */
  private async trashUnlisted(path: string) {
    const config = this.isConfigPath(path);
    if (!config && (await this.vault.adapter.trashSystem(path))) return;
    const slash = path.lastIndexOf("/");
    const name = path.slice(slash + 1);
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    const dir = `.trash/${path.slice(0, slash + 1)}`;
    let target = `${dir}${name}`;
    for (let i = 1; await this.vault.adapter.exists(target); i++) target = `${dir}${stem} ${i}${ext}`;
    await this.ensureAdapterParents(target);
    await this.vault.adapter.rename(path, target);
    if (config) this.emit("config-written", path);
  }

  /** Every syncable file and folder on disk, with content hashes. */
  private async scanLocal(): Promise<Map<string, LocalEntry>> {
    const out = new Map<string, LocalEntry>();
    // Local copies never upload.
    const localOnly = new Set(this.st.localOnly ?? []);
    for (const f of this.vault.getAllLoadedFiles()) {
      if (f.path === "/" || f.path === "") continue;
      if (f instanceof TFolder) {
        if (this.syncable(f.path, "folder")) out.set(f.path, { path: f.path, kind: "folder", sha: "", mtime: 0, size: 0 });
      } else if (f instanceof TFile && this.syncable(f.path, "file") && !localOnly.has(f.path)) {
        const { mtime, size } = f.stat;
        out.set(f.path, { path: f.path, kind: "file", sha: await this.hashOf(f.path, mtime, size), mtime, size });
      }
    }
    const walk = async (dir: string) => {
      if (!(await this.vault.adapter.exists(dir))) return;
      const listed = await this.vault.adapter.list(dir);
      for (const p of listed.files) {
        if (!this.syncable(p, "file") || localOnly.has(p)) continue;
        const entry = await this.readLocal(p);
        if (entry) out.set(p, entry);
      }
      for (const sub of listed.folders) {
        const rest = sub.slice(this.configDir.length + 1);
        if (rest.startsWith("themes") || rest.startsWith("snippets")) await walk(sub);
      }
    };
    await walk(this.configDir);
    return out;
  }

  // ----- pushing -----

  /** Compare disk with the synced state and decide what to upload. A synced
   * file found at another path has its queued path updated to it. */
  private reconcile(local: Map<string, LocalEntry>): Op[] {
    const ops: Op[] = [];
    const claimed = new Set<string>();
    const missing: string[] = [];
    for (const [id, e] of Object.entries(this.st.files)) {
      if (e.outOfScope || !this.syncable(e.path, e.kind)) continue;
      const lp = this.localPathOf(id);
      const l = local.get(lp);
      if (e.absent) {
        // Never downloaded here (its category or folder was off): neither a
        // local deletion nor an edit. A file at its path stays out of upload
        // until the download (with the usual merge) succeeds, unless another
        // synced file was moved there.
        const movedThere = Object.keys(this.st.files).some(
          (o) => o !== id && !this.st.files[o]!.deleted && !this.st.files[o]!.absent && this.localPathOf(o) === lp,
        );
        if (l && !movedThere) claimed.add(lp);
        continue;
      }
      if (e.deleted) {
        if (l && l.kind === e.kind && !claimed.has(lp) && this.trackedAt(lp) === undefined) {
          claimed.add(lp);
          ops.push({ fileId: id, path: lp, kind: l.kind, deleted: false, baseVersion: e.version, local: l });
        }
        continue;
      }
      if (l && l.kind === e.kind && !claimed.has(lp)) {
        claimed.add(lp);
        // Version 0: a restore lost it on the server, which gets it again.
        if (lp !== e.path || e.version === 0 || (l.kind === "file" && l.sha !== e.sha256)) {
          ops.push({ fileId: id, path: lp, kind: l.kind, deleted: false, baseVersion: e.version, local: l });
        }
      } else {
        missing.push(id);
      }
    }
    for (const [p, l] of local) {
      if (claimed.has(p)) continue;
      // Never a note for a settings file or the other way round: a move
      // between the two is not one sync makes or reports.
      const i = missing.findIndex((id) => {
        const e = this.st.files[id]!;
        if (this.isConfigPath(this.localPathOf(id)) !== this.isConfigPath(p)) return false;
        return e.kind === l.kind && (l.kind === "file" ? e.sha256 === l.sha : e.path.split("/").pop() === p.split("/").pop());
      });
      if (i >= 0) {
        const id = missing.splice(i, 1)[0]!;
        // Moved while no event reached the engine: the queue names the
        // path it is at now, so the upload there clears it.
        this.setPendingPath(id, p);
        ops.push({ fileId: id, path: p, kind: l.kind, deleted: false, baseVersion: this.st.files[id]!.version, local: l });
      } else {
        ops.push({ fileId: randomId(), path: p, kind: l.kind, deleted: false, baseVersion: 0, local: l });
      }
    }
    for (const id of missing) {
      const e = this.st.files[id]!;
      ops.push({ fileId: id, path: this.localPathOf(id), kind: e.kind, deleted: true, baseVersion: e.version });
    }
    // Folders first so parents exist on other devices before their files;
    // deletions of files before their folders.
    return ops.sort((a, b) => {
      if (a.deleted !== b.deleted) return a.deleted ? 1 : -1;
      if (a.kind !== b.kind) return (a.kind === "folder") !== a.deleted ? -1 : 1;
      return a.path.localeCompare(b.path);
    });
  }

  /** `stale`: the paths whose commit was refused as stale, or (`lostBlobs`,
   * also in `stale`) whose blob the server no longer had. */
  private async push(
    flush: boolean,
  ): Promise<{ stale: string[]; lostBlobs: Set<string>; deferred: boolean; committed: boolean }> {
    const local = await this.scanLocal();
    let ops = this.reconcile(local);
    // A vault folder that is suddenly empty (an unmounted drive, a broken
    // folder) must not delete everything on every device.
    const liveFiles = Object.values(this.st.files).filter((e) => !e.deleted && !e.absent && !e.outOfScope && e.kind === "file" && this.syncable(e.path, "file")).length;
    const localFiles = [...local.values()].filter((l) => l.kind === "file").length;
    if (localFiles === 0 && liveFiles >= 3) {
      ops = ops.filter((op) => !op.deleted);
      this.fileErrors.set("", "The vault folder looks empty, so deletions were not uploaded. If you really emptied it, delete the files in smaller steps.");
    } else {
      this.fileErrors.delete("");
    }
    // A refusal is reported while its path still has something to upload.
    const wanted = new Set(ops.map((op) => op.path));
    for (const path of [...this.refused]) {
      if (wanted.has(path)) continue;
      this.refused.delete(path);
      this.fileErrors.delete(path);
    }
    let deferred = false;
    if (!flush) {
      const now = this.now();
      ops = ops.filter((op) => {
        const t = this.lastEdit.get(op.path);
        const settled = t === undefined || now - t >= this.debounceMs;
        if (!settled) deferred = true;
        return settled;
      });
    }
    ops = ops.filter((op) => !(op.local && this.oversized.get(op.path) === op.local.sha));
    // An oversized file that changed or went away gets another try.
    for (const [path, sha] of [...this.oversized]) {
      if (!local.has(path) || local.get(path)!.sha !== sha) {
        this.oversized.delete(path);
        this.fileErrors.delete(path);
      }
    }
    this.setStatus({ pending: ops.length });
    if (ops.length === 0) return { stale: [], lostBlobs: new Set(), deferred, committed: false };
    // Encrypt only with the newest epoch, and only in a role that writes.
    if (!this.keysFresh && this.canReload()) await this.reloadKeys();
    // Pending, a reader, or waiting for the owner's new epoch: the edits
    // stay on disk and upload once the keys allow it. A writing role that
    // waits is told so instead of being shown as synced.
    if (!canWrite(this.k)) {
      const writer = this.k.role === "owner" || this.k.role === "editor";
      this.heldForKey = writer ? ops.length : 0;
      return { stale: [], lostBlobs: new Set(), deferred, committed: false };
    }
    this.heldForKey = 0;

    const epoch = this.k.currentEpoch;
    const key = this.k.epochs.get(epoch)!;
    const stale: string[] = [];
    const lostBlobs = new Set<string>();
    let committed = false;
    /** The smallest file refused for the quota in this push: no larger one
     * is sent until the next cycle. */
    let overQuota = Number.POSITIVE_INFINITY;
    const batch: { op: Op; change: ChangeInput; entry: SyncedFile }[] = [];
    const flushBatch = async () => {
      if (batch.length === 0) return;
      const results = await this.api.commit(this.vaultId, batch.map((b) => b.change));
      results.forEach((r, i) => {
        const { op, entry } = batch[i]!;
        if (r.ok) {
          committed = true;
          this.fileErrors.delete(op.path);
          this.refused.delete(op.path);
          this.st.files[op.fileId] = { ...entry, version: r.version! };
          if (r.seq !== undefined && r.seq > Math.max(this.st.cursor, this.st.committedSeq ?? 0)) this.st.committedSeq = r.seq;
          if (this.pendingPathOf(op.fileId) === op.path || op.deleted) this.clearPending(op.fileId);
          this.lastEdit.delete(op.path);
          this.log(op.deleted ? "delete" : "upload", op.path);
          this.status.pending = Math.max(0, this.status.pending - 1);
        } else if (r.error === "missing_blob" && !this.reuploaded.has(op.path)) {
          // The server deleted the uploaded blob before this commit came
          // (housekeeping keeps one without a commit for a day): the next
          // round uploads the content again under a new blob id.
          this.reuploaded.add(op.path);
          lostBlobs.add(op.path);
          stale.push(op.path);
        } else if (r.error === "stale" || (r.error === "stale_epoch" && this.canReload())) {
          // `stale_epoch`: another owner device made a new key after these
          // keys loaded. The next round reloads them and writes under it.
          if (r.error === "stale_epoch") this.keysFresh = false;
          stale.push(op.path);
        } else {
          this.fileErrors.set(op.path, `The server refused this file (${r.error})`);
          this.refused.add(op.path);
        }
      });
      batch.length = 0;
      await this.store.save(this.st);
      this.setStatus({});
    };

    for (const op of ops) {
      const version = op.baseVersion + 1;
      let meta: FileMeta;
      let blobId: string | null = null;
      let contentHash: string | null = null;
      let base: string | undefined;
      if (op.deleted) {
        meta = { path: op.path, kind: op.kind, size: 0, mtime: this.now(), sha256: null, blobId: null };
      } else if (op.kind === "folder") {
        meta = { path: op.path, kind: "folder", size: 0, mtime: op.local!.mtime, sha256: null, blobId: null };
      } else {
        if (op.local && this.maxFileBytes !== null && op.local.size > this.maxFileBytes) {
          this.oversized.set(op.path, op.local.sha);
          this.fileErrors.set(op.path, "This file is larger than the server allows");
          continue;
        }
        if (op.local && op.local.size >= overQuota) {
          this.fileErrors.set(op.path, QUOTA_EXCEEDED_MESSAGE);
          this.refused.add(op.path);
          continue;
        }
        const bytes = new Uint8Array(await this.vault.adapter.readBinary(op.path));
        const sha = b64u(sha256(bytes));
        blobId = randomId();
        const ct = encrypt(key, bytes, `${this.vaultId}|${op.fileId}|${blobId}`);
        try {
          await this.api.putBlob(this.vaultId, blobId, ct);
        } catch (e) {
          if (e instanceof SyncApiError && e.code === "too_large") {
            this.oversized.set(op.path, sha);
            this.fileErrors.set(op.path, "This file is larger than the server allows");
            continue;
          }
          if (e instanceof SyncApiError && e.code === "quota_exceeded") {
            // Kept here and queued: every later cycle tries again, so it
            // goes up once the owner has space.
            overQuota = Math.min(overQuota, bytes.length);
            this.fileErrors.set(op.path, QUOTA_EXCEEDED_MESSAGE);
            this.refused.add(op.path);
            continue;
          }
          throw e;
        }
        contentHash = b64u(sha256(ct));
        meta = { path: op.path, kind: "file", size: bytes.length, mtime: op.local!.mtime, sha256: sha, blobId };
        if (isMergeable(op.path)) {
          const t = asText(bytes);
          if (t !== null) base = t;
        }
      }
      const metaCt = encrypt(key, te.encode(canonicalJson(meta)), `${this.vaultId}|${op.fileId}|${version}`);
      const record: ChangeRecord = {
        vaultId: this.vaultId,
        fileId: op.fileId,
        version,
        baseVersion: op.baseVersion,
        epoch,
        deleted: op.deleted,
        metaHash: b64u(sha256(metaCt)),
        contentHash,
        userId: this.account.userId,
        membershipVersion: this.k.membershipVersion,
      };
      const entry: SyncedFile = {
        path: op.path,
        version,
        sha256: meta.sha256 ?? "",
        kind: op.kind,
        mtime: meta.mtime,
        ...(op.deleted ? { deleted: true } : {}),
        ...(base !== undefined ? { base } : {}),
      };
      batch.push({
        op,
        entry,
        change: {
          fileId: op.fileId,
          baseVersion: op.baseVersion,
          epoch,
          deleted: op.deleted,
          meta: b64u(metaCt),
          contentBlobId: blobId,
          membershipVersion: this.k.membershipVersion,
          signature: b64u(sign(CHANGE_DOMAIN, record, this.account.keys.signPrivate)),
        },
      });
      if (batch.length >= 100) await flushBatch();
    }
    await flushBatch();
    return { stale, lostBlobs, deferred, committed };
  }
}

// ----- connecting a vault (design 8.5) -----

interface ConnectBase {
  vault: Vault;
  api: SyncApi;
  account: SyncAccount;
  state: SyncState;
  deviceName: string;
  options: SyncOptions;
  debounceMs?: number;
  pollMs?: number;
  now?: () => number;
  /** When given, the vault's owner is pinned in it and it is saved, so that
   * no invite can later name another owner for the vault; the engine then
   * syncs with the keyring (see `EngineOptions.keyring`). */
  keyring?: Keyring;
  keyringSeen?: KeyringVersionStore;
  /** Called with the engine once the vault's state is saved, before the
   * first sync starts: the app keeps the connection and listens from here,
   * so a first sync cut short is not lost and shows its progress. */
  beforeStart?: (engine: SyncEngine, vaultId: string) => void | Promise<void>;
}

/** Create a remote vault from this folder and upload everything. `keep`:
 * the local copies that never upload, and the hash cache, from an earlier
 * state of this folder (see `uploadAsNewVault`). */
export async function connectNewVault(
  opts: ConnectBase & { name: string; keep?: Pick<VaultSyncState, "localOnly" | "hashes"> },
): Promise<{ engine: SyncEngine; vaultId: string }> {
  const { vaultId, keys } = await createRemoteVault(opts.api, opts.account, opts.name);
  if (opts.keyring) {
    opts.keyring.pinOwnVault(vaultId, opts.account);
    await opts.keyring.save();
  }
  const keep = opts.keep;
  await opts.state.save({
    vaultId,
    serverUrl: opts.api.baseUrl,
    cursor: 0,
    files: {},
    pending: [],
    ...(keep?.localOnly?.length && { localOnly: [...keep.localOnly] }),
    ...(keep?.hashes && { hashes: keep.hashes }),
  });
  const engine = new SyncEngine({ ...opts, keys });
  await opts.beforeStart?.(engine, vaultId);
  await engine.start();
  return { engine, vaultId };
}

/** "Upload as new": create this folder's vault again on the server (one
 * that reconnecting found gone), as a new vault named `name`. The files
 * the old vault's state (`fromVaultId`) kept on this device only stay so:
 * the local copies of a reader's edits are never uploaded. Every other
 * file here is uploaded; none is changed. The old state is left for the
 * caller to forget. */
export async function uploadAsNewVault(
  opts: ConnectBase & { name: string; fromVaultId: string },
): Promise<{ engine: SyncEngine; vaultId: string }> {
  const old = await opts.state.load(opts.fromVaultId);
  return connectNewVault({ ...opts, keep: { ...(old?.localOnly && { localOnly: old.localOnly }), ...(old?.hashes && { hashes: old.hashes }) } });
}

/** Download a remote vault into this folder. Files already here are merged
 * with the remote ones (identical files match), never overwritten. */
export async function connectExistingVault(opts: ConnectBase & { vaultId: string }): Promise<SyncEngine> {
  const keys = await loadVaultKeys(opts.api, opts.account, opts.vaultId, opts.keyring?.pinFor(opts.vaultId));
  if (opts.keyring && !opts.keyring.pinFor(opts.vaultId)) {
    // Verified without a pin, so the owner is this account.
    opts.keyring.vaults.set(opts.vaultId, { ownerId: keys.ownerId, ownerSignPublic: keys.ownerSignPublic });
    await opts.keyring.save();
  }
  if (!(await opts.state.load(opts.vaultId))) {
    await opts.state.save({ vaultId: opts.vaultId, serverUrl: opts.api.baseUrl, cursor: 0, files: {}, pending: [] });
  }
  const engine = new SyncEngine({ ...opts, keys });
  await opts.beforeStart?.(engine, opts.vaultId);
  await engine.start();
  return engine;
}

/** Reconnect a vault whose engine stopped because its server went back to
 * a backup (`state: "restored"`), as an explicit user action; that engine
 * must be stopped. The vault must still be on the server: otherwise (one
 * created after the backup, say) this throws `VaultGoneError` and changes
 * nothing. This device's sync state for the vault then starts over: the
 * cursor, the file index and the chain head (and, when `cause` is
 * "keyring", the account's keyring-seen floor in `keyringSeen`), keeping
 * only the local copies that never upload and the hash cache. The vault then
 * connects as an existing one (`connectExistingVault`), which never
 * overwrites a local file: files the server lacks are uploaded, and
 * differing ones are merged or kept as conflict copies. With `keyring` or
 * `useKeyring`, the keyring is loaded afresh for it. The new engine comes
 * through `beforeStart`. */
export async function reconnectVault(
  opts: ConnectBase & { vaultId: string; cause?: RestoreCause; useKeyring?: boolean },
): Promise<void> {
  try {
    await opts.api.keys(opts.vaultId);
  } catch (e) {
    if (e instanceof SyncApiError && e.status === 404) throw new VaultGoneError();
    throw e;
  }
  if (opts.cause === "keyring") await opts.keyringSeen?.clear();
  const keyring = opts.keyring || opts.useKeyring ? await Keyring.load(opts.api, opts.account, opts.keyringSeen) : undefined;
  const old = await opts.state.load(opts.vaultId);
  await opts.state.save({
    vaultId: opts.vaultId,
    serverUrl: opts.api.baseUrl,
    cursor: 0,
    files: {},
    pending: [],
    ...(old?.localOnly && { localOnly: old.localOnly }),
    ...(old?.hashes && { hashes: old.hashes }),
  });
  await connectExistingVault({ ...opts, keyring });
}
