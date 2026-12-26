// Signed record shapes and domains (protocol doc, "Signed records").

export const MEMBERSHIP_DOMAIN = "tessera-membership-v1";
export const EPOCH_DOMAIN = "tessera-epoch-v1";
export const CHANGE_DOMAIN = "tessera-change-v1";
export const GRANT_DOMAIN = "tessera-grant-v1";
export const KEYCHANGE_DOMAIN = "tessera-keychange-v1";
export const ACCEPTANCE_DOMAIN = "tessera-acceptance-v1";

export type Role = "owner" | "editor" | "reader";

export interface MembershipRecord {
  vaultId: string;
  version: number;
  prev: string | null;
  op: "create" | "add" | "role" | "remove" | "transfer" | "rekey" | "commit-next";
  userId: string;
  role: Role;
  boxPublic: string;
  signPublic: string;
  /** The member's commitment to their next sign key. */
  nextSignHash?: string;
  /** The member's signed key-change request (`rekey`, `commit-next`). */
  request?: { record: KeyChangeRecord; signature: string };
  /** The invitee's signed acceptance: required on an `add` that commits a
   * next key, and only there. */
  acceptance?: { record: AcceptanceRecord; signature: string };
}

/** An invitee's acceptance of an invite, signed with the invitee's sign key
 * when its account commits to a next key: it vouches that the commitment is
 * the invitee's own, not one the owner planted. */
export interface AcceptanceRecord {
  vaultId: string;
  userId: string;
  inviteId: string;
  boxPublic: string;
  signPublic: string;
  nextSignHash: string;
}

/** A member's request for a key change, signed by the member. */
export interface KeyChangeRecord {
  vaultId: string;
  userId: string;
  kind: "rekey" | "commit-next";
  /** The member's sign key in the chain, being replaced or committed for. */
  oldSignPublic: string;
  /** `rekey` only: the revealed committed next key, and the new keys. */
  nextSignPublic?: string;
  newBoxPublic?: string;
  newSignPublic?: string;
  newNextSignHash?: string;
  /** `commit-next` only. */
  nextSignHash?: string;
  reason?: "lost-device";
  at: number;
}

export interface EpochRecord {
  vaultId: string;
  epoch: number;
  members: string[];
  envelopeHashes: Record<string, string>;
  /** The chain version whose owner signs this epoch; absent means 1. */
  membershipVersion?: number;
  /** b64u SHA-256 of the signing input of the membership record at
   * `membershipVersion`, so the signer vouches for the chain up to there.
   * Absent only on epoch 1 of vaults made before it existed. */
  membershipHash?: string;
}

/** Authorises envelopes for epochs that no epoch record covers for this
 * user, such as those from before the user joined. `envelopeHashes` maps an
 * epoch number (as a string) to b64u SHA-256 of the sealed envelope. */
export interface GrantRecord {
  vaultId: string;
  userId: string;
  membershipVersion: number;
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
