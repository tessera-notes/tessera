// Creating vault folders for the start page. Runs in the main process, which
// checks the name again rather than trusting the renderer.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { validateVaultName, VaultExistsError } from "@tessera-notes/ui/vault-create";

/** Create `<parent>/<name>` for a new vault. Throws `VaultExistsError` when
 * anything is already there: only the last folder is made, never `recursive`,
 * so an existing one fails instead of being reused. */
export async function createVaultDir(parent: string, name: string, os: string): Promise<string> {
  const problem = validateVaultName(name, os);
  if (problem) throw new Error(problem);
  const target = join(parent, name.trim());
  // The parent may not exist yet (a desktop without a Documents folder).
  await mkdir(parent, { recursive: true });
  try {
    await mkdir(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new VaultExistsError(target);
    throw e;
  }
  return target;
}
