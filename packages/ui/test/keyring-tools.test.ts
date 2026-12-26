import { describe, expect, test, vi } from "vitest";
import type { Keyring } from "@tessera-notes/sync";
import { namesOtherOwner, pinConfirmedKeys } from "../src/sync/keyring-tools";

const OLD = new Uint8Array(32).fill(1);
const NEW = { boxPublic: new Uint8Array(32).fill(2), signPublic: new Uint8Array(32).fill(3) };

/** A keyring that pins `ownerId` as the owner of vault v1, with an old key. */
function ring(ownerId: string) {
  return {
    vaults: new Map([["v1", { ownerId, ownerSignPublic: OLD }]]),
    replacePin: vi.fn(),
    save: vi.fn(async () => ({ conflicts: [], vaultConflicts: [] })),
  };
}

describe("pinConfirmedKeys", () => {
  test("the same owner with a new key: the vault pin follows the confirmed key", async () => {
    const r = ring("o");
    expect(namesOtherOwner(r as unknown as Keyring, "o", "v1")).toBe(false);
    await pinConfirmedKeys(r as unknown as Keyring, "o", NEW, "v1");
    expect(r.replacePin).toHaveBeenCalledWith("o", NEW, "safety-code");
    expect(r.vaults.get("v1")).toEqual({ ownerId: "o", ownerSignPublic: NEW.signPublic });
    expect(r.save).toHaveBeenCalled();
  });

  test("another owner than the vault's pin: the vault keeps its owner", async () => {
    const r = ring("someone-else");
    expect(namesOtherOwner(r as unknown as Keyring, "o", "v1")).toBe(true);
    await pinConfirmedKeys(r as unknown as Keyring, "o", NEW, "v1");
    expect(r.vaults.get("v1")).toEqual({ ownerId: "someone-else", ownerSignPublic: OLD });
  });
});
