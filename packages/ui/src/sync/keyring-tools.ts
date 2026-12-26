// Loading this account's keyring with the device's persistent memory of the
// newest version seen, and catching the disagreements its saves report.

import { b64u, equalBytes, Keyring, type KeyNotice, type PublicKeys, type SyncAccount } from "@tessera-notes/sync";
import { IdbKeyringVersionStore } from "./idb-sync-state";

export interface KeyringSaveResult {
  conflicts: string[];
  vaultConflicts: string[];
}

/** The device's store of the newest keyring version seen by this account. */
export const keyringSeen = (account: SyncAccount) => new IdbKeyringVersionStore(account.userId);

/** Load the keyring; every save it makes from now on, including the ones
 * inside sharing calls, hands its disagreements to `report`. */
export async function loadKeyring(account: SyncAccount, report: (r: KeyringSaveResult) => void): Promise<Keyring> {
  const ring = await Keyring.load(account.api, account, keyringSeen(account));
  ring.onConflicts = report;
  return ring;
}

/** Trust a user's changed keys, once the user compared the new safety code
 * with them: their pin is replaced, and so is the owner pin of `vaultId`
 * (an invite's vault) when it names this same user with another key. A
 * vault pinned to someone else keeps its owner: a safety code checked with
 * one person never hands another person's vault to them. Saved at once. */
export async function pinConfirmedKeys(ring: Keyring, userId: string, keys: PublicKeys, vaultId?: string): Promise<void> {
  ring.replacePin(userId, { boxPublic: keys.boxPublic, signPublic: keys.signPublic }, "safety-code");
  const pin = vaultId === undefined ? undefined : ring.vaults.get(vaultId);
  if (vaultId !== undefined && pin && pin.ownerId === userId && !equalBytes(pin.ownerSignPublic, keys.signPublic)) {
    ring.vaults.set(vaultId, { ownerId: userId, ownerSignPublic: keys.signPublic });
  }
  await ring.save();
}

/** The invite names another owner than the one this keyring pins for its
 * vault: a handover, or a server pretending one. Never confirmed by a
 * safety code. */
export function namesOtherOwner(ring: Keyring | null, userId: string, vaultId?: string): boolean {
  const pin = vaultId === undefined ? undefined : ring?.vaults.get(vaultId);
  return !!pin && pin.ownerId !== userId;
}

/** What a key change is remembered by on this device: shown once each. */
export const keyNoticeKey = (n: KeyNotice) => `${n.userId}|${b64u(n.new.signPublic)}`;

/** The key changes the keyring's pins record: each pin a verified chain
 * moved forward (`via: "chain"`), from the newest of its earlier keys to
 * its current ones. Any device of the account finds them, not only the one
 * that moved the pin; `keyNoticeKey` and the device's store of notices shown
 * keep each to once per device. */
export function pinNotices(ring: Keyring, selfId: string): KeyNotice[] {
  const out: KeyNotice[] = [];
  for (const [userId, pin] of ring.pins) {
    const old = pin.previous?.at(-1);
    if (userId === selfId || pin.via !== "chain" || !old) continue;
    out.push({
      userId,
      old: { boxPublic: old.boxPublic, signPublic: old.signPublic },
      new: { boxPublic: pin.boxPublic, signPublic: pin.signPublic },
      at: pin.at,
    });
  }
  return out;
}
