// Finishing a key replacement across every vault (protocol doc, "Milestone
// 2b: lost device"): after `SyncAccount.replaceKeys`, each vault the server
// lists for this account moves to the new keys, connected on this device or
// not. Pending work is found from the verified chains alone, so any device of
// the account that logs in with the new password finishes what another left.

import type { SyncAccount } from "./account";
import { SyncApiError, type SyncApi } from "./api";
import { sodiumReady } from "./crypto";
import { keepPin } from "./engine-sharing";
import { ownRekeyUnrotated, requestKeyChange, selfRekey } from "./keychange";
import { Keyring, type KeyNotice } from "./keyring";
import { deleteInviteOnServer, rotateEpoch, verifyListedVaults } from "./sharing";
import { decryptVaultName, loadVaultKeys, type VaultKeys } from "./vault-keys";

export interface FinishResult {
  /** Vaults owned by others that still name this account's previous keys:
   * they wait for an owner device to accept the request. */
  pending: number;
  /** One per vault that could not be finished or was skipped, naming it
   * when possible. */
  warnings: string[];
  /** The caller's `notices`, with the members' key changes the keyring's
   * pins followed meanwhile added. */
  notices: KeyNotice[];
}

/** Offline, or signed out: nothing more can be done now, so the caller
 * hears it instead of a warning per vault. */
const stopsAll = (e: unknown) => e instanceof SyncApiError && (e.code === "network" || e.status === 401);

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The vault's name for a warning, when its keys open it. */
function nameOf(keys: VaultKeys | null, encName: string): string {
  if (keys) {
    try {
      return `"${decryptVaultName(keys, encName)}"`;
    } catch {
      // Unnamed, then.
    }
  }
  return "A vault";
}

/** Invites of an own vault left marked as being revoked after its own
 * `rekey` already has a newer epoch (a run that stopped between the steps,
 * while another rotation made the epoch): deleted on the server, then one
 * more epoch, since a mark may also be a revocation of any invite whose
 * rotation did not happen, and only then dropped from the keyring. */
async function dropLeftMarks(
  api: SyncApi,
  account: SyncAccount,
  keyring: Keyring,
  keys: VaultKeys,
  notices: KeyNotice[],
): Promise<VaultKeys> {
  const vaultId = keys.vaultId;
  const ids = [...keyring.invites].filter(([, i]) => i.vaultId === vaultId && i.revoking).map(([id]) => id);
  if (ids.length === 0) return keys;
  for (const id of ids) await deleteInviteOnServer(api, vaultId, id);
  const rotated = await rotateEpoch(api, account, keyring, keys, notices);
  for (const id of ids) keyring.invites.delete(id);
  await keyring.save();
  return rotated;
}

/** Move every vault the server lists for this account to the account's
 * current keys and commitment, after `replaceKeys` (on this device or
 * another) or once a session from before next keys has a verified one:
 * - a vault this account owns gets its own `rekey`, rotation and revoked
 *   invites (`selfRekey`) while its chain names a previous key, its own
 *   `rekey` has no newer epoch yet, or its chain entry has no commitment;
 *   invites still marked as being revoked once the epoch exists are revoked
 *   for good, and the vault's pin follows the new owner key;
 * - a vault owned by someone else gets a key-change request
 *   (`requestKeyChange`), which its owner's devices accept.
 *
 * Safe to run again at any time: each step is found from the verified chain
 * and the keyring. Without `keyring` one is loaded here; a given one must be
 * loaded after the replacement (an older instance refuses to save). A vault
 * that fails, or is skipped (no pin vouches for it here, or this account is
 * not added to it yet), is reported as a warning and the others go on; being
 * offline or signed out throws. Notices of members' pins moved forward are
 * added to `notices` as they happen, so the caller keeps them even when this
 * throws partway (the pins are saved by then). */
export async function finishKeyChange(
  api: SyncApi,
  account: SyncAccount,
  notices: KeyNotice[],
  keyring?: Keyring,
): Promise<FinishResult> {
  await sodiumReady();
  const ring = keyring ?? (await Keyring.load(api, account));
  const warnings: string[] = [];
  let pending = 0;
  for (const listed of await verifyListedVaults(api, account, ring)) {
    let keys = listed.keys;
    const { summary } = listed;
    try {
      // Loaded again for the reason it failed (the alarm for keys someone
      // else changed, say), unless it is a vault no pin vouches for yet.
      if (!keys) {
        const pin = ring.pinFor(summary.id);
        if (!pin && summary.role !== "owner") {
          warnings.push(
            "A vault could not be checked on this device, since no owner key is pinned for it here. Sync it on a device that knows it.",
          );
          continue;
        }
        keys = await loadVaultKeys(api, account, summary.id, pin);
      }
      if (keys.role === "pending") {
        warnings.push(
          `${nameOf(keys, summary.encName)} was skipped: its owner has not added you yet. Sync it once they have, and it asks for your new keys.`,
        );
        continue;
      }
      if (keys.role === "owner" && keys.ownerId === account.userId) {
        let current = keys;
        const me = current.members.get(account.userId)!;
        if (current.awaitingRekey || me.nextSignHash === undefined || ownRekeyUnrotated(account, current)) {
          current = await selfRekey(api, account, ring, current, notices);
        }
        if (current.members.get(account.userId)!.rekeyedAt !== undefined && !current.needsRotation) {
          current = await dropLeftMarks(api, account, ring, current, notices);
        }
        await keepPin(ring, account, current, ring.pinFor(current.vaultId));
      } else {
        const waiting = keys.awaitingRekey;
        try {
          await requestKeyChange(api, account, keys);
        } finally {
          if (waiting) pending++;
        }
      }
    } catch (e) {
      if (stopsAll(e)) throw e;
      warnings.push(`${nameOf(keys, summary.encName)} could not be moved to your new keys: ${message(e)}`);
    }
  }
  return { pending, warnings, notices };
}
