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

export interface Me {
  userId: string;
  email: string;
  isAdmin: boolean;
  boxPublic: string;
  signPublic: string;
  /** Empty when the account has none. */
  nextSignHash: string;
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
}
