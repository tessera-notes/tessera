// What the start page's buttons do, apart from the screen itself.

import type { Platform } from "./platform";
import { nextFreeName, VaultExistsError } from "./vault-create";

export const QUICK_START_NAME = "Tessera Vault";

/** Create the next free "Tessera Vault" folder in Documents and return its path.
 * A name taken between the check and the create moves on to the next number. */
export async function quickStart(platform: Platform): Promise<string> {
  if (!platform.documentsPath || !platform.pathExists || !platform.createVault)
    throw new Error("This device cannot create vaults here.");
  const docs = await platform.documentsPath();
  const sep = docs.includes("\\") && !docs.includes("/") ? "\\" : "/";
  const inDocs = (name: string) => `${docs.replace(/[\\/]+$/, "")}${sep}${name}`;
  const skipped = new Set<string>();
  for (let attempt = 0; attempt < 20; attempt++) {
    const name = await nextFreeName(QUICK_START_NAME, async (n) => skipped.has(n) || (await platform.pathExists!(inDocs(n))));
    try {
      return await platform.createVault(docs, name);
    } catch (e) {
      if (!(e instanceof VaultExistsError)) throw e;
      skipped.add(name);
    }
  }
  throw new Error("Could not find a free name for the new vault.");
}
