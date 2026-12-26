// Sharing a vault: invite links, accepting an invite, the owner's activation
// of accepted invites, and the owner's changes to membership: roles,
// removals, revoked invites and transfers, with the key rotations they need
// (protocol doc, "Milestone 2").
//
// The server relays everything here but is never trusted with it: the invite
// payload is encrypted under a key derived from the link secret, the
// invitee's keys come back with a MAC under another such key, and the role
// and expiry that count are the ones in the owner's own keyring.

import sodium from "libsodium-wrappers-sumo";
import type { SyncAccount } from "./account";
import { SyncApiError, type SyncApi } from "./api";
import {
  b64u,
  canonicalJson,
  decrypt,
  encrypt,
  equalBytes,
  fromB64u,
  randomBytes,
  randomId,
  seal,
  sha256,
  sign,
  sodiumReady,
  verify,
  type UserKeys,
} from "./crypto";
import { inHistory, KeyChangedError, type AcceptedKeys, type KeyNotice, type Keyring, type Pin, type PublicKeys } from "./keyring";
import type { InviteAcceptance, InviteRole, InviteSummary, VaultSummary } from "./protocol";
import {
  ACCEPTANCE_DOMAIN,
  EPOCH_DOMAIN,
  GRANT_DOMAIN,
  MEMBERSHIP_DOMAIN,
  type AcceptanceRecord,
  type EpochRecord,
  type GrantRecord,
  type MembershipRecord,
} from "./records";
import { normalizeServerUrl } from "./server-url";
import { loadVaultKeys, TrustError, type OwnerPin, type VaultKeys, type VaultMember } from "./vault-keys";

export type InviteErrorCode = "used" | "expired" | "not_found" | "already_member" | "bad_link";

/** An invite that cannot be accepted, with a message to show as is. */
export class InviteError extends Error {
  constructor(
    readonly code: InviteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "InviteError";
  }
}

const SERVER_REFUSALS: Record<Exclude<InviteErrorCode, "bad_link">, string> = {
  used: "This invite has already been used. Ask the vault's owner for a new one.",
  expired: "This invite has expired. Ask the vault's owner for a new one.",
  not_found: "This invite does not exist or was withdrawn. Ask the vault's owner for a new one.",
  already_member: "You are already a member of this vault.",
};

const DAY_MS = 86_400_000;
/** A revocation finished (the invite is gone and the key replaced), but the
 * invitee had already been added from it meanwhile and stays a member, with
 * the new key: the owner must remove them to take their access away. */
export class InviteAlreadyJoinedError extends Error {
  constructor(readonly userIds: string[]) {
    super("The invite was revoked, but someone had already joined with it, so they kept their access. Remove them from the members if they should not have it.");
    this.name = "InviteAlreadyJoinedError";
  }
}

export const DEFAULT_INVITE_DAYS = 7;
export const MAX_INVITE_DAYS = 30;

const INVITE_KEY_LABEL = "tessera-invite-key-v1";
const INVITE_MAC_LABEL = "tessera-invite-mac-v1";
const ID = /^[A-Za-z0-9_-]{22}$/;
/** 32 bytes as unpadded base64url. */
const SECRET = /^[A-Za-z0-9_-]{43}$/;

const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });

const badLink = (message: string) => new InviteError("bad_link", message);

/** Just the public keys of a member (without the role). */
const publicKeys = (m: PublicKeys): PublicKeys => ({ boxPublic: m.boxPublic, signPublic: m.signPublic });

/** Keyed BLAKE2b-256 of the ASCII label. */
const derive = (secret: Uint8Array, label: string) => sodium.crypto_generichash(32, te.encode(label), secret);

const inviteAd = (vaultId: string, inviteId: string) => `${vaultId}|invite|${inviteId}`;

/** The MAC an invitee sends with its keys and next-key commitment (null
 * when the account has none), binding them to the invite. */
function inviteMac(
  secret: Uint8Array,
  inviteId: string,
  userId: string,
  keys: PublicKeys,
  nextSignHash: string | null,
): Uint8Array {
  const input = canonicalJson({
    inviteId,
    userId,
    boxPublic: b64u(keys.boxPublic),
    nextSignHash,
    signPublic: b64u(keys.signPublic),
  });
  return sodium.crypto_generichash(32, te.encode(input), derive(secret, INVITE_MAC_LABEL));
}

/** The acceptance an invitee with a next-key commitment signs, and the
 * `add` committing that key embeds: the commitment is the invitee's own. */
export function acceptanceRecord(
  vaultId: string,
  inviteId: string,
  userId: string,
  keys: PublicKeys,
  nextSignHash: string,
): AcceptanceRecord {
  return { vaultId, userId, inviteId, boxPublic: b64u(keys.boxPublic), signPublic: b64u(keys.signPublic), nextSignHash };
}

const recordHash = (domain: string, record: object) => b64u(sha256(te.encode(`${domain}\n${canonicalJson(record)}`)));

/** Decode base64url without libsodium, so links parse before it loads. */
function decodeB64u(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** `n` bytes from untrusted b64u, or null. */
function bytesOf(s: unknown, n: number): Uint8Array | null {
  if (typeof s !== "string") return null;
  try {
    const k = fromB64u(s);
    return k.length === n ? k : null;
  } catch {
    return null;
  }
}

/** 32 bytes of key from untrusted b64u, or null. */
const key32 = (s: unknown) => bytesOf(s, 32);

// ----- links -----

export interface InviteLink {
  serverUrl: string;
  inviteId: string;
  secret: Uint8Array;
}

/** Read `tessera://invite?server=<url>&id=<id>#<secret>`. Throws an
 * `InviteError` (`bad_link`) that explains what is wrong. */
export function parseInviteLink(link: string): InviteLink {
  const m = /^tessera:\/\/invite\?([^#]*)(?:#(.*))?$/.exec(link.trim());
  if (!m) throw badLink("This is not a Tessera invite link.");
  const params = new URLSearchParams(m[1]);
  const server = params.getAll("server");
  const id = params.getAll("id");
  const fragment = m[2];
  if (server.length !== 1 || id.length !== 1 || fragment === undefined || fragment === "") {
    throw badLink("This invite link is incomplete. Copy the whole link and try again.");
  }
  if (!ID.test(id[0]!) || !SECRET.test(fragment)) {
    throw badLink("This invite link is damaged. Copy the whole link and try again.");
  }
  let serverUrl: string;
  try {
    serverUrl = normalizeServerUrl(server[0]!);
  } catch (e) {
    throw badLink(`This invite link names a server that cannot be used. ${(e as Error).message}`);
  }
  return { serverUrl, inviteId: id[0]!, secret: decodeB64u(fragment) };
}

function inviteLink(serverUrl: string, inviteId: string, secret: Uint8Array): string {
  return `tessera://invite?server=${encodeURIComponent(serverUrl)}&id=${inviteId}#${b64u(secret)}`;
}

// ----- the invite payload -----

/** What the link secret opens: everything an invitee trusts. */
interface InvitePayload {
  vaultId: string;
  vaultName: string;
  role: InviteRole;
  ownerId: string;
  ownerBoxPublic: Uint8Array;
  ownerSignPublic: Uint8Array;
  epochs: Map<number, Uint8Array>;
}

function encodePayload(p: InvitePayload): string {
  return canonicalJson({
    epochs: Object.fromEntries([...p.epochs].map(([n, k]) => [String(n), b64u(k)])),
    ownerBoxPublic: b64u(p.ownerBoxPublic),
    ownerId: p.ownerId,
    ownerSignPublic: b64u(p.ownerSignPublic),
    role: p.role,
    vaultId: p.vaultId,
    vaultName: p.vaultName,
  });
}

/** Check the decrypted payload's shape; null if anything is off. */
function decodePayload(json: unknown, vaultId: string): InvitePayload | null {
  if (typeof json !== "object" || json === null) return null;
  const p = json as Record<string, unknown>;
  const ownerBoxPublic = key32(p.ownerBoxPublic);
  const ownerSignPublic = key32(p.ownerSignPublic);
  if (
    p.vaultId !== vaultId ||
    typeof p.vaultName !== "string" ||
    (p.role !== "editor" && p.role !== "reader") ||
    typeof p.ownerId !== "string" ||
    p.ownerId === "" ||
    !ownerBoxPublic ||
    !ownerSignPublic ||
    typeof p.epochs !== "object" ||
    p.epochs === null
  ) {
    return null;
  }
  const epochs = new Map<number, Uint8Array>();
  for (const [n, k] of Object.entries(p.epochs)) {
    const epochKey = key32(k);
    if (!/^[1-9][0-9]*$/.test(n) || !epochKey) return null;
    epochs.set(Number(n), epochKey);
  }
  if (epochs.size === 0) return null;
  return { vaultId, vaultName: p.vaultName, role: p.role, ownerId: p.ownerId, ownerBoxPublic, ownerSignPublic, epochs };
}

// ----- inviting -----

/** Create an invite and return its link. Only the owner, with keys fit for
 * writing, may invite. The secret goes into the keyring (saved first, so any
 * of the owner's devices can activate) and into the link, never to the
 * server. */
export async function createInvite(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  vaultName: string,
  role: InviteRole,
  days = DEFAULT_INVITE_DAYS,
): Promise<string> {
  await sodiumReady();
  if (keys.role !== "owner" || keys.ownerId !== account.userId) throw new Error("Only the vault's owner can invite people.");
  if (keys.awaitingRekey) throw new Error(AWAITING_OWN_REKEY);
  if (keys.needsRotation || keys.pendingKeys) {
    throw new Error("This vault needs a new key before anyone can be invited. Let the owner's device sync first.");
  }
  if (role !== "editor" && role !== "reader") throw new Error("An invite is for an editor or a reader.");
  if (!(Number.isFinite(days) && days > 0 && days <= MAX_INVITE_DAYS)) {
    throw new Error(`An invite can last at most ${MAX_INVITE_DAYS} days.`);
  }
  const vaultId = keys.vaultId;
  const inviteId = randomId();
  const secret = randomBytes(32);
  const expiresAt = Date.now() + Math.round(days * DAY_MS);
  const payload = encodePayload({
    vaultId,
    vaultName,
    role,
    ownerId: account.userId,
    ownerBoxPublic: account.keys.boxPublic,
    ownerSignPublic: account.keys.signPublic,
    epochs: keys.epochs,
  });
  const sealedKeys = b64u(encrypt(derive(secret, INVITE_KEY_LABEL), te.encode(payload), inviteAd(vaultId, inviteId)));

  keyring.invites.set(inviteId, { vaultId, secret, role, expiresAt });
  await keyring.save();
  try {
    await api.createInvite(vaultId, { id: inviteId, role, expiresAt, sealedKeys });
  } catch (e) {
    if (e instanceof SyncApiError && e.status >= 400 && e.status < 500) {
      // Refused: the secret is of no use. A lost answer keeps it, in case
      // the server stored the invite after all.
      keyring.invites.delete(inviteId);
      await keyring.save().catch(() => {});
    }
    throw e;
  }
  return inviteLink(api.baseUrl, inviteId, secret);
}

// ----- accepting -----

async function inviteCall<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof SyncApiError && Object.hasOwn(SERVER_REFUSALS, e.code)) {
      const code = e.code as keyof typeof SERVER_REFUSALS;
      throw new InviteError(code, SERVER_REFUSALS[code]);
    }
    throw e;
  }
}

/** Fetch the invite a link names and open its payload with the link's
 * secret. Only reads. */
async function openInvite(
  api: SyncApi,
  account: SyncAccount,
  link: string,
): Promise<{ inviteId: string; secret: Uint8Array; payload: InvitePayload }> {
  const { serverUrl, inviteId, secret } = parseInviteLink(link);
  await sodiumReady();
  if (normalizeServerUrl(api.baseUrl) !== serverUrl) {
    throw badLink(`This invite is for the sync server at ${serverUrl}. Sign in to that server to accept it.`);
  }
  const info = await inviteCall(() => api.getInvite(inviteId));
  const vaultId = info.vaultId;
  let opened: InvitePayload | null = null;
  if (typeof vaultId === "string" && ID.test(vaultId)) {
    try {
      const plain = decrypt(derive(secret, INVITE_KEY_LABEL), fromB64u(info.sealedKeys), inviteAd(vaultId, inviteId));
      opened = decodePayload(JSON.parse(td.decode(plain)), vaultId);
    } catch {
      opened = null;
    }
  }
  const payload = opened;
  if (!payload) throw badLink("This invite link does not open its invite. The link is damaged, or the invite was changed.");
  if (payload.ownerId === account.userId) throw new InviteError("already_member", SERVER_REFUSALS.already_member);
  return { inviteId, secret, payload };
}

const sameOwnerAs = (payload: InvitePayload) => (o: OwnerPin) =>
  o.ownerId === payload.ownerId && equalBytes(o.ownerSignPublic, payload.ownerSignPublic);

/** What an invite offers, to ask the user before accepting it. */
export interface InvitePreview {
  vaultId: string;
  vaultName: string;
  role: InviteRole;
  ownerId: string;
  /** The owner's keys from the payload: their safety code can be compared. */
  ownerBoxPublic: Uint8Array;
  ownerSignPublic: Uint8Array;
}

/** Read an invite without accepting it: nothing is posted and the keyring
 * is neither changed nor saved. Refuses what `acceptInvite` would refuse
 * before changing anything: an unusable link or invite (`InviteError`), an
 * owner whose keys differ from the ones the keyring pins for them or for
 * the vault (`KeyChangedError`), and a vault this account is already in. */
export async function previewInvite(api: SyncApi, account: SyncAccount, keyring: Keyring, link: string): Promise<InvitePreview> {
  const { payload } = await openInvite(api, account, link);
  const ownerKeys = { boxPublic: payload.ownerBoxPublic, signPublic: payload.ownerSignPublic };
  const known = keyring.vaults.get(payload.vaultId);
  if (known && !sameOwnerAs(payload)(known)) throw new KeyChangedError(payload.ownerId, ownerKeys, payload.vaultId);
  const pinned = keyring.pins.get(payload.ownerId);
  if (pinned && !(equalBytes(pinned.boxPublic, ownerKeys.boxPublic) && equalBytes(pinned.signPublic, ownerKeys.signPublic))) {
    throw new KeyChangedError(payload.ownerId, ownerKeys, payload.vaultId);
  }
  const listed = await api.vaults();
  if (Array.isArray(listed) && listed.some((v) => v?.id === payload.vaultId && v.status === "active")) {
    throw new InviteError("already_member", SERVER_REFUSALS.already_member);
  }
  return {
    vaultId: payload.vaultId,
    vaultName: payload.vaultName,
    role: payload.role,
    ownerId: payload.ownerId,
    ownerBoxPublic: payload.ownerBoxPublic,
    ownerSignPublic: payload.ownerSignPublic,
  };
}

/** Accept an invite link with this account. The owner and every key come
 * from the payload the link secret opens, never from the server's answers:
 * the owner is pinned (a pin that differs throws `KeyChangedError` and
 * nothing is accepted) and the keyring saved, then every epoch key is sealed
 * to this account and sent with its keys and their MAC. The member is pending
 * until an owner device activates it. Ask the user first, with
 * `previewInvite`. */
export async function acceptInvite(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  link: string,
): Promise<{ vaultId: string; vaultName: string; role: InviteRole }> {
  // The server requires the account's commitment with the acceptance: none
  // while this session has not verified one (see `commitNextKey`).
  const { inviteId, secret, payload } = await openInvite(api, account, link);
  const vaultId = payload.vaultId;

  // Refuse any disagreement before changing anything. A vault this account
  // already belongs to (its own above all) is never re-pinned: the server's
  // list catches one it does not hide, and the keyring's entry one it does.
  // The save first takes in what this account's other devices pinned.
  await keyring.save();
  const ownerKeys = { boxPublic: payload.ownerBoxPublic, signPublic: payload.ownerSignPublic };
  const known = keyring.vaults.get(vaultId);
  const sameOwner = sameOwnerAs(payload);
  if (known && !sameOwner(known)) throw new KeyChangedError(payload.ownerId, ownerKeys, payload.vaultId);
  const listed = await api.vaults();
  if (Array.isArray(listed) && listed.some((v) => v?.id === vaultId && v.status === "active")) {
    throw new InviteError("already_member", SERVER_REFUSALS.already_member);
  }
  const pinned = keyring.pin(payload.ownerId, ownerKeys, "invite");
  if (pinned === "changed") throw new KeyChangedError(payload.ownerId, ownerKeys, payload.vaultId);
  keyring.vaults.set(vaultId, { ownerId: payload.ownerId, ownerSignPublic: payload.ownerSignPublic });
  const { vaultConflicts } = await keyring.save();
  if (vaultConflicts.includes(vaultId)) {
    // Another device pinned another owner meanwhile, and this entry was
    // kept over it: drop it again, failing closed, and accept nothing.
    keyring.vaults.delete(vaultId);
    if (pinned === "new") keyring.pins.delete(payload.ownerId);
    await keyring.save().catch(() => {});
    throw new KeyChangedError(payload.ownerId, ownerKeys, payload.vaultId);
  }

  const mine = { boxPublic: account.keys.boxPublic, signPublic: account.keys.signPublic };
  const next = account.nextSignHash;
  // With a commitment, the signed acceptance that the `add` embeds.
  const acceptance = next && acceptanceRecord(vaultId, inviteId, account.userId, mine, next);
  try {
    await inviteCall(() =>
      api.acceptInvite(inviteId, {
        boxPublic: b64u(mine.boxPublic),
        signPublic: b64u(mine.signPublic),
        ...(next && { nextSignHash: next }),
        ...(acceptance && { acceptanceSignature: b64u(sign(ACCEPTANCE_DOMAIN, acceptance, account.keys.signPrivate)) }),
        mac: b64u(inviteMac(secret, inviteId, account.userId, mine, account.nextSignHash)),
        envelopes: [...payload.epochs].map(([epoch, k]) => ({ epoch, sealed: b64u(seal(k, account.keys.boxPublic)) })),
      }),
    );
  } catch (e) {
    // Refused for certain: undo what this call added. After a lost answer
    // the invite may have been accepted, so the pins stay.
    if ((e instanceof InviteError || (e instanceof SyncApiError && e.status >= 400 && e.status < 500)) && !known) {
      keyring.vaults.delete(vaultId);
      if (pinned === "new") keyring.pins.delete(payload.ownerId);
      await keyring.save().catch(() => {});
    }
    throw e;
  }
  return { vaultId, vaultName: payload.vaultName, role: payload.role };
}

// ----- activating -----

/** An invitee whose keys differ from the ones pinned for them: the keys
 * that accepted the invite, and the email the server reports (unsigned). */
export interface ChangedInvitee extends PublicKeys {
  userId: string;
  email?: string;
}

export interface ActivationResult {
  /** Members added this time. */
  activated: number;
  /** Plain-language problems to show the owner. */
  warnings: string[];
  /** Invitees not added because their keys differ from the pinned ones. */
  keyChanges: ChangedInvitee[];
}

/** The invitee keys the server reports, or null when malformed. */
function acceptedKeys(a: InviteAcceptance | undefined): AcceptedKeys | null {
  if (!a || typeof a.userId !== "string" || a.userId === "") return null;
  const boxPublic = key32(a.boxPublic);
  const signPublic = key32(a.signPublic);
  if (!boxPublic || !signPublic) return null;
  // Empty or absent when the invitee's account had none.
  const next = a.nextSignHash;
  if (next === undefined || next === null || next === "") return { userId: a.userId, boxPublic, signPublic };
  if (!key32(next)) return null;
  // A commitment comes with the invitee's signed acceptance.
  const sig = a.acceptanceSignature;
  if (typeof sig !== "string" || !bytesOf(sig, 64)) return null;
  return { userId: a.userId, boxPublic, signPublic, nextSignHash: next, acceptanceSignature: sig };
}

/** The `acceptance` an `add` of `invitee` embeds: none without a
 * commitment. */
function embeddedAcceptance(vaultId: string, inviteId: string, invitee: AcceptedKeys): MembershipRecord["acceptance"] {
  if (!invitee.nextSignHash || !invitee.acceptanceSignature) return undefined;
  return { record: acceptanceRecord(vaultId, inviteId, invitee.userId, invitee, invitee.nextSignHash), signature: invitee.acceptanceSignature };
}

/** The invitee's commitment, if any, comes with its own acceptance, signed
 * with its sign key: otherwise every verifier refuses the `add`. */
function acceptanceVerifies(vaultId: string, inviteId: string, invitee: AcceptedKeys): boolean {
  if (!invitee.nextSignHash) return true;
  const a = embeddedAcceptance(vaultId, inviteId, invitee);
  const sig = a && bytesOf(a.signature, 64);
  return !!a && !!sig && verify(ACCEPTANCE_DOMAIN, a.record, sig, invitee.signPublic);
}

function macMatches(secret: Uint8Array, inviteId: string, invitee: AcceptedKeys, mac: unknown): boolean {
  const got = key32(mac);
  const want = inviteMac(secret, inviteId, invitee.userId, invitee, invitee.nextSignHash ?? null);
  return !!got && sodium.memcmp(got, want);
}

const newestEpoch = (k: VaultKeys) => Math.max(0, ...k.epochSigners.keys());

/** How long after its keyring expiry an accepted invite is still activated. */
const ACCEPTED_GRACE_MS = 7 * 86_400_000;

/** How many grants one activation posts at most while epochs keep coming. */
const GRANT_ATTEMPTS = 3;

const is4xx = (e: unknown) => e instanceof SyncApiError && e.status >= 400 && e.status < 500;

/** Delete an invite on the server; one already gone (404) counts as deleted. */
export async function deleteInviteOnServer(api: SyncApi, vaultId: string, inviteId: string): Promise<void> {
  try {
    await api.deleteInvite(vaultId, inviteId);
  } catch (e) {
    if (!(e instanceof SyncApiError && e.code === "not_found")) throw e;
  }
}

/** A membership record without its place in the chain. */
export type MembershipFields = Omit<MembershipRecord, "vaultId" | "version" | "prev">;

/** Sign the record that follows the verified `head` with `signer` (the owner
 * as of `head`) and append it. Returns the record. A stale head throws: the
 * caller reloads and decides again. */
export async function appendMembership(
  api: SyncApi,
  vaultId: string,
  head: { version: number; hash: string },
  fields: MembershipFields,
  signer: Pick<UserKeys, "signPrivate">,
): Promise<MembershipRecord> {
  const record: MembershipRecord = { vaultId, version: head.version + 1, prev: head.hash, ...fields };
  const signature = b64u(sign(MEMBERSHIP_DOMAIN, record, signer.signPrivate));
  await api.appendMembership(vaultId, { version: record.version, record, signature });
  return record;
}

/** Seal each of `epochs` to `boxPublic` and post this owner's grant for them
 * to `userId`, vouched for at `membershipVersion`, which must be at or after
 * every epoch's own version (the head is). Posting it again replaces the same
 * envelopes. Returns the epochs granted. */
export async function grantEpochs(
  api: SyncApi,
  account: SyncAccount,
  vaultId: string,
  userId: string,
  boxPublic: Uint8Array,
  epochs: Map<number, Uint8Array>,
  membershipVersion: number,
): Promise<number[]> {
  const sealed = [...epochs].map(([epoch, k]) => ({ epoch, sealed: seal(k, boxPublic) }));
  const record: GrantRecord = {
    vaultId,
    userId,
    membershipVersion,
    envelopeHashes: Object.fromEntries(sealed.map((x) => [String(x.epoch), b64u(sha256(x.sealed))])),
  };
  await api.putGrant(vaultId, {
    userId,
    record,
    signature: b64u(sign(GRANT_DOMAIN, record, account.keys.signPrivate)),
    envelopes: sealed.map((x) => ({ epoch: x.epoch, sealed: b64u(x.sealed) })),
  });
  return sealed.map((x) => x.epoch);
}

/** Add the members who accepted this owner's invites: for each accepted
 * invite whose secret is in the keyring, check the MAC over the invitee's
 * keys and the keyring's expiry, pin the keys, record them in the keyring
 * entry, append an `add` record with the keyring's role, grant every epoch
 * key at that record's version, and retire the invite. The server's role and
 * expiry are never used; an accepted invite is still activated for a week
 * after its keyring expiry, so that one accepted in time is not lost to
 * owner devices that were offline. A MAC that does not match withdraws the invite (and
 * with it the pending member): the server may have swapped the keys, and a
 * swapped key was never sent anything. An entry whose recorded keys are
 * already in the verified chain (a pass stopped after its `add`) gets its
 * grant again. Open entries past their keyring expiry are pruned. An entry marked
 * `revoking` is never activated or pruned: its invite is deleted on the
 * server again and the entry left for `revokeInvite`. Runs only on an
 * owner device whose keys are fit for writing; the caller passes a freshly
 * loaded keyring. Each entry is read from the keyring when its turn comes,
 * so a mark or removal merged in by an earlier save of the pass counts. */
export async function activatePending(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
): Promise<ActivationResult> {
  await sodiumReady();
  const warnings: string[] = [];
  const keyChanges: ChangedInvitee[] = [];
  let activated = 0;
  const vaultId = keys.vaultId;
  const fit = (k: VaultKeys) => k.role === "owner" && k.ownerId === account.userId && !k.needsRotation && !k.awaitingRekey;
  const entries = () => [...keyring.invites].filter(([, i]) => i.vaultId === vaultId);
  if (!fit(keys) || entries().length === 0) return { activated, warnings, keyChanges };

  const saveKeyring = async () => {
    const { conflicts, vaultConflicts } = await keyring.save();
    if (conflicts.length > 0 || vaultConflicts.length > 0) {
      warnings.push("Another of your devices pinned different keys for someone. Compare safety codes before sharing further.");
    }
  };
  // After an `add` the server has already deleted it.
  const deleteInvite = (inviteId: string) => deleteInviteOnServer(api, vaultId, inviteId);
  /** Withdraw an invite on the server first, so a failure retries later. */
  const withdraw = async (inviteId: string, warning?: string) => {
    await deleteInvite(inviteId);
    keyring.invites.delete(inviteId);
    await saveKeyring();
    if (warning) warnings.push(warning);
  };

  const listed = await api.listInvites(vaultId);
  if (!Array.isArray(listed)) throw new TrustError("The server's list of invites is malformed");
  const accepted = new Map<string, InviteSummary>();
  for (const inv of listed) if (inv?.status === "accepted" && typeof inv.id === "string") accepted.set(inv.id, inv);
  let current = keys;
  let head = { version: keys.membershipVersion, hash: keys.headHash };

  /** Whether the verified chain holds the user, and with exactly these keys. */
  const inChain = (k: AcceptedKeys): "absent" | "same" | "other" => {
    const m = current.members.get(k.userId);
    if (!m) return "absent";
    return equalBytes(m.boxPublic, k.boxPublic) && equalBytes(m.signPublic, k.signPublic) ? "same" : "other";
  };

  /** Append the `add` record; on a stale head, reload and retry once. */
  const append = async (inviteId: string, invitee: AcceptedKeys, role: InviteRole): Promise<"added" | "same" | "other" | "unfit"> => {
    const acceptance = embeddedAcceptance(vaultId, inviteId, invitee);
    for (let attempt = 1; ; attempt++) {
      const fields: MembershipFields = {
        op: "add",
        userId: invitee.userId,
        role,
        boxPublic: b64u(invitee.boxPublic),
        signPublic: b64u(invitee.signPublic),
        ...(invitee.nextSignHash && { nextSignHash: invitee.nextSignHash }),
        ...(acceptance && { acceptance }),
      };
      try {
        const record = await appendMembership(api, vaultId, head, fields, account.keys);
        head = { version: record.version, hash: recordHash(MEMBERSHIP_DOMAIN, record) };
        return "added";
      } catch (e) {
        if (!(e instanceof SyncApiError && e.code === "stale") || attempt === 2) throw e;
      }
      // The chain moved (another owner device): reload it.
      current = await loadVaultKeys(api, account, vaultId, keyring.pinFor(vaultId));
      head = { version: current.membershipVersion, hash: current.headHash };
      if (!fit(current)) return "unfit";
      const there = inChain(invitee);
      if (there !== "absent") return there;
    }
  };

  /** Seal every epoch key held to a member the verified chain (or the `add`
   * just made) holds with these keys, vouched for at the head version, which
   * follows every epoch; then retire the invite. Posting it again replaces
   * the same envelopes. Another owner device may have made an epoch meanwhile,
   * sealed only to the members it saw: the keys are reloaded after the grant,
   * and a newest epoch it missed is granted again (at most `GRANT_ATTEMPTS`
   * grants; past that the entry stays and the next pass finishes it). */
  const finish = async (inviteId: string, invitee: AcceptedKeys) => {
    for (let attempt = 1; ; attempt++) {
      const sealed = await grantEpochs(api, account, vaultId, invitee.userId, invitee.boxPublic, current.epochs, head.version);
      const fresh = await loadVaultKeys(api, account, vaultId, keyring.pinFor(vaultId));
      if (!fit(fresh) || sealed.includes(newestEpoch(fresh))) break;
      current = fresh;
      head = { version: current.membershipVersion, hash: current.headHash };
      // Removed or replaced meanwhile: nothing more to grant.
      if (inChain(invitee) !== "same") break;
      if (attempt === GRANT_ATTEMPTS) return;
    }
    keyring.invites.delete(inviteId);
    await saveKeyring();
    await deleteInvite(inviteId);
    activated++;
  };

  const otherKeys = (who: string) =>
    `${who} is already in the vault with other keys than the ones that accepted your invite, so the invite was withdrawn.`;

  for (const [id] of entries()) {
    // Read afresh: a save earlier in this pass merged in what other devices
    // wrote, which may mark this entry or drop it (revoked, withdrawn or
    // finished there). A dropped entry is deleted on the server again.
    const stored = keyring.invites.get(id);
    if (!stored) {
      await deleteInvite(id);
      continue;
    }
    // Being revoked: never activated or pruned. Delete it on the server again
    // (a server that kept it gains nothing); `revokeInvite` drops the entry.
    if (stored.revoking) {
      await deleteInvite(id);
      continue;
    }
    // A pass that stopped after its `add`: finish from the recorded keys.
    if (stored.accepted) {
      const there = inChain(stored.accepted);
      if (there === "same") {
        await finish(id, stored.accepted);
        continue;
      }
      if (there === "other") {
        await withdraw(id, otherKeys("Someone you invited"));
        continue;
      }
    }
    const inv = accepted.get(id);
    if (!inv) {
      // Open, or gone from the server: drop it once the keyring says it expired.
      if (stored.expiresAt <= Date.now()) await withdraw(id);
      continue;
    }
    const who = typeof inv.accepted?.email === "string" ? inv.accepted.email : "someone";
    const invitee = acceptedKeys(inv.accepted);
    if (!invitee || !macMatches(stored.secret, id, invitee, inv.accepted?.mac) || !acceptanceVerifies(vaultId, id, invitee)) {
      await withdraw(
        id,
        `The keys sent for the invite accepted by ${who} do not match the invite, so it was withdrawn. The server may have changed them. Send a new invite if you still want to share.`,
      );
      continue;
    }
    // Accepted (the server refuses that after its own expiry), perhaps while
    // the owner's devices were offline: added until a week past the expiry.
    if (stored.expiresAt + ACCEPTED_GRACE_MS <= Date.now()) {
      await withdraw(id, `The invite accepted by ${who} expired before one of your devices could add them, so it was withdrawn.`);
      continue;
    }
    const there = inChain(invitee);
    if (there === "same") {
      await finish(id, invitee);
      continue;
    }
    if (there === "other") {
      await withdraw(id, otherKeys(who));
      continue;
    }
    if (keyring.pin(invitee.userId, invitee, "invite", invitee.nextSignHash) === "changed") {
      warnings.push(`${who} accepted an invite with keys that differ from the ones pinned for them earlier. They were not added.`);
      keyChanges.push({
        userId: invitee.userId,
        ...(typeof inv.accepted?.email === "string" && { email: inv.accepted.email }),
        boxPublic: invitee.boxPublic,
        signPublic: invitee.signPublic,
      });
      continue;
    }

    // Record the verified keys first, so any owner device can finish.
    keyring.invites.set(id, { ...stored, accepted: invitee });
    await saveKeyring();
    // The save merged in what other devices wrote: one may be revoking it,
    // or have dropped it (revoked, withdrawn or finished there).
    const merged = keyring.invites.get(id);
    if (!merged || merged.revoking) {
      await deleteInvite(id);
      continue;
    }
    let outcome: Awaited<ReturnType<typeof append>>;
    try {
      outcome = await append(id, invitee, stored.role);
    } catch (e) {
      if (!is4xx(e)) throw e;
      warnings.push(`${who} could not be added: the server refused (${(e as SyncApiError).code}).`);
      continue;
    }
    if (outcome === "unfit") break;
    if (outcome === "other") await withdraw(id, otherKeys(who));
    else await finish(id, invitee);
  }
  return { activated, warnings, keyChanges };
}


// ----- listing vaults -----

export interface ListedVault {
  summary: VaultSummary;
  /** Null when the vault did not verify. */
  keys: VaultKeys | null;
}

/** Load the keys of every vault the server lists for this account, each with
 * the keyring's pin. A vault with no pin loads only if it is listed as owned,
 * and then only if the chain proves this account owns it: such a vault is
 * pinned as its own (`pinOwnVault`), so that no invite can later name
 * another owner for it, and the keyring saved if anything was pinned. A
 * vault that fails to load for any reason has `keys` null. */
export async function verifyListedVaults(api: SyncApi, account: SyncAccount, keyring: Keyring): Promise<ListedVault[]> {
  const out: ListedVault[] = [];
  let pinned = false;
  for (const summary of await api.vaults()) {
    let keys: VaultKeys | null = null;
    const pin = keyring.pinFor(summary.id);
    try {
      if (pin || summary.role === "owner") keys = await loadVaultKeys(api, account, summary.id, pin);
    } catch {
      // Shown as a vault that could not be verified.
    }
    if (keys && !pin && keys.ownerId === account.userId) {
      keyring.pinOwnVault(summary.id, account, keys.ownerSignPublic);
      pinned = true;
    }
    out.push({ summary, keys });
  }
  if (pinned) await keyring.save();
  return out;
}

// ----- changing membership -----

const isStale = (e: unknown) => e instanceof SyncApiError && e.code === "stale";

/** The chain still names this owner's previous key: whatever the current key
 * signed there would not verify. */
const AWAITING_OWN_REKEY = "This vault still names your old keys. Sync first to move it to your new keys.";

/** Refuse unless this account owns the vault by the verified chain and holds
 * only owner-issued keys. `settled` also refuses a vault that waits for a
 * rotation. */
function requireOwner(account: SyncAccount, keys: VaultKeys, settled: boolean): void {
  if (keys.role !== "owner" || keys.ownerId !== account.userId) {
    throw new Error("Only the vault's owner can change who is in it.");
  }
  if (keys.pendingKeys) throw new Error("This vault's keys are not all issued by its owner yet. Sync first.");
  if (keys.awaitingRekey) throw new Error(AWAITING_OWN_REKEY);
  if (settled && keys.needsRotation) {
    throw new Error("This vault needs a new key before its members can change. Let the owner's device sync first.");
  }
}

/** A member other than the owner, from the verified chain. */
function otherMember(account: SyncAccount, keys: VaultKeys, userId: string): VaultMember {
  const m = keys.members.get(userId);
  if (!m || userId === account.userId || userId === keys.ownerId || m.role === "owner") {
    throw new Error("That person is not a member of this vault other than its owner.");
  }
  return m;
}

/** Sign and append the record after the verified head, naming the keys the
 * verified chain holds for the user, never ones from the server. Returns the
 * record. A stale head throws: the caller reloads and decides again. */
async function appendChange(
  api: SyncApi,
  account: SyncAccount,
  keys: VaultKeys,
  op: "role" | "remove" | "transfer",
  userId: string,
  member: VaultMember,
  role: MembershipRecord["role"],
): Promise<MembershipRecord> {
  const head = { version: keys.membershipVersion, hash: keys.headHash };
  const fields = { op, userId, role, boxPublic: b64u(member.boxPublic), signPublic: b64u(member.signPublic) };
  return appendMembership(api, keys.vaultId, head, fields, account.keys);
}

/** The member as the verified chain held it before its current keys,
 * through consecutive `rekey` records, newest first, each with the
 * commitment the next `rekey` revealed: empty unless its current keys came
 * from a verified `rekey`. */
function rekeyedFrom(keys: VaultKeys, userId: string, m: VaultMember): VaultMember[] {
  const out: VaultMember[] = [];
  for (let cur = m; cur.rekeyedAt !== undefined; ) {
    const before = keys.membersAt.get(cur.rekeyedAt - 1)?.get(userId);
    if (!before) break;
    out.push(before);
    cur = before;
  }
  return out;
}

type Advance = { userId: string; member: VaultMember; between: PublicKeys[] };

const samePublic = (a: PublicKeys, b: PublicKeys) => equalBytes(a.boxPublic, b.boxPublic) && equalBytes(a.signPublic, b.signPublic);

/** How each member's chain keys (`others`, from the verified `keys`) stand
 * against the keyring's pins. Keys from the pin's history (waiting: that
 * vault's owner has not recorded the change yet) and members not pinned yet
 * are left out; keys equal to the pin are too, but give the pin the chain's
 * commitment when it has none recorded (`commitments`). A member whose
 * chain reached its current keys from the pinned ones through verified
 * `rekey` records is an advance, with the keys the chain held in between,
 * oldest first, but only when the `rekey` from the pinned keys revealed the
 * key of the commitment recorded with the pin (both none: the bootstrap
 * window). Otherwise the pinned keys may have been added again with a
 * commitment someone else chose (a lost device's key signs the acceptance),
 * and the difference is unexplained, as is any other. */
function pinStanding(keyring: Keyring, keys: VaultKeys, others: [string, VaultMember][]) {
  const advances: Advance[] = [];
  const unexplained: [string, VaultMember][] = [];
  const commitments: [string, VaultMember][] = [];
  for (const [userId, m] of others) {
    const pinned = keyring.pins.get(userId);
    if (!pinned || inHistory(pinned, m)) continue;
    if (samePublic(pinned, m)) {
      if (pinned.nextSignHash === undefined && m.nextSignHash !== undefined) commitments.push([userId, m]);
      continue;
    }
    const earlier = rekeyedFrom(keys, userId, m);
    const from = earlier.findIndex((k) => samePublic(k, pinned));
    if (from < 0 || earlier[from]!.nextSignHash !== pinned.nextSignHash) unexplained.push([userId, m]);
    else advances.push({ userId, member: m, between: earlier.slice(0, from).reverse().map(publicKeys) });
  }
  return { advances, unexplained, commitments };
}

/** No pin yet, the pinned keys, or keys from the pin's history. */
function acceptedByPin(keyring: Keyring, userId: string, m: VaultMember): boolean {
  const p = keyring.pins.get(userId);
  return !p || samePublic(p, m) || inHistory(p, m);
}

/** Move the pins of `standing.advances` forward, record the commitments of
 * `standing.commitments`, pin `others` not pinned yet from the chain (with
 * their commitment), and save the keyring when anything changed. The
 * notices go into `notices` once the keyring holding them is saved; a failed
 * save moves the pins back (so that the next check finds the change and its
 * notice again) and throws. */
async function movePins(
  keyring: Keyring,
  others: [string, VaultMember][],
  standing: { advances: Advance[]; commitments: [string, VaultMember][] },
  notices: KeyNotice[],
): Promise<void> {
  const moved: { before: Pin; notice: KeyNotice }[] = [];
  for (const { userId, member, between } of standing.advances) {
    const before = keyring.pins.get(userId)!;
    const notice = keyring.advancePin(userId, publicKeys(member), between, member.nextSignHash);
    if (notice) moved.push({ before, notice });
  }
  let changed = standing.advances.length > 0;
  for (const [userId, m] of standing.commitments) if (keyring.noteCommitment(userId, m, m.nextSignHash!)) changed = true;
  for (const [userId, m] of others) if (keyring.pin(userId, m, "chain", m.nextSignHash) === "new") changed = true;
  if (!changed) return;
  try {
    await keyring.save();
  } catch (e) {
    for (const { before, notice } of moved) keyring.revertPin(notice.userId, before, notice.new);
    throw e;
  }
  notices.push(...moved.map((x) => x.notice));
}

/** Check each member's chain keys (`members`, from the verified `keys`)
 * against the keyring's pins. Keys equal to the pin pass; keys from the pin's
 * history pass as waiting (that vault's owner has not recorded the change
 * yet), and the pin stays. A member whose chain reached its current keys
 * from the pinned ones through verified `rekey` records, the first of them
 * revealing the commitment recorded with the pin, moves the pin forward
 * (`pinStanding`). Any other difference throws `KeyChangedError` before anything
 * changes. Members not pinned yet are pinned from the chain, and the keyring
 * saved when anything changed. A notice for each pin moved forward is added
 * to `notices` once the keyring holding it is saved, before the check after
 * the save (which may still throw); a failed save moves the pins back, so
 * the next check finds the change and its notice again. */
export async function checkPins(
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  notices: KeyNotice[],
  members: Map<string, VaultMember> = keys.members,
): Promise<void> {
  const others = [...members].filter(([userId]) => userId !== account.userId);
  const standing = pinStanding(keyring, keys, others);
  const [changed] = standing.unexplained;
  if (changed) throw new KeyChangedError(changed[0], publicKeys(changed[1]));
  await movePins(keyring, others, standing, notices);
  // The merge keeps a pin another device made meanwhile: check again.
  for (const [userId, m] of others) if (!acceptedByPin(keyring, userId, m)) throw new KeyChangedError(userId, publicKeys(m));
}

/** On every load of a vault's verified keys, on member and owner devices
 * alike: follow the other members' verified key changes, as `checkPins`
 * does, without its refusals. A pin moves forward only along verified
 * `rekey` records that start at the pinned keys through the commitment
 * recorded with the pin, adding a notice to `notices`; a pin with none
 * recorded takes the one the chain names with its keys, and members not
 * pinned yet are pinned from the chain (with their commitment), with no
 * notice. Keys that differ any other way are left alone here: the owner's
 * operations refuse them (`checkPins`). Never throws: a keyring that cannot
 * be saved has its pins moved back, and the next load tries again. */
export async function followPins(account: SyncAccount, keyring: Keyring, keys: VaultKeys, notices: KeyNotice[]): Promise<void> {
  const others = [...keys.members].filter(([userId]) => userId !== account.userId);
  try {
    await movePins(keyring, others, pinStanding(keyring, keys, others), notices);
  } catch {
    // Moved back by `movePins`: found again on the next load.
  }
}

/** Reload the keys with the keyring's pin, as owner, never behind `floor`:
 * a chain or epoch set that went back could bring back a removed member or
 * an epoch the removed member holds. */
export async function reloadOwnerKeys(
  api: SyncApi,
  account: SyncAccount,
  vaultId: string,
  pin: OwnerPin | undefined,
  floor: VaultKeys,
): Promise<VaultKeys> {
  const k = await loadVaultKeys(api, account, vaultId, pin);
  requireOwner(account, k, false);
  return notBehind(k, floor);
}

/** Refuse keys whose chain or epochs went back from `floor`. */
export function notBehind(k: VaultKeys, floor: VaultKeys): VaultKeys {
  if (k.membershipVersion < floor.membershipVersion) {
    throw new TrustError("The vault's membership went back to an older version");
  }
  if (newestEpoch(k) < newestEpoch(floor)) throw new TrustError("The vault's keys went back to an older epoch");
  return k;
}

/** How many epochs one `rotateEpoch` posts at most while the chain moves. */
const ROTATION_ATTEMPTS = 3;

/** Create the next epoch with a fresh key. The keys are always reloaded
 * first (with the keyring's pin; the chain may not go back from `keys`), so
 * a caller's stale keys never leave out a member added since. The epoch is
 * signed by this account as owner at the fresh head (naming its record) and
 * sealed to every member of the verified chain there, each cross-checked
 * against the keyring's pins: a member whose pinned keys differ throws
 * `KeyChangedError` before anything is posted. Pending invitees get nothing:
 * activation grants them every epoch. After posting, the keys are reloaded
 * again and every member of that chain, with the same keys, must be among the
 * recipients and the new epoch the one to write with; otherwise (a stale
 * epoch number, a member added or removed meanwhile) it rotates again from
 * there, at most `ROTATION_ATTEMPTS` times in all. Returns the reloaded keys,
 * fit for writing. Allowed while `needsRotation`, which it clears. A pin
 * moved forward by a member's verified `rekey` adds its notice to
 * `notices`, which the caller keeps even when this throws. */
export async function rotateEpoch(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  notices: KeyNotice[],
): Promise<VaultKeys> {
  await sodiumReady();
  requireOwner(account, keys, false);
  const vaultId = keys.vaultId;
  const pin = keyring.pinFor(vaultId);
  const reload = (floor: VaultKeys) => reloadOwnerKeys(api, account, vaultId, pin, floor);
  let current = await reload(keys);
  for (let attempt = 1; attempt <= ROTATION_ATTEMPTS; attempt++) {
    const epoch = newestEpoch(current) + 1;
    const recipients = current.members;
    await checkPins(account, keyring, current, notices);
    const key = randomBytes(32);
    const sealed = [...recipients]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([userId, m]) => ({ userId, sealed: seal(key, m.boxPublic) }));
    const record: EpochRecord = {
      vaultId,
      epoch,
      members: sealed.map((s) => s.userId),
      envelopeHashes: Object.fromEntries(sealed.map((s) => [s.userId, b64u(sha256(s.sealed))])),
      membershipVersion: current.membershipVersion,
      membershipHash: current.headHash,
    };
    try {
      await api.appendEpoch(vaultId, {
        epoch,
        record,
        signature: b64u(sign(EPOCH_DOMAIN, record, account.keys.signPrivate)),
        envelopes: sealed.map((s) => ({ userId: s.userId, sealed: b64u(s.sealed) })),
      });
    } catch (e) {
      if (!isStale(e)) throw e;
      // Another owner device made an epoch or changed the chain meanwhile.
      current = await reload(current);
      continue;
    }
    const fresh = await reload(current);
    if (newestEpoch(fresh) < epoch) {
      throw new TrustError("The server does not show the vault's new key");
    }
    const covered = [...fresh.members].every(([userId, m]) => {
      const r = recipients.get(userId);
      return !!r && equalBytes(r.boxPublic, m.boxPublic) && equalBytes(r.signPublic, m.signPublic);
    });
    if (covered && !fresh.needsRotation && fresh.currentEpoch === epoch) return fresh;
    // Someone joined or left, or another device rotated, while this one did.
    current = fresh;
  }
  throw new Error("The vault's members kept changing while its key was being replaced. Try again.");
}

/** Change a member's role to editor or reader, with an owner-signed `role`
 * record naming the member's keys from the verified chain. No new epoch: a
 * reader still reads. */
export async function changeRole(
  api: SyncApi,
  account: SyncAccount,
  keys: VaultKeys,
  userId: string,
  role: "editor" | "reader",
): Promise<void> {
  await sodiumReady();
  requireOwner(account, keys, true);
  if (role !== "editor" && role !== "reader") throw new Error("A member is an editor or a reader.");
  const member = otherMember(account, keys, userId);
  if (member.role === role) return;
  await appendChange(api, account, keys, "role", userId, member, role);
}

/** Remove a member: append an owner-signed `remove` record naming the keys
 * the verified chain holds for them, then rotate to a new epoch sealed only
 * to the remaining members. Returns the keys after the rotation; notices of
 * pins moved forward are added to `notices`. */
export async function removeMember(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  userId: string,
  notices: KeyNotice[],
): Promise<VaultKeys> {
  await sodiumReady();
  // A vault already waiting for a rotation may still lose members: the
  // rotation below clears it.
  requireOwner(account, keys, false);
  const member = otherMember(account, keys, userId);
  // Refuse before the record if the rotation could not seal to everyone left.
  await checkPins(account, keyring, keys, notices, new Map([...keys.members].filter(([id]) => id !== userId)));
  const record = await appendChange(api, account, keys, "remove", userId, member, member.role);
  // If anything below fails, the removal stands without its rotation. The
  // removed member still holds the newest key, so every load reports
  // `needsRotation` (a removal newer than the newest epoch), nobody encrypts
  // with that key, and the owner's next `rotateEpoch` completes it.
  const reloaded = await loadVaultKeys(api, account, keys.vaultId, keyring.pinFor(keys.vaultId));
  if (reloaded.membershipVersion < record.version || reloaded.members.has(userId)) {
    throw new TrustError("The server does not show the removal that was just made");
  }
  return rotateEpoch(api, account, keyring, reloaded, notices);
}

/** Revoke an invite: delete it on the server (which drops a pending member
 * who accepted it, with their envelopes), then always rotate, since whoever
 * read the link holds the epoch keys it carried, and only then drop its
 * secret from the keyring. The members' pins are checked first, so a
 * rotation refused for a changed key deletes nothing. Before the delete the
 * keyring entry is marked `revoking`, so no owner device activates or prunes
 * it, and it stays until the rotation succeeds: calling this again with the
 * same id (a 404 on the delete counts as gone) completes it, even while the
 * keys report `needsRotation`. The rotation starts from keys reloaded no
 * older than `keys`. A member already
 * activated from the invite stays a member: remove them with `removeMember`.
 * Returns the keys after the rotation; notices of pins moved forward are
 * added to `notices`. */
export async function revokeInvite(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  inviteId: string,
  notices: KeyNotice[],
): Promise<VaultKeys> {
  await sodiumReady();
  const vaultId = keys.vaultId;
  const stored = keyring.invites.get(inviteId);
  // A retry may run while the vault waits for the rotation it completes.
  requireOwner(account, keys, !stored?.revoking);
  if (stored && stored.vaultId !== vaultId) throw new Error("That invite is for another vault.");
  const fresh = await reloadOwnerKeys(api, account, vaultId, keyring.pinFor(vaultId), keys);
  await checkPins(account, keyring, fresh, notices);
  // Marked and stored first, so that no owner device activates it meanwhile
  // and the entry stays to retry from until the new epoch exists. Saved even
  // when already marked: an earlier save of the mark may have failed.
  if (stored) {
    if (!stored.revoking) keyring.invites.set(inviteId, { ...stored, revoking: true });
    await keyring.save();
  }
  // The save merged in what other devices wrote: a recorded acceptance, or
  // the entry gone because one of them finished activating it.
  const merged = keyring.invites.get(inviteId);
  await deleteInviteOnServer(api, vaultId, inviteId);
  const rotated = await rotateEpoch(api, account, keyring, fresh, notices);
  if (keyring.invites.delete(inviteId)) await keyring.save();
  // Someone activated from it meanwhile is a member, sealed the new key: say
  // so rather than report the invite as revoked. Without any record of who
  // accepted it (finished elsewhere), whoever joined since `keys` counts.
  const invitee = merged?.accepted?.userId ?? stored?.accepted?.userId;
  const joined = invitee
    ? [invitee].filter((id) => rotated.members.has(id))
    : merged
      ? []
      : [...rotated.members.keys()].filter((id) => !keys.members.has(id));
  if (joined.length > 0) throw new InviteAlreadyJoinedError(joined);
  return rotated;
}

/** Hand the vault to an active editor with an owner-signed `transfer` record
 * naming the editor's keys from the verified chain (cross-checked against the
 * keyring's pin for them). No rotation: the new owner's device must make one
 * before anyone writes again (`needsRotation`).
 *
 * Refused while the keyring holds invites for the vault: only an owner
 * device can activate or revoke them.
 *
 * The keyring keeps this account as the vault's pinned owner: the transfer is
 * signed by that key, so the chain still verifies against it, while a pin on
 * the new owner would anchor nothing until the new owner signs an epoch. The
 * pin advances once such an epoch anchors the chain. A vault with no keyring
 * entry gets this account's own entry first, since without a pin a vault
 * owned by someone else does not load. A notice for the editor's pin moved
 * forward is added to `notices`. */
export async function transferOwnership(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  toUserId: string,
  notices: KeyNotice[],
): Promise<void> {
  await sodiumReady();
  requireOwner(account, keys, true);
  const member = otherMember(account, keys, toUserId);
  if (member.role !== "editor") throw new Error("Only an editor can become the vault's owner.");
  await checkPins(account, keyring, keys, notices, new Map([[toUserId, member]]));
  // Only this account's devices could activate or revoke them afterwards,
  // and as a former owner they no longer may: the invites would be stranded.
  if ([...keyring.invites.values()].some((i) => i.vaultId === keys.vaultId)) {
    throw new Error("This vault has invites that are still open. Revoke or finish the open invites first.");
  }
  if (!keyring.pinFor(keys.vaultId)) {
    keyring.pinOwnVault(keys.vaultId, account);
    await keyring.save();
  }
  await appendChange(api, account, keys, "transfer", toUserId, member, "owner");
}
