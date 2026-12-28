// Wire types for the sync server API (/api/v1).

import type { KdfParams } from "./crypto";
import type { EpochRecord, GrantRecord, KeyChangeRecord, MembershipRecord, Role } from "./records";

export interface DeviceInput {
  name: string;
  platform: string;
}

export interface SignupRequest {
  email: string;
  kdfSalt: string;
  kdf: KdfParams;
  authKey: string;
  boxPublic: string;
  signPublic: string;
  encPrivateMaster: string;
  encPrivateRecovery: string;
  recoveryAuth: string;
  /** These three are all present or all absent. */
  nextSignHash?: string;
  encNextKey?: string;
  encNextKeyRecovery?: string;
  setupCode?: string;
  /** In `invite` mode: a sign-up code from an admin, or the id of a vault
   * invite (each at most 100 bytes). */
  signupCode?: string;
  inviteId?: string;
  device: DeviceInput;
}

export interface SessionResponse {
  token: string;
  userId: string;
  deviceId: string;
}

export interface SignupResponse extends SessionResponse {
  isAdmin: boolean;
}

export interface LoginResponse extends SessionResponse {
  encPrivateMaster: string;
  boxPublic: string;
  signPublic: string;
  /** Empty when the account has none. */
  encPreviousKeys: string;
}

export interface PasswordRequest {
  authKey: string;
  newKdfSalt: string;
  newAuthKey: string;
  newEncPrivateMaster: string;
  /** Required when the account has the blob, refused when it has none. */
  newEncNextKey?: string;
  newEncPreviousKeys?: string;
}

/** `POST /auth/secrets`: each field is empty when the account has none. */
export interface SecretsResponse {
  encNextKey: string;
  encPreviousKeys: string;
}

/** `POST /auth/next-key`: a first next key for an account without one. */
export interface NextKeyRequest {
  authKey: string;
  nextSignHash: string;
  encNextKey: string;
}

/** `POST /auth/keys`: every key and the password in one step. */
export interface ReplaceKeysRequest {
  authKey: string;
  newKdfSalt: string;
  newAuthKey: string;
  boxPublic: string;
  signPublic: string;
  encPrivateMaster: string;
  encPrivateRecovery: string;
  recoveryAuth: string;
  nextSignHash: string;
  encNextKey: string;
  encNextKeyRecovery: string;
  encPreviousKeys: string;
  encPreviousKeysRecovery: string;
  /** The keyring re-encrypted for the new keys, as the next version of the
   * stored one; required when there is one. */
  keyring?: { version: number; data: string };
}

/** `POST /auth/recover/start`: each enc* field is empty when the account
 * has none. */
export interface RecoverStartResponse {
  resetToken: string;
  /** The account's password KDF, which the new password uses too. */
  kdf: KdfParams;
  /** The account's current public keys (absent from servers before
   * milestone 3b). */
  boxPublic?: string;
  signPublic?: string;
  encPrivateRecovery: string;
  encNextKeyRecovery: string;
  encPreviousKeysRecovery: string;
}

/** `POST /auth/recover/finish`. */
export interface RecoverFinishRequest {
  resetToken: string;
  newKdfSalt: string;
  newAuthKey: string;
  encPrivateMaster: string;
  /** Required when the account has the blob, refused when it has none. */
  encNextKey?: string;
  encPreviousKeys?: string;
  /** With `encNextKey`, a fresh next key, only when `encNextKeyRecovery`
   * was empty at start. */
  nextSignHash?: string;
  encNextKeyRecovery?: string;
}

export interface Me {
  userId: string;
  email: string;
  isAdmin: boolean;
  boxPublic: string;
  signPublic: string;
  /** Empty when the account has none. */
  nextSignHash: string;
  /** The user said the current recovery words are saved (absent from
   * servers before milestone 3b). */
  recoveryConfirmed?: boolean;
}

/** `POST /auth/recovery/replace`: new recovery copies of every key the
 * account has, under new recovery words. The next-key and previous-keys
 * copies are sent exactly when the account has those keys. */
export interface RecoveryReplaceRequest {
  authKey: string;
  encPrivateRecovery: string;
  recoveryAuth: string;
  encNextKeyRecovery?: string;
  encPreviousKeysRecovery?: string;
}

export interface DeviceInfo {
  id: string;
  name: string;
  platform: string;
  lastSeen: number;
  current: boolean;
}

/** The caller's own membership status: `pending` after accepting an invite,
 * until an owner device appends the `add` record. */
export type MemberStatus = "active" | "pending";

export interface VaultSummary {
  id: string;
  encName: string;
  role: string;
  status: MemberStatus;
  headSeq: number;
}

export interface SignedRecord<T> {
  record: T;
  signature: string;
}

export interface CreateVaultRequest {
  id: string;
  encName: string;
  membership: SignedRecord<MembershipRecord>;
  epoch: SignedRecord<EpochRecord>;
  envelope: string;
}

export interface KeysResponse {
  membership: { version: number; record: MembershipRecord; signature: string }[];
  epochs: { epoch: number; record: EpochRecord; signature: string }[];
  /** The caller's envelopes only. */
  envelopes: EpochEnvelope[];
  /** The caller's grants only. */
  grants?: SignedRecord<GrantRecord>[];
}

/** An epoch key sealed to one member. */
export interface EpochEnvelope {
  epoch: number;
  sealed: string;
}

export interface UserEnvelope {
  userId: string;
  sealed: string;
}

/** `POST /vaults/{id}/membership`: `version` equals `record.version`. */
export interface AppendMembershipRequest extends SignedRecord<MembershipRecord> {
  version: number;
}

/** `POST /vaults/{id}/epochs`: `epoch` equals `record.epoch`. */
export interface AppendEpochRequest extends SignedRecord<EpochRecord> {
  epoch: number;
  envelopes: UserEnvelope[];
}

/** `POST /vaults/{id}/grants`: replaces `userId`'s envelopes for the listed
 * epochs and stores the grant. */
export interface PutGrantRequest extends SignedRecord<GrantRecord> {
  userId: string;
  envelopes: EpochEnvelope[];
}

export interface MemberInfo {
  userId: string;
  email: string;
  role: Role;
  status: MemberStatus;
  /** A chain member whose account an admin deleted: no email, and it stays
   * in the chain until the owner removes it. */
  deleted?: boolean;
}

export type InviteRole = "editor" | "reader";

export interface CreateInviteRequest {
  id: string;
  role: InviteRole;
  expiresAt: number;
  sealedKeys: string;
}

export interface InviteAcceptance {
  userId: string;
  email: string;
  boxPublic: string;
  signPublic: string;
  /** Empty when the invitee's account had none. */
  nextSignHash: string;
  /** The invitee's signature of its acceptance, with a commitment; empty
   * otherwise. */
  acceptanceSignature?: string;
  mac: string;
}

/** One entry of `GET /vaults/{id}/invites`. The server's `role` and
 * `expiresAt` are not trusted for activation; the owner's keyring is. */
export interface InviteSummary {
  id: string;
  role: InviteRole;
  expiresAt: number;
  status: "open" | "accepted";
  accepted?: InviteAcceptance;
}

/** `GET /invites/{id}`. */
export interface InviteInfo {
  vaultId: string;
  role: InviteRole;
  expiresAt: number;
  sealedKeys: string;
}

export interface AcceptInviteRequest {
  boxPublic: string;
  signPublic: string;
  /** The caller's registered one; left out when the account has none. */
  nextSignHash?: string;
  /** With `nextSignHash` only: the caller's signature of its acceptance
   * (domain `tessera-acceptance-v1`). */
  acceptanceSignature?: string;
  mac: string;
  envelopes: EpochEnvelope[];
}

/** `POST /vaults/{id}/key-changes`: `kind` equals `record.kind`. */
export interface PostKeyChangeRequest extends SignedRecord<KeyChangeRecord> {
  kind: KeyChangeRecord["kind"];
}

/** One entry of `GET /vaults/{id}/key-changes`. Not verified. */
export interface KeyChangeRequest extends PostKeyChangeRequest {
  userId: string;
  created: number;
}

/** `GET` and `PUT /me/keyring`: version 0 with null data when empty. */
export interface KeyringBlob {
  version: number;
  data: string | null;
}

export interface DeletedFile {
  fileId: string;
  version: number;
  seq: number;
}

export interface ChangeInput {
  fileId: string;
  baseVersion: number;
  epoch: number;
  deleted: boolean;
  meta: string;
  contentBlobId: string | null;
  membershipVersion: number;
  signature: string;
}

export interface CommitResult {
  fileId: string;
  ok: boolean;
  seq?: number;
  version?: number;
  currentVersion?: number;
  error?: "stale" | "forbidden" | "missing_blob" | "bad_epoch" | "stale_epoch";
}

export interface RemoteChange {
  seq: number;
  fileId: string;
  version: number;
  baseVersion: number;
  epoch: number;
  deleted: boolean;
  meta: string;
  contentBlobId: string | null;
  contentSize: number;
  deviceId: string;
  userId: string;
  membershipVersion: number;
  signature: string;
  time: number;
}

export interface ChangesResponse {
  changes: RemoteChange[];
  headSeq: number;
  /** The server generation, replaced by each restore from a backup (absent
   * from servers before milestone 3a). */
  generation?: string;
  /** The vault's head seq when the server was last restored; absent when
   * the vault has no restore record. */
  restoredHead?: number;
  /** Every restore after the generation the request named
   * (`since_generation`), oldest first; every restore when the server does
   * not know that generation. Absent from servers before milestone 3b. */
  restores?: RestoreInfo[];
}

/** One restore of the server from a backup. */
export interface RestoreInfo {
  /** The generation the restore started. */
  generation: string;
  /** The vault's head seq at the restore; absent when the vault did not
   * exist then. */
  restoredHead?: number;
}

// ----- admin (`/admin/`, enabled admins only) -----

export type SignupMode = "open" | "invite" | "closed";

export interface AdminUser {
  id: string;
  email: string;
  created: number;
  /** The newest device's, 0 without devices. */
  lastSeen: number;
  ownedBytes: number;
  /** Null when the default applies. */
  quotaMB: number | null;
  disabled: boolean;
  admin: boolean;
}

/** `PATCH /admin/users/{id}`: a missing field stays; a null `quotaMB` goes
 * back to the default. */
export interface AdminUserPatch {
  disabled?: boolean;
  quotaMB?: number | null;
  admin?: boolean;
}

/** `source` is `admin` for a stored value, `env` for the environment's. */
export interface AdminSetting<T> {
  value: T;
  source: "admin" | "env";
}

export interface AdminSettings {
  signupMode: AdminSetting<SignupMode>;
  /** 0 is unlimited. */
  defaultQuotaMB: AdminSetting<number>;
  /** How long versions replaced by a newer one are kept. */
  retentionDays: AdminSetting<number>;
  /** How long a deleted file's versions are kept; never below
   * `retentionDays`. */
  deletedRetentionDays: AdminSetting<number>;
}

/** `PATCH /admin/settings`: null hands a setting back to the environment.
 * `deletedRetentionDays` may not be set below the retention of versions in
 * effect; raising `retentionDays` past it carries it along. */
export interface AdminSettingsPatch {
  signupMode?: SignupMode | null;
  defaultQuotaMB?: number | null;
  retentionDays?: number | null;
  deletedRetentionDays?: number | null;
}

/** `GET /admin/housekeeping/preview`: what the next clean-up would remove
 * with the given periods. */
export interface HousekeepingPreview {
  /** Old versions. */
  versions: number;
  /** Deleted files whose versions would go, so they could no longer be
   * restored. */
  deletedFiles: number;
  bytes: number;
}

/** A vault that deleting its owner's account deletes. */
export interface OwnedVaultPreview {
  id: string;
  /** The name as the owner's app encrypted it. */
  encName: string;
  /** The vault's other members, pending ones included. */
  members: number;
}

/** `GET /admin/users/{id}/delete-preview`: what deleting the account
 * removes. */
export interface DeletePreview {
  ownedVaults: OwnedVaultPreview[];
  /** Places in vaults of others, pending ones included; those vaults stay. */
  memberships: number;
  devices: number;
}

export interface SignupCodeInfo {
  id: string;
  note: string;
  created: number;
  expiresAt: number;
  /** The account that used it, or null. */
  usedBy: string | null;
  /** The account that used it was deleted. */
  usedByDeleted?: boolean;
}

/** A new sign-up code: `code` is shown only here. */
export interface NewSignupCode {
  id: string;
  code: string;
  expiresAt: number;
}

export interface HousekeepingReport {
  versions: number;
  tombstones: number;
  blobs: number;
  invites: number;
  signupCodes: number;
  bytesFreed: number;
  /** When the run started. */
  at: number;
}

/** How a backup or a restore drill went. */
export interface BackupReport {
  ok: boolean;
  /** When it ran, in milliseconds. */
  at: number;
  bytes: number;
  snapshot: string;
  error: string;
}

/** What the admin section shows about the backups. `warning` is the first
 * that applies: none was ever reported, the last backup failed, the last
 * restore drill failed, the last backup is more than 2 days old, or the
 * last restore drill is more than 40 days old (or backups ran that long
 * without one). A newer server may send others. */
export interface BackupStatus {
  lastBackup: BackupReport | null;
  lastDrill: BackupReport | null;
  warning: null | "none" | "failed" | "drill_failed" | "stale" | "drill_stale";
}

export interface AdminStats {
  users: number;
  vaults: number;
  storedBytes: number;
  blobs: number;
  lastHousekeeping: HousekeepingReport | null;
  /** Absent from servers before milestone 3b. */
  backup?: BackupStatus;
}
