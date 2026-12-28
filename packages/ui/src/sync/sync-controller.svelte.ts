// Owns the sync account and this vault's engine, and exposes reactive status
// for the settings tab, status icon and panel (sync design 9).

import {
  b64u,
  changeRole,
  connectExistingVault,
  connectNewVault,
  categoryOf,
  createInvite,
  decryptVaultName,
  DEFAULT_SYNC_OPTIONS,
  deletedFiles,
  equalBytes,
  fileVersions,
  finishKeyChange,
  ForeignKeysError,
  InviteAlreadyJoinedError,
  InviteError,
  KeyChangedError,
  KeyringRollbackError,
  KeysReplacedError,
  normalizeServerUrl,
  numberedPath,
  readVersion,
  reconnectVault,
  recoveryKeyFromWords,
  removeMember,
  revokeInvite,
  safetyCode,
  SyncAccount,
  SyncApi,
  SyncApiError,
  SyncEngine,
  sodiumReady,
  transferOwnership,
  TrustError,
  uploadAsNewVault,
  VaultGoneError,
  verifyListedVaults,
  QUOTA_EXCEEDED_MESSAGE,
  type Activity,
  type AdminSettings,
  type AdminStats,
  type AdminUser,
  type AdminUserPatch,
  type BackupStatus,
  type ConflictCopy,
  type DeletedEntry,
  type DeviceInfo,
  type HousekeepingPreview,
  type InviteRole,
  type KeyNotice,
  type Keyring,
  type MemberInfo,
  type NewSignupCode,
  type PublicKeys,
  type RejectedChange,
  type RestoreCause,
  type Role,
  type SharingAlert,
  type SignupCodeInfo,
  type SignupMode,
  type SyncOptions,
  type SyncStatus,
  type VaultKeys,
  type VersionEntry,
} from "@tessera-notes/sync";
import type { TFile } from "@tessera-notes/core";
import type { TesseraApp } from "../app.svelte";
import { IdbSyncState, loadConnection, markKeyNoticeSeen, saveConnection, type Connection } from "./idb-sync-state";
import { ACCESS_NOTICE } from "./access-notice";
import { BACKUP_WARNING_UNKNOWN, BACKUP_WARNINGS, cleanUpText, DELETE_EMAIL_MISMATCH, MAX_RETENTION_DAYS, RETENTION_RESET_TEXT, retentionPreviewText } from "./admin-text";
import { followConfigWrites } from "./config-writes";
import { bufferOf, overwriteKeeping, textOf, type Kept } from "./keep-current";
import { keyNoticeKey, keyringSeen, loadKeyring, pinConfirmedKeys, pinNotices, type KeyringSaveResult } from "./keyring-tools";

/** `log-in`: this folder syncs, but no account is signed in on this device
 * (with no system keystore, a session is not kept between starts). `gone`:
 * reconnecting after a server restore found the vault no longer there. */
export type SyncUiState = SyncStatus["state"] | "off" | "log-in" | "gone";

export interface RemoteVault {
  id: string;
  name: string;
  role: string;
}

/** What this device may do in the editor: "read" for a reader, "pending"
 * while the owner has not added this account (or not given it the keys). */
export type Access = "edit" | "read" | "pending";

export interface MemberRow {
  userId: string;
  /** As the server reports it: not signed by anyone. */
  email: string | null;
  role: Role | "pending";
  /** From the keys in the verified membership chain; null while pending. */
  safetyCode: string | null;
  self: boolean;
  /** The server says an admin deleted this member's account: it stays in
   * the chain until the owner removes it. */
  deleted: boolean;
}

export interface InviteRow {
  id: string;
  role: InviteRole;
  expiresAt: number;
  /** Accepted, waiting for an owner device to add the member. */
  accepted: boolean;
  /** A revocation started and is not finished: it is retried. */
  revoking: boolean;
}

export interface MembersView {
  isOwner: boolean;
  members: MemberRow[];
  invites: InviteRow[];
}

/** Someone's changed keys, for the user to trust once they compared the new
 * safety code with that person. */
export interface KeyConfirmation {
  userId: string;
  keys: PublicKeys;
  /** Runs what the changed keys stopped again, once they are pinned. */
  retry: () => Promise<unknown>;
}

/** A sharing problem to show in the panel: keyring disagreements and changed keys. */
export interface SharingWarning {
  time: number;
  message: string;
  oldCode?: string | null;
  newCode?: string | null;
  /** Set when the new keys are known: the user may confirm them. */
  confirm?: KeyConfirmation;
}

/** A member's key change after losing a device, shown once per change on
 * this device. */
export interface KeyNoticeRow {
  userId: string;
  /** As the server reports it: not signed by anyone. */
  email: string | null;
  oldCode: string;
  newCode: string;
  /** When this device's pin followed the change, in ms. */
  at: number;
}

/** The alarm's text, to hold it back while it is checked. */
const FOREIGN_KEYS = new ForeignKeysError().message;

const warningKey = (w: Omit<SharingWarning, "time" | "confirm">) => JSON.stringify([w.message, w.oldCode ?? null, w.newCode ?? null]);

export interface VersionRow extends VersionEntry {
  /** Of the keys that signed this version; null when it does not verify. */
  safetyCode: string | null;
}

export interface DeletedRow extends DeletedEntry {
  deletion: VersionRow;
}

export const KEYS_NOT_LOADED = "Sync has not loaded this vault yet";

export const KEYS_REPLACED_ELSEWHERE = "This device's keys were replaced on another device. Log in with your new password.";

/** "Make new recovery words" in a window whose keys another window of this
 * device replaced: it now uses the saved ones. */
export const KEYS_TAKEN_FROM_WINDOW =
  "This account's keys were replaced in another window, and this window uses the new ones now. Make new recovery words again if you still want them.";

export const KEYS_UNSAVED = "Your new keys are in use, but this device could not store them. Try again, or log out and log in with your new password.";

export const SIGNUP_CODE_NEEDED = "This server only takes new accounts with a sign-up code or a vault invite. Enter the sign-up code its admin gave you.";

export const SIGNUP_CODE_REFUSED = "This sign-up code was not accepted. It may have been used already or expired: ask the server's admin for a new one.";

export const WRONG_WORDS = "These recovery words do not match this account.";

/** Shown in Sync settings while the server says the account's recovery
 * words were not confirmed as saved. */
export const RECOVERY_REMINDER =
  "Make sure your recovery words are saved somewhere safe. Without them and your password, the server copy of your notes cannot be recovered.";

/** Said before making new recovery words. */
export const OLD_WORDS_STOP = "Your old recovery words will stop working.";

/** Typed words the server says are not the account's current ones. */
export const RECOVERY_CHANGED =
  "These are not your current recovery words. Check what you typed, or make new recovery words if they were replaced on another device.";

/** New words just made here ("I saved them") that the server says are not
 * the account's any more. */
export const NEW_WORDS_NOT_TAKEN =
  "The server did not take these new words: new recovery words were made on another device since, so they were forgotten. Type in your current recovery words, or make new ones.";

/** New words made on this device whose answer was lost. */
export const UNVERIFIED_WORDS =
  "New recovery words were made on this device, but the server may not have taken them. Keep your old recovery words until these are confirmed. To use these, write them down and type them in to check that the server has them, or make new recovery words.";

/** Unverified words the server says are not the account's. */
export const UNVERIFIED_NOT_TAKEN =
  "These new words are not your current recovery words, so they were forgotten. Your old recovery words still work, unless new ones were made on another device since.";

/** The log-in form, when a log-in failed and the server was restored from a
 * backup since this folder last synced. */
export const RESTORE_HINT = "This server was restored from a backup. If you changed your password since, try your earlier password.";

/** A member whose account an admin deleted. */
export const DELETED_MEMBER = "This member's account was deleted from the server";

/** A retention period the admin section can change. */
export type RetentionField = "retentionDays" | "deletedRetentionDays";

/** What deleting an account removes, as the admin's app can tell it. */
export interface DeleteView {
  /** `name` is null when the admin is not a member and cannot read it. */
  ownedVaults: { id: string; name: string | null; members: number }[];
  memberships: number;
  devices: number;
}

/** Asked before reconnecting a vault after a server restore. */
export const RECONNECT_WARNING =
  "Only reconnect if you know this server was restored from a backup (its admin will have said so). If not, the server may be replaying old data, and reconnecting would accept it. After reconnecting, check the vault's members: a restore brings back members removed since the backup, and owners must remove them again.";

export const VAULT_GONE = new VaultGoneError().message;

/** What a password reset with the recovery words left to tell. */
export interface ResetResult {
  lostNextKeyProtection: boolean;
  nextKeyWithoutRecoveryCopy: boolean;
}

/** The notes to show after a reset, if any. */
export function resetNotes(r: ResetResult): string[] {
  const out: string[] = [];
  if (r.lostNextKeyProtection) {
    out.push(
      "Your password is reset. Lost-device protection for your existing vaults is gone; members can confirm your keys by safety code if you ever lose a device.",
    );
  }
  if (r.nextKeyWithoutRecoveryCopy) {
    out.push("Your password is reset. Protection for a lost device was set up without a recovery copy; reset again with your words later to add one.");
  }
  return out;
}

/** The 24 words as typed or pasted: one line or several, numbered or not. */
export function recoveryWordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s,;]+/)
    .map((t) => t.replace(/^\(?\d+[.):]*/, ""))
    .filter((t) => t.length > 0);
}

/** The server admin section's data, loaded afresh after each action. */
export interface AdminView {
  users: AdminUser[];
  settings: AdminSettings;
  codes: SignupCodeInfo[];
  stats: AdminStats;
}

/** Plain-language messages for server error codes. */
export function describeError(e: unknown): string {
  if (e instanceof SyncApiError) {
    switch (e.code) {
      case "network":
        return "Could not reach the sync server. Check the address and your connection.";
      case "bad_credentials":
        return "Wrong email or password.";
      case "email_taken":
        return "An account with this email already exists. Log in instead.";
      case "setup_code_required":
        return "This server is new: enter the setup code printed in its log to create the first account.";
      case "signup_closed":
        return "This server does not accept new accounts.";
      case "rate_limited":
        return "Too many attempts. Wait a minute and try again.";
      case "session_revoked":
        return "This device was signed out. Log in again.";
      case "bad_request":
        return "The server did not accept the request.";
      case "bad_signup_code":
        return SIGNUP_CODE_NEEDED;
      case "account_disabled":
        return "This account is disabled on this server. Ask the server's admin.";
      case "forbidden":
        return "Only the server's admins can do this.";
      case "self":
        return "You cannot disable your own account.";
      case "last_admin":
        return "The server needs at least one admin: make someone else an admin first.";
      case "quota_exceeded":
        return QUOTA_EXCEEDED_MESSAGE;
      case "bad_reset_token":
        return "The reset took too long. Start again.";
      case "recovery_changed":
        return RECOVERY_CHANGED;
      case "not_found":
        return "The sync server no longer has what this was about. It may have been deleted.";
      case "internal":
        return "The sync server ran into a problem. Try again later.";
    }
    return `The sync server answered with an error (${e.code}).`;
  }
  if (e instanceof TrustError) return `Sync stopped for safety: ${e.message}.`;
  if (e instanceof InviteError) return e.message;
  if (e instanceof KeyChangedError) {
    return "Someone's keys differ from the ones pinned for them earlier, so nothing was changed. Compare safety codes with them: the sync panel shows both.";
  }
  return e instanceof Error ? e.message : String(e);
}

export class SyncController {
  account = $state.raw<SyncAccount | null>(null);
  connection = $state.raw<Connection | null>(null);
  status = $state.raw<SyncStatus>({ state: "idle", role: null, pending: 0, lastSync: null, errors: [] });
  activity = $state.raw<Activity[]>([]);
  conflicts = $state.raw<ConflictCopy[]>([]);
  rejected = $state.raw<RejectedChange[]>([]);
  /** Shown once after sign-up until the user confirms they saved them. */
  recoveryWords = $state.raw<string[] | null>(null);
  /** New recovery words made on this device whose answer was lost: the
   * server may not have taken them, so they are never shown as the
   * account's words; confirming them (typed in) tells whether they work. */
  unverifiedRecoveryWords = $state.raw<string[] | null>(null);
  /** The server says the account's recovery words were not confirmed as
   * saved: Sync settings shows the reminder. */
  recoveryUnconfirmed = $state(false);
  /** New recovery words made with "Make new recovery words", shown until
   * the user says they saved them. */
  newRecoveryWords = $state.raw<string[] | null>(null);
  /** Why the last recovery words action failed. */
  recoveryError = $state<string | null>(null);
  /** A log-in failed and the server was restored since this folder last
   * synced: the log-in form says the earlier password may work. */
  restoreHint = $state(false);
  /** The server's backups, for admins (the panel's banner and the admin
   * section). */
  backup = $state.raw<BackupStatus | null>(null);
  serverUrl = $state("");
  busy = $state(false);
  error = $state<string | null>(null);
  panelOpen = $state(false);
  /** True once init() has finished. */
  ready = $state(false);
  /** Mirrors the account's state reactively (the account object is plain). */
  accountState = $state<"active" | "signed-out">("active");
  /** The engine's last verified keys (members, roles, safety codes). */
  vaultKeys = $state.raw<VaultKeys | null>(null);
  /** Keyring disagreements and changed keys, newest first. */
  sharingWarnings = $state.raw<SharingWarning[]>([]);
  /** Members' key changes after a lost device, newest first: the ones this
   * device's keyring pins followed (while syncing, in sharing calls and when
   * finishing a key change here), each shown once on this device. */
  keyNotices = $state.raw<KeyNoticeRow[]>([]);
  /** The account has no next key yet (a session from before next keys):
   * Sync settings asks for the password to protect it. */
  nextKeyMissing = $state(false);
  /** Someone else changed this account's keys in the vault: sync stopped.
   * Kept until the user signs out or the app starts again. */
  foreignKeys = $state<string | null>(null);
  /** Shared vaults whose owner has not accepted this account's new keys yet,
   * as the last key change found them. */
  keyChangePending = $state(0);
  /** The keys were replaced, but storing them on this device failed:
   * `saveNewKeys` tries again. Sync stays stopped meanwhile. */
  keysUnsaved = $state(false);
  /** Whether sync ran before the replacement whose save failed. */
  private restartUnsaved = false;
  /** The server says this account is an admin: Sync settings shows the
   * "Server admin" section. */
  isAdmin = $state(false);
  /** The admin section's data; null until loaded, and for non-admins. */
  admin = $state.raw<AdminView | null>(null);
  /** Why the last admin action or load failed. */
  adminError = $state<string | null>(null);
  /** A sign-up code just made: shown once, until dismissed or the next
   * admin action. The server keeps only its hash. */
  newSignupCode = $state.raw<NewSignupCode | null>(null);
  /** What the last "Clean up now" removed. */
  cleanUpResult = $state<string | null>(null);
  /** The server asked for a sign-up code: the sign-up form shows its field. */
  signupCodeNeeded = $state(false);
  /** Reconnecting after a server restore found the vault gone: Sync
   * settings offers to upload it as a new vault. */
  vaultGone = $state(false);
  /** The cause the last reconnect ran with. */
  private reconnectCause: RestoreCause | undefined;
  /** The account whose admin flag is known or being asked. */
  private adminCheck: { account: SyncAccount | null; done: Promise<void> } | null = null;
  /** Bumped when this window learns the recovery words' state first hand,
   * so that an older `/me` answer does not undo it. */
  private recoveryKnown = 0;

  private engine = $state.raw<SyncEngine | null>(null);
  private offEngine: (() => void)[] = [];
  private readonly stateStore: IdbSyncState;
  /** This account's keyring, loaded once signed in (null until then, or
   * while the server cannot be reached). */
  private keyring: Keyring | null = null;
  /** Emails the server reported, by user id. */
  private emails = new Map<string, string>();
  private accessListeners = new Set<(a: Access) => void>();
  private lastAccess: Access = "edit";
  /** Invites whose revocation failed here: tried again after a sync. */
  private unfinishedRevocations = new Set<string>();
  private retrying = false;
  /** Sharing warnings already shown, so a cause found again is not repeated. */
  private shownWarnings = new Set<string>();
  /** Why the last sharing call failed. */
  private lastFailure: unknown = null;
  /** Key notices already handled here, shown or seen before. */
  private noticed = new Set<string>();
  /** The engine whose ForeignKeysError is being checked against the saved
   * account: its alarm is held back meanwhile. */
  private alarmUnchecked: SyncEngine | null = null;
  /** Engines whose sign-out was checked against the saved account. */
  private signOutChecked = new WeakSet<SyncEngine>();
  /** The last check against the saved account: the next one waits for it. */
  private following: Promise<boolean> | null = null;
  /** The last save of the account to the keystore failed: the saved one is
   * older than this one and never adopted. */
  private saveFailed = false;
  /** The running engine's refresh, to show its status again. */
  private refreshEngine: (() => void) | null = null;
  private readonly initDone: Promise<void>;
  private finishInit!: () => void;

  constructor(private readonly app: TesseraApp) {
    this.stateStore = new IdbSyncState(app.vaultPath);
    this.initDone = new Promise((resolve) => (this.finishInit = resolve));
  }

  /** Whether the editor may change notes of this vault. A removed member's
   * files are their own again. */
  get access(): Access {
    if (!this.connection || this.status.state === "removed") return "edit";
    const role = this.status.role ?? this.connection.role ?? null;
    if (role === "reader") return "read";
    if (role === "pending" || (role !== "owner" && this.vaultKeys?.pendingKeys)) return "pending";
    return "edit";
  }

  /** Called whenever `access` changes. Returns an unsubscribe function. */
  onAccess(cb: (a: Access) => void): () => void {
    this.accessListeners.add(cb);
    return () => this.accessListeners.delete(cb);
  }

  private noteAccess() {
    const a = this.access;
    if (a === this.lastAccess) return;
    this.lastAccess = a;
    for (const cb of this.accessListeners) cb(a);
  }

  /** What the status icon shows. */
  get uiState(): SyncUiState {
    if (this.account && this.accountState === "signed-out") return "signed-out";
    // Only once a saved session had its chance to be restored.
    if (!this.account && this.connection && this.ready) return "log-in";
    if (this.vaultGone && this.connection) return "gone";
    if (!this.engine) return "off";
    return this.status.state;
  }

  /** Open Sync settings at the login form. */
  openLogIn(): void {
    this.panelOpen = false;
    this.app.settingsTab = "sync";
    this.app.settingsOpen = true;
  }

  private get secrets() {
    return this.app.platform.secrets;
  }

  private get device() {
    const p = this.app.platform;
    return { name: p.deviceName ?? (p.isMobile ? "Phone" : "Desktop"), platform: p.os };
  }

  /** Restore a saved session and reconnect this vault if it was connected. */
  async init(): Promise<void> {
    try {
      this.connection = await loadConnection(this.app.vaultPath);
      this.noteAccess();
      const saved = this.secrets ? await SyncAccount.savedServer(this.secrets) : null;
      this.serverUrl = this.connection?.serverUrl ?? saved ?? "";
      if (saved && this.secrets) {
        const restored = await SyncAccount.restore(new SyncApi(saved), this.secrets);
        // A key replacement or new recovery words whose answer was lost:
        // taken by the server, they are this account's now, and the words
        // show until confirmed.
        const pending = restored ? await restored.resolvePending(this.secrets).catch(() => "unknown" as const) : "none";
        if (restored && pending === "adopted") {
          // Kept pending until confirmed: a failed save takes them again
          // on the next start.
          await restored.save(this.secrets).catch(() => {});
          this.recoveryWords = restored.pendingRecoveryWords;
        }
        this.unverifiedRecoveryWords = restored?.unverifiedRecoveryWords ?? null;
        this.account = restored && (await this.withServerKeys(restored));
        if (restored && !this.account) this.error = KEYS_REPLACED_ELSEWHERE;
        this.noteAccount();
      }
      if (this.account && this.connection && this.connection.serverUrl === this.account.api.baseUrl) {
        await this.startEngine(this.connection.vaultId);
      }
      this.pinOwnVaults();
    } catch (e) {
      this.error = describeError(e);
    } finally {
      this.ready = true;
      this.finishInit();
    }
  }

  // ----- keyring -----

  /** Load this account's keyring afresh, taking in what its other devices
   * wrote. Its saves report disagreements in the panel; key changes its
   * pins followed, here or on another device, are shown once. */
  private async loadKeyring(): Promise<Keyring> {
    const account = this.account;
    if (!account) throw new Error("Log in to sync first.");
    const ring = await loadKeyring(account, (r) => this.keyringConflicts(r));
    if (this.account === account) {
      this.keyring = ring;
      void this.showNotices(pinNotices(ring, account.userId));
    }
    return ring;
  }

  private who(userId: string): string {
    return this.emails.get(userId) ?? `the user ${userId}`;
  }

  /** Show a sharing warning as a notice and in the panel, once per
   * distinct cause however often it is found again. */
  private warn(w: Omit<SharingWarning, "time">) {
    const key = warningKey(w);
    if (this.shownWarnings.has(key)) return;
    this.shownWarnings.add(key);
    this.sharingWarnings = [{ ...w, time: Date.now() }, ...this.sharingWarnings].slice(0, 50);
    this.app.notice(w.message, 10_000);
  }

  /** Tell the user about disagreements a keyring save found. */
  keyringConflicts(r: KeyringSaveResult): void {
    for (const userId of r.conflicts) {
      this.warn({
        message: `Another of your devices pinned different keys for ${this.who(userId)}. The keys pinned first were kept. Compare safety codes with them before sharing further.`,
      });
    }
    for (const vaultId of r.vaultConflicts) {
      const name = this.connection?.vaultId === vaultId ? `"${this.connection.vaultName}"` : `the vault ${vaultId}`;
      this.warn({
        message: `Another of your devices recorded a different owner for ${name}. This device's record was kept. Check with the owner before syncing it elsewhere.`,
      });
    }
  }

  /** A member's keys differ from the pinned ones (found by a sharing call
   * here): name them and show both codes. `retry` runs the call again once
   * the user confirms the new keys. */
  private keyChanged(e: KeyChangedError, keys: VaultKeys | null, keyring: Keyring | null, retry: () => Promise<unknown>) {
    const pinned = keyring?.pins.get(e.userId);
    const now = e.keys ?? keys?.members.get(e.userId);
    this.keyChangedWarning(
      e.userId,
      pinned ? safetyCode(pinned.boxPublic, pinned.signPublic) : null,
      now ? safetyCode(now.boxPublic, now.signPublic) : null,
      undefined,
      now && { userId: e.userId, keys: { boxPublic: now.boxPublic, signPublic: now.signPublic }, retry },
    );
  }

  private keyChangedWarning(userId: string, oldCode: string | null, newCode: string | null, email?: string, confirm?: KeyConfirmation) {
    const known = email ?? this.emails.get(userId);
    const who = known ? `${known} (email as reported by the server)` : `the user ${userId}`;
    this.warn({
      message: `The keys of ${who} differ from the ones pinned for them, so nothing was changed for them. Compare safety codes with them.`,
      oldCode,
      newCode,
      ...(confirm && { confirm }),
    });
  }

  /** The user compared the new safety code with the person: pin their new
   * keys, drop the warning and run again what the change stopped. */
  async confirmKeys(w: SharingWarning): Promise<void> {
    const c = w.confirm;
    if (!c) return;
    const done = await this.run(async () => {
      await pinConfirmedKeys(await this.loadKeyring(), c.userId, c.keys);
      return true;
    });
    if (!done) return;
    this.sharingWarnings = this.sharingWarnings.filter((x) => x !== w);
    // A later change of theirs is shown again.
    this.shownWarnings.delete(warningKey(w));
    await c.retry();
  }

  // ----- key notices -----

  /** Show members' key changes not shown on this device before: in the
   * panel and as a notice. Emails are looked up in `vaultIds` (by default
   * every vault of this account). Never throws. */
  private async showNotices(list: readonly KeyNotice[], vaultIds?: string[]): Promise<void> {
    if (list.length === 0) return;
    await sodiumReady();
    for (const n of [...list]) {
      const key = keyNoticeKey(n);
      if (this.noticed.has(key)) continue;
      this.noticed.add(key);
      let first = true;
      try {
        first = await markKeyNoticeSeen(key);
      } catch {
        // Not recorded: shown now, perhaps again later.
      }
      if (!first) continue;
      const email = await this.emailOf(n.userId, vaultIds);
      const row: KeyNoticeRow = {
        userId: n.userId,
        email,
        oldCode: safetyCode(n.old.boxPublic, n.old.signPublic),
        newCode: safetyCode(n.new.boxPublic, n.new.signPublic),
        at: n.at,
      };
      this.keyNotices = [row, ...this.keyNotices].slice(0, 50);
      this.app.notice(`${email ?? `The user ${n.userId}`} changed keys after losing a device. Compare safety codes with them: the sync panel shows both.`, 10_000);
    }
  }

  /** The email the server reports for a user, or null. */
  private async emailOf(userId: string, vaultIds?: string[]): Promise<string | null> {
    const account = this.account;
    if (this.emails.has(userId) || !account) return this.emails.get(userId) ?? null;
    try {
      for (const id of vaultIds ?? (await account.api.vaults()).map((v) => v.id)) {
        for (const m of await account.api.members(id)) if (typeof m.email === "string") this.emails.set(m.userId, m.email);
        if (this.emails.has(userId)) break;
      }
    } catch {
      // Named by user id instead.
    }
    return this.emails.get(userId) ?? null;
  }

  /** Whether this device may remove the user from the vault this folder
   * syncs: an owner device, and they are a member. */
  mayRemove(userId: string): boolean {
    const keys = this.vaultKeys;
    const account = this.account;
    return !!keys && !!account && keys.role === "owner" && keys.ownerId === account.userId && userId !== account.userId && keys.members.has(userId);
  }

  /** What the engine found while syncing: changed keys and keyring
   * disagreements, shown like the ones found here. */
  private async engineAlert(a: SharingAlert): Promise<void> {
    if (a.kind === "keyring-conflict") {
      this.keyringConflicts(a);
      return;
    }
    if (a.email === undefined && !this.emails.has(a.userId) && this.account) {
      try {
        for (const m of await this.account.api.members(a.vaultId)) if (typeof m.email === "string") this.emails.set(m.userId, m.email);
      } catch {
        // Named by user id instead.
      }
    }
    this.keyChangedWarning(
      a.userId,
      a.pinnedCode,
      a.newCode,
      a.email,
      a.keys && { userId: a.userId, keys: a.keys, retry: () => this.syncNow() },
    );
  }

  private async run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    this.busy = true;
    this.error = null;
    try {
      return await fn();
    } catch (e) {
      if ((e instanceof ForeignKeysError || (e instanceof SyncApiError && e.status === 401)) && (await this.followSaved(true))) {
        this.error = "This account changed in another window of this device. Try again.";
        return undefined;
      }
      if (e instanceof ForeignKeysError) this.foreignKeys = e.message;
      this.error = describeError(e);
      return undefined;
    } finally {
      this.busy = false;
    }
  }

  private api(server: string): SyncApi {
    const url = normalizeServerUrl(server);
    this.serverUrl = url;
    return new SyncApi(url);
  }

  /** `signupCode`: for a server that takes new accounts only with one
   * (`signupCodeNeeded` turns on when it says so). */
  async signUp(server: string, email: string, password: string, setupCode: string, signupCode = ""): Promise<void> {
    await this.run(async () => {
      if (password.length < 8) throw new Error("Use a password of at least 8 characters.");
      const code = signupCode.trim();
      let made: Awaited<ReturnType<typeof SyncAccount.signUp>>;
      try {
        made = await SyncAccount.signUp(this.api(server), email, password, setupCode || undefined, this.device, code ? { signupCode: code } : {});
      } catch (e) {
        if (e instanceof SyncApiError && e.code === "bad_signup_code") {
          this.signupCodeNeeded = true;
          throw new Error(code ? SIGNUP_CODE_REFUSED : SIGNUP_CODE_NEEDED, { cause: e });
        }
        throw e;
      }
      this.signupCodeNeeded = false;
      this.account = made.account;
      this.accountState = "active";
      this.keyring = null;
      this.recoveryWords = made.recoveryWords;
      this.noteAccount();
      await this.persistAccount();
      await this.refreshAdmin();
    });
  }

  /** The user saved the words shown (`recoveryWords`): tell the server, so
   * the reminder does not show, and stop keeping them on this device. When
   * the server cannot be told, the reminder says so later. */
  async confirmRecoverySaved(): Promise<void> {
    const words = this.recoveryWords;
    const account = this.account;
    if (!account) {
      this.recoveryWords = null;
      return;
    }
    if (words) {
      // The words stay on screen until the server answered, so the reminder
      // does not flash up meanwhile.
      this.busy = true;
      try {
        await account.recoveryConfirm(words, this.secrets);
        if (this.account === account) this.recoveryConfirmed(true);
      } catch {
        // The reminder stays, as the server says.
      } finally {
        this.busy = false;
      }
    }
    if (this.recoveryWords === words) this.recoveryWords = null;
    // Saved: no longer kept on this device to show again.
    if (account.pendingRecoveryWords && this.secrets) await account.forgetPendingRecovery(this.secrets).catch(() => {});
    if (this.account === account) this.unverifiedRecoveryWords = account.unverifiedRecoveryWords;
  }

  /** What this window learnt first hand about the recovery words. */
  private recoveryConfirmed(confirmed: boolean) {
    this.recoveryKnown++;
    this.recoveryUnconfirmed = !confirmed;
  }

  /** "I have them saved": the user typed the recovery words (or the
   * unverified ones) in, and the server checks they are the account's
   * current ones. False, with `recoveryError` saying why, when not. */
  async confirmRecoveryWords(text: string): Promise<boolean> {
    const account = this.account;
    if (!account) return false;
    this.recoveryError = null;
    const list = recoveryWordsOf(text);
    if (list.length !== 24) {
      this.recoveryError = "Enter all 24 recovery words.";
      return false;
    }
    try {
      recoveryKeyFromWords(list);
    } catch {
      this.recoveryError = WRONG_WORDS;
      return false;
    }
    const unverified = account.unverifiedRecoveryWords?.join(" ") === list.join(" ");
    this.busy = true;
    try {
      await account.recoveryConfirm(list, this.secrets);
      if (this.account !== account) return false;
      this.recoveryConfirmed(true);
      return true;
    } catch (e) {
      if (this.account !== account) return false;
      const changed = e instanceof SyncApiError && e.code === "recovery_changed";
      this.recoveryError = changed && unverified ? UNVERIFIED_NOT_TAKEN : describeError(e);
      return false;
    } finally {
      this.busy = false;
      // Confirmed or refused, words kept pending equal to these are gone.
      if (this.account === account) this.unverifiedRecoveryWords = account.unverifiedRecoveryWords;
    }
  }

  /** "Make new recovery words": replaces every recovery copy, so the old
   * words stop working (`OLD_WORDS_STOP`), and shows the new ones in
   * `newRecoveryWords` until `confirmNewRecoveryWords`. */
  async makeNewRecoveryWords(password: string): Promise<boolean> {
    const account = this.account;
    if (!account) return false;
    this.recoveryError = null;
    this.busy = true;
    const held = b64u(account.keys.signPublic);
    let stale = false;
    try {
      const words = await account.recoveryReplace(password, this.secrets);
      if (this.account !== account) return false;
      this.newRecoveryWords = words;
      this.recoveryConfirmed(false);
      return true;
    } catch (e) {
      if (this.account !== account) return false;
      stale = e instanceof KeysReplacedError;
      this.recoveryError =
        e instanceof SyncApiError && e.code === "bad_credentials" ? "Wrong password." : stale ? KEYS_REPLACED_ELSEWHERE : describeError(e);
      return false;
    } finally {
      this.busy = false;
      if (this.account === account) {
        this.unverifiedRecoveryWords = account.unverifiedRecoveryWords;
        // A key replacement made here whose answer was lost turned out
        // taken: its keys are this account's now (stored already), so the
        // vaults move to them and sync goes on with them.
        if (b64u(account.keys.signPublic) !== held) await this.keysTaken(account);
      }
      // The server holds other keys: another window of this device may
      // have stored them.
      if (stale && this.account === account && (await this.followSaved(true)) && this.account) this.recoveryError = KEYS_TAKEN_FROM_WINDOW;
    }
  }

  /** The account took the keys of a key replacement made here (see
   * `makeNewRecoveryWords`): as after `lostDevice`, store them, move the
   * vaults and sync again. */
  private async keysTaken(account: SyncAccount): Promise<void> {
    const restart = this.engine !== null;
    await this.stopEngine();
    this.keyring = null;
    this.foreignKeys = null;
    this.noteAccount();
    try {
      await this.storeNewKeys(account, restart);
    } catch (e) {
      if (this.account === account) this.error = describeError(e);
    }
  }

  /** "I saved them", for the words just made: the server is told they are
   * saved. On a failure they stay shown, with `recoveryError`, unless the
   * server says they are not the account's words any more (new ones made
   * elsewhere since): then they are forgotten, and the reminder offers its
   * start options again (`NEW_WORDS_NOT_TAKEN`). */
  async confirmNewRecoveryWords(): Promise<boolean> {
    const account = this.account;
    const words = this.newRecoveryWords;
    if (!account || !words) return false;
    this.recoveryError = null;
    this.busy = true;
    try {
      await account.recoveryConfirm(words, this.secrets);
      if (this.account !== account) return false;
      this.newRecoveryWords = null;
      this.recoveryConfirmed(true);
      return true;
    } catch (e) {
      if (this.account !== account) return false;
      if (e instanceof SyncApiError && e.code === "recovery_changed") {
        this.newRecoveryWords = null;
        this.recoveryConfirmed(false);
        this.recoveryError = NEW_WORDS_NOT_TAKEN;
      } else {
        this.recoveryError = describeError(e);
      }
      return false;
    } finally {
      this.busy = false;
      if (this.account === account) this.unverifiedRecoveryWords = account.unverifiedRecoveryWords;
    }
  }

  async logIn(server: string, email: string, password: string): Promise<void> {
    this.restoreHint = false;
    const restored = this.account?.serverRestored === true;
    const done = await this.run(async () => {
      await this.stopEngine();
      this.account = await SyncAccount.logIn(this.api(server), email, password, this.device);
      this.accountState = "active";
      this.keyring = null;
      this.foreignKeys = null;
      this.keysUnsaved = false;
      this.noteAccount();
      await this.persistAccount();
      await this.refreshAdmin();
      if (this.connection && this.connection.serverUrl === this.account.api.baseUrl) {
        await this.startEngine(this.connection.vaultId);
      }
      this.pinOwnVaults();
      return true;
    });
    if (!done) this.restoreHint = restored || (await this.restoredSinceSynced(server));
  }

  /** Whether the server was restored from a backup since this folder last
   * synced with it: its generation, which needs no session, differs from
   * the one the folder's sync state holds. False when that cannot be told. */
  private async restoredSinceSynced(server: string): Promise<boolean> {
    const c = this.connection;
    try {
      const url = normalizeServerUrl(server);
      if (!c || c.serverUrl !== url) return false;
      const st = await this.stateStore.load(c.vaultId);
      if (!st?.generation) return false;
      const { generation } = await new SyncApi(url).health();
      return generation !== undefined && generation !== "" && generation !== st.generation;
    } catch {
      return false;
    }
  }

  /** "Forgot password?": set a new password with the 24 recovery words,
   * which signs out every other device of the account, and log in here
   * with it. The keys stay the same. Returns what is left to tell, or null
   * when it failed (`error` says why). */
  async recover(server: string, email: string, words: string, newPassword: string): Promise<ResetResult | null> {
    const result = await this.run(async () => {
      const list = recoveryWordsOf(words);
      if (list.length !== 24) throw new Error("Enter all 24 recovery words.");
      try {
        recoveryKeyFromWords(list);
      } catch {
        // A typo or a word not in the list: told like words of another account.
        throw new Error(WRONG_WORDS);
      }
      const account = await SyncAccount.recover(this.api(server), email, list, newPassword, this.device);
      await this.stopEngine();
      this.account = account;
      this.accountState = "active";
      this.keyring = null;
      this.foreignKeys = null;
      this.keysUnsaved = false;
      this.noteAccount();
      await this.persistAccount();
      await this.refreshAdmin();
      if (this.connection && this.connection.serverUrl === account.api.baseUrl) await this.startEngine(this.connection.vaultId);
      this.pinOwnVaults();
      return { lostNextKeyProtection: account.lostNextKeyProtection, nextKeyWithoutRecoveryCopy: account.nextKeyWithoutRecoveryCopy };
    });
    return result ?? null;
  }

  /** In the background, once signed in: pin this account's own vaults that
   * verify without a pin (made before keyrings recorded them), so that no
   * invite can later name another owner for them. An account with a
   * verified next key also moves every vault, connected here or not, to its
   * keys (`finishKeyChange`, which pins on the way and changes nothing in a
   * vault that needs nothing): a vault still on earlier keys after a
   * replacement, and a vault from before next keys, which gets the
   * account's commitment. A failure waits for the next sign-in or listing. */
  private pinOwnVaults(): void {
    const account = this.account;
    if (!account) return;
    void this.loadKeyring()
      .then(async (keyring) => {
        if (!account.nextSignHash) {
          await verifyListedVaults(account.api, account, keyring);
          return;
        }
        const notices: KeyNotice[] = [];
        try {
          await finishKeyChange(account.api, account, notices, keyring);
        } finally {
          await this.showNotices(notices);
        }
      })
      .catch(() => {});
  }

  private async persistAccount() {
    if (!this.account || !this.secrets) return;
    try {
      await this.account.save(this.secrets);
      this.saveFailed = false;
    } catch (e) {
      this.saveFailed = true;
      throw e;
    }
  }

  /** The account saved on this device, compared with the one in memory:
   * "same" (or nothing to compare), "gone", or the saved one when another
   * window of this device replaced the keys or logged in again. "gone" when
   * nothing is saved, or, only after a refusal of this account's keys or
   * session (`auth`), when another account or server is saved: any other
   * error leaves a window signed in to another account as it is. */
  private async savedAccount(current: SyncAccount, auth: boolean): Promise<"same" | "gone" | SyncAccount> {
    const secrets = this.secrets;
    if (!secrets || this.saveFailed) return "same";
    const server = await SyncAccount.savedServer(secrets);
    if (server === null) return "gone";
    if (server !== current.api.baseUrl) return auth ? "gone" : "same";
    const saved = await SyncAccount.restore(new SyncApi(server), secrets);
    if (!saved) return "gone";
    if (saved.userId !== current.userId) return auth ? "gone" : "same";
    const same =
      equalBytes(saved.keys.signPublic, current.keys.signPublic) &&
      equalBytes(saved.keys.boxPublic, current.keys.boxPublic) &&
      saved.api.token === current.api.token;
    return same ? "same" : saved;
  }

  /** `account`, restored from this device, when the server holds its keys;
   * the saved account when another window stored newer keys meanwhile that
   * the server holds; null when the keys were replaced and never stored
   * here (a session survives a replacement made with it). Offline or
   * signed out, `account` as it is: the engine reports that. */
  private async withServerKeys(account: SyncAccount): Promise<SyncAccount | null> {
    let me;
    try {
      me = await account.api.me();
    } catch {
      return account;
    }
    if (me.signPublic === b64u(account.keys.signPublic)) return account;
    const saved = this.secrets ? await SyncAccount.restore(new SyncApi(account.api.baseUrl), this.secrets) : null;
    return saved && saved.userId === account.userId && me.signPublic === b64u(saved.keys.signPublic) ? saved : null;
  }

  /** Something another window of this device could explain went wrong: it
   * may have replaced this account's keys (a lost device) or logged in or
   * out again. Follows the saved account: a newer one is adopted and sync
   * starts again quietly; with none saved, the folder asks to log in.
   * Returns whether it did either; false when the saved account is the one
   * in memory. `auth`: the server refused this account's keys or session
   * (ForeignKeysError, 401). Checks run one after another. */
  private followSaved(auth: boolean): Promise<boolean> {
    const next = (this.following ?? Promise.resolve(false)).catch(() => false).then(() => this.adoptSaved(auth));
    this.following = next;
    return next;
  }

  private async adoptSaved(auth: boolean): Promise<boolean> {
    const account = this.account;
    if (!account) return false;
    let saved: Awaited<ReturnType<SyncController["savedAccount"]>>;
    try {
      saved = await this.savedAccount(account, auth);
    } catch {
      return false;
    }
    if (this.account !== account) return true;
    if (saved === "same") return false;
    await this.stopEngine();
    this.keyring = null;
    this.alarmUnchecked = null;
    if (saved === "gone") {
      this.account = null;
      this.noteAccount();
      return true;
    }
    const checked = await this.withServerKeys(saved);
    if (this.account !== account) return true;
    if (!checked) {
      this.account = null;
      this.error = KEYS_REPLACED_ELSEWHERE;
      this.noteAccount();
      return true;
    }
    this.account = checked;
    this.accountState = "active";
    this.noteAccount();
    const c = this.connection;
    if (c && c.serverUrl === checked.api.baseUrl) {
      try {
        await this.startEngine(c.vaultId);
      } catch (e) {
        this.error = describeError(e);
      }
    }
    return true;
  }

  /** An engine stopped with ForeignKeysError: the alarm shows only when the
   * saved account still holds the keys in memory. */
  private async foreignKeysFound(engine: SyncEngine, e: ForeignKeysError): Promise<void> {
    if (await this.followSaved(true)) return;
    if (this.engine !== engine) return;
    this.alarmUnchecked = null;
    this.foreignKeys = e.message;
    this.refreshEngine?.();
  }

  private noteAccount() {
    this.nextKeyMissing = !!this.account && !this.account.nextSignHash;
    void this.refreshAdmin();
  }

  /** Register a next key for an account that has none, so that a lost
   * device can later be cut off. */
  async protectAccount(password: string): Promise<void> {
    const account = this.account;
    if (!account) return;
    await this.run(async () => {
      await account.commitNextKey(password);
      if (this.account !== account) return;
      this.noteAccount();
      await this.persistAccount();
      // The vaults from before the commitment get it now.
      this.pinOwnVaults();
    });
  }

  /** "I lost a device": replace this account's keys and password, which
   * signs out every other device, then move every vault this account is in
   * to the new keys. The new recovery words show until the user confirms
   * they saved them. The engine stops meanwhile and starts again after. */
  async lostDevice(current: string, next: string): Promise<void> {
    const account = this.account;
    if (!account) return;
    await this.run(async () => {
      if (next.length < 8) throw new Error("Use a new password of at least 8 characters.");
      if (next === current) throw new Error("The new password must differ from the current one.");
      const restart = this.engine !== null;
      await this.stopEngine();
      try {
        // Own vaults that verify with the current keys are pinned first: after
        // the replacement their chains name a previous key, which anchors
        // only through a pin.
        await verifyListedVaults(account.api, account, await this.loadKeyring());
        const { recoveryWords } = await account.replaceKeys(current, next, keyringSeen(account), this.secrets);
        this.recoveryWords = recoveryWords;
        this.noteAccount();
      } catch (e) {
        // Nothing changed: sync goes on with the keys it had.
        await this.restartAfterKeys(account, restart).catch(() => {});
        if (e instanceof SyncApiError && e.code === "bad_credentials") throw new Error("The current password is wrong.", { cause: e });
        throw e;
      }
      // Saved at once: the keys on this device must be the new ones.
      await this.storeNewKeys(account, restart);
    });
  }

  /** Store the replaced keys on this device, then move the vaults and start
   * syncing again. A failed save stops there, with sync stopped, until
   * `saveNewKeys` succeeds: a vault moved meanwhile would raise the alarm
   * at the next start, with the old keys still stored. */
  private async storeNewKeys(account: SyncAccount, restart: boolean): Promise<void> {
    try {
      await this.persistAccount();
    } catch {
      this.keysUnsaved = true;
      this.restartUnsaved = restart;
      throw new Error(KEYS_UNSAVED);
    }
    this.keysUnsaved = false;
    let failure: { e: unknown } | null = null;
    try {
      await this.finish(account);
    } catch (e) {
      failure = { e };
    }
    try {
      await this.restartAfterKeys(account, restart);
    } catch (e) {
      // Reported unless something failed first.
      failure ??= { e };
    }
    if (failure) throw failure.e;
  }

  private async restartAfterKeys(account: SyncAccount, restart: boolean): Promise<void> {
    const c = this.connection;
    if (restart && !this.engine && this.account === account && c && c.serverUrl === account.api.baseUrl) await this.startEngine(c.vaultId);
  }

  /** Try again to store keys whose save failed after `lostDevice`, then
   * finish as it would have. */
  async saveNewKeys(): Promise<void> {
    const account = this.account;
    if (!account || !this.keysUnsaved) return;
    await this.run(() => this.storeNewKeys(account, this.restartUnsaved));
  }

  /** Move every vault this account is in to its current keys again: after
   * `lostDevice` stopped partway. Safe to run at any time. */
  async finishKeys(): Promise<void> {
    const account = this.account;
    if (!account) return;
    await this.run(() => this.finish(account));
  }

  private async finish(account: SyncAccount): Promise<void> {
    // The replacement re-encrypted the keyring: never an instance from before.
    this.keyring = null;
    const keyring = await this.loadKeyring();
    const notices: KeyNotice[] = [];
    try {
      const { pending, warnings } = await finishKeyChange(account.api, account, notices, keyring);
      this.keyChangePending = pending;
      for (const message of warnings) this.warn({ message });
    } finally {
      await this.showNotices(notices);
    }
  }

  async logOut(): Promise<void> {
    await this.run(async () => {
      await this.stopEngine();
      if (this.account) {
        if (this.secrets) await this.account.logOut(this.secrets);
        else await this.account.api.logout().catch(() => {});
      }
      this.account = null;
      this.keyring = null;
      this.recoveryWords = null;
      this.unverifiedRecoveryWords = null;
      this.newRecoveryWords = null;
      this.recoveryError = null;
      this.foreignKeys = null;
      this.keysUnsaved = false;
      this.vaultGone = false;
      this.noteAccount();
    });
  }

  async remoteVaults(): Promise<RemoteVault[]> {
    const account = this.account;
    if (!account) return [];
    return (
      (await this.run(async () => {
        const keyring = await this.loadKeyring();
        const out: RemoteVault[] = [];
        // Own vaults that verify without a pin are pinned on the way.
        for (const { summary: v, keys } of await verifyListedVaults(account.api, account, keyring)) {
          let name = "(vault that could not be verified)";
          try {
            if (keys) name = decryptVaultName(keys, v.encName);
          } catch {
            // Shown as not verified.
          }
          out.push({ id: v.id, name, role: v.role });
        }
        return out;
      })) ?? []
    );
  }

  async connectNew(name: string): Promise<void> {
    const account = this.account;
    if (!account) return;
    const vaultName = name.trim() || this.app.name;
    await this.run(async () => {
      const keyring = await this.loadKeyring();
      await connectNewVault({
        vault: this.app.vault,
        api: account.api,
        account,
        keyring,
        keyringSeen: keyringSeen(account),
        state: this.stateStore,
        deviceName: this.device.name,
        options: DEFAULT_SYNC_OPTIONS,
        name: vaultName,
        beforeStart: (engine, vaultId) =>
          this.adopt(engine, { serverUrl: account.api.baseUrl, vaultId, vaultName, options: DEFAULT_SYNC_OPTIONS }),
      });
    });
  }

  async connectExisting(vault: RemoteVault): Promise<void> {
    const account = this.account;
    if (!account) return;
    await this.run(async () => {
      const keyring = await this.loadKeyring();
      await connectExistingVault({
        vault: this.app.vault,
        api: account.api,
        account,
        keyring,
        keyringSeen: keyringSeen(account),
        state: this.stateStore,
        deviceName: this.device.name,
        options: DEFAULT_SYNC_OPTIONS,
        vaultId: vault.id,
        beforeStart: (engine) =>
          this.adopt(engine, { serverUrl: account.api.baseUrl, vaultId: vault.id, vaultName: vault.name, options: DEFAULT_SYNC_OPTIONS }),
      });
    });
  }

  /** Stop syncing this folder. Files stay as they are. */
  async disconnect(): Promise<void> {
    await this.run(async () => {
      await this.stopEngine();
      if (this.connection) await this.stateStore.forget(this.connection.vaultId);
      await saveConnection(this.app.vaultPath, null);
      this.connection = null;
      this.vaultGone = false;
      this.noteAccess();
    });
  }

  /** Keep the connection and follow the engine, before its first sync
   * starts: an app closed during that sync still has the folder connected,
   * and the sync shows its progress. */
  private async adopt(engine: SyncEngine, c: Connection) {
    await saveConnection(this.app.vaultPath, c);
    this.connection = c;
    this.noteAccess();
    this.watch(engine);
  }

  /** Start syncing this folder. Keys and the keyring load inside the
   * engine on every cycle, so it starts (showing "offline") even when the
   * server cannot be reached. */
  private async startEngine(vaultId: string) {
    await this.stopEngine();
    this.vaultGone = false;
    const account = this.account!;
    const c = this.connection!;
    const engine = new SyncEngine({
      vault: this.app.vault,
      api: account.api,
      account,
      vaultId,
      ...(this.keyring ? { keyring: this.keyring } : {}),
      useKeyring: true,
      keyringSeen: keyringSeen(account),
      state: this.stateStore,
      deviceName: this.device.name,
      options: c.options ?? DEFAULT_SYNC_OPTIONS,
    });
    this.watch(engine);
    await engine.start();
  }

  private watch(engine: SyncEngine) {
    for (const off of this.offEngine.splice(0)) off();
    this.engine = engine;
    const refresh = () => {
      if (this.engine !== engine) return;
      const status = engine.status;
      // A ForeignKeysError not checked yet shows as a sync in progress, so no
      // alarm flashes up for keys another window replaced.
      this.status =
        this.alarmUnchecked === engine
          ? { ...status, state: "syncing", errors: status.errors.filter((x) => x.message !== FOREIGN_KEYS) }
          : { ...status };
      if (status.state === "signed-out") {
        this.accountState = "signed-out";
        if (!this.signOutChecked.has(engine)) {
          this.signOutChecked.add(engine);
          void this.followSaved(true);
        }
      }
      this.activity = [...engine.activity];
      this.conflicts = [...engine.conflicts];
      this.rejected = [...engine.rejected];
      this.vaultKeys = engine.keys;
      const role = engine.status.role;
      const c = this.connection;
      if (role && c && c.vaultId === engine.vaultId && c.role !== role) {
        this.connection = { ...c, role };
        void saveConnection(this.app.vaultPath, this.connection).catch(() => {});
      }
      this.noteAccess();
      // The engine's own, then those its keyring holds from other devices.
      const ring = engine.keyring;
      const self = this.account?.userId;
      void this.showNotices([...engine.keyNotices, ...(ring && self ? pinNotices(ring, self) : [])], [engine.vaultId]);
      if (engine.status.state === "idle" && this.unfinishedRevocations.size > 0) void this.retryRevocations();
    };
    this.offEngine.push(
      engine.on("status", refresh),
      engine.on("activity", refresh),
      engine.on("error", (e) => {
        if (this.engine === engine) {
          // The alarm, shown until the user signs out or starts the app
          // again, unless another window replaced the keys. Other errors
          // may come from that too (a keyring this window cannot open).
          if (e instanceof ForeignKeysError) {
            this.alarmUnchecked = engine;
            void this.foreignKeysFound(engine, e);
          } else void this.followSaved(false);
        }
        refresh();
      }),
      engine.on("options", (o) => {
        if (this.engine === engine) this.followOptions(engine, o as SyncOptions);
      }),
      engine.on("sharing", (a) => {
        if (this.engine === engine) void this.engineAlert(a as SharingAlert);
      }),
      // The running app takes in settings sync wrote.
      followConfigWrites(engine, this.app.config),
    );
    // Found before this controller listened (the first sync of a connect).
    for (const a of engine.alerts) void this.engineAlert(a);
    this.refreshEngine = refresh;
    refresh();
  }

  private async stopEngine() {
    for (const off of this.offEngine.splice(0)) off();
    const e = this.engine;
    this.engine = null;
    this.vaultKeys = null;
    this.noteAccess();
    await e?.stop();
  }

  syncNow(): Promise<void> {
    return this.engine?.syncNow() ?? Promise.resolve();
  }

  /** Upload what is queued before the app closes, for at most `ms`. */
  async flush(ms = 3000): Promise<void> {
    if (!this.engine) return;
    await Promise.race([this.engine.syncNow(), new Promise((r) => setTimeout(r, ms))]);
  }

  async devices(): Promise<DeviceInfo[]> {
    const account = this.account;
    if (!account) return [];
    return (await this.run(() => account.api.devices())) ?? [];
  }

  async signOutDevice(id: string): Promise<void> {
    const account = this.account;
    if (!account) return;
    await this.run(() => account.api.deleteDevice(id));
  }

  // ----- sharing -----

  /** Join the vault of an invite this account just accepted, in this
   * folder: `account` becomes this folder's account if it has none (or
   * another), and `keyring` (holding the new owner pin) its keyring. */
  async joinAccepted(account: SyncAccount, keyring: Keyring, vault: { id: string; name: string }): Promise<boolean> {
    await this.initDone;
    const same = this.account && this.account.userId === account.userId && this.account.api.baseUrl === account.api.baseUrl;
    if (!same) {
      await this.stopEngine();
      this.account = account;
      this.accountState = "active";
      this.serverUrl = account.api.baseUrl;
      this.noteAccount();
    }
    this.keyring = keyring;
    if (this.connection) {
      if (this.connection.vaultId === vault.id && this.connection.serverUrl === account.api.baseUrl) {
        if (!this.engine) await this.run(() => this.startEngine(vault.id));
        return true;
      }
      this.error = "This folder already syncs with another vault. Choose another folder.";
      return false;
    }
    await this.connectExisting({ id: vault.id, name: vault.name, role: "pending" });
    const connected = this.connection as Connection | null;
    return connected?.vaultId === vault.id;
  }

  /** Run a sharing call with the engine's verified keys and a freshly
   * loaded keyring. A head that moved meanwhile syncs and tries once more.
   * Afterwards the engine syncs, so its keys show the change. */
  private async sharing<T>(fn: (c: { account: SyncAccount; keyring: Keyring; keys: VaultKeys }) => Promise<T>): Promise<T | undefined> {
    const engine = this.engine;
    const account = this.account;
    if (!engine || !account) {
      this.error = "This folder does not sync with a vault.";
      return undefined;
    }
    this.lastFailure = null;
    const result = await this.run(async () => {
      let keyring: Keyring | null = null;
      const attempt = (ring: Keyring) => {
        const keys = engine.keys;
        if (!keys) throw new Error("This vault's keys have not loaded yet. Sync first.");
        return fn({ account, keyring: ring, keys });
      };
      try {
        keyring = await this.loadKeyring();
        try {
          return await attempt(keyring);
        } catch (e) {
          if (!(e instanceof SyncApiError && e.code === "stale")) throw e;
          await engine.syncNow();
          return await attempt(keyring);
        }
      } catch (e) {
        this.lastFailure = e;
        if (e instanceof KeyChangedError) this.keyChanged(e, engine.keys, keyring, () => this.sharing(fn));
        throw e;
      }
    });
    if (this.engine === engine) await engine.syncNow();
    return result;
  }

  /** The vault's members from the verified chain, with the emails the
   * server reports, those waiting to be added, and (for the owner) the open
   * invites from the keyring. Null while the keys have not loaded. */
  async members(): Promise<MembersView | null> {
    const engine = this.engine;
    const account = this.account;
    const keys = engine?.keys;
    if (!engine || !account || !keys) return null;
    let listed: MemberInfo[] = [];
    try {
      listed = await account.api.members(keys.vaultId);
    } catch {
      // Emails are only a help: the list stands without them.
    }
    for (const m of listed) if (typeof m.email === "string") this.emails.set(m.userId, m.email);
    const deleted = new Set(listed.filter((m) => m.deleted === true).map((m) => m.userId));
    const members: MemberRow[] = [...keys.members].map(([userId, m]) => ({
      userId,
      email: this.emails.get(userId) ?? null,
      role: m.role,
      safetyCode: safetyCode(m.boxPublic, m.signPublic),
      self: userId === account.userId,
      deleted: deleted.has(userId),
    }));
    for (const m of listed) {
      if (m.status !== "pending" || keys.members.has(m.userId)) continue;
      members.push({ userId: m.userId, email: m.email ?? null, role: "pending", safetyCode: null, self: m.userId === account.userId, deleted: m.deleted === true });
    }
    const rank = { owner: 0, editor: 1, reader: 2, pending: 3 };
    members.sort((a, b) => rank[a.role] - rank[b.role] || (a.email ?? "").localeCompare(b.email ?? ""));

    const isOwner = keys.role === "owner" && keys.ownerId === account.userId;
    const invites: InviteRow[] = [];
    if (isOwner) {
      const keyring = await this.loadKeyring().catch(() => this.keyring);
      const accepted = new Set<string>();
      try {
        for (const i of await account.api.listInvites(keys.vaultId)) if (i.status === "accepted") accepted.add(i.id);
      } catch {
        // Shown as open until the server answers.
      }
      for (const [id, i] of keyring?.invites ?? []) {
        if (i.vaultId !== keys.vaultId) continue;
        if (i.revoking) this.unfinishedRevocations.add(id);
        const revoking = !!i.revoking || this.unfinishedRevocations.has(id);
        invites.push({ id, role: i.role, expiresAt: i.expiresAt, accepted: accepted.has(id) || !!i.accepted, revoking });
      }
      invites.sort((a, b) => a.expiresAt - b.expiresAt);
    }
    return { isOwner, members, invites };
  }

  /** Make an invite link for the role. Shown once, never stored here. */
  async createInviteLink(role: InviteRole): Promise<string | null> {
    const name = this.connection?.vaultName ?? this.app.name;
    const link = await this.sharing(({ account, keyring, keys }) => createInvite(account.api, account, keyring, keys, name, role));
    return link ?? null;
  }

  async setRole(userId: string, role: "editor" | "reader"): Promise<void> {
    await this.sharing(({ account, keys }) => changeRole(account.api, account, keys, userId, role));
  }

  /** Run `fn` with a list for the key-change notices it raises, shown
   * (`keyNotices`) even when it throws. */
  private async noting<T>(fn: (notices: KeyNotice[]) => Promise<T>): Promise<T> {
    const notices: KeyNotice[] = [];
    try {
      return await fn(notices);
    } finally {
      await this.showNotices(notices, this.engine ? [this.engine.vaultId] : undefined);
    }
  }

  async removeMember(userId: string): Promise<void> {
    await this.sharing(({ account, keyring, keys }) =>
      this.noting((notices) => removeMember(account.api, account, keyring, keys, userId, notices)),
    );
  }

  async makeOwner(userId: string): Promise<void> {
    await this.sharing(({ account, keyring, keys }) =>
      this.noting((notices) => transferOwnership(account.api, account, keyring, keys, userId, notices)),
    );
  }

  /** Revoke an invite. If it does not finish, the keyring keeps it marked
   * and it is tried again after the next sync. */
  async revokeInvite(inviteId: string): Promise<boolean> {
    this.unfinishedRevocations.add(inviteId);
    const done = await this.sharing(async ({ account, keyring, keys }) => {
      try {
        await this.noting((notices) => revokeInvite(account.api, account, keyring, keys, inviteId, notices));
      } catch (e) {
        // Retrying cannot help until the keys are sorted out with that
        // person. Dropped before the sync that follows, so that sync neither
        // retries it nor shows it as being revoked.
        if (e instanceof KeyChangedError || e instanceof InviteAlreadyJoinedError) this.unfinishedRevocations.delete(inviteId);
        throw e;
      }
      return true;
    });
    if (this.lastFailure instanceof InviteAlreadyJoinedError) {
      // Revoked, but too late for whoever joined with it.
      this.unfinishedRevocations.delete(inviteId);
      this.error = this.alreadyJoined(this.lastFailure);
    } else if (done || this.lastFailure instanceof KeyChangedError) {
      this.unfinishedRevocations.delete(inviteId);
    } else if (this.error) {
      this.error = `${this.error} The revocation will be retried.`;
    }
    return !!done;
  }

  private alreadyJoined(e: InviteAlreadyJoinedError): string {
    const names = e.userIds.map((id) => this.who(id)).join(", ");
    return `The invite is revoked, but ${names} already joined with it and kept access. Remove them from the members to take it away.`;
  }

  private async retryRevocations(): Promise<void> {
    const engine = this.engine;
    const account = this.account;
    const keys = engine?.keys;
    if (this.retrying || !engine || !account || !keys || keys.role !== "owner") return;
    this.retrying = true;
    try {
      const keyring = await this.loadKeyring();
      for (const id of [...this.unfinishedRevocations]) {
        const stored = keyring.invites.get(id);
        if (!stored || stored.vaultId !== keys.vaultId) {
          this.unfinishedRevocations.delete(id);
          continue;
        }
        try {
          await this.noting((notices) => revokeInvite(account.api, account, keyring, engine.keys ?? keys, id, notices));
          this.unfinishedRevocations.delete(id);
        } catch (e) {
          if (e instanceof KeyChangedError) {
            this.keyChanged(e, engine.keys, keyring, () => this.revokeInvite(id));
            this.unfinishedRevocations.delete(id);
          }
          if (e instanceof InviteAlreadyJoinedError) {
            this.unfinishedRevocations.delete(id);
            this.warn({ message: this.alreadyJoined(e) });
            continue;
          }
          break;
        }
      }
    } catch {
      // Offline or refused: the next sync tries again.
    } finally {
      this.retrying = false;
    }
  }

  // ----- history and deleted files -----

  /** The engine's verified keys: history is checked against these only,
   * never against keys loaded some other way. */
  get loadedKeys(): VaultKeys | null {
    return this.engine?.keys ?? null;
  }

  private historySource() {
    const account = this.account;
    const keys = this.loadedKeys;
    if (!account || !keys) throw new Error(KEYS_NOT_LOADED);
    return { account, keys };
  }

  private versionRow(keys: VaultKeys, v: VersionEntry): VersionRow {
    const author = v.verified ? keys.membersAt.get(v.change.membershipVersion)?.get(v.author.userId) : undefined;
    return { ...v, safetyCode: author ? safetyCode(author.boxPublic, author.signPublic) : null };
  }

  /** The server's versions of the file at `path`, newest first; null for a
   * file never synced. */
  async history(path: string): Promise<VersionRow[] | null> {
    const { account, keys } = this.historySource();
    const fileId = this.engine!.fileIdOf(path);
    if (!fileId) return null;
    const versions = await fileVersions(account.api, account, keys, fileId);
    return versions.reverse().map((v) => this.versionRow(keys, v));
  }

  /** Deleted files, the most recently deleted first. */
  async deleted(): Promise<DeletedRow[]> {
    const { account, keys } = this.historySource();
    const list = await deletedFiles(account.api, account, keys);
    return list
      .sort((a, b) => b.deletedAt - a.deletedAt)
      .map((d) => ({ ...d, deletion: this.versionRow(keys, d.deletion) }));
  }

  versionContent(entry: VersionEntry): Promise<Uint8Array> {
    const { account, keys } = this.historySource();
    return readVersion(account.api, keys, entry);
  }

  private checkMayRestore() {
    const access = this.access;
    if (access !== "edit") throw new Error(ACCESS_NOTICE[access]);
  }

  /** Where a restore over `file` will keep what it holds now. */
  async keptWhere(file: TFile): Promise<string> {
    const current = this.app.vault.getFileByPath(file.path);
    if (!current) return "";
    const text = textOf(new Uint8Array(await this.app.vault.readBinary(current)));
    return text !== null && this.app.recovery
      ? "The current content is first saved as a file recovery snapshot on this device, or, if that fails, as a copy in the vault's .trash folder."
      : "The current content is first copied to the vault's .trash folder on this device.";
  }

  /** Put a version's bytes into `file` as an ordinary edit, which the engine
   * then uploads under the current key. What `file` held is kept first. */
  async restoreVersion(file: TFile, bytes: Uint8Array): Promise<Kept | null> {
    this.checkMayRestore();
    const { vault, workspace, recovery } = this.app;
    // Unsaved typing is written first, so it cannot overwrite the restore.
    await workspace.flushAll();
    if (vault.getFileByPath(file.path) !== file) {
      // Deleted while the history was open.
      const text = textOf(bytes);
      if (text !== null) await vault.create(file.path, text);
      else await vault.createBinary(file.path, bufferOf(bytes));
      return null;
    }
    const kept = await overwriteKeeping(vault, recovery, file, bytes);
    await workspace.reload(file);
    return kept;
  }

  /** Create a deleted file again, at its path or at `name 1.ext` when that
   * is taken. Returns where it went. */
  async restoreDeleted(entry: DeletedEntry): Promise<string> {
    this.checkMayRestore();
    const { vault } = this.app;
    // Only where sync itself would write: a member who can write must not be
    // able to have a restore put a file in, say, the plugins folder.
    if (categoryOf(entry.path, vault.configDir) === null) throw new Error("This file is in a place that does not sync");
    const bytes = await this.versionContent(entry.lastVersion);
    const loaded = new Set(vault.getAllLoadedFiles().map((f) => f.path.toLowerCase()));
    let path = entry.path;
    // Settings files are not vault files, so the disk is asked as well.
    for (const taken = new Set<string>(); loaded.has(path.toLowerCase()) || (await vault.adapter.exists(path)); ) {
      taken.add(path);
      path = numberedPath(entry.path, (p) => loaded.has(p.toLowerCase()) || taken.has(p));
    }
    const text = textOf(bytes);
    if (path.startsWith(vault.configDir + "/")) {
      const dir = path.slice(0, path.lastIndexOf("/"));
      if (!(await vault.adapter.exists(dir))) await vault.adapter.mkdir(dir);
      if (text !== null) await vault.adapter.write(path, text);
      else await vault.adapter.writeBinary(path, bufferOf(bytes));
      void this.syncNow();
    } else if (text !== null) await vault.create(path, text);
    else await vault.createBinary(path, bufferOf(bytes));
    return path;
  }

  // ----- a server restored from a backup -----

  /** Reconnect this folder's vault after its server went back to a backup
   * (`state: "restored"`), once the user confirmed it (`RECONNECT_WARNING`).
   * This device's sync state for the vault starts over and the vault
   * connects as an existing one, which never overwrites a local file. A
   * vault the server no longer has sets `vaultGone` instead, changing
   * nothing. */
  async reconnect(): Promise<void> {
    const account = this.account;
    const c = this.connection;
    if (!account || !c || !this.engine || this.status.state !== "restored") return;
    let cause = this.status.restoredBy;
    await this.run(async () => {
      await this.stopEngine();
      // The engine's keyring may be one the restore rolled back past.
      this.keyring = null;
      const opts = {
        vault: this.app.vault,
        api: account.api,
        account,
        useKeyring: true,
        keyringSeen: keyringSeen(account),
        state: this.stateStore,
        deviceName: this.device.name,
        options: c.options ?? DEFAULT_SYNC_OPTIONS,
        vaultId: c.vaultId,
        beforeStart: (engine: SyncEngine) => this.adopt(engine, c),
      };
      try {
        try {
          this.reconnectCause = cause;
          await reconnectVault({ ...opts, ...(cause && { cause }) });
        } catch (e) {
          // The account's keyring went back as well (it pinned a vault made
          // after the backup, say): its floor on this device starts over too.
          if (!(e instanceof KeyringRollbackError) || cause === "keyring") throw e;
          cause = this.reconnectCause = "keyring";
          await reconnectVault({ ...opts, cause });
        }
      } catch (e) {
        if (e instanceof VaultGoneError) {
          this.vaultGone = true;
          return;
        }
        // Not reconnected: sync starts again and shows what it finds.
        if (!this.engine && this.account === account && this.connection === c) await this.startEngine(c.vaultId).catch(() => {});
        throw e;
      }
    });
  }

  /** A vault reconnecting found gone: create it again on the server from
   * this folder, under its name. Every file here is uploaded; none is
   * changed. */
  async uploadAsNew(): Promise<void> {
    const account = this.account;
    const c = this.connection;
    if (!account || !c || !this.vaultGone) return;
    await this.run(async () => {
      // The keyring went back with the server: its floor here starts over.
      if (this.reconnectCause === "keyring") await keyringSeen(account).clear();
      this.keyring = null;
      const keyring = await this.loadKeyring();
      const options = c.options ?? DEFAULT_SYNC_OPTIONS;
      // The files kept on this device only stay so in the new vault.
      await uploadAsNewVault({
        fromVaultId: c.vaultId,
        vault: this.app.vault,
        api: account.api,
        account,
        keyring,
        keyringSeen: keyringSeen(account),
        state: this.stateStore,
        deviceName: this.device.name,
        options,
        name: c.vaultName,
        beforeStart: async (engine, vaultId) => {
          this.vaultGone = false;
          await this.stateStore.forget(c.vaultId);
          return this.adopt(engine, { serverUrl: account.api.baseUrl, vaultId, vaultName: c.vaultName, options });
        },
      });
    });
  }

  // ----- server admin -----

  /** Ask the server whether the signed-in account is an admin, once per
   * account (again after a failure). */
  private refreshAdmin(): Promise<void> {
    const account = this.account;
    if (this.adminCheck && this.adminCheck.account === account) return this.adminCheck.done;
    this.isAdmin = false;
    this.admin = null;
    this.backup = null;
    this.adminError = null;
    this.newSignupCode = null;
    this.cleanUpResult = null;
    this.recoveryUnconfirmed = false;
    const known = ++this.recoveryKnown;
    // Never throws: a failure only leaves the section hidden.
    const done = account
      ? Promise.resolve()
          .then(() => account.api.me())
          .then(
          (me) => {
            if (this.account !== account) return;
            this.isAdmin = me.isAdmin;
            // Absent from servers before milestone 3b: no reminder.
            if (this.recoveryKnown === known) this.recoveryUnconfirmed = me.recoveryConfirmed === false;
            if (me.isAdmin) void this.refreshBackup();
          },
          () => {
            // Asked again at the next chance.
            if (this.adminCheck?.account === account) this.adminCheck = null;
          },
        )
      : Promise.resolve();
    this.adminCheck = { account, done };
    return done;
  }

  /** Load the admin section's data afresh. */
  async loadAdmin(): Promise<void> {
    this.adminError = null;
    await this.fetchAdmin();
  }

  private async fetchAdmin(): Promise<void> {
    const account = this.account;
    if (!account || !this.isAdmin) {
      this.admin = null;
      return;
    }
    try {
      const api = account.api;
      const [users, settings, codes, stats] = await Promise.all([api.adminUsers(), api.adminSettings(), api.adminSignupCodes(), api.adminStats()]);
      if (this.account === account) {
        this.admin = { users, settings, codes, stats };
        this.backup = stats.backup ?? null;
      }
    } catch (e) {
      this.adminFailed(account, e);
    }
  }

  private adminFailed(account: SyncAccount, e: unknown) {
    if (this.account !== account) return;
    if (e instanceof SyncApiError && e.code === "forbidden") {
      // No longer an admin: the section goes away.
      this.isAdmin = false;
      this.admin = null;
      this.backup = null;
      this.newSignupCode = null;
      return;
    }
    this.adminError = describeError(e);
  }

  /** Run an admin call, then load the section again, also after a refusal.
   * A sign-up code shown before is dropped. */
  private async adminAction(fn: (api: SyncApi) => Promise<void>): Promise<void> {
    await this.adminCall(fn);
  }

  /** `adminAction`, telling whether the call went through. */
  private async adminCall(fn: (api: SyncApi) => Promise<void>): Promise<boolean> {
    const account = this.account;
    if (!account || !this.isAdmin) return false;
    this.busy = true;
    this.adminError = null;
    this.newSignupCode = null;
    let ok = false;
    try {
      await fn(account.api);
      ok = true;
    } catch (e) {
      this.adminFailed(account, e);
    } finally {
      this.busy = false;
    }
    await this.fetchAdmin();
    return ok;
  }

  /** Read the backups' status afresh, for the panel's banner (admins only;
   * a failure keeps what was known). */
  async refreshBackup(): Promise<void> {
    const account = this.account;
    if (!account || !this.isAdmin) {
      this.backup = null;
      return;
    }
    try {
      const stats = await account.api.adminStats();
      if (this.account === account) this.backup = stats.backup ?? null;
    } catch (e) {
      if (e instanceof SyncApiError && e.code === "forbidden") this.adminFailed(account, e);
    }
  }

  /** The backup warning to show admins, worded as the server's guide does
   * (a general one for a warning this app does not know); null when all is
   * well (or not an admin). */
  get backupWarning(): string | null {
    const w = this.isAdmin ? this.backup?.warning : null;
    if (!w) return null;
    return Object.hasOwn(BACKUP_WARNINGS, w) ? BACKUP_WARNINGS[w] : BACKUP_WARNING_UNKNOWN;
  }

  /** Check a retention period typed in: a whole number of days the server
   * takes, and deleted notes kept at least as long as old versions. */
  private checkRetention(field: RetentionField, days: number | null) {
    if (days === null) return;
    if (!(Number.isInteger(days) && days >= 1 && days <= MAX_RETENTION_DAYS)) throw new Error(`Enter a whole number of days, from 1 to ${MAX_RETENTION_DAYS}.`);
    const versions = this.admin?.settings.retentionDays.value;
    if (field === "deletedRetentionDays" && versions !== undefined && days < versions) {
      throw new Error("Deleted notes cannot be kept for less time than old versions.");
    }
  }

  /** What to ask before setting a retention period (null hands it back to
   * the server's configuration): null when it does not lower it, so nothing
   * is asked; else the question, with what the next clean-up would remove
   * as the server counts it. A value handed back cannot be previewed (the
   * server's configured value is not known here), so it asks in general
   * terms. Undefined when it cannot be set or previewed (`adminError`). */
  async retentionQuestion(field: RetentionField, days: number | null): Promise<string | null | undefined> {
    const account = this.account;
    const settings = this.admin?.settings;
    if (!account || !this.isAdmin || !settings) return undefined;
    this.adminError = null;
    const current = settings[field];
    try {
      this.checkRetention(field, days);
      if (days === null) return current.source === "admin" ? RETENTION_RESET_TEXT : null;
      if (days >= current.value) return null;
      const preview: HousekeepingPreview = await account.api.adminHousekeepingPreview({ [field]: days });
      return retentionPreviewText(preview);
    } catch (e) {
      this.adminFailed(account, e);
      return undefined;
    }
  }

  /** Set a retention period in days; null hands it back to the server's
   * configuration. Ask with `retentionQuestion` first. */
  setRetention(field: RetentionField, days: number | null): Promise<void> {
    return this.adminAction(async (api) => {
      this.checkRetention(field, days);
      await api.adminUpdateSettings({ [field]: days });
    });
  }

  /** What deleting the account removes; the names of its vaults that this
   * admin is a member of. Null when it cannot be read (`adminError`). */
  async deletePreview(id: string): Promise<DeleteView | null> {
    const account = this.account;
    if (!account || !this.isAdmin) return null;
    this.adminError = null;
    try {
      const p = await account.api.deletePreview(id);
      const readable = p.ownedVaults.length > 0 ? await this.readableVaults(account) : new Map<string, VaultKeys>();
      const ownedVaults = p.ownedVaults.map((v) => {
        let name: string | null = null;
        const keys = readable.get(v.id);
        try {
          if (keys) name = decryptVaultName(keys, v.encName);
        } catch {
          // Not readable: named as such.
        }
        return { id: v.id, name, members: v.members };
      });
      return { ownedVaults, memberships: p.memberships, devices: p.devices };
    } catch (e) {
      this.adminFailed(account, e);
      return null;
    }
  }

  /** The verified keys of the vaults this account is in, by vault id; empty
   * when they cannot be read. */
  private async readableVaults(account: SyncAccount): Promise<Map<string, VaultKeys>> {
    const out = new Map<string, VaultKeys>();
    try {
      const keyring = await this.loadKeyring();
      for (const { summary, keys } of await verifyListedVaults(account.api, account, keyring)) if (keys) out.set(summary.id, keys);
    } catch {
      // Names stay unknown.
    }
    return out;
  }

  /** Delete an account, once its email was typed to confirm: its vaults,
   * devices, sessions and places in other vaults go. True when done. */
  deleteAccount(id: string, typedEmail: string): Promise<boolean> {
    return this.adminCall(async (api) => {
      const user = this.admin?.users.find((u) => u.id === id);
      const typed = typedEmail.trim().toLowerCase();
      if (!typed || (user && typed !== user.email.toLowerCase())) throw new Error(DELETE_EMAIL_MISMATCH);
      try {
        await api.deleteUser(id, typed);
      } catch (e) {
        if (e instanceof SyncApiError) {
          if (e.code === "self") throw new Error("You cannot delete your own account.", { cause: e });
          if (e.code === "not_found") throw new Error("This account no longer exists on the server.", { cause: e });
          if (e.code === "bad_request") throw new Error(DELETE_EMAIL_MISMATCH, { cause: e });
        }
        throw e;
      }
    });
  }

  /** Who can sign up; null hands it back to the server's configuration. */
  setSignupMode(mode: SignupMode | null): Promise<void> {
    return this.adminAction(async (api) => void (await api.adminUpdateSettings({ signupMode: mode })));
  }

  /** The default storage quota in MB (0 is unlimited); null hands it back
   * to the server's configuration. */
  setDefaultQuota(mb: number | null): Promise<void> {
    return this.adminAction(async (api) => {
      if (mb !== null && !(Number.isInteger(mb) && mb >= 0)) throw new Error("Enter a whole number of MB, or 0 for unlimited.");
      await api.adminUpdateSettings({ defaultQuotaMB: mb });
    });
  }

  /** Disable or enable an account, set its quota (null: the default), or
   * make it an admin or not. */
  setUser(id: string, patch: AdminUserPatch): Promise<void> {
    return this.adminAction(async (api) => {
      const q = patch.quotaMB;
      if (q !== undefined && q !== null && !(Number.isInteger(q) && q >= 0)) throw new Error("Enter a whole number of MB, or leave it empty for the default.");
      await api.adminUpdateUser(id, patch);
    });
  }

  /** Make a sign-up code, shown once in `newSignupCode`. */
  createSignupCode(note: string, days: number): Promise<void> {
    return this.adminAction(async (api) => {
      const made = await api.adminCreateSignupCode(note.trim() || undefined, days);
      if (this.account?.api === api) this.newSignupCode = made;
    });
  }

  dismissSignupCode(): void {
    this.newSignupCode = null;
  }

  deleteSignupCode(id: string): Promise<void> {
    return this.adminAction((api) => api.adminDeleteSignupCode(id));
  }

  /** "Clean up now": run housekeeping on the server. */
  cleanUp(): Promise<void> {
    this.cleanUpResult = null;
    return this.adminAction(async (api) => {
      const report = await api.adminHousekeeping();
      if (this.account?.api === api) this.cleanUpResult = cleanUpText(report);
    });
  }

  // ----- per-device choices -----

  get syncOptions(): SyncOptions {
    return this.connection?.options ?? DEFAULT_SYNC_OPTIONS;
  }

  /** Change what this device syncs. Kept with the connection on this
   * device only. */
  async setSyncOptions(options: SyncOptions): Promise<void> {
    if (!this.connection) return;
    this.connection = { ...this.connection, options };
    this.error = null;
    const applied = this.engine?.setOptions(options);
    try {
      await this.saveOptions();
      await applied;
    } catch (e) {
      this.error = `Could not save what this device syncs: ${describeError(e)}`;
    }
  }

  private saveOptions(): Promise<void> {
    return saveConnection(this.app.vaultPath, this.connection);
  }

  /** An excluded folder was renamed here: the choices follow it. */
  private followOptions(engine: SyncEngine, options: SyncOptions) {
    const c = this.connection;
    if (!c || c.vaultId !== engine.vaultId) return;
    this.connection = { ...c, options };
    void this.saveOptions().catch((e) => {
      this.error = `Could not save what this device syncs: ${describeError(e)}`;
      this.app.notice(this.error, 10_000);
    });
  }

  dispose(): void {
    void this.stopEngine();
  }
}
