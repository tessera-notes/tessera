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
  hashNextKey,
  openSealed,
  randomBytes,
  randomId,
  seal,
  sha256,
  sign,
  verify,
  type UserKeys,
} from "./crypto";
import type { KeysResponse } from "./protocol";
import {
  ACCEPTANCE_DOMAIN,
  EPOCH_DOMAIN,
  GRANT_DOMAIN,
  KEYCHANGE_DOMAIN,
  MEMBERSHIP_DOMAIN,
  type EpochRecord,
  type KeyChangeRecord,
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

/** The verified chain names this account with keys it does not hold, now
 * or as previous keys: someone else changed them. */
export class ForeignKeysError extends TrustError {
  constructor() {
    super("Your keys in this vault were changed by someone else. If this was not you, your account may be compromised.");
    this.name = "ForeignKeysError";
  }
}

export interface VaultMember {
  role: Role;
  signPublic: Uint8Array;
  boxPublic: Uint8Array;
  /** b64u SHA-256 of the member's committed next sign key: set by `create`,
   * `add` and `commit-next`, replaced by `rekey`. Absent for a member from
   * before next keys. */
  nextSignHash?: string;
  /** The chain version of the member's latest verified `rekey`. */
  rekeyedAt?: number;
}

export interface VaultKeys {
  vaultId: string;
  ownerId: string;
  membershipVersion: number;
  /** b64u SHA-256 of the verified head record's signing input: the `prev`
   * of the next membership record. */
  headHash: string;
  /** The same hash of every verified membership record, by version. */
  hashAt: Map<number, string>;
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
   * was removed or rekeyed after it: nobody may encrypt or write until the
   * current owner creates a new epoch. */
  needsRotation: boolean;
  /** The chain names this account with one of its previous keys: it reads
   * with them until the owner (or, for its own vault, this account) records
   * the new keys, and writes nothing meanwhile. */
  awaitingRekey: boolean;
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
  // The server requires the account's commitment in the `create` record:
  // none while this session has not verified one (see `commitNextKey`).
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
  const me: VaultMember = {
    role: "owner",
    signPublic: account.keys.signPublic,
    boxPublic: account.keys.boxPublic,
    ...(account.nextSignHash && { nextSignHash: account.nextSignHash }),
  };
  const members = new Map([[account.userId, me]]);
  return {
    vaultId,
    keys: {
      vaultId,
      ownerId: account.userId,
      membershipVersion: 1,
      headHash: epoch.membershipHash!,
      hashAt: new Map([[1, epoch.membershipHash!]]),
      membersAt: new Map([[1, members]]),
      members,
      epochs: new Map([[1, epochKey]]),
      currentEpoch: 1,
      role: "owner",
      pendingKeys: false,
      needsRotation: false,
      awaitingRekey: false,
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

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** A next-key commitment from an untrusted record: b64u of 32 bytes, or
 * none when absent or empty (as `create` and `add` may be). */
function commitment(s: unknown, what: string): string | undefined {
  if (s === undefined || s === "") return undefined;
  if (typeof s !== "string" || bytes(s, `The next-key commitment in ${what.toLowerCase()}`).length !== 32) {
    throw new TrustError(`The next-key commitment in ${what.toLowerCase()} is malformed`);
  }
  return s;
}

/** The member's signed key-change request embedded in a `rekey` or
 * `commit-next` record, checked to be for this record's vault and member
 * and to change the key the chain names for the member now. */
function embeddedRequest(
  r: MembershipRecord,
  kind: KeyChangeRecord["kind"],
  target: VaultMember,
  vaultId: string,
  what: string,
): { record: KeyChangeRecord; signature: Uint8Array } {
  const request: unknown = r.request;
  if (!isObject(request) || !isObject(request.record)) throw new TrustError(`${what} carries no key-change request`);
  const record = request.record as unknown as KeyChangeRecord;
  if (record.kind !== kind || record.vaultId !== vaultId || record.userId !== r.userId) {
    throw new TrustError(`The key-change request in ${what.toLowerCase()} is for another change`);
  }
  if (!eq(publicKey(record.oldSignPublic, `The key-change request in ${what}`), target.signPublic)) {
    throw new TrustError(`The key-change request in ${what.toLowerCase()} does not change the member's current key`);
  }
  return { record, signature: signature(request.signature, `The key-change request in ${what}`) };
}

/** A `rekey` is the member's own request: it names the record's new keys and
 * commitment, and is signed with the key whose hash the chain commits for
 * the member, revealed as `nextSignPublic`. A member without a commitment (a
 * chain from before next keys) signs with its current chain key instead:
 * the accepted bootstrap window. */
function verifyRekey(r: MembershipRecord, target: VaultMember, vaultId: string, what: string): void {
  const { record, signature: sig } = embeddedRequest(r, "rekey", target, vaultId, what);
  if (record.newBoxPublic !== r.boxPublic || record.newSignPublic !== r.signPublic || record.newNextSignHash !== r.nextSignHash) {
    throw new TrustError(`The key-change request in ${what.toLowerCase()} names other keys than the record`);
  }
  let signer = target.signPublic;
  if (target.nextSignHash !== undefined) {
    signer = publicKey(record.nextSignPublic, `The key-change request in ${what}`);
    if (hashNextKey(signer) !== target.nextSignHash) {
      throw new TrustError(`The key-change request in ${what.toLowerCase()} does not reveal the member's committed next key`);
    }
  }
  if (!verify(KEYCHANGE_DOMAIN, record, sig, signer)) {
    throw new TrustError(`The key-change request in ${what.toLowerCase()} is not signed by the member's committed key`);
  }
}

/** An `add` that commits a next key (`next`) embeds the invitee's own
 * acceptance, naming the record's vault, member, keys and commitment and
 * signed with the record's sign key: otherwise the owner could plant a
 * commitment of its own and later forge the member's `rekey`. An `add`
 * without a commitment embeds none. */
function verifyAcceptance(r: MembershipRecord, next: string | undefined, signPublic: Uint8Array, vaultId: string, what: string): void {
  const acceptance: unknown = r.acceptance;
  if (next === undefined) {
    if (acceptance !== undefined) throw new TrustError(`${what} carries an acceptance without a next-key commitment`);
    return;
  }
  if (!isObject(acceptance) || !isObject(acceptance.record)) {
    throw new TrustError(`${what} commits a next key without the invitee's acceptance`);
  }
  const a = acceptance.record;
  if (
    a.vaultId !== vaultId ||
    a.userId !== r.userId ||
    typeof a.inviteId !== "string" ||
    a.inviteId === "" ||
    a.boxPublic !== r.boxPublic ||
    a.signPublic !== r.signPublic ||
    a.nextSignHash !== next
  ) {
    throw new TrustError(`The acceptance in ${what.toLowerCase()} names another invitee, keys or commitment than the record`);
  }
  if (!verify(ACCEPTANCE_DOMAIN, a, signature(acceptance.signature, `The acceptance in ${what}`), signPublic)) {
    throw new TrustError(`The acceptance in ${what.toLowerCase()} is not signed by the invitee`);
  }
}

/** An embedded `commit-next` request names the record's commitment and is
 * signed with the member's current chain key. Required for every member
 * but the owner. */
function verifyCommitRequest(r: MembershipRecord, target: VaultMember, vaultId: string, what: string): void {
  const { record, signature: sig } = embeddedRequest(r, "commit-next", target, vaultId, what);
  if (record.nextSignHash !== r.nextSignHash) {
    throw new TrustError(`The key-change request in ${what.toLowerCase()} names another commitment than the record`);
  }
  if (!verify(KEYCHANGE_DOMAIN, record, sig, target.signPublic)) {
    throw new TrustError(`The key-change request in ${what.toLowerCase()} is not signed by the member`);
  }
}

/** The member a `rekey` or `commit-next` record leaves behind, by the chain
 * rules: `current` is the member as the chain names it before the record
 * (undefined for a non-member), `ownerId` the owner then. Throws
 * `TrustError` for a record that breaks them. The record's own signature is
 * the caller's to check. Also used to check a member's request before an
 * owner device appends it. */
export function applyKeyChange(
  r: MembershipRecord,
  current: VaultMember | undefined,
  ownerId: string,
  vaultId: string,
  what: string,
): VaultMember {
  const recordKeys = { signPublic: publicKey(r.signPublic, what), boxPublic: publicKey(r.boxPublic, what) };
  if (r.op === "rekey") {
    if (!current) throw new TrustError(`${what} changes the keys of a non-member`);
    if (r.role !== current.role) throw new TrustError(`${what} changes a role with new keys`);
    const next = commitment(r.nextSignHash, what);
    if (next === undefined) throw new TrustError(`${what} changes keys without a next-key commitment`);
    verifyRekey(r, current, vaultId, what);
    return { role: current.role, ...recordKeys, nextSignHash: next, rekeyedAt: r.version };
  }
  if (r.op !== "commit-next") throw new TrustError(`${what} is not a key change`);
  if (!current) throw new TrustError(`${what} commits a next key for a non-member`);
  if (r.role !== current.role) throw new TrustError(`${what} changes a role with a commitment`);
  if (!eq(current.signPublic, recordKeys.signPublic) || !eq(current.boxPublic, recordKeys.boxPublic)) {
    throw new TrustError(`${what} changes a member's keys`);
  }
  if (current.nextSignHash !== undefined) throw new TrustError(`${what} commits a next key for a member who has one`);
  const next = commitment(r.nextSignHash, what);
  if (next === undefined) throw new TrustError(`${what} commits no next key`);
  // Another member's commitment needs the member's own signed request:
  // otherwise the owner could commit a key of its choosing and later rekey
  // the member with it. The owner's own is signed by the owner.
  if (r.request !== undefined || r.userId !== ownerId) verifyCommitRequest(r, current, vaultId, what);
  return { ...current, nextSignHash: next };
}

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
  /** The version of the last `rekey` record, or 0. */
  lastRekey: number;
}

/** Walk the membership chain from genesis: each record follows the previous
 * one, obeys the membership rules and is signed by the owner as of the
 * previous version. A `rekey` also carries the member's own request, signed
 * with the next key the chain committed for the member; from its version on
 * the member (the owner too) has the new keys. This proves only that the
 * chain is consistent: genesis keys are self-asserted, so the caller must
 * anchor it to a trusted owner. */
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
  let lastRekey = 0;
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
      const next = commitment(r.nextSignHash, "The vault's first record");
      members.set(r.userId, { role: "owner", ...recordKeys, ...(next !== undefined && { nextSignHash: next }) });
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
        const next = commitment(r.nextSignHash, `Membership record ${version}`);
        verifyAcceptance(r, next, recordKeys.signPublic, vaultId, `Membership record ${version}`);
        members.set(r.userId, { role: r.role, ...recordKeys, ...(next !== undefined && { nextSignHash: next }) });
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
      } else if (r.op === "rekey" || r.op === "commit-next") {
        members.set(r.userId, applyKeyChange(r, current, ownerId, vaultId, `Membership record ${version}`));
        // A self-rekey of the owner moves the owner key: `ownerAt` below
        // takes it from here on.
        if (r.op === "rekey") lastRekey = version;
      } else {
        throw new TrustError(`Unknown membership operation ${String(r.op)}`);
      }
    }
    membersAt.set(version, members);
    ownerAt.set(version, { userId: ownerId, signPublic: members.get(ownerId)!.signPublic });
    prevHash = recordHash(MEMBERSHIP_DOMAIN, r);
    hashAt.set(version, prevHash);
  }
  return { ownerId, takeoverVersion, members, membersAt, ownerAt, hashAt, lastRemoval, lastRekey };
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
 * were read) has its keys read once more.
 *
 * The chain may name this account with one of its previous keys (the keys
 * were replaced and the vault does not record it yet): it then reads with
 * them and writes nothing (`awaitingRekey`). Previous keys never anchor a
 * chain without a pin. Keys that are neither current nor previous throw
 * `ForeignKeysError`. */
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
  const { ownerId, takeoverVersion, members, membersAt, ownerAt, hashAt, lastRemoval, lastRekey } = walkChain(res.membership, vaultId);
  const head = membersAt.size;
  const owner = members.get(ownerId)!;
  /** Every key pair this account holds: the current one, then the previous
   * ones, newest first. */
  const held: UserKeys[] = [account.keys, ...[...account.previousKeys].reverse()];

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

  // Anchor the chain to the pinned owner key, or without a pin to this
  // account's current key only: a previous key is also the lost device's,
  // so it vouches for nothing unpinned. A genuine own vault still naming it
  // anchors through its keyring pin.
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

  // This account's chain entry (the owner's, when it owns the vault) names
  // its current keys, or previous ones until the vault records the change.
  const self = members.get(account.userId);
  let role: VaultKeys["role"];
  let selfKeys = account.keys;
  if (self) {
    const keys = held.find((k) => eq(k.signPublic, self.signPublic) && eq(k.boxPublic, self.boxPublic));
    if (!keys) throw new ForeignKeysError();
    selfKeys = keys;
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

  const awaitingRekey = selfKeys !== account.keys;
  /** Open with the keys the chain names, else any other held: a grant to
   * new keys may lag behind the `rekey`. The hash check above decides
   * whether an envelope counts, not the key that opens it. */
  const openers = [selfKeys, ...held.filter((k) => k !== selfKeys)];
  const open = (sealed: Uint8Array): Uint8Array => {
    for (const k of openers.slice(0, -1)) {
      try {
        return openSealed(sealed, k);
      } catch {
        // try the next key
      }
    }
    return openSealed(sealed, openers.at(-1)!);
  };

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
    epochs.set(env.epoch, open(sealed));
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
  // owner's device stopped between the two steps). So does a rekey: the
  // lost device holds every key until then.
  const needsRotation =
    newestVersion < takeoverVersion ||
    lastRemoval > newestVersion ||
    lastRekey > newestVersion ||
    !(legacy || namesChain(newestRecord, newestVersion));
  let currentEpoch: number;
  if (pendingKeys || needsRotation || awaitingRekey) {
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
    hashAt,
    membersAt,
    members,
    epochs,
    currentEpoch,
    role,
    pendingKeys,
    needsRotation,
    awaitingRekey,
    ownerSignPublic: owner.signPublic,
    takeoverVersion,
    epochSigners,
  };
}

/** Whether this device may encrypt and upload with these keys: a writing
 * role, an epoch fit for encrypting, only owner-issued keys, and a chain
 * that names this account's current keys. */
export function canWrite(keys: VaultKeys): boolean {
  return (keys.role === "owner" || keys.role === "editor") && !keys.needsRotation && !keys.pendingKeys && !keys.awaitingRekey;
}

export function decryptVaultName(keys: VaultKeys, encName: string): string {
  const key = keys.epochs.get(1) ?? keys.epochs.get(keys.currentEpoch)!;
  return new TextDecoder().decode(decrypt(key, fromB64u(encName), `${keys.vaultId}|name`));
}
