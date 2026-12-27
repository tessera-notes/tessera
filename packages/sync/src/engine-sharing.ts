// The sync engine's part in sharing (protocol doc, "Milestone 2"): loading a
// vault's keys with the keyring's owner pin, keeping that pin current,
// refusing a chain or a set of epochs older than one seen before, and the
// duties of an owner device on every sync.

import type { SyncAccount } from "./account";
import { SyncApiError, type SyncApi } from "./api";
import { equalBytes } from "./crypto";
import type { KeyNotice, Keyring } from "./keyring";
import { acceptKeyChanges, ownRekeyUnrotated, selfRekey } from "./keychange";
import { activatePending, followPins, reloadOwnerKeys, rotateEpoch, type ChangedInvitee } from "./sharing";
import { loadVaultKeys, TrustError, type OwnerPin, type VaultKeys } from "./vault-keys";

/** The server no longer knows this account as a member of the vault: it
 * answered 404 to the vault's keys or changes. */
export class RemovedError extends Error {
  constructor() {
    super("You are no longer a member of this vault");
    this.name = "RemovedError";
  }
}

/** The server sent an older chain, or fewer epochs, than this device has
 * verified before. A replayed chain from before a removal would otherwise
 * make devices encrypt with a key the removed member holds. */
export class ChainRollbackError extends TrustError {
  constructor() {
    super("The server sent an older version of this vault's members");
    this.name = "ChainRollbackError";
  }
}

/** The server sent a chain whose record at a version this device verified
 * before differs from the one verified then: another branch of the chain,
 * which only a holder of an owner key can sign (a lost device's, say). */
export class ChainForkError extends ChainRollbackError {
  constructor() {
    super();
    this.message = "The server sent another version of this vault's members than the one seen before";
    this.name = "ChainForkError";
  }
}

/** What showed that the server went back to a backup: its head below this
 * device's change cursor or a new server generation with the cursor past
 * the vault's head at the restore (`changes`), a vault chain or set of epochs older than one seen
 * (`ChainRollbackError`), or an older keyring (`KeyringRollbackError`, for
 * the whole account). */
export type RestoreCause = "changes" | "chain" | "keyring";

/** The server lost changes this device has seen, as after a restore from a
 * backup: its head for the vault is below this device's change cursor, or
 * its generation changed and the cursor is past the vault's head at the
 * restore. Raised before anything is applied or uploaded. */
export class ServerRestoredError extends Error {
  constructor(
    readonly reason: RestoreCause = "changes",
  ) {
    super("This server was restored from a backup");
    this.name = "ServerRestoredError";
  }
}

/** Reconnecting found no such vault on the server (one created after the
 * backup it was restored from, say), or none this account is a member of. */
export class VaultGoneError extends Error {
  constructor() {
    super("This vault is not on the server any more");
    this.name = "VaultGoneError";
  }
}

/** The highest chain version and epoch verified for a vault, and the hash
 * of the chain record at that version, kept in its sync state. */
export interface ChainHead {
  membershipVersion: number;
  epoch: number;
  /** Absent in heads saved before it was kept: those check versions only. */
  headHash?: string;
}

export const newestEpoch = (k: VaultKeys): number => Math.max(0, ...k.epochSigners.keys());

/** Map a 404 from `f` to `RemovedError`. */
export async function asMember<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof SyncApiError && e.status === 404) throw new RemovedError();
    throw e;
  }
}

/** The same session, where a 404 on the vault's keys (and only there) means
 * removed. */
function keysAsMember(api: SyncApi): SyncApi {
  const scoped = Object.create(api) as SyncApi;
  scoped.keys = (vaultId: string) => asMember(() => api.keys(vaultId));
  return scoped;
}

/** Refuse keys behind `seen` (`ChainRollbackError`), or whose record at
 * the version of `seen` is not the one seen then (`ChainForkError`);
 * returns the new highest head. */
export function checkHead(keys: VaultKeys, seen: ChainHead | undefined): ChainHead {
  const head = { membershipVersion: keys.membershipVersion, epoch: newestEpoch(keys), headHash: keys.headHash };
  if (!seen) return head;
  if (head.membershipVersion < seen.membershipVersion || head.epoch < seen.epoch) throw new ChainRollbackError();
  if (seen.headHash !== undefined && keys.hashAt.get(seen.membershipVersion) !== seen.headHash) throw new ChainForkError();
  return head;
}

/** The newest epoch is the head owner's, made since taking over and naming
 * its chain record, so the chain is anchored to the head owner too. Without
 * `needsRotation` that holds whenever the owner changed since genesis. */
function anchoredByHeadOwner(keys: VaultKeys): boolean {
  return !keys.needsRotation && (keys.epochSigners.get(newestEpoch(keys)) ?? 0) >= keys.takeoverVersion;
}

/** Keep the keyring's `vaults` entry for keys just verified with `pin`: a
 * vault verified without one is this account's own (`loadVaultKeys` accepts
 * nothing else), and gets its entry; a pinned owner who handed the vault on
 * is replaced by the head owner once the head owner's epoch anchors the
 * chain. Saved before the keys are used. */
export async function keepPin(keyring: Keyring, account: SyncAccount, keys: VaultKeys, pin: OwnerPin | undefined): Promise<void> {
  if (!pin) {
    if (keys.role !== "owner" || keys.ownerId !== account.userId) return;
    keyring.pinOwnVault(keys.vaultId, account, keys.ownerSignPublic);
  } else {
    const same = pin.ownerId === keys.ownerId && equalBytes(pin.ownerSignPublic, keys.ownerSignPublic);
    if (same || !anchoredByHeadOwner(keys)) return;
    keyring.vaults.set(keys.vaultId, { ownerId: keys.ownerId, ownerSignPublic: keys.ownerSignPublic });
  }
  await keyring.save();
}

/** Load and verify the vault's keys with the keyring's pin (none without a
 * keyring: own vaults only), refuse them when behind `seen`, then keep the
 * keyring's pins current: the vault's owner pin (`keepPin`) and the other
 * members' pins (`followPins`, whose notices go into `notices`). A 404 on
 * the keys throws `RemovedError`. */
export async function loadEngineKeys(
  api: SyncApi,
  account: SyncAccount,
  vaultId: string,
  keyring: Keyring | undefined,
  seen: ChainHead | undefined,
  notices: KeyNotice[],
): Promise<{ keys: VaultKeys; head: ChainHead }> {
  const pin = keyring?.pinFor(vaultId);
  const keys = await loadVaultKeys(keysAsMember(api), account, vaultId, pin);
  const head = checkHead(keys, seen);
  if (keyring) {
    await keepPin(keyring, account, keys, pin);
    await followPins(account, keyring, keys, notices);
  }
  return { keys, head };
}

/** An owner device's duties on each sync: record the members' key changes
 * (`acceptKeyChanges`, before any rotation of its own, so that a member
 * whose `rekey` no epoch follows yet is granted every key first), make the
 * new epoch the vault waits for (after a transfer to this account, a
 * removal whose rotation did not happen, or a `rekey`; for this owner's own
 * `rekey` through `selfRekey`, which also revokes the vault's invites and
 * moves the pin), then add the members who accepted invites. `changed` says
 * the keys must be loaded again. Members' key changes the keyring's pins
 * followed are added to `notices` (kept by the caller even when this
 * throws) and returned as `notices` too. Needs a freshly loaded keyring. */
export async function ownerDuties(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  notices: KeyNotice[],
): Promise<{ changed: boolean; warnings: string[]; keyChanges: ChangedInvitee[]; notices: KeyNotice[] }> {
  // While the chain names this owner's previous key, the current key signs
  // nothing there: the vault's rekey comes first (`finishKeyChange`).
  if (keys.role !== "owner" || keys.ownerId !== account.userId || keys.pendingKeys || keys.awaitingRekey) {
    return { changed: false, warnings: [], keyChanges: [], notices };
  }
  let current = keys;
  const accepted = await acceptKeyChanges(api, account, keyring, current, notices);
  if (accepted.changed) current = await reloadOwnerKeys(api, account, keys.vaultId, keyring.pinFor(keys.vaultId), current);
  if (current.needsRotation) {
    current = ownRekeyUnrotated(account, current)
      ? await selfRekey(api, account, keyring, current, notices)
      : await rotateEpoch(api, account, keyring, current, notices);
  }
  const { activated, warnings, keyChanges } = await activatePending(api, account, keyring, current);
  return { changed: current !== keys || activated > 0, warnings: [...accepted.warnings, ...warnings], keyChanges, notices };
}
