// Signed record shapes and domains (protocol doc, "Signed records").

export const MEMBERSHIP_DOMAIN = "tessera-membership-v1";
export const EPOCH_DOMAIN = "tessera-epoch-v1";
export const CHANGE_DOMAIN = "tessera-change-v1";

export type Role = "owner" | "editor" | "reader";

export interface MembershipRecord {
  vaultId: string;
  version: number;
  prev: string | null;
  op: "create" | "add" | "role" | "remove" | "transfer";
  userId: string;
  role: Role;
  boxPublic: string;
  signPublic: string;
}

export interface EpochRecord {
  vaultId: string;
  epoch: number;
  members: string[];
  envelopeHashes: Record<string, string>;
}

export interface ChangeRecord {
  vaultId: string;
  fileId: string;
  version: number;
  baseVersion: number;
  epoch: number;
  deleted: boolean;
  metaHash: string;
  contentHash: string | null;
  userId: string;
  membershipVersion: number;
}

/** Encrypted per-version metadata (AD `<vaultId>|<fileId>|<version>`). */
export interface FileMeta {
  path: string;
  kind: "file" | "folder";
  size: number;
  mtime: number;
  sha256: string | null;
  blobId: string | null;
}
