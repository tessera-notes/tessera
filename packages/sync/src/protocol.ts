// Wire types for the sync server API (/api/v1).

import type { KdfParams } from "./crypto";
import type { EpochRecord, MembershipRecord } from "./records";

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

export interface VaultSummary {
  id: string;
  encName: string;
  role: string;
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
  envelopes: { epoch: number; sealed: string }[];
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
  error?: "stale" | "forbidden" | "missing_blob" | "bad_epoch";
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
