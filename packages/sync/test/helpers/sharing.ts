// Sharing helpers for tests: sign up extra users, run the server's invite
// flow, and append owner-signed membership, epoch and grant records with the
// real crypto. They do only what a test needs; the client's own sharing flows
// live in the sync package.

import { SyncAccount } from "../../src/account";
import { SyncApi } from "../../src/api";
import { b64u, canonicalJson, encrypt, randomBytes, randomId, seal, sha256, sign, type UserKeys } from "../../src/crypto";
import type { KeysResponse, VaultSummary } from "../../src/protocol";
import { acceptanceRecord } from "../../src/sharing";
import {
  ACCEPTANCE_DOMAIN,
  EPOCH_DOMAIN,
  GRANT_DOMAIN,
  KEYCHANGE_DOMAIN,
  MEMBERSHIP_DOMAIN,
  type EpochRecord,
  type GrantRecord,
  type KeyChangeRecord,
  type MembershipRecord,
  type Role,
} from "../../src/records";
import type { TestServer } from "./server";

const te = new TextEncoder();

/** b64u SHA-256 of a record's signing input: a membership record's `prev`. */
export function recordHash(domain: string, record: object): string {
  return b64u(sha256(te.encode(`${domain}\n${canonicalJson(record)}`)));
}

export const envelopeHash = (sealed: Uint8Array): string => b64u(sha256(sealed));

/** A user as named in a membership record. */
export interface MemberKeys {
  userId: string;
  boxPublic: Uint8Array;
  signPublic: Uint8Array;
  /** The member's next-key commitment, carried by `create` and `add`. */
  nextSignHash?: string;
  /** The member's sign key, when the test holds it: an `add` committing a
   * next key embeds an acceptance signed with it. */
  signPrivate?: Uint8Array;
}

export const memberOf = (a: SyncAccount): MemberKeys => ({
  userId: a.userId,
  boxPublic: a.keys.boxPublic,
  signPublic: a.keys.signPublic,
  ...(a.nextSignHash && { nextSignHash: a.nextSignHash }),
  signPrivate: a.keys.signPrivate,
});

type Acceptance = NonNullable<MembershipRecord["acceptance"]>;

/** The acceptance `member` signs for `inviteId` (any id for a chain the
 * server never sees), or undefined without a commitment. */
export function signedAcceptance(vaultId: string, member: MemberKeys, inviteId = randomId()): Acceptance | undefined {
  if (!member.nextSignHash || !member.signPrivate) return undefined;
  const record = acceptanceRecord(vaultId, inviteId, member.userId, member, member.nextSignHash);
  return { record, signature: b64u(sign(ACCEPTANCE_DOMAIN, record, member.signPrivate)) };
}

let users = 0;

/** Sign up a fresh user (the server's setup code must already be spent). */
export async function newUser(server: TestServer, name = "user"): Promise<SyncAccount> {
  const email = `${name}${++users}-${Date.now()}@example.com`;
  const { account } = await SyncAccount.signUp(new SyncApi(server.url), email, "sharing test password", undefined, {
    name,
    platform: "test",
  });
  return account;
}

/** The membership record at the head of the server's chain. */
export async function headRecord(api: SyncApi, vaultId: string): Promise<MembershipRecord> {
  const k = await api.keys(vaultId);
  return [...k.membership].sort((a, b) => b.version - a.version)[0]!.record;
}

/** Build the record that follows `prev`, signed with `signer`. An `add`
 * committing a next key embeds `acceptance`, or one `member` signs. */
export function nextRecord(
  prev: MembershipRecord,
  op: MembershipRecord["op"],
  member: MemberKeys,
  role: Role,
  signer: UserKeys,
  acceptance?: Acceptance,
): { version: number; record: MembershipRecord; signature: string } {
  const embedded = op === "add" ? (acceptance ?? signedAcceptance(prev.vaultId, member)) : undefined;
  const record: MembershipRecord = {
    vaultId: prev.vaultId,
    version: prev.version + 1,
    prev: recordHash(MEMBERSHIP_DOMAIN, prev),
    op,
    userId: member.userId,
    role,
    boxPublic: b64u(member.boxPublic),
    signPublic: b64u(member.signPublic),
    ...((op === "create" || op === "add") && member.nextSignHash && { nextSignHash: member.nextSignHash }),
    ...(embedded && { acceptance: embedded }),
  };
  return { version: record.version, record, signature: b64u(sign(MEMBERSHIP_DOMAIN, record, signer.signPrivate)) };
}

type Entry = { version: number; record: MembershipRecord; signature: string };

/** Sign a membership record with `signer`, as an entry of the chain. */
export function signedEntry(record: MembershipRecord, signer: Pick<UserKeys, "signPrivate">): Entry {
  return { version: record.version, record, signature: b64u(sign(MEMBERSHIP_DOMAIN, record, signer.signPrivate)) };
}

/** A member's key-change request, signed with `signer`. */
export function keyChangeRequest(
  record: KeyChangeRecord,
  signer: Pick<UserKeys, "signPrivate">,
): { record: KeyChangeRecord; signature: string } {
  return { record, signature: b64u(sign(KEYCHANGE_DOMAIN, record, signer.signPrivate)) };
}

/** Build the `rekey` that follows `prev`, signed by `owner` (the owner as of
 * `prev`). `old` is the member as the chain names it, `now` its new keys and
 * commitment. The embedded request reveals `nextKey` and is signed with it;
 * `edit` changes the request before it is signed. */
export function rekeyRecord(
  prev: MembershipRecord,
  old: MemberKeys,
  now: MemberKeys,
  role: Role,
  nextKey: Pick<UserKeys, "signPublic" | "signPrivate">,
  owner: Pick<UserKeys, "signPrivate">,
  edit?: (request: KeyChangeRecord) => void,
): Entry {
  const request: KeyChangeRecord = {
    vaultId: prev.vaultId,
    userId: old.userId,
    kind: "rekey",
    oldSignPublic: b64u(old.signPublic),
    nextSignPublic: b64u(nextKey.signPublic),
    newBoxPublic: b64u(now.boxPublic),
    newSignPublic: b64u(now.signPublic),
    ...(now.nextSignHash && { newNextSignHash: now.nextSignHash }),
    reason: "lost-device",
    at: Date.now(),
  };
  edit?.(request);
  const record: MembershipRecord = {
    vaultId: prev.vaultId,
    version: prev.version + 1,
    prev: recordHash(MEMBERSHIP_DOMAIN, prev),
    op: "rekey",
    userId: old.userId,
    role,
    boxPublic: b64u(now.boxPublic),
    signPublic: b64u(now.signPublic),
    ...(now.nextSignHash && { nextSignHash: now.nextSignHash }),
    request: keyChangeRequest(request, nextKey),
  };
  return signedEntry(record, owner);
}

/** Build the `commit-next` that follows `prev`, signed by `owner`: `member`
 * with its keys unchanged, committing to `nextSignHash`, optionally with the
 * member's embedded request. */
export function commitNextRecord(
  prev: MembershipRecord,
  member: MemberKeys,
  role: Role,
  nextSignHash: string,
  owner: Pick<UserKeys, "signPrivate">,
  request?: { record: KeyChangeRecord; signature: string },
): Entry {
  const record: MembershipRecord = {
    vaultId: prev.vaultId,
    version: prev.version + 1,
    prev: recordHash(MEMBERSHIP_DOMAIN, prev),
    op: "commit-next",
    userId: member.userId,
    role,
    boxPublic: b64u(member.boxPublic),
    signPublic: b64u(member.signPublic),
    nextSignHash,
    ...(request && { request }),
  };
  return signedEntry(record, owner);
}

/** A member's `commit-next` request for `nextSignHash`, signed with the
 * member's chain key `signer`. */
export function commitNextRequest(
  vaultId: string,
  member: MemberKeys,
  nextSignHash: string,
  signer: Pick<UserKeys, "signPrivate">,
): { record: KeyChangeRecord; signature: string } {
  return keyChangeRequest(
    { vaultId, userId: member.userId, kind: "commit-next", oldSignPublic: b64u(member.signPublic), nextSignHash, at: Date.now() },
    signer,
  );
}

/** Append a membership record signed by `owner`; returns its version. */
export async function appendRecord(
  owner: SyncAccount,
  vaultId: string,
  op: MembershipRecord["op"],
  member: MemberKeys,
  role: Role,
  acceptance?: Acceptance,
): Promise<number> {
  const entry = nextRecord(await headRecord(owner.api, vaultId), op, member, role, owner.keys, acceptance);
  await owner.api.appendMembership(vaultId, entry);
  return entry.version;
}

/** Create an invite on the server. The payload is never read in these
 * tests, so `sealedKeys` is random bytes. */
export async function invite(owner: SyncAccount, vaultId: string, role: "editor" | "reader"): Promise<string> {
  const id = randomId();
  await owner.api.createInvite(vaultId, { id, role, expiresAt: Date.now() + 86_400_000, sealedKeys: b64u(randomBytes(64)) });
  return id;
}

/** Accept an invite with the invitee's real keys, sealing each epoch key to
 * itself, and return the signed acceptance sent with a commitment. The
 * server does not check the MAC, so it is random. */
export async function accept(
  invitee: SyncAccount,
  inviteId: string,
  epochKeys: Map<number, Uint8Array>,
  vaultId: string,
): Promise<Acceptance | undefined> {
  const acceptance = signedAcceptance(vaultId, memberOf(invitee), inviteId);
  await invitee.api.acceptInvite(inviteId, {
    boxPublic: b64u(invitee.keys.boxPublic),
    signPublic: b64u(invitee.keys.signPublic),
    ...(invitee.nextSignHash && { nextSignHash: invitee.nextSignHash }),
    ...(acceptance && { acceptanceSignature: acceptance.signature }),
    mac: b64u(randomBytes(32)),
    envelopes: [...epochKeys].map(([epoch, key]) => ({ epoch, sealed: b64u(seal(key, invitee.keys.boxPublic)) })),
  });
  return acceptance;
}

export function grantRecord(
  vaultId: string,
  userId: string,
  membershipVersion: number,
  sealed: Map<number, Uint8Array>,
  signer: UserKeys,
  domain = GRANT_DOMAIN,
): { record: GrantRecord; signature: string } {
  const record: GrantRecord = {
    vaultId,
    userId,
    membershipVersion,
    envelopeHashes: Object.fromEntries([...sealed].map(([e, s]) => [String(e), envelopeHash(s)])),
  };
  return { record, signature: b64u(sign(domain, record, signer.signPrivate)) };
}

/** Seal every epoch key to `member` and post an owner-signed grant for them. */
export async function grant(
  owner: SyncAccount,
  vaultId: string,
  member: MemberKeys,
  membershipVersion: number,
  epochKeys: Map<number, Uint8Array>,
): Promise<void> {
  const sealed = new Map([...epochKeys].map(([e, k]) => [e, seal(k, member.boxPublic)]));
  await owner.api.putGrant(vaultId, {
    userId: member.userId,
    ...grantRecord(vaultId, member.userId, membershipVersion, sealed, owner.keys),
    envelopes: [...sealed].map(([epoch, s]) => ({ epoch, sealed: b64u(s) })),
  });
}

/** The whole invite flow: invite, accept, owner-signed `add`, then a grant
 * for every epoch key. Returns the `add` record's version. */
export async function addMember(
  owner: SyncAccount,
  vaultId: string,
  epochKeys: Map<number, Uint8Array>,
  invitee: SyncAccount,
  role: "editor" | "reader",
): Promise<number> {
  const acceptance = await accept(invitee, await invite(owner, vaultId, role), epochKeys, vaultId);
  const version = await appendRecord(owner, vaultId, "add", memberOf(invitee), role, acceptance);
  await grant(owner, vaultId, memberOf(invitee), version, epochKeys);
  return version;
}

/** Create epoch `epoch` with a fresh key, signed by `owner` at
 * `membershipVersion` and sealed to `members`. Returns the key. */
export async function rotate(
  owner: SyncAccount,
  vaultId: string,
  epoch: number,
  membershipVersion: number,
  members: MemberKeys[],
): Promise<Uint8Array> {
  const key = randomBytes(32);
  const sealed = members.map((m) => ({ userId: m.userId, sealed: seal(key, m.boxPublic) }));
  const chain = (await owner.api.keys(vaultId)).membership;
  const at = chain.find((m) => m.version === membershipVersion)!.record;
  const record: EpochRecord = {
    vaultId,
    epoch,
    members: members.map((m) => m.userId),
    envelopeHashes: Object.fromEntries(sealed.map((s) => [s.userId, envelopeHash(s.sealed)])),
    membershipVersion,
    membershipHash: recordHash(MEMBERSHIP_DOMAIN, at),
  };
  await owner.api.appendEpoch(vaultId, {
    epoch,
    record,
    signature: b64u(sign(EPOCH_DOMAIN, record, owner.keys.signPrivate)),
    envelopes: sealed.map((s) => ({ userId: s.userId, sealed: b64u(s.sealed) })),
  });
  return key;
}

/** Create a vault the way milestone 1 clients did: its epoch 1 record has
 * neither `membershipVersion` nor `membershipHash`. Returns the epoch key. */
export async function createLegacyVault(owner: SyncAccount, name: string): Promise<{ vaultId: string; epochKey: Uint8Array }> {
  const vaultId = randomId();
  const epochKey = randomBytes(32);
  const sealed = seal(epochKey, owner.keys.boxPublic);
  const membership: MembershipRecord = {
    vaultId,
    version: 1,
    prev: null,
    op: "create",
    userId: owner.userId,
    role: "owner",
    boxPublic: b64u(owner.keys.boxPublic),
    signPublic: b64u(owner.keys.signPublic),
    ...(owner.nextSignHash && { nextSignHash: owner.nextSignHash }),
  };
  const epoch: EpochRecord = { vaultId, epoch: 1, members: [owner.userId], envelopeHashes: { [owner.userId]: envelopeHash(sealed) } };
  await owner.api.createVault({
    id: vaultId,
    encName: b64u(encrypt(epochKey, te.encode(name), `${vaultId}|name`)),
    membership: { record: membership, signature: b64u(sign(MEMBERSHIP_DOMAIN, membership, owner.keys.signPrivate)) },
    epoch: { record: epoch, signature: b64u(sign(EPOCH_DOMAIN, epoch, owner.keys.signPrivate)) },
    envelope: b64u(sealed),
  });
  return { vaultId, epochKey };
}

/** An API for `account`'s session whose `/keys` and `/vaults` answers are
 * rewritten, standing in for a hostile server. */
export function tamperedApi(
  account: SyncAccount,
  edit: { keys?: (k: KeysResponse) => void; vaults?: (v: VaultSummary[]) => void },
): SyncApi {
  const f: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const url = String(input);
    let body: unknown;
    if (edit.keys && /\/keys$/.test(url)) {
      body = await res.json();
      edit.keys(body as KeysResponse);
    } else if (edit.vaults && /\/vaults$/.test(url) && (init?.method ?? "GET") === "GET") {
      body = await res.json();
      edit.vaults(body as VaultSummary[]);
    } else {
      return res;
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const api = new SyncApi(account.api.baseUrl, f);
  api.token = account.api.token;
  return api;
}
