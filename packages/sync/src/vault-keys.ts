// Vault keys: create a remote vault, and load and verify its signed
// membership chain, epochs and this user's envelopes (design 6.2, 6.3a).

import type { SyncAccount } from "./account";
import type { SyncApi } from "./api";
import {
  b64u,
  canonicalJson,
  decrypt,
  encrypt,
  equalBytes as eq,
  fromB64u,
  openSealed,
  randomBytes,
  randomId,
  seal,
  sha256,
  sign,
  verify,
} from "./crypto";
import type { KeysResponse } from "./protocol";
import {
  EPOCH_DOMAIN,
  GRANT_DOMAIN,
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
  /** b64u SHA-256 of the verified head record's signing input: the `prev`
   * of the next membership record. */
  headHash: string;
  /** Members at each verified membership version (index = version). */
  membersAt: Map<number, Map<string, VaultMember>>;
  members: Map<string, VaultMember>;
  epochs: Map<number, Uint8Array>;
  /** The epoch to encrypt with: the newest, signed by the current owner.
   * When `needsRotation` or `pendingKeys` is true it is only the newest key
   * held, for reading: never encrypt or write with it then. */
  currentEpoch: number;
  /** This account's role; "pending" until an owner device adds it. */
  role: Role | "pending";
  /** Some keys came from envelopes this account sealed to itself, not
   * covered by an owner-signed epoch or grant: read with them, never write. */
  pendingKeys: boolean;
  /** The newest epoch was not made by the current owner since taking over
   * (or does not name its chain record), as after a transfer, or a member
   * was removed after it: nobody may encrypt or write until the current
   * owner creates a new epoch. */
  needsRotation: boolean;
  ownerSignPublic: Uint8Array;
  /** The chain version at which the current owner became owner. */
  takeoverVersion: number;
  /** Each epoch's signing membershipVersion. */
  epochSigners: Map<number, number>;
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
  // The server requires the account's commitment in the `create` record.
  await account.refreshNextKey();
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
    ...(account.nextSignHash && { nextSignHash: account.nextSignHash }),
  };
  const epoch: EpochRecord = {
    vaultId,
    epoch: 1,
    members: [account.userId],
    envelopeHashes: { [account.userId]: b64u(sha256(sealed)) },
    membershipVersion: 1,
    membershipHash: recordHash(MEMBERSHIP_DOMAIN, membership),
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
      headHash: epoch.membershipHash!,
      membersAt: new Map([[1, members]]),
      members,
      epochs: new Map([[1, epochKey]]),
      currentEpoch: 1,
      role: "owner",
      pendingKeys: false,
      needsRotation: false,
      ownerSignPublic: account.keys.signPublic,
      takeoverVersion: 1,
      epochSigners: new Map([[1, 1]]),
    },
  };
}

/** The owner this device trusts for a vault it does not own: from the invite
 * payload or the keyring's `vaults` entry. */
export interface OwnerPin {
  ownerId: string;
  ownerSignPublic: Uint8Array;
}

/** Decode a 32-byte public key from an untrusted record. */
function publicKey(s: unknown, what: string): Uint8Array {
  const key = bytes(s, `A key in ${what.toLowerCase()}`);
  if (key.length !== 32) throw new TrustError(`A key in ${what.toLowerCase()} has the wrong length`);
  return key;
}

/** Decode b64u bytes from an untrusted answer. */
function bytes(s: unknown, what: string): Uint8Array {
  try {
    if (typeof s === "string") return fromB64u(s);
  } catch {
    // fall through
  }
  throw new TrustError(`${what} is malformed`);
}

const signature = (s: unknown, what: string) => bytes(s, `The signature of ${what.toLowerCase()}`);

const isVersion = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1;

interface Chain {
  ownerId: string;
  takeoverVersion: number;
  members: Map<string, VaultMember>;
  membersAt: Map<number, Map<string, VaultMember>>;
  /** The owner as of each version (after applying that version's record). */
  ownerAt: Map<number, { userId: string; signPublic: Uint8Array }>;
  /** b64u SHA-256 of each version's signing input. */
  hashAt: Map<number, string>;
  /** The version of the last `remove` record, or 0. */
  lastRemoval: number;
}

/** Walk the membership chain from genesis: each record follows the previous
 * one, obeys the membership rules and is signed by the owner as of the
 * previous version. This proves only that the chain is consistent: genesis
 * keys are self-asserted, so the caller must anchor it to a trusted owner. */
function walkChain(entries: KeysResponse["membership"], vaultId: string): Chain {
  const chain = [...entries].sort((a, b) => a.version - b.version);
  if (chain.length === 0) throw new TrustError("The vault has no membership records");
  let members = new Map<string, VaultMember>();
  const membersAt = new Map<number, Map<string, VaultMember>>();
  const ownerAt = new Map<number, { userId: string; signPublic: Uint8Array }>();
  const hashAt = new Map<number, string>();
  let ownerId = "";
  let takeoverVersion = 1;
  let lastRemoval = 0;
  let prevHash: string | null = null;
  for (let i = 0; i < chain.length; i++) {
    const version = i + 1;
    const entry = chain[i]!;
    const r = entry.record;
    if (entry.version !== version || r.version !== version || r.vaultId !== vaultId || r.prev !== prevHash) {
      throw new TrustError(`Membership record ${version} is out of order`);
    }
    if (typeof r.userId !== "string" || r.userId === "") throw new TrustError(`Membership record ${version} names no user`);
    const sig = signature(entry.signature, `Membership record ${version}`);
    const recordKeys = {
      signPublic: publicKey(r.signPublic, `Membership record ${version}`),
      boxPublic: publicKey(r.boxPublic, `Membership record ${version}`),
    };
    if (version === 1) {
      if (r.op !== "create" || r.role !== "owner") throw new TrustError("The first membership record must create the vault");
      // Genesis is self-signed: it proves only that its keys made it.
      if (!verify(MEMBERSHIP_DOMAIN, r, sig, recordKeys.signPublic)) throw new TrustError("Bad signature on the vault's first record");
      ownerId = r.userId;
      members.set(r.userId, { role: "owner", ...recordKeys });
    } else {
      const owner = members.get(ownerId)!;
      if (!verify(MEMBERSHIP_DOMAIN, r, sig, owner.signPublic)) {
        throw new TrustError(`Membership record ${version} is not signed by the owner`);
      }
      const current = members.get(r.userId);
      const sameKeys = !!current && eq(current.signPublic, recordKeys.signPublic) && eq(current.boxPublic, recordKeys.boxPublic);
      members = new Map(members);
      if (r.op === "add") {
        if (current) throw new TrustError(`Membership record ${version} adds someone who is already a member`);
        if (r.role !== "editor" && r.role !== "reader") throw new TrustError(`Membership record ${version} adds a member as ${String(r.role)}`);
        members.set(r.userId, { role: r.role, ...recordKeys });
      } else if (r.op === "role") {
        if (!current || current.role === "owner") throw new TrustError(`Membership record ${version} changes the role of a non-member or the owner`);
        if (r.role !== "editor" && r.role !== "reader") throw new TrustError("Ownership changes need a transfer record");
        if (!sameKeys) throw new TrustError(`Membership record ${version} changes a member's keys`);
        members.set(r.userId, { ...current, role: r.role });
      } else if (r.op === "remove") {
        if (!current || current.role === "owner") throw new TrustError(`Membership record ${version} removes a non-member or the owner`);
        if (!sameKeys) throw new TrustError(`Membership record ${version} changes a member's keys`);
        members.delete(r.userId);
        lastRemoval = version;
      } else if (r.op === "transfer") {
        if (!current || current.role !== "editor") throw new TrustError(`Membership record ${version} hands the vault to someone who is not an editor`);
        if (r.role !== "owner") throw new TrustError(`Membership record ${version} is a transfer without the owner role`);
        if (!sameKeys) throw new TrustError(`Membership record ${version} changes a member's keys`);
        members.set(ownerId, { ...owner, role: "editor" });
        members.set(r.userId, { ...current, role: "owner" });
        ownerId = r.userId;
        takeoverVersion = version;
      } else {
        throw new TrustError(`Unknown membership operation ${String(r.op)}`);
      }
    }
    membersAt.set(version, members);
    ownerAt.set(version, { userId: ownerId, signPublic: members.get(ownerId)!.signPublic });
    prevHash = recordHash(MEMBERSHIP_DOMAIN, r);
    hashAt.set(version, prevHash);
  }
  return { ownerId, takeoverVersion, members, membersAt, ownerAt, hashAt, lastRemoval };
}

/** Fetch and verify the vault's keys.
 *
 * The chain is trusted only when it is anchored to the pinned owner key (the
 * given `pin`, or this account's own key without one): the genesis is that
 * owner's, or that owner signed an epoch naming the chain record at a version
 * where it was owner. Every later record is then authentic through owner
 * signatures, so the head owner may differ from the pin after transfers.
 * Without a pin the head owner must also be this account (a vault handed to
 * someone else needs a pin). A caller who is not in the chain is accepted
 * only with a pin and while the server lists it as pending; it then gets the
 * keys it sealed to itself on accepting, for reading only (`pendingKeys`).
 * One the server lists as active (an owner device added it after the keys
 * were read) has its keys read once more. */
export function loadVaultKeys(api: SyncApi, account: SyncAccount, vaultId: string, pin?: OwnerPin): Promise<VaultKeys> {
  return load(api, account, vaultId, pin, true);
}

async function load(
  api: SyncApi,
  account: SyncAccount,
  vaultId: string,
  pin: OwnerPin | undefined,
  retry: boolean,
): Promise<VaultKeys> {
  const res = await api.keys(vaultId);
  const { ownerId, takeoverVersion, members, membersAt, ownerAt, hashAt, lastRemoval } = walkChain(res.membership, vaultId);
  const head = membersAt.size;
  const owner = members.get(ownerId)!;
  const ownKeys = (m: VaultMember | undefined) =>
    !!m && eq(m.signPublic, account.keys.signPublic) && eq(m.boxPublic, account.keys.boxPublic);

  // Epochs: numbered 1, 2, ...; each signed by the owner at its
  // membershipVersion (absent means 1), which never decreases.
  const epochEntries = [...res.epochs].sort((a, b) => a.epoch - b.epoch);
  const epochRecords = new Map<number, EpochRecord>();
  const epochSigners = new Map<number, number>();
  let lastVersion = 1;
  for (let i = 0; i < epochEntries.length; i++) {
    const e = epochEntries[i]!;
    const r = e.record;
    const mv = r.membershipVersion ?? 1;
    if (e.epoch !== i + 1 || r.epoch !== e.epoch || r.vaultId !== vaultId) throw new TrustError(`Epoch ${e.epoch} is out of order`);
    if (!isVersion(mv) || mv > head || mv < lastVersion) throw new TrustError(`Epoch ${e.epoch} names a wrong membership version`);
    if (!verify(EPOCH_DOMAIN, r, signature(e.signature, `Epoch ${e.epoch}`), ownerAt.get(mv)!.signPublic)) {
      throw new TrustError(`Epoch ${e.epoch} is not signed by the vault owner`);
    }
    epochRecords.set(e.epoch, r);
    epochSigners.set(e.epoch, mv);
    lastVersion = mv;
  }
  if (epochRecords.size === 0) throw new TrustError("The vault has no epochs");
  const newest = epochEntries.length;
  /** The epoch's signer vouches for the chain up to its membershipVersion. */
  const namesChain = (r: EpochRecord, mv: number) => r.membershipHash === hashAt.get(mv);

  // Anchor the chain to the pinned owner key.
  const anchor = pin ?? { ownerId: account.userId, ownerSignPublic: account.keys.signPublic };
  const isAnchor = (o: { userId: string; signPublic: Uint8Array }) =>
    o.userId === anchor.ownerId && eq(o.signPublic, anchor.ownerSignPublic);
  const anchored =
    isAnchor(ownerAt.get(1)!) ||
    [...epochRecords].some(([n, r]) => {
      const mv = epochSigners.get(n)!;
      return isAnchor(ownerAt.get(mv)!) && namesChain(r, mv);
    });
  if (!anchored) {
    throw new TrustError(
      pin
        ? "The vault's history is not vouched for by the owner this device trusts"
        : "The vault's history is not vouched for by you and no owner key was pinned for it",
    );
  }
  if (!pin && ownerId !== account.userId) {
    throw new TrustError("The vault's owner is not you and no owner key was pinned for it");
  }
  if (ownerId === account.userId && !ownKeys(owner)) {
    throw new TrustError("The vault claims to be yours with keys that are not yours");
  }

  const self = members.get(account.userId);
  let role: VaultKeys["role"];
  if (self) {
    if (!ownKeys(self)) throw new TrustError("This account is a member of the vault with keys that are not its own");
    role = self.role;
  } else {
    // Not in the chain: only a pending member, whose owner is pinned.
    if (!pin) throw new TrustError("This account is not a member of the vault");
    const listed = (await api.vaults()).find((v) => v.id === vaultId);
    // An owner device added this account after its keys were read: the
    // chain read next holds it.
    if (listed?.status === "active" && retry) return load(api, account, vaultId, pin, false);
    if (listed?.status !== "pending") throw new TrustError("This account is not a member of the vault");
    role = "pending";
  }

  // Grants: signed by the owner at their membershipVersion, for this account
  // while it was a member there. An entry for epoch n counts only when that
  // version is at or after the one epoch n was signed at: the signer owned
  // the vault when or after the epoch existed. Otherwise a former owner could
  // vouch for a key of its choosing under an epoch made after it left.
  const granted = new Map<number, Set<string>>();
  for (const g of res.grants ?? []) {
    const r = g.record;
    const mv = r.membershipVersion;
    if (r.vaultId !== vaultId || r.userId !== account.userId || !isVersion(mv) || mv > head) {
      throw new TrustError("A key grant does not belong to this account, vault and chain");
    }
    if (!membersAt.get(mv)!.has(account.userId)) throw new TrustError("A key grant names a version where you were not a member");
    if (!verify(GRANT_DOMAIN, r, signature(g.signature, "A key grant"), ownerAt.get(mv)!.signPublic)) {
      throw new TrustError("A key grant is not signed by the vault owner");
    }
    for (const [n, hash] of Object.entries(r.envelopeHashes)) {
      if (!/^[1-9][0-9]*$/.test(n) || typeof hash !== "string") throw new TrustError("A key grant is malformed");
      const epoch = Number(n);
      const epochVersion = epochSigners.get(epoch);
      if (epochVersion === undefined || mv < epochVersion) continue;
      if (!granted.has(epoch)) granted.set(epoch, new Set());
      granted.get(epoch)!.add(hash);
    }
  }

  // Envelopes: accepted when the epoch record or a grant holds their hash.
  // Others are ones this account sealed to itself on accepting an invite:
  // readable only with a pinned owner, and never treated as signed.
  const epochs = new Map<number, Uint8Array>();
  let pendingKeys = role === "pending";
  for (const env of res.envelopes) {
    const r = epochRecords.get(env.epoch);
    if (!r || epochs.has(env.epoch)) throw new TrustError(`The key for epoch ${env.epoch} does not match an epoch`);
    const sealed = bytes(env.sealed, `The key for epoch ${env.epoch}`);
    const hash = b64u(sha256(sealed));
    const signed = r.envelopeHashes[account.userId] === hash || !!granted.get(env.epoch)?.has(hash);
    if (!signed) {
      if (!pin || role === "owner") throw new TrustError(`The key for epoch ${env.epoch} was not issued by the vault owner`);
      pendingKeys = true;
    }
    epochs.set(env.epoch, openSealed(sealed, account.keys));
  }
  if (epochs.size === 0) throw new TrustError("No key for this vault");

  // Encrypt only with the newest epoch, and only when the current owner made
  // it since taking over, naming its chain record. A legacy epoch 1 without
  // the fields is anchored through the genesis and still counts.
  const newestRecord = epochRecords.get(newest)!;
  const newestVersion = epochSigners.get(newest)!;
  const legacy =
    newest === 1 && takeoverVersion === 1 && newestRecord.membershipVersion === undefined && newestRecord.membershipHash === undefined;
  // A removal after the newest epoch means the removed member still holds
  // that key: the rotation is missing (withheld by the server, or the
  // owner's device stopped between the two steps).
  const needsRotation =
    newestVersion < takeoverVersion || lastRemoval > newestVersion || !(legacy || namesChain(newestRecord, newestVersion));
  let currentEpoch: number;
  if (pendingKeys || needsRotation) {
    // Reading only. A member added but not granted yet (pending keys) may
    // lack an epoch made while it waited, the newest among them.
    currentEpoch = Math.max(...epochs.keys());
  } else {
    if (!epochs.has(newest)) throw new TrustError("No key for the vault's newest epoch");
    currentEpoch = newest;
  }

  return {
    vaultId,
    ownerId,
    membershipVersion: head,
    headHash: hashAt.get(head)!,
    membersAt,
    members,
    epochs,
    currentEpoch,
    role,
    pendingKeys,
    needsRotation,
    ownerSignPublic: owner.signPublic,
    takeoverVersion,
    epochSigners,
  };
}

/** Whether this device may encrypt and upload with these keys: a writing
 * role, an epoch fit for encrypting, and only owner-issued keys. */
export function canWrite(keys: VaultKeys): boolean {
  return (keys.role === "owner" || keys.role === "editor") && !keys.needsRotation && !keys.pendingKeys;
}

export function decryptVaultName(keys: VaultKeys, encName: string): string {
  const key = keys.epochs.get(1) ?? keys.epochs.get(keys.currentEpoch)!;
  return new TextDecoder().decode(decrypt(key, fromB64u(encName), `${keys.vaultId}|name`));
}
