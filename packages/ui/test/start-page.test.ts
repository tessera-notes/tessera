import { describe, expect, it } from "vitest";
import type { Platform } from "../src/platform";
import { hasStorageAccess, quickStart, QUICK_START_NAME, STORAGE_ACCESS_MESSAGE } from "../src/start-page";
import { VaultExistsError } from "../src/vault-create";

/** A fake platform over a set of taken paths (files or folders, it does not matter). */
function fakePlatform(taken: string[]): Platform & { made: string[] } {
  const paths = new Set(taken);
  const made: string[] = [];
  return {
    made,
    documentsPath: async () => "/home/u/Documents",
    pathExists: async (p: string) => paths.has(p),
    createVault: async (parent: string, name: string) => {
      const p = `${parent}/${name}`;
      if (paths.has(p)) throw new VaultExistsError(p);
      paths.add(p);
      made.push(p);
      return p;
    },
  } as unknown as Platform & { made: string[] };
}

describe("quickStart", () => {
  it("makes Tessera Vault in Documents", async () => {
    const p = fakePlatform([]);
    expect(await quickStart(p)).toBe("/home/u/Documents/Tessera Vault");
    expect(QUICK_START_NAME).toBe("Tessera Vault");
  });

  it("skips a name taken by a file or folder", async () => {
    const p = fakePlatform(["/home/u/Documents/Tessera Vault", "/home/u/Documents/Tessera Vault 2"]);
    expect(await quickStart(p)).toBe("/home/u/Documents/Tessera Vault 3");
  });

  it("takes the next number if the name is taken between the check and the create", async () => {
    const p = fakePlatform([]);
    const exists = p.pathExists!;
    let first = true;
    p.pathExists = async (path) => {
      if (first && path.endsWith("Tessera Vault")) {
        first = false;
        await p.createVault!("/home/u/Documents", "Tessera Vault"); // someone else made it
        return false;
      }
      return exists(path);
    };
    expect(await quickStart(p)).toBe("/home/u/Documents/Tessera Vault 2");
  });

  it("explains when the platform cannot create vaults", async () => {
    await expect(quickStart({} as Platform)).rejects.toThrow("cannot create");
  });
});

describe("storage access (Android)", () => {
  it("Quick start explains the permission and creates nothing when access is denied", async () => {
    const p = fakePlatform([]);
    p.storageAccess = { granted: async () => false, request: async () => false };
    await expect(quickStart(p)).rejects.toThrow(STORAGE_ACCESS_MESSAGE);
    expect(p.made).toEqual([]);
    expect(STORAGE_ACCESS_MESSAGE).toBe("Tessera needs All files access to keep vaults in Documents.");
  });

  it("hasStorageAccess is true where the platform does not ask", async () => {
    expect(await hasStorageAccess(fakePlatform([]))).toBe(true);
  });
});
