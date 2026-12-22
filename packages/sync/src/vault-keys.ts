// Vault keys: create a remote vault, and load and verify its signed
// membership chain, epochs and this user's envelopes (design 6.2, 6.3a).

import type { SyncAccount } from "./account";
import type { SyncApi } from "./api";
import {
  b64u,
  canonicalJson,
  decrypt,
  encrypt,
  fromB64u,
  openSealed,
  randomBytes,
  randomId,
  seal,
  sha256,
  sign,
  verify,
} from "./crypto";
import {
  EPOCH_DOMAIN,
  MEMBERSHIP_DOMAIN,
  type EpochRecord,
  type MembershipRecord,
  type Role,
} from "./records";

/** A key record failed verification: the vault is not used. */
export class TrustError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrustError";
  }
}

export interface VaultMember {
  role: Role;
  signPublic: Uint8Array;
  boxPublic: Uint8Array;
}

export interface VaultKeys {
  vaultId: string;
  ownerId: string;
  membershipVersion: number;
  /** Members at each verified membership version (index = version). */
  membersAt: Map<number, Map<string, VaultMember>>;
  members: Map<string, VaultMember>;
  epochs: Map<number, Uint8Array>;
  currentEpoch: number;
}

const te = new TextEncoder();

function recordHash(domain: string, record: object): string {
  return b64u(sha256(te.encode(`${domain}\n${canonicalJson(record)}`)));
}

export async function createRemoteVault(
  api: SyncApi,
  account: SyncAccount,
  name: string,
): Promise<{ vaultId: string; keys: VaultKeys }> {
  const vaultId = randomId();
  const epochKey = randomBytes(32);
  const sealed = seal(epochKey, account.keys.boxPublic);
  const membership: MembershipRecord = {
    vaultId,
    version: 1,
    prev: null,
    op: "create",
    userId: account.userId,
    role: "owner",
    boxPublic: b64u(account.keys.boxPublic),
    signPublic: b64u(account.keys.signPublic),
  };
  const epoch: EpochRecord = {
    vaultId,
    epoch: 1,
    members: [account.userId],
    envelopeHashes: { [account.userId]: b64u(sha256(sealed)) },
  };
  await api.createVault({
    id: vaultId,
    encName: b64u(encrypt(epochKey, te.encode(name), `${vaultId}|name`)),
    membership: { record: membership, signature: b64u(sign(MEMBERSHIP_DOMAIN, membership, account.keys.signPrivate)) },
    epoch: { record: epoch, signature: b64u(sign(EPOCH_DOMAIN, epoch, account.keys.signPrivate)) },
    envelope: b64u(sealed),
  });
  const me: VaultMember = { role: "owner", signPublic: account.keys.signPublic, boxPublic: account.keys.boxPublic };
  const members = new Map([[account.userId, me]]);
  return {
    vaultId,
    keys: {
      vaultId,
      ownerId: account.userId,
      membershipVersion: 1,
      membersAt: new Map([[1, members]]),
      members,
      epochs: new Map([[1, epochKey]]),
      currentEpoch: 1,
    },
  };
}

const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Fetch and verify the vault's keys. `pinnedOwnerSignPublic` is the owner's
 * signing key this device saw before (shared vaults); for the user's own
 * vaults the owner key must be the user's own. */
export async function loadVaultKeys(
  api: SyncApi,
  account: SyncAccount,
  vaultId: string,
  pinnedOwnerSignPublic?: Uint8Array,
): Promise<VaultKeys> {
  const res = await api.keys(vaultId);
  const chain = [...res.membership].sort((a, b) => a.version - b.version);
  if (chain.length === 0) throw new TrustError("The vault has no membership records");

  let members = new Map<string, VaultMember>();
  const membersAt = new Map<number, Map<string, VaultMember>>();
  let ownerId = "";
  let prevHash: string | null = null;
  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i]!;
    const r = entry.record;
    if (entry.version !== i + 1 || r.version !== i + 1 || r.vaultId !== vaultId || r.prev !== prevHash) {
      throw new TrustError(`Membership record ${i + 1} is out of order`);
    }
    const sig = fromB64u(entry.signature);
    const recordKeys = { signPublic: fromB64u(r.signPublic), boxPublic: fromB64u(r.boxPublic) };
    if (i === 0) {
      if (r.op !== "create" || r.role !== "owner") throw new TrustError("The first membership record must create the vault");
      if (!verify(MEMBERSHIP_DOMAIN, r, sig, recordKeys.signPublic)) throw new TrustError("Bad signature on the vault's first record");
      if (pinnedOwnerSignPublic) {
        if (!eq(recordKeys.signPublic, pinnedOwnerSignPublic)) throw new TrustError("The vault owner's key changed");
      } else if (r.userId !== account.userId) {
        // Without a pinned owner key (invites bring one in milestone 2) only
        // the user's own vaults are trusted; the server cannot be allowed to
        // name some other owner.
        throw new TrustError("The vault's owner is not you and no owner key was pinned for it");
      }
      if (r.userId === account.userId && !(eq(recordKeys.signPublic, account.keys.signPublic) && eq(recordKeys.boxPublic, account.keys.boxPublic))) {
        throw new TrustError("The vault claims to be yours with keys that are not yours");
      }
      ownerId = r.userId;
      members.set(r.userId, { role: "owner", ...recordKeys });
    } else {
      const owner = members.get(ownerId)!;
      if (!verify(MEMBERSHIP_DOMAIN, r, sig, owner.signPublic)) throw new TrustError(`Membership record ${i + 1} is not signed by the owner`);
      members = new Map(members);
      if (r.op === "add" || r.op === "role") {
        if (r.role === "owner") throw new TrustError("Ownership changes need a transfer record");
        members.set(r.userId, { role: r.role, ...recordKeys });
      } else if (r.op === "remove") {
        if (r.userId === ownerId) throw new TrustError("The owner cannot be removed");
        members.delete(r.userId);
      } else if (r.op === "transfer") {
        const old = members.get(ownerId)!;
        members.set(ownerId, { ...old, role: "editor" });
        members.set(r.userId, { role: "owner", ...recordKeys });
        ownerId = r.userId;
      } else {
        throw new TrustError(`Unknown membership operation ${String(r.op)}`);
      }
    }
    membersAt.set(i + 1, members);
    prevHash = recordHash(MEMBERSHIP_DOMAIN, r);
  }
  const self = members.get(account.userId);
  if (!self || !eq(self.signPublic, account.keys.signPublic) || !eq(self.boxPublic, account.keys.boxPublic)) {
    throw new TrustError("This account is not a member of the vault with its own keys");
  }

  const ownerKey = members.get(ownerId)!.signPublic;
  const epochRecords = new Map<number, EpochRecord>();
  for (const e of res.epochs) {
    const r = e.record;
    if (r.vaultId !== vaultId || r.epoch !== e.epoch || !verify(EPOCH_DOMAIN, r, fromB64u(e.signature), ownerKey)) {
      throw new TrustError(`Epoch ${e.epoch} is not signed by the vault owner`);
    }
    epochRecords.set(e.epoch, r);
  }
  const epochs = new Map<number, Uint8Array>();
  for (const env of res.envelopes) {
    const r = epochRecords.get(env.epoch);
    const want = r?.envelopeHashes[account.userId];
    if (!r || !want || want !== b64u(sha256(fromB64u(env.sealed)))) {
      throw new TrustError(`The key for epoch ${env.epoch} was not issued by the vault owner`);
    }
    epochs.set(env.epoch, openSealed(fromB64u(env.sealed), account.keys));
  }
  if (epochs.size === 0) throw new TrustError("No key for this vault");
  return {
    vaultId,
    ownerId,
    membershipVersion: chain.length,
    membersAt,
    members,
    epochs,
    currentEpoch: Math.max(...epochs.keys()),
  };
}

export function decryptVaultName(keys: VaultKeys, encName: string): string {
  const key = keys.epochs.get(1) ?? keys.epochs.get(keys.currentEpoch)!;
  return new TextDecoder().decode(decrypt(key, fromB64u(encName), `${keys.vaultId}|name`));
}
