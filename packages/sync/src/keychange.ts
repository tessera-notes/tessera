// Key changes in vaults (protocol doc, "Milestone 2b: lost device"): after a
// key replacement, a member asks the owner to record its new keys (`rekey`)
// or, for a member from before next keys, its next-key commitment
// (`commit-next`); an owner device verifies each request as every chain walk
// will and records it; an owner records its own change itself.
//
// Signing rules: a previous key of this account signs exactly two things,
// the outer owner signature of its own `rekey` in a vault whose chain still
// names it as owner, and a `rekey` request whose committed next-key hash it
// matches. Everything else is signed with the current key.

import type { SyncAccount } from "./account";
import { SyncApiError, type SyncApi } from "./api";
import { b64u, equalBytes, hashNextKey, sign, sodiumReady, type UserKeys } from "./crypto";
import type { KeyNotice, Keyring } from "./keyring";
import { KEYCHANGE_DOMAIN, type KeyChangeRecord } from "./records";
import {
  appendMembership,
  deleteInviteOnServer,
  grantEpochs,
  notBehind,
  reloadOwnerKeys,
  rotateEpoch,
  type MembershipFields,
} from "./sharing";
import { applyKeyChange, loadVaultKeys, TrustError, type OwnerPin, type VaultKeys, type VaultMember } from "./vault-keys";

const isStale = (e: unknown) => e instanceof SyncApiError && e.code === "stale";

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

const newestEpoch = (k: VaultKeys) => Math.max(0, ...k.epochSigners.keys());

const headOf = (k: VaultKeys) => ({ version: k.membershipVersion, hash: k.headHash });

/** This account's key-change request for a vault, signed:
 * - `rekey`: names the account's current keys and commitment, signed with
 *   the held key (current or previous) whose hash is the chain's commitment
 *   `committed` for this account, revealed as `nextSignPublic`; without a
 *   commitment (a chain from before next keys) with the key the chain names
 *   now, `current.signPublic`;
 * - `commit-next`: commits the account's next key, signed with the key the
 *   chain names now, which must be the current one: a previous key never
 *   signs a commitment.
 *
 * `current` is this account's member entry in the verified chain. Throws
 * `TrustError` when no held key fits. */
export function signedKeyChange(
  account: SyncAccount,
  vaultId: string,
  kind: "rekey" | "commit-next",
  committed: string | undefined,
  current: VaultMember,
): { record: KeyChangeRecord; signature: string } {
  let signer: UserKeys | undefined;
  if (kind === "rekey") {
    const held = [account.keys, ...account.previousKeys];
    signer =
      committed !== undefined
        ? held.find((k) => hashNextKey(k.signPublic) === committed)
        : held.find((k) => equalBytes(k.signPublic, current.signPublic));
  } else if (equalBytes(account.keys.signPublic, current.signPublic)) {
    signer = account.keys;
  }
  if (!signer) throw new TrustError("None of your keys can sign this key change: the vault names keys you do not hold.");
  const next = account.nextSignHash;
  if (!next) throw new Error("Your account has no next key yet. Sign in again with your password first.");
  const base = { vaultId, userId: account.userId, oldSignPublic: b64u(current.signPublic), at: Date.now() };
  const record: KeyChangeRecord =
    kind === "rekey"
      ? {
          ...base,
          kind,
          nextSignPublic: b64u(signer.signPublic),
          newBoxPublic: b64u(account.keys.boxPublic),
          newSignPublic: b64u(account.keys.signPublic),
          newNextSignHash: next,
          reason: "lost-device",
        }
      : { ...base, kind, nextSignHash: next };
  return { record, signature: b64u(sign(KEYCHANGE_DOMAIN, record, signer.signPrivate)) };
}

/** Ask the owner of a vault this account is a member of (not its owner) to
 * record a key change: a `rekey` while the chain names one of this
 * account's previous keys (`awaitingRekey`), else a `commit-next` while the
 * chain has no commitment for it and the account has a next key. Posting
 * again replaces an earlier request. Returns "none" when there is nothing
 * to ask, or this account owns the vault (`selfRekey` records its changes)
 * or is still pending. */
export async function requestKeyChange(api: SyncApi, account: SyncAccount, keys: VaultKeys): Promise<"requested" | "none"> {
  await sodiumReady();
  const me = keys.members.get(account.userId);
  if (!me || keys.role === "pending" || me.role === "owner" || keys.ownerId === account.userId) return "none";
  let kind: KeyChangeRecord["kind"];
  if (keys.awaitingRekey) {
    kind = "rekey";
  } else if (me.nextSignHash === undefined) {
    await account.refreshNextKey();
    if (!account.nextSignHash) return "none";
    kind = "commit-next";
  } else {
    return "none";
  }
  const { record, signature } = signedKeyChange(account, keys.vaultId, kind, me.nextSignHash, me);
  await api.postKeyChange(keys.vaultId, { kind, record, signature });
  return "requested";
}

/** Mark every invite of the vault in the keyring as being revoked and save
 * it, so that no owner device activates one. Saved even when all were
 * marked already: an earlier save of the marks may have failed. The save
 * merges in other devices' entries, which are marked in turn. */
async function markInvitesRevoking(keyring: Keyring, vaultId: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const entries = [...keyring.invites].filter(([, i]) => i.vaultId === vaultId);
    if (entries.length === 0) return;
    for (const [id, i] of entries) if (!i.revoking) keyring.invites.set(id, { ...i, revoking: true });
    await keyring.save();
    if ([...keyring.invites.values()].every((i) => i.vaultId !== vaultId || i.revoking)) return;
  }
  throw new Error("This vault's invites kept changing while they were being revoked. Try again.");
}

/** Reload the vault's keys with `pin`, never behind `floor`, as its owner. */
async function reloadOwn(api: SyncApi, account: SyncAccount, floor: VaultKeys, pin: OwnerPin | undefined): Promise<VaultKeys> {
  const k = notBehind(await loadVaultKeys(api, account, floor.vaultId, pin), floor);
  if (k.role !== "owner" || k.ownerId !== account.userId) throw new Error("You no longer own this vault.");
  return k;
}

/** Append this owner's `rekey`: the new keys and commitment, the request
 * signed with the committed key, and the outer signature of the owner key
 * the chain names, one of this account's previous keys. The vault's invites
 * are marked as being revoked first: their secrets were in the keyring on
 * the lost device, and from the rekey on no owner device may activate one.
 * A stale head is reloaded once; another of this account's devices may have
 * appended it meanwhile. */
async function appendOwnRekey(api: SyncApi, account: SyncAccount, keyring: Keyring, keys: VaultKeys): Promise<VaultKeys> {
  const vaultId = keys.vaultId;
  // The chain names a previous key, which anchors only through a pin.
  const pin = keyring.pinFor(vaultId);
  if (!pin) throw new TrustError("This vault has no pinned owner key to move from. Sync it on a device that knows it.");
  await markInvitesRevoking(keyring, vaultId);
  let current = keys;
  for (let attempt = 1; ; attempt++) {
    const me = current.members.get(account.userId)!;
    const old = account.previousKeys.find(
      (k) => equalBytes(k.signPublic, current.ownerSignPublic) && equalBytes(k.boxPublic, me.boxPublic),
    );
    if (!old || !equalBytes(me.signPublic, current.ownerSignPublic)) {
      throw new TrustError("The vault's owner key is none of your previous keys");
    }
    const request = signedKeyChange(account, vaultId, "rekey", me.nextSignHash, me);
    const fields: MembershipFields = {
      op: "rekey",
      userId: account.userId,
      role: "owner",
      boxPublic: request.record.newBoxPublic!,
      signPublic: request.record.newSignPublic!,
      nextSignHash: request.record.newNextSignHash!,
      request,
    };
    try {
      const record = await appendMembership(api, vaultId, headOf(current), fields, old);
      const fresh = await reloadOwn(api, account, current, pin);
      if (fresh.membershipVersion < record.version || fresh.awaitingRekey) {
        throw new TrustError("The server does not show the rekey that was just made");
      }
      return fresh;
    } catch (e) {
      if (!isStale(e) || attempt === 2) throw e;
    }
    current = await reloadOwn(api, account, current, pin);
    if (!current.awaitingRekey) return current;
  }
}

/** This owner's own `rekey` is newer than the vault's newest epoch: the lost
 * device holds every key until a new one exists. */
export function ownRekeyUnrotated(account: SyncAccount, keys: VaultKeys): boolean {
  const at = keys.members.get(account.userId)?.rekeyedAt;
  return at !== undefined && at > (keys.epochSigners.get(newestEpoch(keys)) ?? 0);
}

/** After this owner's `rekey`: delete every invite of the vault on the
 * server (marked in the keyring, or listed there), rotate, and only then
 * drop the marked entries and move the vault's pin to the new key, which
 * the new epoch anchors. */
async function finishOwnRekey(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  notices: KeyNotice[],
): Promise<VaultKeys> {
  const vaultId = keys.vaultId;
  // Again: a run that stopped after the rekey may not have saved them.
  await markInvitesRevoking(keyring, vaultId);
  const ids = new Set([...keyring.invites].filter(([, i]) => i.vaultId === vaultId).map(([id]) => id));
  const listed: unknown = await api.listInvites(vaultId);
  if (!Array.isArray(listed)) throw new TrustError("The server's list of invites is malformed");
  for (const inv of listed) if (isObject(inv) && typeof inv.id === "string") ids.add(inv.id);
  for (const id of ids) await deleteInviteOnServer(api, vaultId, id);
  const rotated = await rotateEpoch(api, account, keyring, keys, notices);
  // Only the ones deleted above: an entry another device marked meanwhile
  // is left to its own revocation.
  for (const id of ids) if (keyring.invites.get(id)?.revoking) keyring.invites.delete(id);
  keyring.pinOwnVault(vaultId, account, rotated.ownerSignPublic);
  await keyring.save();
  return rotated;
}

/** Append this owner's `commit-next` for the account's next key, signed
 * with the current owner key. Its own request is optional and left out. */
async function appendOwnCommit(api: SyncApi, account: SyncAccount, keyring: Keyring, keys: VaultKeys): Promise<VaultKeys> {
  const pin = keyring.pinFor(keys.vaultId);
  let current = keys;
  for (let attempt = 1; ; attempt++) {
    const me = current.members.get(account.userId)!;
    const fields: MembershipFields = {
      op: "commit-next",
      userId: account.userId,
      role: "owner",
      boxPublic: b64u(me.boxPublic),
      signPublic: b64u(me.signPublic),
      nextSignHash: account.nextSignHash!,
    };
    try {
      const record = await appendMembership(api, keys.vaultId, headOf(current), fields, account.keys);
      const fresh = await reloadOwn(api, account, current, pin);
      if (fresh.membershipVersion < record.version) throw new TrustError("The server does not show the commitment that was just made");
      return fresh;
    } catch (e) {
      if (!isStale(e) || attempt === 2) throw e;
    }
    current = await reloadOwn(api, account, current, pin);
    if (current.awaitingRekey || current.members.get(account.userId)!.nextSignHash !== undefined) return current;
  }
}

/** Record this owner's own key change in a vault it owns:
 * - while the chain names one of its previous keys (`awaitingRekey`): mark
 *   every invite of the vault as being revoked, append its `rekey`, delete
 *   the invites on the server, rotate, then drop the invites from the
 *   keyring and pin the vault to the new owner key. A rekey whose rotation
 *   did not happen is finished the same way;
 * - while its chain entry has no commitment and the account has a next key:
 *   append its `commit-next`.
 *
 * Needs the keyring's pin for a vault waiting for its rekey. Notices of
 * members' pins moved forward by the rotation are added to `notices`.
 * Returns the keys after the changes. */
export async function selfRekey(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  notices: KeyNotice[],
): Promise<VaultKeys> {
  await sodiumReady();
  if (keys.role !== "owner" || keys.ownerId !== account.userId) throw new Error("Only the vault's owner records its own key change.");
  let current = keys;
  if (current.awaitingRekey) current = await appendOwnRekey(api, account, keyring, current);
  if (!current.awaitingRekey && ownRekeyUnrotated(account, current)) {
    current = await finishOwnRekey(api, account, keyring, current, notices);
  }
  if (!current.awaitingRekey && current.members.get(account.userId)!.nextSignHash === undefined) {
    await account.refreshNextKey();
    if (account.nextSignHash) current = await appendOwnCommit(api, account, keyring, current);
  }
  return current;
}

/** The record an owner device appends for a listed request, when the
 * request verifies against the verified chain `keys` exactly as every chain
 * walk will verify the record; "done" when the chain already holds what it
 * asks for; "invalid" otherwise. Requests in the name of the owner are
 * forged: the owner records its own changes. */
function recordFor(entry: unknown, keys: VaultKeys): MembershipFields | "done" | "invalid" {
  if (!isObject(entry) || !isObject(entry.record) || typeof entry.signature !== "string") return "invalid";
  const record = entry.record as unknown as KeyChangeRecord;
  const userId = entry.userId;
  if (typeof userId !== "string" || record.userId !== userId || entry.kind !== record.kind || record.vaultId !== keys.vaultId) {
    return "invalid";
  }
  const member = keys.members.get(userId);
  if (!member || userId === keys.ownerId || member.role === "owner") return "invalid";
  const request = { record, signature: entry.signature };
  let fields: MembershipFields;
  if (record.kind === "rekey") {
    const { newBoxPublic, newSignPublic, newNextSignHash } = record;
    if (typeof newBoxPublic !== "string" || typeof newSignPublic !== "string" || typeof newNextSignHash !== "string") {
      return "invalid";
    }
    if (newBoxPublic === b64u(member.boxPublic) && newSignPublic === b64u(member.signPublic) && newNextSignHash === member.nextSignHash) {
      return "done";
    }
    fields = { op: "rekey", userId, role: member.role, boxPublic: newBoxPublic, signPublic: newSignPublic, nextSignHash: newNextSignHash, request };
  } else if (record.kind === "commit-next") {
    if (typeof record.nextSignHash !== "string") return "invalid";
    if (record.nextSignHash === member.nextSignHash) return "done";
    fields = {
      op: "commit-next",
      userId,
      role: member.role,
      boxPublic: b64u(member.boxPublic),
      signPublic: b64u(member.signPublic),
      nextSignHash: record.nextSignHash,
      request,
    };
  } else {
    return "invalid";
  }
  const next = { vaultId: keys.vaultId, version: keys.membershipVersion + 1, prev: keys.headHash, ...fields };
  try {
    applyKeyChange(next, member, keys.ownerId, keys.vaultId, "The key-change request");
  } catch (e) {
    if (e instanceof TrustError) return "invalid";
    throw e;
  }
  return fields;
}

/** Record the members' key changes the server lists, on an owner device
 * whose keys name its current key (otherwise nothing happens). Each request
 * is verified against the verified chain as a chain walk would verify the
 * record (signer, `oldSignPublic`, keys and commitment), then appended with
 * the request embedded, signed by this owner; the server deletes the
 * request. A `rekey` also gets a grant sealing every epoch key to the new box
 * key, and the vault a new epoch once all are recorded. A member whose own
 * `rekey` is newer than the newest epoch (a run that stopped before its
 * rotation) is granted again first. A request that does not verify is
 * deleted with a warning naming the member's email as the server reports
 * it; one the chain already holds is deleted without one. Notices of pins
 * moved forward by the rotation are added to `notices` (kept by the caller
 * even when this throws) and returned too. `changed` says the keys must be
 * loaded again. */
export async function acceptKeyChanges(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  notices: KeyNotice[],
): Promise<{ changed: boolean; notices: KeyNotice[]; warnings: string[] }> {
  await sodiumReady();
  const warnings: string[] = [];
  let changed = false;
  if (keys.role !== "owner" || keys.ownerId !== account.userId || keys.pendingKeys || keys.awaitingRekey) {
    return { changed, notices, warnings };
  }
  const vaultId = keys.vaultId;
  const pin = keyring.pinFor(vaultId);
  let current = keys;

  let emails: Map<string, string> | null = null;
  /** The email the server reports for a member (unverified). */
  const emailOf = async (userId: string): Promise<string> => {
    if (!emails) {
      emails = new Map();
      try {
        const listed: unknown = await api.members(vaultId);
        if (Array.isArray(listed)) {
          for (const m of listed) if (isObject(m) && typeof m.userId === "string" && typeof m.email === "string") emails.set(m.userId, m.email);
        }
      } catch {
        // The warning names no email then.
      }
    }
    return emails.get(userId) ?? "a member";
  };
  const deleteRequest = async (userId: string) => {
    try {
      await api.deleteKeyChange(vaultId, userId);
    } catch (e) {
      // Gone already: appending its record deletes it.
      if (!(e instanceof SyncApiError && e.code === "not_found")) throw e;
    }
  };
  /** Members whose `rekey` no epoch follows yet: granted every epoch key. */
  const unrotated = (k: VaultKeys) => {
    const last = k.epochSigners.get(newestEpoch(k)) ?? 0;
    return [...k.members].filter(([userId, m]) => userId !== account.userId && m.rekeyedAt !== undefined && m.rekeyedAt > last);
  };
  let rekeyed = false;
  for (const [userId, m] of unrotated(current)) {
    await grantEpochs(api, account, vaultId, userId, m.boxPublic, current.epochs, current.membershipVersion);
    rekeyed = true;
  }

  const listed: unknown = await api.keyChanges(vaultId);
  if (!Array.isArray(listed)) throw new TrustError("The server's list of key changes is malformed");
  for (const entry of listed) {
    const userId = isObject(entry) && typeof entry.userId === "string" ? entry.userId : null;
    if (userId === null) {
      warnings.push("The server listed a malformed key change. It was ignored.");
      continue;
    }
    for (let attempt = 1; ; attempt++) {
      const fields = recordFor(entry, current);
      if (fields === "invalid" || fields === "done") {
        await deleteRequest(userId);
        if (fields === "invalid") {
          warnings.push(
            `A key change for ${await emailOf(userId)} (as reported by the server) did not verify, so it was deleted. If they did not lose a device, someone else may hold their old keys.`,
          );
        }
        break;
      }
      try {
        const record = await appendMembership(api, vaultId, headOf(current), fields, account.keys);
        changed = true;
        current = await reloadOwnerKeys(api, account, vaultId, pin, current);
        if (current.membershipVersion < record.version) throw new TrustError("The server does not show the key change that was just made");
        const member = current.members.get(userId);
        // The member's own signed commitment, just verified: the pin of its
        // keys remembers it, so that its later `rekey` is followed.
        if (fields.op === "commit-next" && member?.nextSignHash && keyring.noteCommitment(userId, member, member.nextSignHash)) {
          await keyring.save();
        }
        if (fields.op === "rekey" && member) {
          await grantEpochs(api, account, vaultId, userId, member.boxPublic, current.epochs, current.membershipVersion);
          rekeyed = true;
        }
        break;
      } catch (e) {
        if (!isStale(e) || attempt === 2) throw e;
      }
      // The chain moved (another owner device): verify against it again.
      current = await reloadOwnerKeys(api, account, vaultId, pin, current);
    }
  }
  if (rekeyed) {
    await rotateEpoch(api, account, keyring, current, notices);
    changed = true;
  }
  return { changed, notices, warnings };
}
