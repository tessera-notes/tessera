// Loading this account's keyring with the device's persistent memory of the
// newest version seen, and catching the disagreements its saves report.

import { Keyring, type SyncAccount } from "@tessera-notes/sync";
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
