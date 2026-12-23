// Sharing a vault: invite links, accepting an invite, and the owner's
// activation of accepted invites (protocol doc, "Milestone 2").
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
} from "./crypto";
import { KeyChangedError, type AcceptedKeys, type Keyring, type PublicKeys } from "./keyring";
import type { InviteAcceptance, InviteRole, InviteSummary } from "./protocol";
import { GRANT_DOMAIN, MEMBERSHIP_DOMAIN, type GrantRecord, type MembershipRecord } from "./records";
import { normalizeServerUrl } from "./server-url";
import { loadVaultKeys, TrustError, type OwnerPin, type VaultKeys } from "./vault-keys";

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

/** Keyed BLAKE2b-256 of the ASCII label. */
const derive = (secret: Uint8Array, label: string) => sodium.crypto_generichash(32, te.encode(label), secret);

const inviteAd = (vaultId: string, inviteId: string) => `${vaultId}|invite|${inviteId}`;

/** The MAC an invitee sends with its keys, binding them to the invite. */
function inviteMac(secret: Uint8Array, inviteId: string, userId: string, keys: PublicKeys): Uint8Array {
  const input = canonicalJson({ inviteId, userId, boxPublic: b64u(keys.boxPublic), signPublic: b64u(keys.signPublic) });
  return sodium.crypto_generichash(32, te.encode(input), derive(secret, INVITE_MAC_LABEL));
}

const recordHash = (domain: string, record: object) => b64u(sha256(te.encode(`${domain}\n${canonicalJson(record)}`)));

/** Decode base64url without libsodium, so links parse before it loads. */
function decodeB64u(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** 32 bytes of key from untrusted b64u, or null. */
function key32(s: unknown): Uint8Array | null {
  if (typeof s !== "string") return null;
  try {
    const k = fromB64u(s);
    return k.length === 32 ? k : null;
  } catch {
    return null;
  }
}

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

/** Accept an invite link with this account. The owner and every key come
 * from the payload the link secret opens, never from the server's answers:
 * the owner is pinned (a pin that differs throws `KeyChangedError` and
 * nothing is accepted) and the keyring saved, then every epoch key is sealed
 * to this account and sent with its keys and their MAC. The member is pending
 * until an owner device activates it. */
export async function acceptInvite(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  link: string,
): Promise<{ vaultId: string; vaultName: string; role: InviteRole }> {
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

  // Refuse any disagreement before changing anything. A vault this account
  // already belongs to (its own above all) is never re-pinned: the server's
  // list catches one it does not hide, and the keyring's entry one it does.
  // The save first takes in what this account's other devices pinned.
  await keyring.save();
  const ownerKeys = { boxPublic: payload.ownerBoxPublic, signPublic: payload.ownerSignPublic };
  const known = keyring.vaults.get(vaultId);
  const sameOwner = (o: OwnerPin) => o.ownerId === payload.ownerId && equalBytes(o.ownerSignPublic, payload.ownerSignPublic);
  if (known && !sameOwner(known)) throw new KeyChangedError(payload.ownerId);
  const listed = await api.vaults();
  if (Array.isArray(listed) && listed.some((v) => v?.id === vaultId && v.status === "active")) {
    throw new InviteError("already_member", SERVER_REFUSALS.already_member);
  }
  const pinned = keyring.pin(payload.ownerId, ownerKeys, "invite");
  if (pinned === "changed") throw new KeyChangedError(payload.ownerId);
  keyring.vaults.set(vaultId, { ownerId: payload.ownerId, ownerSignPublic: payload.ownerSignPublic });
  const { vaultConflicts } = await keyring.save();
  if (vaultConflicts.includes(vaultId)) {
    // Another device pinned another owner meanwhile, and this entry was
    // kept over it: drop it again, failing closed, and accept nothing.
    keyring.vaults.delete(vaultId);
    if (pinned === "new") keyring.pins.delete(payload.ownerId);
    await keyring.save().catch(() => {});
    throw new KeyChangedError(payload.ownerId);
  }

  const mine = { boxPublic: account.keys.boxPublic, signPublic: account.keys.signPublic };
  try {
    await inviteCall(() =>
      api.acceptInvite(inviteId, {
        boxPublic: b64u(mine.boxPublic),
        signPublic: b64u(mine.signPublic),
        mac: b64u(inviteMac(secret, inviteId, account.userId, mine)),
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

export interface ActivationResult {
  /** Members added this time. */
  activated: number;
  /** Plain-language problems to show the owner. */
  warnings: string[];
}

/** The invitee keys the server reports, or null when malformed. */
function acceptedKeys(a: InviteAcceptance | undefined): AcceptedKeys | null {
  if (!a || typeof a.userId !== "string" || a.userId === "") return null;
  const boxPublic = key32(a.boxPublic);
  const signPublic = key32(a.signPublic);
  return boxPublic && signPublic ? { userId: a.userId, boxPublic, signPublic } : null;
}

function macMatches(secret: Uint8Array, inviteId: string, invitee: AcceptedKeys, mac: unknown): boolean {
  const got = key32(mac);
  return !!got && sodium.memcmp(got, inviteMac(secret, inviteId, invitee.userId, invitee));
}

const is4xx = (e: unknown) => e instanceof SyncApiError && e.status >= 400 && e.status < 500;

/** Add the members who accepted this owner's invites: for each accepted
 * invite whose secret is in the keyring, check the MAC over the invitee's
 * keys and the keyring's expiry, pin the keys, record them in the keyring
 * entry, append an `add` record with the keyring's role, grant every epoch
 * key at that record's version, and retire the invite. The server's role and
 * expiry are never used. A MAC that does not match withdraws the invite (and
 * with it the pending member): the server may have swapped the keys, and a
 * swapped key was never sent anything. An entry whose recorded keys are
 * already in the verified chain (a pass stopped after its `add`) gets its
 * grant again. Entries past their keyring expiry are pruned. Runs only on an
 * owner device whose keys are fit for writing; the caller passes a freshly
 * loaded keyring. */
export async function activatePending(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
): Promise<ActivationResult> {
  await sodiumReady();
  const warnings: string[] = [];
  let activated = 0;
  const vaultId = keys.vaultId;
  const fit = (k: VaultKeys) => k.role === "owner" && k.ownerId === account.userId && !k.needsRotation;
  const entries = () => [...keyring.invites].filter(([, i]) => i.vaultId === vaultId);
  if (!fit(keys) || entries().length === 0) return { activated, warnings };

  const saveKeyring = async () => {
    const { conflicts, vaultConflicts } = await keyring.save();
    if (conflicts.length > 0 || vaultConflicts.length > 0) {
      warnings.push("Another of your devices pinned different keys for someone. Compare safety codes before sharing further.");
    }
  };
  const deleteInvite = async (inviteId: string) => {
    try {
      await api.deleteInvite(vaultId, inviteId);
    } catch (e) {
      // After an `add` the server has already deleted it.
      if (!(e instanceof SyncApiError && e.code === "not_found")) throw e;
    }
  };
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
  const append = async (invitee: AcceptedKeys, role: InviteRole): Promise<"added" | "same" | "other" | "unfit"> => {
    for (let attempt = 1; ; attempt++) {
      const record: MembershipRecord = {
        vaultId,
        version: head.version + 1,
        prev: head.hash,
        op: "add",
        userId: invitee.userId,
        role,
        boxPublic: b64u(invitee.boxPublic),
        signPublic: b64u(invitee.signPublic),
      };
      const signature = b64u(sign(MEMBERSHIP_DOMAIN, record, account.keys.signPrivate));
      try {
        await api.appendMembership(vaultId, { version: record.version, record, signature });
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
   * the same envelopes. */
  const finish = async (inviteId: string, invitee: AcceptedKeys) => {
    const sealed = [...current.epochs].map(([epoch, k]) => ({ epoch, sealed: seal(k, invitee.boxPublic) }));
    const record: GrantRecord = {
      vaultId,
      userId: invitee.userId,
      membershipVersion: head.version,
      envelopeHashes: Object.fromEntries(sealed.map((x) => [String(x.epoch), b64u(sha256(x.sealed))])),
    };
    await api.putGrant(vaultId, {
      userId: invitee.userId,
      record,
      signature: b64u(sign(GRANT_DOMAIN, record, account.keys.signPrivate)),
      envelopes: sealed.map((x) => ({ epoch: x.epoch, sealed: b64u(x.sealed) })),
    });
    keyring.invites.delete(inviteId);
    await saveKeyring();
    await deleteInvite(inviteId);
    activated++;
  };

  const otherKeys = (who: string) =>
    `${who} is already in the vault with other keys than the ones that accepted your invite, so the invite was withdrawn.`;

  for (const [id, stored] of entries()) {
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
    if (!invitee || !macMatches(stored.secret, id, invitee, inv.accepted?.mac)) {
      await withdraw(
        id,
        `The keys sent for the invite accepted by ${who} do not match the invite, so it was withdrawn. The server may have changed them. Send a new invite if you still want to share.`,
      );
      continue;
    }
    if (stored.expiresAt <= Date.now()) {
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
    if (keyring.pin(invitee.userId, invitee, "invite") === "changed") {
      warnings.push(`${who} accepted an invite with keys that differ from the ones pinned for them earlier. They were not added.`);
      continue;
    }

    // Record the verified keys first, so any owner device can finish.
    keyring.invites.set(id, { ...stored, accepted: invitee });
    await saveKeyring();
    let outcome: Awaited<ReturnType<typeof append>>;
    try {
      outcome = await append(invitee, stored.role);
    } catch (e) {
      if (!is4xx(e)) throw e;
      warnings.push(`${who} could not be added: the server refused (${(e as SyncApiError).code}).`);
      continue;
    }
    if (outcome === "unfit") break;
    if (outcome === "other") await withdraw(id, otherKeys(who));
    else await finish(id, invitee);
  }
  return { activated, warnings };
}
