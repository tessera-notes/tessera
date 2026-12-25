// Wire types for the sync server API (/api/v1).

import type { KdfParams } from "./crypto";
import type { EpochRecord, GrantRecord, MembershipRecord, Role } from "./records";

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
}

export interface PasswordRequest {
  authKey: string;
  newKdfSalt: string;
  newAuthKey: string;
  newEncPrivateMaster: string;
}

export interface Me {
  userId: string;
  email: string;
  isAdmin: boolean;
  boxPublic: string;
  signPublic: string;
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
  mac: string;
  envelopes: EpochEnvelope[];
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
