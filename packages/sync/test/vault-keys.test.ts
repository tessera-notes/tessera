import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi } from "../src/api";
import {
  b64u,
  canonicalJson,
  hashNextKey,
  newAccount,
  newNextKey,
  randomBytes,
  randomId,
  seal,
  sha256,
  sign,
  type NextKey,
  type UserKeys,
} from "../src/crypto";
import type { KeysResponse } from "../src/protocol";
import {
  ACCEPTANCE_DOMAIN,
  EPOCH_DOMAIN,
  GRANT_DOMAIN,
  MEMBERSHIP_DOMAIN,
  type GrantRecord,
  type KeyChangeRecord,
  type MembershipRecord,
} from "../src/records";
import {
  canWrite,
  createRemoteVault,
  decryptVaultName,
  ForeignKeysError,
  loadVaultKeys,
  TrustError,
  type VaultKeys,
} from "../src/vault-keys";
import { MemorySecretStore } from "./helpers/memory-secrets";
import { MemorySyncState } from "../src/state";
import { startServer, type TestServer } from "./helpers/server";
import {
  accept,
  addMember,
  appendRecord,
  commitNextRecord,
  commitNextRequest,
  createLegacyVault,
  grant,
  grantRecord,
  headRecord,
  invite,
  memberOf,
  newUser,
  nextRecord,
  recordHash,
  rekeyRecord,
  rotate,
  signedAcceptance,
  signedEntry,
  tamperedApi,
  type MemberKeys,
} from "./helpers/sharing";

let server: TestServer;
let account: SyncAccount;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

beforeAll(async () => {
  server = await startServer();
  ({ account } = await SyncAccount.signUp(new SyncApi(server.url), "owner@example.com", "owner pw", server.setupCode, {
    name: "Laptop",
    platform: "linux",
  }));
});
afterAll(() => server.stop());

/** An API whose /keys answers are rewritten by `edit`. */
async function tamperedAccount(edit: (k: KeysResponse) => Promise<void> | void): Promise<SyncAccount> {
  const f: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    if (!/\/keys$/.test(String(input))) return res;
    const body = (await res.json()) as KeysResponse;
    await edit(body);
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return SyncAccount.logIn(new SyncApi(server.url, f), "owner@example.com", "owner pw", { name: "x", platform: "linux" });
}

describe("vault keys", () => {
  it("creates and reloads keys", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "My Notes");
    expect(keys.ownerId).toBe(account.userId);
    expect(keys.currentEpoch).toBe(1);
    expect(keys.members.get(account.userId)?.role).toBe("owner");
    // Epoch 1 names the genesis record it was made under.
    const stored = await account.api.keys(vaultId);
    expect(stored.epochs[0]!.record.membershipVersion).toBe(1);
    expect(stored.epochs[0]!.record.membershipHash).toBe(recordHash(MEMBERSHIP_DOMAIN, stored.membership[0]!.record));
    const phone = await SyncAccount.logIn(new SyncApi(server.url), "owner@example.com", "owner pw", { name: "Phone", platform: "android" });
    const loaded = await loadVaultKeys(phone.api, phone, vaultId);
    expect(hex(loaded.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));
    expect(loaded.membershipVersion).toBe(1);
    const list = await phone.api.vaults();
    expect(decryptVaultName(loaded, list.find((v) => v.id === vaultId)!.encName)).toBe("My Notes");
  });

  it("rejects an epoch not signed by the owner", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Epochs");
    const { keys: mallory } = await newAccount("mallory");
    const bad = await tamperedAccount((k) => {
      const e = k.epochs[0]!;
      e.record = { ...e.record, members: [...e.record.members, "mallory-user-id-000000"] };
      e.signature = b64u(sign(EPOCH_DOMAIN, e.record, mallory.signPrivate));
    });
    await expect(loadVaultKeys(bad.api, bad, vaultId)).rejects.toBeInstanceOf(TrustError);
  });

  it("rejects a broken membership chain", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Chain");
    const { keys: mallory } = await newAccount("mallory");
    const bad = await tamperedAccount((k) => {
      k.membership[0]!.record = { ...k.membership[0]!.record, signPublic: b64u(mallory.signPublic) };
    });
    await expect(loadVaultKeys(bad.api, bad, vaultId)).rejects.toBeInstanceOf(TrustError);
    const gap = await tamperedAccount((k) => {
      k.membership[0]!.version = 2;
    });
    await expect(loadVaultKeys(gap.api, gap, vaultId)).rejects.toBeInstanceOf(TrustError);
  });

  it("rejects a vault whose owner the server replaced", async () => {
    // A forged genesis for another "owner" that then adds the real user with
    // their real keys, plus a new epoch whose key the server knows.
    const { vaultId } = await createRemoteVault(account.api, account, "Hijack");
    const { keys: mallory } = await newAccount("mallory");
    const bad = await tamperedAccount((k) => {
      const genesis = { vaultId, version: 1, prev: null, op: "create" as const, userId: "mallory-user-id-000000", role: "owner" as const, boxPublic: b64u(mallory.boxPublic), signPublic: b64u(mallory.signPublic) };
      const prevHash = b64u(sha256(new TextEncoder().encode(`tessera-membership-v1\n${canonicalJson(genesis)}`)));
      const add = { vaultId, version: 2, prev: prevHash, op: "add" as const, userId: account.userId, role: "editor" as const, boxPublic: b64u(account.keys.boxPublic), signPublic: b64u(account.keys.signPublic) };
      k.membership = [
        { version: 1, record: genesis, signature: b64u(sign(MEMBERSHIP_DOMAIN, genesis, mallory.signPrivate)) },
        { version: 2, record: add, signature: b64u(sign(MEMBERSHIP_DOMAIN, add, mallory.signPrivate)) },
      ];
      for (const e of k.epochs) e.signature = b64u(sign(EPOCH_DOMAIN, e.record, mallory.signPrivate));
    });
    await expect(loadVaultKeys(bad.api, bad, vaultId)).rejects.toBeInstanceOf(TrustError);
  });

  it("rejects an envelope the owner did not sign for", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Envelope");
    const bad = await tamperedAccount((k) => {
      k.envelopes[0]!.sealed = b64u(seal(randomBytes(32), account.keys.boxPublic));
    });
    await expect(loadVaultKeys(bad.api, bad, vaultId)).rejects.toBeInstanceOf(TrustError);
    expect(sha256).toBeDefined();
  });
});

const pinOf = (a: SyncAccount) => ({ ownerId: a.userId, ownerSignPublic: a.keys.signPublic });

/** Replace the chain with an invented history: `mallory` creates the vault,
 * adds `heir` (the real owner's keys) and hands the vault to it, so the head
 * owner is genuine. Epoch 1 becomes a key Mallory chose, sealed to the
 * victim, and covered by Mallory's grant when the victim is in the chain. */
function forgeHistory(
  k: KeysResponse,
  vaultId: string,
  mallory: UserKeys,
  heir: ReturnType<typeof memberOf>,
  victimId: string,
  malloryKey: Uint8Array,
  victimBox: Uint8Array,
): void {
  const malloryId = "mallory-user-id-000000";
  const genesis: MembershipRecord = {
    vaultId, version: 1, prev: null, op: "create", userId: malloryId, role: "owner",
    boxPublic: b64u(mallory.boxPublic), signPublic: b64u(mallory.signPublic),
  };
  const chain = [{ version: 1, record: genesis, signature: b64u(sign(MEMBERSHIP_DOMAIN, genesis, mallory.signPrivate)) }];
  // The heir must be an editor before a transfer; pad so the transfer lands
  // where the real newest epoch's membershipVersion is.
  chain.push(nextRecord(chain.at(-1)!.record, "add", heir, "editor", mallory));
  const newest = k.epochs.reduce((a, b) => (a.epoch > b.epoch ? a : b));
  const target = Math.max(3, newest.record.membershipVersion ?? 1);
  while (chain.length < target - 1) chain.push(nextRecord(chain.at(-1)!.record, "role", heir, "editor", mallory));
  chain.push(nextRecord(chain.at(-1)!.record, "transfer", heir, "owner", mallory));
  k.membership = chain;
  const e1 = { vaultId, epoch: 1, members: [malloryId], envelopeHashes: {} as Record<string, string>, membershipVersion: 1, membershipHash: recordHash(MEMBERSHIP_DOMAIN, genesis) };
  k.epochs = [{ epoch: 1, record: e1, signature: b64u(sign(EPOCH_DOMAIN, e1, mallory.signPrivate)) }, ...k.epochs.filter((e) => e.epoch !== 1)];
  const sealed = seal(malloryKey, victimBox);
  k.envelopes = [{ epoch: 1, sealed: b64u(sealed) }, ...k.envelopes.filter((e) => e.epoch !== 1)];
  const victimIn = chain.find((c) => c.record.userId === victimId && c.record.op === "add");
  k.grants = victimIn ? [grantRecord(vaultId, victimId, victimIn.version, new Map([[1, sealed]]), mallory)] : [];
}

describe("vault keys with sharing", () => {
  let bob: SyncAccount;
  let carol: SyncAccount;
  beforeAll(async () => {
    bob = await newUser(server, "bob");
    carol = await newUser(server, "carol");
  });

  it("verifies add, role, remove and transfer", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Shared");
    expect(await addMember(account, vaultId, keys.epochs, bob, "editor")).toBe(2);
    expect(await addMember(account, vaultId, keys.epochs, carol, "reader")).toBe(3);
    expect(await appendRecord(account, vaultId, "role", memberOf(carol), "editor")).toBe(4);
    expect(await appendRecord(account, vaultId, "remove", memberOf(carol), "editor")).toBe(5);

    const before = await loadVaultKeys(account.api, account, vaultId);
    expect(before.role).toBe("owner");
    expect(before.pendingKeys).toBe(false);
    expect(before.takeoverVersion).toBe(1);
    expect(before.membersAt.get(3)!.get(carol.userId)!.role).toBe("reader");
    expect(before.membersAt.get(4)!.get(carol.userId)!.role).toBe("editor");
    expect(before.members.has(carol.userId)).toBe(false);
    const bobBefore = await loadVaultKeys(bob.api, bob, vaultId, pinOf(account));
    expect(bobBefore.role).toBe("editor");
    expect(bobBefore.pendingKeys).toBe(false);
    expect(hex(bobBefore.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));

    expect(await appendRecord(account, vaultId, "transfer", memberOf(bob), "owner")).toBe(6);
    // Nothing the new owner signed anchors the chain yet: only the old
    // owner's pin does.
    await expect(loadVaultKeys(bob.api, bob, vaultId)).rejects.toBeInstanceOf(TrustError);
    await expect(loadVaultKeys(account.api, account, vaultId, pinOf(bob))).rejects.toBeInstanceOf(TrustError);
    expect((await loadVaultKeys(bob.api, bob, vaultId, pinOf(account))).needsRotation).toBe(true);

    const key2 = await rotate(bob, vaultId, 2, 6, [memberOf(bob), memberOf(account)]);
    expect(await appendRecord(bob, vaultId, "role", memberOf(account), "reader")).toBe(7);

    const asBob = await loadVaultKeys(bob.api, bob, vaultId);
    expect(asBob.role).toBe("owner");
    expect(asBob.ownerId).toBe(bob.userId);
    expect(hex(asBob.ownerSignPublic)).toBe(hex(bob.keys.signPublic));
    expect(asBob.takeoverVersion).toBe(6);
    expect(asBob.membershipVersion).toBe(7);
    expect(asBob.currentEpoch).toBe(2);
    expect(asBob.needsRotation).toBe(false);
    expect([...asBob.epochSigners]).toEqual([[1, 1], [2, 6]]);
    expect(hex(asBob.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));
    expect(hex(asBob.epochs.get(2)!)).toBe(hex(key2));
    expect(asBob.membersAt.get(5)!.get(account.userId)!.role).toBe("owner");
    expect(asBob.membersAt.get(6)!.get(account.userId)!.role).toBe("editor");
    expect(asBob.members.get(account.userId)!.role).toBe("reader");

    const asOld = await loadVaultKeys(account.api, account, vaultId, pinOf(bob));
    expect(asOld.role).toBe("reader");
    expect(asOld.currentEpoch).toBe(2);
    expect(hex(asOld.epochs.get(2)!)).toBe(hex(key2));
    // The vault is no longer the old owner's own; its old pin still anchors
    // the chain, which leads by signed records to the new owner.
    await expect(loadVaultKeys(account.api, account, vaultId)).rejects.toBeInstanceOf(TrustError);
    const viaOldPin = await loadVaultKeys(account.api, account, vaultId, pinOf(account));
    expect(viaOldPin.ownerId).toBe(bob.userId);
    expect(viaOldPin.role).toBe("reader");

    // Records signed by the old owner after the transfer fail.
    const appended = tamperedApi(bob, {
      keys: (k) => {
        k.membership.push(nextRecord(k.membership.at(-1)!.record, "add", memberOf(carol), "editor", account.keys));
      },
    });
    await expect(loadVaultKeys(appended, bob, vaultId)).rejects.toBeInstanceOf(TrustError);
    const resigned = tamperedApi(bob, {
      keys: (k) => {
        const last = k.membership.at(-1)!;
        last.signature = b64u(sign(MEMBERSHIP_DOMAIN, last.record, account.keys.signPrivate));
      },
    });
    await expect(loadVaultKeys(resigned, bob, vaultId)).rejects.toBeInstanceOf(TrustError);
    // So do epochs the old owner signs for the new owner's versions.
    const oldEpoch = tamperedApi(bob, {
      keys: (k) => {
        const e = k.epochs.find((x) => x.epoch === 2)!;
        e.signature = b64u(sign(EPOCH_DOMAIN, e.record, account.keys.signPrivate));
      },
    });
    await expect(loadVaultKeys(oldEpoch, bob, vaultId)).rejects.toBeInstanceOf(TrustError);
  });

  it("never encrypts with an epoch the current owner did not anchor", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Former");
    await addMember(account, vaultId, keys.epochs, bob, "editor");
    await appendRecord(account, vaultId, "transfer", memberOf(bob), "owner");
    await rotate(bob, vaultId, 2, 3, [memberOf(bob), memberOf(account)]);
    const fine = await loadVaultKeys(account.api, account, vaultId, pinOf(account));
    expect(fine.currentEpoch).toBe(2);
    expect(fine.needsRotation).toBe(false);
    const edits: ((k: KeysResponse) => void)[] = [
      // The same epoch 2, validly signed by the old owner at version 2
      // (before the transfer): readable history, never an encryption key.
      (k) => {
        const e = k.epochs.find((x) => x.epoch === 2)!;
        e.record = { ...e.record, membershipVersion: 2, membershipHash: recordHash(MEMBERSHIP_DOMAIN, k.membership[1]!.record) };
        e.signature = b64u(sign(EPOCH_DOMAIN, e.record, account.keys.signPrivate));
      },
      // Signed by the new owner but naming another chain record.
      (k) => {
        const e = k.epochs.find((x) => x.epoch === 2)!;
        e.record = { ...e.record, membershipHash: recordHash(MEMBERSHIP_DOMAIN, k.membership[1]!.record) };
        e.signature = b64u(sign(EPOCH_DOMAIN, e.record, bob.keys.signPrivate));
      },
      // Signed by the new owner without a chain hash.
      (k) => {
        const e = k.epochs.find((x) => x.epoch === 2)!;
        e.record = { ...e.record, membershipHash: undefined };
        e.signature = b64u(sign(EPOCH_DOMAIN, e.record, bob.keys.signPrivate));
      },
    ];
    for (const edit of edits) {
      const k = await loadVaultKeys(tamperedApi(account, { keys: edit }), account, vaultId, pinOf(account));
      expect(k.needsRotation).toBe(true);
      expect(k.currentEpoch).toBe(2);
    }
  });

  it("new owner after a transfer gets needsRotation", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Handover");
    await addMember(account, vaultId, keys.epochs, bob, "editor");
    await appendRecord(account, vaultId, "transfer", memberOf(bob), "owner");
    // The new owner's device still holds the old owner's pin.
    const handed = await loadVaultKeys(bob.api, bob, vaultId, pinOf(account));
    expect(handed.role).toBe("owner");
    expect(handed.ownerId).toBe(bob.userId);
    expect(handed.takeoverVersion).toBe(3);
    expect(handed.needsRotation).toBe(true);
    expect(handed.currentEpoch).toBe(1);
    expect(hex(handed.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));
    // So does the old owner, now an editor: it waits too.
    expect((await loadVaultKeys(account.api, account, vaultId, pinOf(account))).needsRotation).toBe(true);

    await rotate(bob, vaultId, 2, 3, [memberOf(bob), memberOf(account)]);
    const rotated = await loadVaultKeys(bob.api, bob, vaultId);
    expect(rotated.needsRotation).toBe(false);
    expect(rotated.currentEpoch).toBe(2);
  });

  it("rejects a forged history before a transfer (own vault)", async () => {
    // The real vault: created here, one member removed, key rotated.
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Own history");
    await addMember(account, vaultId, keys.epochs, bob, "editor");
    await appendRecord(account, vaultId, "remove", memberOf(bob), "editor");
    await rotate(account, vaultId, 2, 3, [memberOf(account)]);
    expect((await loadVaultKeys(account.api, account, vaultId)).currentEpoch).toBe(2);

    // The server invents an earlier owner who adds this account and hands
    // the vault over, with an epoch 1 key and a grant of its own, and keeps
    // the real epoch 2 so that the newest epoch is genuinely this account's.
    const { keys: mallory } = await newAccount("mallory");
    const malloryKey = randomBytes(32);
    const forged = tamperedApi(account, {
      keys: (k) => {
        forgeHistory(k, vaultId, mallory, memberOf(account), account.userId, malloryKey, account.keys.boxPublic);
      },
    });
    await expect(loadVaultKeys(forged, account, vaultId)).rejects.toThrow(/history is not vouched/);
  });

  it("rejects a forged history for a pending invitee", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Pending history");
    await accept(bob, await invite(account, vaultId, "editor"), keys.epochs, vaultId);
    const { keys: mallory } = await newAccount("mallory");
    const forged = tamperedApi(bob, {
      keys: (k) => {
        forgeHistory(k, vaultId, mallory, memberOf(account), bob.userId, randomBytes(32), bob.keys.boxPublic);
        k.epochs = k.epochs.filter((e) => e.epoch === 1);
        k.envelopes = k.envelopes.filter((e) => e.epoch === 1);
      },
    });
    await expect(loadVaultKeys(forged, bob, vaultId, pinOf(account))).rejects.toThrow(/history is not vouched/);
  });

  it("accepts envelopes authorised by a grant", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Granted");
    const acceptance = await accept(bob, await invite(account, vaultId, "reader"), keys.epochs, vaultId);
    const added = await appendRecord(account, vaultId, "add", memberOf(bob), "reader", acceptance);
    // Added, but holding only the envelopes it sealed to itself: read-only.
    const unsigned = await loadVaultKeys(bob.api, bob, vaultId, pinOf(account));
    expect(unsigned.role).toBe("reader");
    expect(unsigned.pendingKeys).toBe(true);

    await grant(account, vaultId, memberOf(bob), added, keys.epochs);
    const granted = await loadVaultKeys(bob.api, bob, vaultId, pinOf(account));
    expect(granted.role).toBe("reader");
    expect(granted.pendingKeys).toBe(false);
    expect(granted.currentEpoch).toBe(1);
    expect(hex(granted.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));
    // Without a pin, someone else's vault is never trusted.
    await expect(loadVaultKeys(bob.api, bob, vaultId)).rejects.toBeInstanceOf(TrustError);
  });

  it("rejects a grant signed by a non-owner", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Bad grants");
    const added = await addMember(account, vaultId, keys.epochs, bob, "editor");
    expect((await loadVaultKeys(bob.api, bob, vaultId, pinOf(account))).pendingKeys).toBe(false);
    const { keys: mallory } = await newAccount("mallory");
    const hashes = (k: KeysResponse) => k.grants![0]!.record.envelopeHashes;
    const resign = (k: KeysResponse, record: GrantRecord, signer: Uint8Array, domain = GRANT_DOMAIN) => {
      k.grants![0] = { record, signature: b64u(sign(domain, record, signer)) };
    };
    const cases: ((k: KeysResponse) => void)[] = [
      // signed by the member itself, or by someone outside the vault
      (k) => resign(k, k.grants![0]!.record, bob.keys.signPrivate),
      (k) => resign(k, k.grants![0]!.record, mallory.signPrivate),
      // the owner's key, but at a version where the member did not exist yet
      (k) => resign(k, { ...k.grants![0]!.record, membershipVersion: 1 }, account.keys.signPrivate),
      // a version past the chain's head
      (k) => resign(k, { ...k.grants![0]!.record, membershipVersion: added + 1 }, account.keys.signPrivate),
      // the owner's signature in another domain
      (k) => resign(k, k.grants![0]!.record, account.keys.signPrivate, EPOCH_DOMAIN),
      // a hash changed after signing
      (k) => {
        hashes(k)["1"] = b64u(sha256(randomBytes(8)));
      },
      // a grant for someone else
      (k) => resign(k, { ...k.grants![0]!.record, userId: carol.userId }, account.keys.signPrivate),
    ];
    for (const edit of cases) {
      await expect(loadVaultKeys(tamperedApi(bob, { keys: edit }), bob, vaultId, pinOf(account))).rejects.toBeInstanceOf(TrustError);
    }
    // A forged grant cannot authorise a key the server chose either.
    const forgedKey = tamperedApi(bob, {
      keys: (k) => {
        const sealed = seal(randomBytes(32), bob.keys.boxPublic);
        k.envelopes = [{ epoch: 1, sealed: b64u(sealed) }];
        k.grants = [grantRecord(vaultId, bob.userId, added, new Map([[1, sealed]]), mallory)];
      },
    });
    await expect(loadVaultKeys(forgedKey, bob, vaultId, pinOf(account))).rejects.toBeInstanceOf(TrustError);

    // A former owner's grant cannot reach epochs made after its time. The
    // owner adds carol, hands her the vault, she removes the old owner and
    // rotates; the old owner, with the server, then signs a grant at a
    // version where it owned the vault, covering the new epoch with a key
    // of its own choosing.
    await addMember(account, vaultId, keys.epochs, carol, "editor");
    await appendRecord(account, vaultId, "transfer", memberOf(carol), "owner");
    const removed = await appendRecord(carol, vaultId, "remove", memberOf(account), "editor");
    const realKey = await rotate(carol, vaultId, 2, removed, [memberOf(carol), memberOf(bob)]);
    const honest = await loadVaultKeys(bob.api, bob, vaultId, pinOf(carol));
    expect(hex(honest.epochs.get(2)!)).toBe(hex(realKey));
    expect(honest.pendingKeys).toBe(false);
    const formerKey = randomBytes(32);
    const formerSealed = seal(formerKey, bob.keys.boxPublic);
    const former = tamperedApi(bob, {
      keys: (k) => {
        k.envelopes = k.envelopes.map((e) => (e.epoch === 2 ? { epoch: 2, sealed: b64u(formerSealed) } : e));
        k.grants = [...(k.grants ?? []), grantRecord(vaultId, bob.userId, added, new Map([[2, formerSealed]]), account.keys)];
      },
    });
    const got = await loadVaultKeys(former, bob, vaultId, pinOf(carol));
    // The grant's entry for epoch 2 does not count, so the swapped key is an
    // unsigned one: readable at most, never used to write.
    expect(got.pendingKeys).toBe(true);
    expect(got.needsRotation).toBe(false);
  });

  it("needs rotation when the epoch after a removal is missing", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Withheld");
    await addMember(account, vaultId, keys.epochs, bob, "editor");
    const removed = await appendRecord(account, vaultId, "remove", memberOf(bob), "editor");
    // Removed but not yet rotated (say the device stopped in between): the
    // removed member still holds epoch 1, so nobody writes with it.
    const between = await loadVaultKeys(account.api, account, vaultId);
    expect(between.needsRotation).toBe(true);
    expect(between.currentEpoch).toBe(1);

    await rotate(account, vaultId, 2, removed, [memberOf(account)]);
    const rotated = await loadVaultKeys(account.api, account, vaultId);
    expect(rotated.needsRotation).toBe(false);
    expect(rotated.currentEpoch).toBe(2);
    // A server that withholds epoch 2 while serving the chain with the
    // removal gets the same answer, not epoch 1 as the key to write with.
    const withheld = tamperedApi(account, {
      keys: (k) => {
        k.epochs = k.epochs.filter((e) => e.epoch === 1);
        k.envelopes = k.envelopes.filter((e) => e.epoch === 1);
      },
    });
    const got = await loadVaultKeys(withheld, account, vaultId);
    expect(got.members.has(bob.userId)).toBe(false);
    expect(got.needsRotation).toBe(true);
  });

  it("canWrite needs a writing role and keys fit for encrypting", async () => {
    const { keys } = await createRemoteVault(account.api, account, "Writable");
    const with_ = (over: Partial<VaultKeys>): VaultKeys => ({ ...keys, ...over });
    expect(canWrite(keys)).toBe(true);
    expect(canWrite(with_({ role: "editor" }))).toBe(true);
    expect(canWrite(with_({ role: "reader" }))).toBe(false);
    expect(canWrite(with_({ role: "pending" }))).toBe(false);
    expect(canWrite(with_({ needsRotation: true }))).toBe(false);
    expect(canWrite(with_({ role: "editor", pendingKeys: true }))).toBe(false);
  });

  it("pending member reads with pinned owner only", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Pending");
    await accept(bob, await invite(account, vaultId, "editor"), keys.epochs, vaultId);
    await expect(loadVaultKeys(bob.api, bob, vaultId)).rejects.toBeInstanceOf(TrustError);
    await expect(loadVaultKeys(bob.api, bob, vaultId, pinOf(carol))).rejects.toBeInstanceOf(TrustError);
    await expect(
      loadVaultKeys(bob.api, bob, vaultId, { ownerId: account.userId, ownerSignPublic: carol.keys.signPublic }),
    ).rejects.toBeInstanceOf(TrustError);

    const pending = await loadVaultKeys(bob.api, bob, vaultId, pinOf(account));
    expect(pending.role).toBe("pending");
    expect(pending.pendingKeys).toBe(true);
    expect(pending.members.has(bob.userId)).toBe(false);
    expect(pending.currentEpoch).toBe(1);
    expect(hex(pending.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));
    // Only while the server lists the caller as pending.
    const notPending = tamperedApi(bob, {
      vaults: (l) => {
        for (const v of l) v.status = "active";
      },
    });
    await expect(loadVaultKeys(notPending, bob, vaultId, pinOf(account))).rejects.toBeInstanceOf(TrustError);
  });

  it("epoch without membershipVersion counts as version 1", async () => {
    const { vaultId, epochKey } = await createLegacyVault(account, "Legacy epoch");
    const keys = { epochs: new Map([[1, epochKey]]) };
    const stored = await account.api.keys(vaultId);
    expect("membershipVersion" in stored.epochs[0]!.record).toBe(false);
    // Anchored through the genesis, so the owner may still write with it.
    const own = await loadVaultKeys(account.api, account, vaultId);
    expect(own.needsRotation).toBe(false);
    expect(own.currentEpoch).toBe(1);
    expect(own.epochSigners.get(1)).toBe(1);
    await addMember(account, vaultId, keys.epochs, bob, "editor");
    await appendRecord(account, vaultId, "transfer", memberOf(bob), "owner");
    await rotate(bob, vaultId, 2, 3, [memberOf(bob), memberOf(account)]);

    const loaded = await loadVaultKeys(account.api, account, vaultId, pinOf(bob));
    expect(loaded.epochSigners.get(1)).toBe(1);
    expect(hex(loaded.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));
    // Checked against the owner at version 1, so the head owner's signature
    // on it does not verify.
    const resigned = tamperedApi(account, {
      keys: (k) => {
        const e = k.epochs.find((x) => x.epoch === 1)!;
        e.signature = b64u(sign(EPOCH_DOMAIN, e.record, bob.keys.signPrivate));
      },
    });
    await expect(loadVaultKeys(resigned, account, vaultId, pinOf(bob))).rejects.toBeInstanceOf(TrustError);
  });

  it("rejects epochs out of order", async () => {
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Epoch order");
    await addMember(account, vaultId, keys.epochs, bob, "editor");
    await appendRecord(account, vaultId, "transfer", memberOf(bob), "owner");
    await rotate(bob, vaultId, 2, 3, [memberOf(bob), memberOf(account)]);
    expect((await loadVaultKeys(account.api, account, vaultId, pinOf(account))).currentEpoch).toBe(2);
    const edits: ((k: KeysResponse) => void)[] = [
      // a missing epoch
      (k) => {
        k.epochs = k.epochs.filter((e) => e.epoch !== 1);
        k.envelopes = k.envelopes.filter((e) => e.epoch !== 1);
      },
      // a version past the head
      (k) => {
        const e = k.epochs.find((x) => x.epoch === 2)!;
        e.record = { ...e.record, membershipVersion: 4 };
        e.signature = b64u(sign(EPOCH_DOMAIN, e.record, bob.keys.signPrivate));
      },
      // membershipVersion going down from one epoch to the next
      (k) => {
        const e1 = k.epochs.find((x) => x.epoch === 1)!;
        e1.record = { ...e1.record, membershipVersion: 3 };
        e1.signature = b64u(sign(EPOCH_DOMAIN, e1.record, bob.keys.signPrivate));
        const e2 = k.epochs.find((x) => x.epoch === 2)!;
        e2.record = { ...e2.record, membershipVersion: 2 };
        e2.signature = b64u(sign(EPOCH_DOMAIN, e2.record, account.keys.signPrivate));
      },
      // an epoch number that does not match its record
      (k) => {
        k.epochs.find((x) => x.epoch === 2)!.epoch = 3;
      },
    ];
    for (const edit of edits) {
      await expect(loadVaultKeys(tamperedApi(account, { keys: edit }), account, vaultId, pinOf(account))).rejects.toBeInstanceOf(TrustError);
    }
  });

  it("rejects records that break the membership rules", async () => {
    // Every record here is signed by the real owner; only the rules catch them.
    const { vaultId, keys } = await createRemoteVault(account.api, account, "Rules");
    await addMember(account, vaultId, keys.epochs, bob, "editor");
    expect((await loadVaultKeys(account.api, account, vaultId)).members.size).toBe(2);
    const me = memberOf(account);
    const bobOtherKeys = { ...memberOf(bob), boxPublic: carol.keys.boxPublic, signPublic: carol.keys.signPublic };
    const bad: [MembershipRecord["op"], ReturnType<typeof memberOf>, MembershipRecord["role"]][][] = [
      [["add", memberOf(bob), "editor"]],
      [["add", memberOf(carol), "owner"]],
      [["role", me, "reader"]],
      [["role", memberOf(bob), "owner"]],
      [["role", bobOtherKeys, "reader"]],
      [["role", memberOf(carol), "reader"]],
      [["remove", me, "owner"]],
      [["remove", memberOf(carol), "reader"]],
      [["remove", bobOtherKeys, "editor"]],
      [["transfer", memberOf(carol), "owner"]],
      [["transfer", memberOf(bob), "editor"]],
      [["transfer", bobOtherKeys, "owner"]],
      [["role", memberOf(bob), "reader"], ["transfer", memberOf(bob), "owner"]],
      [["create", memberOf(carol), "owner"]],
      [["promote" as MembershipRecord["op"], memberOf(bob), "editor"]],
    ];
    for (const records of bad) {
      const api = tamperedApi(account, {
        keys: (k) => {
          for (const [op, who, role] of records) {
            k.membership.push(nextRecord(k.membership.at(-1)!.record, op, who, role, account.keys));
          }
        },
      });
      await expect(loadVaultKeys(api, account, vaultId), JSON.stringify(records.map((r) => r[0]))).rejects.toBeInstanceOf(TrustError);
    }
    // The same helper builds valid records that do load.
    const ok = tamperedApi(account, {
      keys: (k) => {
        k.membership.push(nextRecord(k.membership.at(-1)!.record, "role", memberOf(bob), "reader", account.keys));
      },
    });
    expect((await loadVaultKeys(ok, account, vaultId)).members.get(bob.userId)!.role).toBe("reader");
  });
});

/** The password `newUser` signs up with. */
const PW = "sharing test password";

/** A member the server never saw, with sign and next keys the test holds:
 * only for chains a tampered API serves. Without `committed` it has no
 * next-key commitment, as a member from before next keys. */
async function synthetic(name: string, committed = true): Promise<{ member: MemberKeys; key: NextKey; next: NextKey }> {
  const key = await newNextKey();
  const next = await newNextKey();
  const member: MemberKeys = {
    userId: `${name}-${randomId()}`,
    boxPublic: randomBytes(32),
    signPublic: key.signPublic,
    ...(committed && { nextSignHash: hashNextKey(next.signPublic) }),
    signPrivate: key.signPrivate,
  };
  return { member, key, next };
}

/** New keys for a synthetic member, as a key replacement makes them:
 * `signKey` (the committed next key) becomes the sign key, with a new box key and a
 * commitment to a fresh next key. */
async function successor(of: MemberKeys, signKey: NextKey): Promise<{ member: MemberKeys; next: NextKey }> {
  const next = await newNextKey();
  return {
    member: {
      userId: of.userId,
      boxPublic: randomBytes(32),
      signPublic: signKey.signPublic,
      nextSignHash: hashNextKey(next.signPublic),
    },
    next,
  };
}

type Build = (prev: MembershipRecord) => ReturnType<typeof nextRecord>;

/** `account`'s API serving the real chain with records appended. */
const appended = (a: SyncAccount, ...builds: Build[]) =>
  tamperedApi(a, {
    keys: (k) => {
      for (const b of builds) k.membership.push(b(k.membership.at(-1)!.record));
    },
  });

/** An owner, a vault and an editor `bob`, all on the real server. */
async function sharedVault(name: string) {
  const owner = await newUser(server, "owner");
  const bob = await newUser(server, "bob");
  const { vaultId, keys } = await createRemoteVault(owner.api, owner, name);
  await addMember(owner, vaultId, keys.epochs, bob, "editor");
  return { owner, bob, vaultId, keys };
}

describe("key changes", () => {
  it("verifies a rekey signed with the committed next key", async () => {
    const { owner, bob, vaultId, keys } = await sharedVault("Rekeyed");
    const old = memberOf(bob);
    await bob.replaceKeys(PW, "bob's new password");
    const entry = rekeyRecord(await headRecord(owner.api, vaultId), old, memberOf(bob), "editor", bob.keys, owner.keys);
    await owner.api.appendMembership(vaultId, entry);

    const asOwner = await loadVaultKeys(owner.api, owner, vaultId);
    const m = asOwner.members.get(bob.userId)!;
    expect(m.role).toBe("editor");
    expect(hex(m.signPublic)).toBe(hex(bob.keys.signPublic));
    expect(hex(m.boxPublic)).toBe(hex(bob.keys.boxPublic));
    expect(m.nextSignHash).toBe(bob.nextSignHash);
    expect(m.rekeyedAt).toBe(entry.version);
    const before = asOwner.membersAt.get(entry.version - 1)!.get(bob.userId)!;
    expect(hex(before.signPublic)).toBe(hex(old.signPublic));
    expect(before.nextSignHash).toBe(old.nextSignHash);
    expect(before.rekeyedAt).toBeUndefined();
    // The lost device holds every epoch key so far: nobody writes until the
    // owner makes a new one.
    expect(asOwner.needsRotation).toBe(true);

    // Before the owner's grant reaches the new box key, the member still
    // reads with the key its old box key opens.
    const early = await loadVaultKeys(bob.api, bob, vaultId, pinOf(owner));
    expect(early.awaitingRekey).toBe(false);
    expect(hex(early.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));
    expect(canWrite(early)).toBe(false);

    await grant(owner, vaultId, memberOf(bob), entry.version, keys.epochs);
    const key2 = await rotate(owner, vaultId, 2, entry.version, [memberOf(owner), memberOf(bob)]);
    const asBob = await loadVaultKeys(bob.api, bob, vaultId, pinOf(owner));
    expect(asBob.awaitingRekey).toBe(false);
    expect(asBob.currentEpoch).toBe(2);
    expect(canWrite(asBob)).toBe(true);
    expect(hex(asBob.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));
    expect(hex(asBob.epochs.get(2)!)).toBe(hex(key2));
  });

  it("an add that commits a next key needs the invitee's signed acceptance", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Planted commitment");
    const dave = await synthetic("dave");
    const planted = await newNextKey();
    const { keys: mallory } = await newAccount("mallory");
    const good = signedAcceptance(vaultId, dave.member)!;
    /** The `add` with its acceptance edited (and signed again with
     * `signer`, the invitee by default), or with none. */
    const add =
      (edit?: (a: NonNullable<MembershipRecord["acceptance"]>) => void, signer = dave.key.signPrivate, record?: Partial<MemberKeys>): Build =>
      (prev) => {
        const member = { ...dave.member, ...record };
        if (!edit) return nextRecord(prev, "add", { ...member, signPrivate: undefined }, "editor", account.keys);
        const acceptance = { record: { ...good.record }, signature: good.signature };
        edit(acceptance);
        acceptance.signature = b64u(sign(ACCEPTANCE_DOMAIN, acceptance.record, signer));
        return nextRecord(prev, "add", member, "editor", account.keys, acceptance);
      };
    const loads = (b: Build) => loadVaultKeys(appended(account, b), account, vaultId);

    // The control: the invitee's own acceptance loads.
    expect((await loads(add(() => {}))).members.get(dave.member.userId)!.nextSignHash).toBe(dave.member.nextSignHash);

    const forged: [string, Build][] = [
      // The owner plants a commitment of its own, with no acceptance.
      ["none", add(undefined, undefined, { nextSignHash: hashNextKey(planted.signPublic) })],
      ["none for the invitee's own commitment", add()],
      // An acceptance signed by someone else.
      ["another signer", add(() => {}, mallory.signPrivate)],
      // The invitee's acceptance, for another commitment than the record's.
      ["another commitment", add(() => {}, undefined, { nextSignHash: hashNextKey(planted.signPublic) })],
      ["other keys", add((a) => void (a.record.boxPublic = b64u(randomBytes(32))))],
      ["another member", add((a) => void (a.record.userId = "someone-else"))],
      ["another vault", add((a) => void (a.record.vaultId = randomId()))],
      ["no invite", add((a) => void (a.record.inviteId = ""))],
      [
        "a bad signature",
        (prev) => {
          const e = add(() => {})(prev);
          e.record.acceptance!.signature = b64u(randomBytes(64));
          return signedEntry(e.record, account.keys);
        },
      ],
    ];
    for (const [name, b] of forged) {
      await expect(loads(b), name).rejects.toBeInstanceOf(TrustError);
    }

    // Without a commitment nothing is signed, and nothing may be embedded.
    const plain = await synthetic("erin", false);
    expect((await loads((prev) => nextRecord(prev, "add", plain.member, "editor", account.keys))).members.has(plain.member.userId)).toBe(true);
    const stray = (prev: MembershipRecord) => {
      const e = nextRecord(prev, "add", plain.member, "editor", account.keys);
      e.record.acceptance = good;
      return signedEntry(e.record, account.keys);
    };
    await expect(loads(stray)).rejects.toBeInstanceOf(TrustError);
  });

  it("refuses a rekey whose request is signed by the old key when a commitment exists", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Old key rekey");
    const dave = await synthetic("dave");
    const { keys: mallory } = await newAccount("mallory");
    const thief = { boxPublic: mallory.boxPublic, signPublic: mallory.signPublic, nextSignHash: hashNextKey(mallory.signPublic) };
    const malloryMember = { userId: dave.member.userId, ...thief };
    const add: Build = (prev) => nextRecord(prev, "add", dave.member, "editor", account.keys);
    // The control: the committed next key's request loads.
    const ok = await successor(dave.member, dave.next);
    const good = await loadVaultKeys(
      appended(account, add, (prev) => rekeyRecord(prev, dave.member, ok.member, "editor", dave.next, account.keys)),
      account,
      vaultId,
    );
    expect(good.members.get(dave.member.userId)!.rekeyedAt).toBe(3);

    const forged: Build[] = [
      // The lost device's key signs, revealing itself as the next key.
      (prev) => rekeyRecord(prev, dave.member, malloryMember, "editor", dave.key, account.keys),
      // The real next key revealed, but the old key signs.
      (prev) =>
        rekeyRecord(
          prev,
          dave.member,
          malloryMember,
          "editor",
          { signPublic: dave.next.signPublic, signPrivate: dave.key.signPrivate },
          account.keys,
        ),
      // A key of the thief's own, revealed and signing.
      (prev) => rekeyRecord(prev, dave.member, malloryMember, "editor", mallory, account.keys),
    ];
    for (const rekey of forged) {
      await expect(loadVaultKeys(appended(account, add, rekey), account, vaultId)).rejects.toBeInstanceOf(TrustError);
    }

    // A lost owner device holds the owner key, which signs every record: it
    // still cannot move the owner to keys of its choosing.
    const me = memberOf(account);
    expect(me.nextSignHash).toBeTruthy();
    const selfForged: Build[] = [
      (prev) => rekeyRecord(prev, me, { userId: account.userId, ...thief }, "owner", account.keys, account.keys),
      (prev) => rekeyRecord(prev, me, { userId: account.userId, ...thief }, "owner", mallory, account.keys),
    ];
    for (const rekey of selfForged) {
      await expect(loadVaultKeys(appended(account, rekey), account, vaultId)).rejects.toBeInstanceOf(TrustError);
    }
  });

  it("refuses a rekey naming keys other than the request's", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Mismatched rekey");
    const dave = await synthetic("dave");
    const erin = await synthetic("erin");
    const now = await successor(dave.member, dave.next);
    const other = randomBytes(32);
    const add: Build = (prev) => nextRecord(prev, "add", dave.member, "editor", account.keys);
    const rekey =
      (edit?: (r: KeyChangeRecord) => void, outer?: (r: MembershipRecord) => MembershipRecord): Build =>
      (prev) => {
        const e = rekeyRecord(prev, dave.member, now.member, "editor", dave.next, account.keys, edit);
        return outer ? signedEntry(outer(e.record), account.keys) : e;
      };
    expect(
      (await loadVaultKeys(appended(account, add, rekey()), account, vaultId)).members.get(dave.member.userId)!.rekeyedAt,
    ).toBe(3);

    const cases: [string, Build[]][] = [
      ["record box key", [add, rekey(undefined, (r) => ({ ...r, boxPublic: b64u(other) }))]],
      ["record sign key", [add, rekey(undefined, (r) => ({ ...r, signPublic: b64u(other) }))]],
      ["record commitment", [add, rekey(undefined, (r) => ({ ...r, nextSignHash: b64u(other) }))]],
      ["request box key", [add, rekey((r) => void (r.newBoxPublic = b64u(other)))]],
      ["request sign key", [add, rekey((r) => void (r.newSignPublic = b64u(other)))]],
      ["request commitment", [add, rekey((r) => void (r.newNextSignHash = b64u(other)))]],
      [
        "no new commitment",
        [
          add,
          rekey(
            (r) => void delete r.newNextSignHash,
            (r) => ({ ...r, nextSignHash: undefined }),
          ),
        ],
      ],
      ["old key", [add, rekey((r) => void (r.oldSignPublic = b64u(other)))]],
      ["kind", [add, rekey((r) => void (r.kind = "commit-next"))]],
      ["user", [add, rekey((r) => void (r.userId = erin.member.userId))]],
      ["vault", [add, rekey((r) => void (r.vaultId = randomId()))]],
      ["role", [add, rekey(undefined, (r) => ({ ...r, role: "reader" }))]],
      ["no request", [add, rekey(undefined, (r) => ({ ...r, request: undefined }))]],
      ["not a member", [rekey()]],
      [
        "request in another domain",
        [
          add,
          rekey(undefined, (r) => ({
            ...r,
            request: {
              record: r.request!.record,
              signature: b64u(sign(MEMBERSHIP_DOMAIN, r.request!.record, dave.next.signPrivate)),
            },
          })),
        ],
      ],
      [
        "request changed after signing",
        [add, rekey(undefined, (r) => ({ ...r, request: { ...r.request!, record: { ...r.request!.record, at: 1 } } }))],
      ],
      [
        "not signed by the owner",
        [
          add,
          (prev) => signedEntry(rekeyRecord(prev, dave.member, now.member, "editor", dave.next, account.keys).record, dave.next),
        ],
      ],
    ];
    for (const [what, builds] of cases) {
      await expect(loadVaultKeys(appended(account, ...builds), account, vaultId), what).rejects.toBeInstanceOf(TrustError);
    }
  });

  it("accepts later records naming the member's new keys", async () => {
    const { owner, bob, vaultId } = await sharedVault("After rekey");
    const old = memberOf(bob);
    await bob.replaceKeys(PW, "bob's new password");
    const entry = rekeyRecord(await headRecord(owner.api, vaultId), old, memberOf(bob), "editor", bob.keys, owner.keys);
    await owner.api.appendMembership(vaultId, entry);

    const role = await appendRecord(owner, vaultId, "role", memberOf(bob), "reader");
    const k = await loadVaultKeys(owner.api, owner, vaultId);
    const m = k.members.get(bob.userId)!;
    expect(m.role).toBe("reader");
    expect(hex(m.signPublic)).toBe(hex(bob.keys.signPublic));
    // A role change keeps the commitment and the rekey version.
    expect(m.nextSignHash).toBe(bob.nextSignHash);
    expect(m.rekeyedAt).toBe(entry.version);
    expect(k.membershipVersion).toBe(role);

    // Records naming the replaced keys no longer fit.
    for (const op of ["role", "remove"] as const) {
      const api = appended(owner, (prev) => nextRecord(prev, op, old, op === "role" ? "editor" : "reader", owner.keys));
      await expect(loadVaultKeys(api, owner, vaultId), op).rejects.toBeInstanceOf(TrustError);
    }
    await appendRecord(owner, vaultId, "remove", memberOf(bob), "reader");
    expect((await loadVaultKeys(owner.api, owner, vaultId)).members.has(bob.userId)).toBe(false);
  });

  it("owner self-rekey moves the owner key", async () => {
    const { owner, bob, vaultId } = await sharedVault("Owner rekey");
    const oldPin = pinOf(owner);
    const oldMe = memberOf(owner);
    const { old } = await owner.replaceKeys(PW, "owner's new password");
    // The outer signature is the old owner key's; the request is the
    // committed next key's, now the owner's sign key.
    const entry = rekeyRecord(await headRecord(owner.api, vaultId), oldMe, memberOf(owner), "owner", owner.keys, old);
    await owner.api.appendMembership(vaultId, entry);

    // Unpinned, only the previous key vouches for the chain yet.
    await expect(loadVaultKeys(owner.api, owner, vaultId)).rejects.toBeInstanceOf(TrustError);
    for (const pin of [oldPin]) {
      const k = await loadVaultKeys(owner.api, owner, vaultId, pin);
      expect(k.role).toBe("owner");
      expect(k.awaitingRekey).toBe(false);
      expect(hex(k.ownerSignPublic)).toBe(hex(owner.keys.signPublic));
      expect(k.members.get(owner.userId)!.rekeyedAt).toBe(entry.version);
      // The lost device holds the epoch keys: a new one comes first.
      expect(k.needsRotation).toBe(true);
    }
    // Nothing the new key signed vouches for the chain yet.
    await expect(loadVaultKeys(owner.api, owner, vaultId, pinOf(owner))).rejects.toBeInstanceOf(TrustError);

    // From the rekey on, the owner key is the new one.
    const key2 = await rotate(owner, vaultId, 2, entry.version, [memberOf(owner), memberOf(bob)]);
    for (const pin of [undefined, oldPin, pinOf(owner)]) {
      const k = await loadVaultKeys(owner.api, owner, vaultId, pin);
      expect(k.needsRotation).toBe(false);
      expect(canWrite(k)).toBe(true);
    }
    const asBob = await loadVaultKeys(bob.api, bob, vaultId, oldPin);
    expect(hex(asBob.ownerSignPublic)).toBe(hex(owner.keys.signPublic));
    expect(hex(asBob.epochs.get(2)!)).toBe(hex(key2));
    expect(canWrite(asBob)).toBe(true);

    // The old owner key signs nothing from the rekey on.
    const edits: ((k: KeysResponse) => void)[] = [
      (k) => {
        k.membership.push(nextRecord(k.membership.at(-1)!.record, "role", memberOf(bob), "reader", old));
      },
      (k) => {
        const e = k.epochs.find((x) => x.epoch === 2)!;
        e.signature = b64u(sign(EPOCH_DOMAIN, e.record, old.signPrivate));
      },
      // Nor does the new key sign the rekey itself.
      (k) => {
        const r = k.membership.find((x) => x.version === entry.version)!;
        r.signature = b64u(sign(MEMBERSHIP_DOMAIN, r.record, owner.keys.signPrivate));
      },
    ];
    for (const edit of edits) {
      await expect(loadVaultKeys(tamperedApi(bob, { keys: edit }), bob, vaultId, oldPin)).rejects.toBeInstanceOf(TrustError);
    }
  });

  it("commit-next sets a commitment once", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Commit next");
    const dave = await synthetic("dave", false);
    const next = await newNextKey();
    const hash = hashNextKey(next.signPublic);
    const add: Build = (prev) => nextRecord(prev, "add", dave.member, "editor", account.keys);
    const commit: Build = (prev) =>
      commitNextRecord(prev, dave.member, "editor", hash, account.keys, commitNextRequest(vaultId, dave.member, hash, dave.key));
    const before = await loadVaultKeys(appended(account, add), account, vaultId);
    expect(before.members.get(dave.member.userId)!.nextSignHash).toBeUndefined();
    const after = await loadVaultKeys(appended(account, add, commit), account, vaultId);
    expect(after.members.get(dave.member.userId)!.nextSignHash).toBe(hash);
    expect(after.members.get(dave.member.userId)!.rekeyedAt).toBeUndefined();

    const committed = await synthetic("erin");
    const other = randomBytes(32);
    const cases: [string, Build[]][] = [
      ["a second commit-next", [add, commit, commit]],
      [
        "a member committed on add",
        [
          (prev) => nextRecord(prev, "add", committed.member, "editor", account.keys),
          (prev) => commitNextRecord(prev, committed.member, "editor", hash, account.keys),
        ],
      ],
      ["the owner, committed at create", [(prev) => commitNextRecord(prev, memberOf(account), "owner", hash, account.keys)]],
      [
        "changed keys",
        [add, (prev) => commitNextRecord(prev, { ...dave.member, boxPublic: other }, "editor", hash, account.keys)],
      ],
      ["changed role", [add, (prev) => commitNextRecord(prev, dave.member, "reader", hash, account.keys)]],
      [
        "no commitment",
        [
          add,
          (prev) =>
            signedEntry(
              { ...commitNextRecord(prev, dave.member, "editor", hash, account.keys).record, nextSignHash: undefined },
              account.keys,
            ),
        ],
      ],
      ["a malformed commitment", [add, (prev) => commitNextRecord(prev, dave.member, "editor", "not a hash", account.keys)]],
      ["not a member", [commit]],
      [
        "a request signed by someone else",
        [
          add,
          (prev) =>
            commitNextRecord(
              prev,
              dave.member,
              "editor",
              hash,
              account.keys,
              commitNextRequest(vaultId, dave.member, hash, next),
            ),
        ],
      ],
      [
        "a request for another commitment",
        [
          add,
          (prev) =>
            commitNextRecord(
              prev,
              dave.member,
              "editor",
              hash,
              account.keys,
              commitNextRequest(vaultId, dave.member, b64u(other), dave.key),
            ),
        ],
      ],
    ];
    for (const [what, builds] of cases) {
      await expect(loadVaultKeys(appended(account, ...builds), account, vaultId), what).rejects.toBeInstanceOf(TrustError);
    }
  });

  it("reads with a previous key while awaiting the owner", async () => {
    const { owner, bob, vaultId, keys } = await sharedVault("Awaiting");
    const ownerPin = pinOf(owner);
    await bob.replaceKeys(PW, "bob's new password");
    const asBob = await loadVaultKeys(bob.api, bob, vaultId, ownerPin);
    expect(asBob.awaitingRekey).toBe(true);
    expect(asBob.role).toBe("editor");
    expect(canWrite(asBob)).toBe(false);
    expect(asBob.currentEpoch).toBe(1);
    expect(hex(asBob.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));

    // The owner waiting for its own rekey is still this account, through
    // the pin of its old key.
    await owner.replaceKeys(PW, "owner's new password");
    for (const pin of [ownerPin]) {
      const asOwner = await loadVaultKeys(owner.api, owner, vaultId, pin);
      expect(asOwner.role).toBe("owner");
      expect(asOwner.ownerId).toBe(owner.userId);
      expect(asOwner.awaitingRekey).toBe(true);
      expect(canWrite(asOwner)).toBe(false);
      expect(hex(asOwner.epochs.get(1)!)).toBe(hex(keys.epochs.get(1)!));
    }
  });

  it("ForeignKeysError when the chain names keys this account does not hold", async () => {
    const { owner, bob, vaultId } = await sharedVault("Foreign");
    const message = "Your keys in this vault were changed by someone else. If this was not you, your account may be compromised.";
    const ownerPin = pinOf(owner);
    // Copies of the sessions from before the replacements: they hold only
    // the keys the chain no longer names.
    const saved = new MemorySecretStore();
    await bob.save(saved);
    const staleBob = (await SyncAccount.restore(new SyncApi(server.url), saved))!;
    const savedOwner = new MemorySecretStore();
    await owner.save(savedOwner);
    const staleOwner = (await SyncAccount.restore(new SyncApi(server.url), savedOwner))!;

    const old = memberOf(bob);
    await bob.replaceKeys(PW, "bob's new password");
    await owner.api.appendMembership(
      vaultId,
      rekeyRecord(await headRecord(owner.api, vaultId), old, memberOf(bob), "editor", bob.keys, owner.keys),
    );
    const err = await loadVaultKeys(staleBob.api, staleBob, vaultId, ownerPin).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForeignKeysError);
    expect(err).toBeInstanceOf(TrustError);
    expect((err as Error).message).toBe(message);

    const oldOwner = memberOf(owner);
    const { old: oldKeys } = await owner.replaceKeys(PW, "owner's new password");
    await owner.api.appendMembership(
      vaultId,
      rekeyRecord(await headRecord(owner.api, vaultId), oldOwner, memberOf(owner), "owner", owner.keys, oldKeys),
    );
    for (const pin of [undefined, ownerPin]) {
      await expect(loadVaultKeys(staleOwner.api, staleOwner, vaultId, pin)).rejects.toThrow(ForeignKeysError);
    }

    // In the bootstrap window the lost device's key moves a member without
    // a commitment to keys of the thief's choosing: the member is alarmed.
    const { vaultId: v2, keys: k2 } = await createRemoteVault(account.api, account, "Foreign bootstrap");
    const carol = await newUser(server, "carol");
    await addMember(account, v2, k2.epochs, carol, "editor");
    const { keys: mallory } = await newAccount("mallory");
    const uncommitted = { ...memberOf(carol), nextSignHash: undefined };
    const forged = tamperedApi(carol, {
      keys: (k) => {
        const add = k.membership.find((m) => m.version === 2)!;
        const record = { ...add.record };
        delete record.nextSignHash;
        delete record.acceptance;
        k.membership[k.membership.indexOf(add)] = signedEntry(record, account.keys);
        k.membership.push(
          rekeyRecord(
            record,
            uncommitted,
            {
              userId: carol.userId,
              boxPublic: mallory.boxPublic,
              signPublic: mallory.signPublic,
              nextSignHash: hashNextKey(mallory.signPublic),
            },
            "editor",
            carol.keys,
            account.keys,
          ),
        );
      },
    });
    await expect(loadVaultKeys(forged, carol, v2, pinOf(account))).rejects.toThrow(message);
  });

  it("an unpinned chain anchored only to a previous key is refused", async () => {
    const owner = await newUser(server, "owner");
    const { vaultId } = await createRemoteVault(owner.api, owner, "Unpinned");
    const oldPin = pinOf(owner);
    const { old } = await owner.replaceKeys(PW, "owner's new password");
    // The genuine vault, still naming the old key, loads through its pin only.
    await expect(loadVaultKeys(owner.api, owner, vaultId)).rejects.toThrow(/history is not vouched/);
    expect((await loadVaultKeys(owner.api, owner, vaultId, oldPin)).awaitingRekey).toBe(true);

    // The lost device's key, with the server, forges an "own vault": a
    // genesis without a commitment, a bootstrap rekey to the real new keys
    // and an epoch key of its choosing. Unpinned, nothing vouches for it.
    const oldMe = { userId: owner.userId, boxPublic: old.boxPublic, signPublic: old.signPublic };
    const forged = tamperedApi(owner, {
      keys: (k) => {
        const genesis: MembershipRecord = {
          vaultId,
          version: 1,
          prev: null,
          op: "create",
          userId: owner.userId,
          role: "owner",
          boxPublic: b64u(old.boxPublic),
          signPublic: b64u(old.signPublic),
        };
        const rekey = rekeyRecord(genesis, oldMe, memberOf(owner), "owner", old, old);
        k.membership = [signedEntry(genesis, old), rekey];
        const sealed = seal(randomBytes(32), owner.keys.boxPublic);
        const e1 = {
          vaultId,
          epoch: 1,
          members: [owner.userId],
          envelopeHashes: { [owner.userId]: b64u(sha256(sealed)) },
          membershipVersion: 1,
          membershipHash: recordHash(MEMBERSHIP_DOMAIN, genesis),
        };
        k.epochs = [{ epoch: 1, record: e1, signature: b64u(sign(EPOCH_DOMAIN, e1, old.signPrivate)) }];
        k.envelopes = [{ epoch: 1, sealed: b64u(sealed) }];
        k.grants = [];
      },
    });
    await expect(loadVaultKeys(forged, owner, vaultId)).rejects.toThrow(/history is not vouched/);
  });

  it("refuses a commit-next for another member without their signed request", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Commit request");
    const dave = await synthetic("dave", false);
    const next = await newNextKey();
    const hash = hashNextKey(next.signPublic);
    const add: Build = (prev) => nextRecord(prev, "add", dave.member, "editor", account.keys);
    // The owner plants a commitment of its own choosing: refused.
    await expect(
      loadVaultKeys(appended(account, add, (prev) => commitNextRecord(prev, dave.member, "editor", hash, account.keys)), account, vaultId),
    ).rejects.toThrow(/carries no key-change request/);
    // With the member's request it loads.
    const k = await loadVaultKeys(
      appended(account, add, (prev) =>
        commitNextRecord(prev, dave.member, "editor", hash, account.keys, commitNextRequest(vaultId, dave.member, hash, dave.key)),
      ),
      account,
      vaultId,
    );
    expect(k.members.get(dave.member.userId)!.nextSignHash).toBe(hash);

    // The owner's own commit-next needs none: the owner signs it. A vault
    // whose genesis has no commitment, re-signed by the owner.
    const own = tamperedApi(account, {
      keys: (k) => {
        const genesis = { ...k.membership[0]!.record };
        delete genesis.nextSignHash;
        k.membership = [signedEntry(genesis, account.keys)];
        const e = k.epochs[0]!;
        e.record = { ...e.record, membershipHash: recordHash(MEMBERSHIP_DOMAIN, genesis) };
        e.signature = b64u(sign(EPOCH_DOMAIN, e.record, account.keys.signPrivate));
        k.membership.push(commitNextRecord(genesis, memberOf(account), "owner", hash, account.keys));
      },
    });
    expect((await loadVaultKeys(own, account, vaultId)).members.get(account.userId)!.nextSignHash).toBe(hash);
  });

  it("bootstrap window: a rekey without commitment verifies with the current chain key", async () => {
    const { vaultId } = await createRemoteVault(account.api, account, "Bootstrap");
    const frank = await synthetic("frank", false);
    const now = await successor(frank.member, await newNextKey());
    const add: Build = (prev) => nextRecord(prev, "add", frank.member, "editor", account.keys);
    const rekey: Build = (prev) => rekeyRecord(prev, frank.member, now.member, "editor", frank.key, account.keys);
    const k = await loadVaultKeys(appended(account, add, rekey), account, vaultId);
    const m = k.members.get(frank.member.userId)!;
    expect(hex(m.boxPublic)).toBe(hex(now.member.boxPublic));
    expect(m.nextSignHash).toBe(now.member.nextSignHash);
    expect(m.rekeyedAt).toBe(3);

    // Without a commitment, a revealed key of any other kind does not sign.
    const someKey = await newNextKey();
    await expect(
      loadVaultKeys(
        appended(account, add, (prev) => rekeyRecord(prev, frank.member, now.member, "editor", someKey, account.keys)),
        account,
        vaultId,
      ),
    ).rejects.toBeInstanceOf(TrustError);

    // The bootstrap rekey commits: the next one needs the committed key.
    const later = await successor(now.member, now.next);
    const second =
      (signer: NextKey): Build =>
      (prev) =>
        rekeyRecord(prev, now.member, later.member, "editor", signer, account.keys);
    await expect(loadVaultKeys(appended(account, add, rekey, second(frank.key)), account, vaultId)).rejects.toBeInstanceOf(
      TrustError,
    );
    const twice = await loadVaultKeys(appended(account, add, rekey, second(now.next)), account, vaultId);
    expect(twice.members.get(frank.member.userId)!.rekeyedAt).toBe(4);
    expect(twice.members.get(frank.member.userId)!.nextSignHash).toBe(later.member.nextSignHash);
  });
});

describe("MemorySyncState", () => {
  it("saves and loads a copy", async () => {
    const st = new MemorySyncState();
    expect(await st.load("v")).toBeNull();
    const s = { vaultId: "v", serverUrl: "http://x", cursor: 3, files: { f: { path: "a.md", version: 1, sha256: "h", kind: "file" as const } }, pending: [] };
    await st.save(s);
    s.cursor = 9;
    expect((await st.load("v"))!.cursor).toBe(3);
  });
});
