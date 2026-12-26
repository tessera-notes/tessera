import { describe, expect, test, vi } from "vitest";
import type { Keyring } from "@tessera-notes/sync";
import { namesOtherOwner, pinConfirmedKeys, pinNotices } from "../src/sync/keyring-tools";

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

describe("pinNotices", () => {
  const keys = (n: number) => ({ boxPublic: new Uint8Array(32).fill(n), signPublic: new Uint8Array(32).fill(n + 100) });

  test("a pin a chain moved gives its latest change; other pins give none", () => {
    const pins = new Map([
      ["moved", { ...keys(3), via: "chain", at: 7, previous: [keys(1), keys(2)] }],
      // A multi-step advance names the keys it moved from, not the last in between.
      ["stepped", { ...keys(13), via: "chain", at: 11, previous: [keys(11), keys(12)], movedFrom: keys(11) }],
      ["first-sight", { ...keys(4), via: "chain", at: 8 }],
      ["confirmed", { ...keys(5), via: "safety-code", at: 9, previous: [keys(6)] }],
      ["me", { ...keys(7), via: "chain", at: 10, previous: [keys(8)] }],
    ]);
    expect(pinNotices({ pins } as unknown as Keyring, "me")).toEqual([
      { userId: "moved", old: keys(2), new: keys(3), at: 7 },
      { userId: "stepped", old: keys(11), new: keys(13), at: 11 },
    ]);
  });
});
