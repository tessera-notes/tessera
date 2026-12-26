import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi, SyncApiError } from "../src/api";
import { b64u, canonicalJson, decrypt, DecryptError, encrypt, fromB64u, randomBytes, sha256 } from "../src/crypto";
import {
  KeyChangedError,
  Keyring,
  KeyringRollbackError,
  MemoryKeyringVersionStore,
  pinNotice,
  safetyCode,
} from "../src/keyring";
import type { KeyringBlob } from "../src/protocol";
import { checkPins } from "../src/sharing";
import type { VaultKeys } from "../src/vault-keys";
import { startServer, type TestServer } from "./helpers/server";
import { newUser } from "./helpers/sharing";

let server: TestServer;
const te = new TextEncoder();
const td = new TextDecoder();
const clean = { conflicts: [], vaultConflicts: [] };

beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin pw", server.setupCode, {
    name: "setup",
    platform: "test",
  });
});
afterAll(() => server.stop());

/** Another logged-in session of the same user. */
const session = (account: SyncAccount, fetchImpl?: typeof fetch) =>
  SyncAccount.logIn(new SyncApi(server.url, fetchImpl), account.email, "sharing test password", {
    name: "second",
    platform: "test",
  });

async function twoDevices(): Promise<[SyncAccount, SyncAccount]> {
  const a = await newUser(server, "keyring");
  return [a, await session(a)];
}

const owner = (ownerId: string) => ({ ownerId, ownerSignPublic: randomBytes(32) });

const someKeys = () => ({ boxPublic: randomBytes(32), signPublic: randomBytes(32) });
const invite = (vaultId: string) => ({ secret: randomBytes(32), vaultId, role: "editor" as const, expiresAt: 1767004800000 });

/** The same session, with keyring answers rewritten as a hostile server would. */
function hostile(account: SyncAccount, edit: (k: KeyringBlob) => void): SyncAccount {
  const f: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const body = (await res.json()) as KeyringBlob;
    edit(body);
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const api = new SyncApi(server.url, f);
  api.token = account.api.token;
  return { userId: account.userId, keys: account.keys, api } as SyncAccount;
}

describe("keyring", () => {
  it("round trips across devices", async () => {
    const [a, b] = await twoDevices();
    const ring = await Keyring.load(a.api, a);
    expect([ring.pins.size, ring.vaults.size, ring.invites.size]).toEqual([0, 0, 0]);

    const friend = someKeys();
    expect(ring.pin("friend", friend, "invite")).toBe("new");
    expect(ring.pin("friend", friend, "chain")).toBe("same");
    const owner = { ownerId: "friend", ownerSignPublic: friend.signPublic };
    ring.vaults.set("vault1", owner);
    const inv = invite("vault1");
    ring.invites.set("inv1", inv);
    expect(await ring.save()).toEqual(clean);

    const other = await Keyring.load(b.api, b);
    expect(other.pins.get("friend")).toEqual({ ...friend, via: "invite", at: ring.pins.get("friend")!.at });
    expect(other.pinFor("vault1")).toEqual(owner);
    expect(other.pinFor("unknown")).toBeUndefined();
    expect(other.invites.get("inv1")).toEqual(inv);
  });

  it("stores canonical JSON bound to the user and version", async () => {
    const [a] = await twoDevices();
    const ring = await Keyring.load(a.api, a);
    const friend = someKeys();
    ring.pin("friend", friend, "safety-code");
    await ring.save();
    await ring.save();

    const blob = await a.api.getKeyring();
    expect(blob.version).toBe(2);
    const key = (await import("libsodium-wrappers-sumo")).default.crypto_generichash(
      32,
      te.encode("tessera-keyring-v1"),
      a.keys.boxPrivate,
    );
    const plain = td.decode(decrypt(key, fromB64u(blob.data!), `keyring|${a.userId}|2`));
    expect(plain).toBe(
      canonicalJson({
        invites: {},
        pins: {
          friend: {
            at: ring.pins.get("friend")!.at,
            boxPublic: b64u(friend.boxPublic),
            signPublic: b64u(friend.signPublic),
            via: "safety-code",
          },
        },
        vaults: {},
      }),
    );
  });

  it("keeps fields it does not know through load, merge and save", async () => {
    const [a, b] = await twoDevices();
    const sodium = (await import("libsodium-wrappers-sumo")).default;
    const key = sodium.crypto_generichash(32, te.encode("tessera-keyring-v1"), a.keys.boxPrivate);
    const raw = async () => {
      const blob = await a.api.getKeyring();
      return { version: blob.version, plain: JSON.parse(td.decode(decrypt(key, fromB64u(blob.data!), `keyring|${a.userId}|${blob.version}`))) };
    };
    const ring = await Keyring.load(a.api, a);
    ring.pin("friend", someKeys(), "invite");
    ring.vaults.set("v1", owner("friend"));
    ring.invites.set("i1", invite("v1"));
    await ring.save();
    // Loaded before a newer client adds fields.
    const stale = await Keyring.load(b.api, b);

    // A newer client writes fields this one does not know.
    const { version, plain } = await raw();
    plain.future = { list: [1, 2] };
    plain.pins.friend.trust = "verified";
    plain.vaults.v1.note = "kept";
    plain.invites.i1.label = "for Sam";
    const data = b64u(encrypt(key, te.encode(canonicalJson(plain)), `keyring|${a.userId}|${version + 1}`));
    await a.api.putKeyring(version, data);

    // Load and save, with the entries changed here.
    const loaded = await Keyring.load(a.api, a);
    loaded.invites.set("i1", { ...loaded.invites.get("i1")!, revoking: true });
    loaded.pin("other", someKeys(), "chain");
    await loaded.save();
    // A save from an older load merges with it.
    stale.vaults.set("v2", owner("someone"));
    await stale.save();

    const after = (await raw()).plain;
    expect(after.future).toEqual({ list: [1, 2] });
    expect(after.pins.friend.trust).toBe("verified");
    expect(after.vaults.v1.note).toBe("kept");
    expect(after.invites.i1).toMatchObject({ label: "for Sam", revoking: true });
    expect(Object.keys(after.pins).sort()).toEqual(["friend", "other"]);
    expect(Object.keys(after.vaults).sort()).toEqual(["v1", "v2"]);
    // Known fields still decode as before.
    expect((await Keyring.load(a.api, a)).invites.get("i1")).toMatchObject({ vaultId: "v1", role: "editor", revoking: true });
  });

  it("concurrent saves merge", async () => {
    const [a, b] = await twoDevices();
    const first = await Keyring.load(a.api, a);
    const second = await Keyring.load(b.api, b);
    first.pin("one", someKeys(), "invite");
    first.vaults.set("v1", { ownerId: "one", ownerSignPublic: randomBytes(32) });
    first.invites.set("i1", invite("v1"));
    second.pin("two", someKeys(), "chain");
    second.vaults.set("v2", { ownerId: "two", ownerSignPublic: randomBytes(32) });
    second.invites.set("i2", invite("v2"));
    await first.save();
    expect(await second.save()).toEqual(clean);

    const merged = await Keyring.load(a.api, a);
    expect([...merged.pins.keys()].sort()).toEqual(["one", "two"]);
    expect([...merged.vaults.keys()].sort()).toEqual(["v1", "v2"]);
    expect([...merged.invites.keys()].sort()).toEqual(["i1", "i2"]);
    // The merging device now holds the other's entries too.
    expect(second.pins.has("one")).toBe(true);
  });

  it("keeps the remote pin on a conflict and reports it", async () => {
    const [a, b] = await twoDevices();
    const first = await Keyring.load(a.api, a);
    const second = await Keyring.load(b.api, b);
    const remote = someKeys();
    first.pin("friend", remote, "invite");
    second.pin("friend", someKeys(), "invite");
    await first.save();
    const reported: unknown[] = [];
    second.onConflicts = (r) => reported.push(r);
    expect(await second.save()).toEqual({ conflicts: ["friend"], vaultConflicts: [] });
    // Also handed to the listener, for saves made inside other calls.
    expect(reported).toEqual([{ conflicts: ["friend"], vaultConflicts: [] }]);
    expect(second.pins.get("friend")!.boxPublic).toEqual(remote.boxPublic);
    expect((await Keyring.load(a.api, a)).pins.get("friend")!.signPublic).toEqual(remote.signPublic);
  });

  it("a stale device with an unchanged entry does not overwrite a newer owner pin", async () => {
    const [a, b] = await twoDevices();
    const setup = await Keyring.load(a.api, a);
    setup.vaults.set("v", owner("old"));
    await setup.save();

    const first = await Keyring.load(a.api, a);
    const stale = await Keyring.load(b.api, b);
    const next = owner("new");
    first.vaults.set("v", next);
    await first.save();
    stale.pin("unrelated", someKeys(), "invite");
    expect(await stale.save()).toEqual(clean);
    expect(stale.pinFor("v")).toEqual(next);
    expect((await Keyring.load(a.api, a)).pinFor("v")).toEqual(next);
  });

  it("a replaced pin survives an unrelated concurrent save", async () => {
    const [a, b] = await twoDevices();
    const setup = await Keyring.load(a.api, a);
    setup.pin("friend", someKeys(), "invite");
    await setup.save();

    const replacing = await Keyring.load(a.api, a);
    const other = await Keyring.load(b.api, b);
    const next = someKeys();
    replacing.replacePin("friend", next, "safety-code");
    other.pin("unrelated", someKeys(), "invite");
    await other.save();
    expect(await replacing.save()).toEqual(clean);
    expect((await Keyring.load(a.api, a)).pins.get("friend")).toMatchObject(next);

    // The device still holding the old pin neither restores nor reports it.
    other.pin("more", someKeys(), "invite");
    expect(await other.save()).toEqual(clean);
    expect(other.pins.get("friend")).toMatchObject(next);
  });

  it("only real disagreements are reported", async () => {
    const [a, b] = await twoDevices();
    const setup = await Keyring.load(a.api, a);
    setup.pin("agreed", someKeys(), "invite");
    setup.pin("disputed", someKeys(), "invite");
    setup.vaults.set("agreed", owner("old"));
    setup.vaults.set("disputed", owner("old"));
    await setup.save();

    const first = await Keyring.load(a.api, a);
    const second = await Keyring.load(b.api, b);
    const keys = someKeys();
    const theirs = someKeys();
    const sameOwner = owner("new");
    const mine = owner("mine");
    first.replacePin("agreed", keys, "safety-code");
    first.replacePin("disputed", theirs, "safety-code");
    first.pin("both-new", keys, "invite");
    first.vaults.set("agreed", sameOwner);
    first.vaults.set("disputed", owner("theirs"));
    second.replacePin("agreed", keys, "chain");
    second.replacePin("disputed", someKeys(), "safety-code");
    second.pin("both-new", keys, "chain");
    second.vaults.set("agreed", { ...sameOwner });
    second.vaults.set("disputed", mine);
    await first.save();
    expect(await second.save()).toEqual({ conflicts: ["disputed"], vaultConflicts: ["disputed"] });

    const stored = await Keyring.load(a.api, a);
    expect(stored.pins.get("disputed")).toMatchObject(theirs);
    expect(stored.pins.get("agreed")).toMatchObject(keys);
    expect(stored.pinFor("disputed")).toEqual(mine);
    expect(stored.pinFor("agreed")).toEqual(sameOwner);
    // Reported once.
    expect(await second.save()).toEqual(clean);
  });

  it("still reports a conflict after a save that failed", async () => {
    const [a] = await twoDevices();
    let offline = true;
    let puts = 0;
    const f: typeof fetch = async (input, init) => {
      // The first write goes through to be refused as stale; the next fails.
      if (init?.method === "PUT" && ++puts > 1 && offline) throw new TypeError("offline");
      return fetch(input, init);
    };
    const b = await session(a, f);
    const second = await Keyring.load(b.api, b);
    const first = await Keyring.load(a.api, a);
    first.pin("friend", someKeys(), "invite");
    second.pin("friend", someKeys(), "invite");
    await first.save();
    await expect(second.save()).rejects.toThrow(SyncApiError);
    offline = false;
    expect(await second.save()).toEqual({ conflicts: ["friend"], vaultConflicts: [] });
  });

  it("runs overlapping saves one after the other", async () => {
    const [a] = await twoDevices();
    let puts = 0;
    const f: typeof fetch = async (input, init) => {
      if (init?.method === "PUT") puts++;
      return fetch(input, init);
    };
    const b = await session(a, f);
    const ring = await Keyring.load(b.api, b);
    ring.pin("one", someKeys(), "invite");
    const one = ring.save();
    ring.pin("two", someKeys(), "invite");
    const two = ring.save();
    expect(await Promise.all([one, two])).toEqual([clean, clean]);
    expect(puts).toBe(2);
    expect((await Keyring.load(a.api, a)).pins.size).toBe(2);
  });

  it("an older keyring version is refused", async () => {
    const [a] = await twoDevices();
    const seen = new MemoryKeyringVersionStore();
    const ring = await Keyring.load(a.api, a, seen);
    await ring.save();
    expect(await seen.get()).toBe(1);
    const old = await a.api.getKeyring();
    await ring.save();
    expect(await seen.get()).toBe(2);

    const rolledBack = hostile(a, (k) => Object.assign(k, old));
    await expect(Keyring.load(rolledBack.api, rolledBack, seen)).rejects.toThrow(KeyringRollbackError);
    expect(await seen.get()).toBe(2);
    // A load records what it saw, for a device that only reads.
    const reader = new MemoryKeyringVersionStore();
    await Keyring.load(a.api, a, reader);
    expect(await reader.get()).toBe(2);
  });

  it("refuses an older version when reloading after a stale write", async () => {
    const [a] = await twoDevices();
    const setup = await Keyring.load(a.api, a);
    await setup.save();
    const old = await a.api.getKeyring();
    await setup.save();

    let hostileNow = false;
    const f: typeof fetch = async (input, init) => {
      if (!hostileNow) return fetch(input, init);
      return init?.method === "PUT"
        ? new Response(JSON.stringify({ error: "stale" }), { status: 409 })
        : new Response(JSON.stringify(old), { status: 200 });
    };
    const b = await session(a, f);
    const withStore = await Keyring.load(b.api, b, new MemoryKeyringVersionStore());
    const without = await Keyring.load(b.api, b);
    hostileNow = true;
    await expect(withStore.save()).rejects.toThrow(KeyringRollbackError);
    await expect(without.save()).rejects.toThrow(KeyringRollbackError);
  });

  it("version 0 after a non-empty keyring is refused", async () => {
    const [a] = await twoDevices();
    const seen = new MemoryKeyringVersionStore();
    await (await Keyring.load(a.api, a, seen)).save();
    const emptied = hostile(a, (k) => Object.assign(k, { version: 0, data: null }));
    await expect(Keyring.load(emptied.api, emptied, seen)).rejects.toThrow(KeyringRollbackError);
  });

  it("keeps removed invites removed, whichever device removed them", async () => {
    const [a, b] = await twoDevices();
    const setup = await Keyring.load(a.api, a);
    setup.invites.set("mine", invite("v"));
    setup.invites.set("theirs", invite("v"));
    await setup.save();

    const first = await Keyring.load(a.api, a);
    const second = await Keyring.load(b.api, b);
    first.invites.delete("theirs");
    await first.save();
    second.invites.delete("mine");
    await second.save();
    expect([...second.invites.keys()]).toEqual([]);
    expect((await Keyring.load(a.api, a)).invites.size).toBe(0);

    // The first device still holds "mine" in memory; saving again must not
    // bring it back.
    await first.save();
    expect((await Keyring.load(a.api, a)).invites.size).toBe(0);
  });

  it("pins an own vault to this account", async () => {
    const [a, b] = await twoDevices();
    const ring = await Keyring.load(a.api, a);
    ring.pinOwnVault("v", a);
    expect(ring.pinFor("v")).toEqual({ ownerId: a.userId, ownerSignPublic: a.keys.signPublic });
    await ring.save();
    expect((await Keyring.load(b.api, b)).pinFor("v")).toEqual({ ownerId: a.userId, ownerSignPublic: a.keys.signPublic });
  });

  it("round trips and merges an invite's recorded acceptance", async () => {
    const [a, b] = await twoDevices();
    const setup = await Keyring.load(a.api, a);
    setup.invites.set("i", invite("v"));
    setup.invites.set("j", invite("v"));
    await setup.save();

    const first = await Keyring.load(a.api, a);
    const second = await Keyring.load(b.api, b);
    const accepted = { userId: "friend", ...someKeys() };
    first.invites.set("i", { ...first.invites.get("i")!, accepted });
    await first.save();
    expect((await Keyring.load(a.api, a)).invites.get("i")!.accepted).toEqual(accepted);

    // The second device changed only another entry: the recorded acceptance
    // from the first one survives its merge.
    second.pin("other", someKeys(), "invite");
    await second.save();
    expect(second.invites.get("i")!.accepted).toEqual(accepted);
    expect((await Keyring.load(a.api, a)).invites.get("i")!.accepted).toEqual(accepted);
    expect((await Keyring.load(a.api, a)).invites.get("j")!.accepted).toBeUndefined();
  });

  it("keeps an invite's revoking mark through merges", async () => {
    const [a, b] = await twoDevices();
    const setup = await Keyring.load(a.api, a);
    setup.invites.set("i", invite("v"));
    setup.invites.set("j", invite("v"));
    await setup.save();

    // One device marks an invite as being revoked while another records its
    // acceptance: both survive, whichever saves first.
    const accepted = { userId: "friend", ...someKeys() };
    for (const [id, marksFirst] of [
      ["i", true],
      ["j", false],
    ] as const) {
      const first = await Keyring.load(a.api, a);
      const second = await Keyring.load(b.api, b);
      const mark = () => first.invites.set(id, { ...first.invites.get(id)!, revoking: true });
      const record = () => second.invites.set(id, { ...second.invites.get(id)!, accepted });
      if (marksFirst) {
        mark();
        await first.save();
        record();
        await second.save();
        expect(second.invites.get(id)).toMatchObject({ revoking: true, accepted });
      } else {
        record();
        await second.save();
        mark();
        await first.save();
        expect(first.invites.get(id)).toMatchObject({ revoking: true, accepted });
      }
      expect((await Keyring.load(a.api, a)).invites.get(id)).toMatchObject({ revoking: true, accepted });
    }
  });

  it("keeps an invite removed after it was saved by this instance", async () => {
    const [a, b] = await twoDevices();
    const ring = await Keyring.load(a.api, a);
    ring.invites.set("i", invite("v"));
    await ring.save();
    const other = await Keyring.load(b.api, b);
    other.pin("friend", someKeys(), "invite");
    await other.save();
    ring.invites.delete("i");
    await ring.save();
    expect((await Keyring.load(a.api, a)).invites.size).toBe(0);
  });

  it("gives up after 5 stale writes", async () => {
    const [a] = await twoDevices();
    let puts = 0;
    const f: typeof fetch = async (input, init) => {
      if (init?.method !== "PUT") return fetch(input, init);
      puts++;
      return new Response(JSON.stringify({ error: "stale" }), { status: 409 });
    };
    const b = await session(a, f);
    const ring = await Keyring.load(b.api, b);
    const error = await ring.save().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncApiError);
    expect((error as SyncApiError).code).toBe("stale");
    expect(puts).toBe(5);
  });

  it("a changed key is reported", async () => {
    const [a] = await twoDevices();
    const ring = await Keyring.load(a.api, a);
    const keys = someKeys();
    const next = someKeys();
    ring.pin("friend", keys, "invite");
    expect(ring.pin("friend", { ...keys, boxPublic: next.boxPublic }, "chain")).toBe("changed");
    expect(ring.pin("friend", { ...keys, signPublic: next.signPublic }, "chain")).toBe("changed");
    expect(ring.pins.get("friend")).toMatchObject({ ...keys, via: "invite" });

    ring.replacePin("friend", next, "safety-code");
    expect(ring.pins.get("friend")).toMatchObject({ ...next, via: "safety-code" });
    expect(ring.pin("friend", next, "chain")).toBe("same");

    const error = new KeyChangedError("friend");
    expect(error.name).toBe("KeyChangedError");
    expect(error.userId).toBe("friend");
  });

  it("keys confirmed away by safety code stay in the pin's history, so no confirmation undoes another", async () => {
    const [a, b] = await twoDevices();
    const ring = await Keyring.load(a.api, a);
    const first = someKeys();
    const second = someKeys();
    ring.pin("friend", first, "invite");
    ring.replacePin("friend", second, "safety-code");
    expect(ring.pins.get("friend")).toMatchObject({ ...second, previous: [first] });
    // A vault still naming the confirmed-away keys is waiting, and one naming
    // the confirmed keys passes: neither asks for a confirmation again.
    const naming = (keys: { boxPublic: Uint8Array; signPublic: Uint8Array }) =>
      ({ members: new Map([["friend", { role: "editor", ...keys }]]) }) as unknown as VaultKeys;
    await expect(checkPins(a, ring, naming(first), [])).resolves.toBeUndefined();
    await expect(checkPins(a, ring, naming(second), [])).resolves.toBeUndefined();
    // Confirming the earlier keys again keeps the others in the history too.
    ring.replacePin("friend", first, "safety-code");
    expect(ring.pins.get("friend")).toMatchObject({ ...first, previous: [second] });
    await expect(checkPins(a, ring, naming(second), [])).resolves.toBeUndefined();
    // The same keys again change nothing in the history.
    ring.replacePin("friend", first, "safety-code");
    expect(ring.pins.get("friend")!.previous).toEqual([second]);
    expect(await ring.save()).toEqual(clean);

    // A device that still pins the replaced keys agrees with the stored pin.
    const stale = await Keyring.load(b.api, b);
    expect(stale.pins.get("friend")).toMatchObject(first);
    const other = await Keyring.load(a.api, a);
    other.replacePin("friend", second, "safety-code");
    expect(await other.save()).toEqual(clean);
    stale.pin("unrelated", someKeys(), "invite");
    expect(await stale.save()).toEqual(clean);
    expect(stale.pins.get("friend")).toMatchObject({ ...second, previous: [first] });
  });

  it("server cannot read or alter the keyring", async () => {
    const [a] = await twoDevices();
    const ring = await Keyring.load(a.api, a);
    const friend = someKeys();
    ring.pin("friend-user-id", friend, "invite");
    await ring.save();

    const stored = Buffer.from(fromB64u((await a.api.getKeyring()).data!)).toString("latin1");
    expect(stored).not.toContain("friend-user-id");
    expect(stored).not.toContain(b64u(friend.boxPublic));

    const flipped = hostile(a, (k) => {
      const bytes = fromB64u(k.data!);
      bytes[bytes.length - 1]! ^= 1;
      k.data = b64u(bytes);
    });
    await expect(Keyring.load(flipped.api, flipped)).rejects.toThrow(DecryptError);
    const garbled = hostile(a, (k) => (k.data = "not base64 !"));
    await expect(Keyring.load(garbled.api, garbled)).rejects.toThrow(DecryptError);
    const missing = hostile(a, (k) => (k.data = null));
    await expect(Keyring.load(missing.api, missing)).rejects.toThrow(DecryptError);
    const relabelled = hostile(a, (k) => (k.version += 1));
    await expect(Keyring.load(relabelled.api, relabelled)).rejects.toThrow(DecryptError);

    // Data made with another key.
    await a.api.putKeyring(1, b64u(encrypt(randomBytes(32), te.encode("{}"), `keyring|${a.userId}|2`)));
    await expect(Keyring.load(a.api, a)).rejects.toThrow(DecryptError);
  });

  it("advancePin keeps history and returns a notice once", async () => {
    const [a, b] = await twoDevices();
    const ring = await Keyring.load(a.api, a);
    const first = someKeys();
    const second = someKeys();
    const third = someKeys();
    ring.pin("friend", first, "invite");

    const before = Date.now();
    const notice = ring.advancePin("friend", second);
    expect(notice).toEqual({ userId: "friend", old: first, new: second, at: expect.any(Number) });
    expect(notice!.at).toBeGreaterThanOrEqual(before);
    expect(ring.pins.get("friend")).toEqual({ ...second, via: "chain", at: notice!.at, previous: [first], movedFrom: first });
    // Once: the keys are current now.
    expect(ring.advancePin("friend", second)).toBeNull();
    expect(ring.pin("friend", second, "chain")).toBe("same");

    expect(ring.advancePin("friend", third)).toMatchObject({ old: second, new: third });
    expect(ring.pins.get("friend")).toMatchObject({ ...third, previous: [first, second] });
    // An old key never comes back as current.
    for (const old of [first, second]) {
      expect(() => ring.advancePin("friend", old)).toThrow(KeyChangedError);
      expect(ring.pin("friend", old, "chain")).toBe("changed");
    }
    expect(ring.pins.get("friend")).toMatchObject({ ...third, previous: [first, second] });
    // A user with no pin yet is pinned, with no notice: nothing changed.
    expect(ring.advancePin("stranger", first)).toBeNull();
    expect(ring.pins.get("stranger")).toMatchObject({ ...first, via: "chain" });
    expect(ring.pins.get("stranger")!.previous).toBeUndefined();

    await ring.save();
    const other = await Keyring.load(b.api, b);
    expect(other.pins.get("friend")).toEqual(ring.pins.get("friend"));
    expect(other.advancePin("friend", third)).toBeNull();

    // Stored as b64u pairs, oldest first.
    const key = (await import("libsodium-wrappers-sumo")).default.crypto_generichash(32, te.encode("tessera-keyring-v1"), a.keys.boxPrivate);
    const blob = await a.api.getKeyring();
    const plain = JSON.parse(td.decode(decrypt(key, fromB64u(blob.data!), `keyring|${a.userId}|${blob.version}`)));
    expect(plain.pins.friend.previous).toEqual([first, second].map((k) => ({ boxPublic: b64u(k.boxPublic), signPublic: b64u(k.signPublic) })));
    expect(plain.pins.stranger).not.toHaveProperty("previous");
  });

  it("a multi-step advance names the keys pinned before it, on every device", async () => {
    const [a, b] = await twoDevices();
    const ring = await Keyring.load(a.api, a);
    const [k0, k1, k2] = [someKeys(), someKeys(), someKeys()];
    ring.pin("friend", k0, "invite", "h0");
    // The chain went k0, k1, k2 while this device looked away.
    const notice = ring.advancePin("friend", k2, [k1], "h2");
    expect(notice).toEqual({ userId: "friend", old: k0, new: k2, at: expect.any(Number) });
    expect(ring.pins.get("friend")).toMatchObject({ ...k2, previous: [k0, k1], nextSignHash: "h2", movedFrom: k0 });
    expect(pinNotice("friend", ring.pins.get("friend")!)).toEqual(notice);
    await ring.save();
    // Another device finds the same change in the keyring.
    const other = await Keyring.load(b.api, b);
    expect(pinNotice("friend", other.pins.get("friend")!)).toEqual(notice);
  });

  it("a pin keeps the commitment seen with it, and differing ones are a reported conflict", async () => {
    const [a, b] = await twoDevices();
    const k = someKeys();
    const setup = await Keyring.load(a.api, a);
    setup.pin("friend", k, "invite");
    setup.pin("other", k, "invite");
    await setup.save();
    // One device records a commitment, another records nothing: kept.
    const recording = await Keyring.load(a.api, a);
    const quiet = await Keyring.load(b.api, b);
    expect(recording.noteCommitment("friend", someKeys(), "h1")).toBe(false);
    expect(recording.noteCommitment("friend", k, "h1")).toBe(true);
    expect(recording.noteCommitment("friend", k, "h2")).toBe(false);
    await recording.save();
    quiet.pin("unrelated", someKeys(), "invite");
    expect(await quiet.save()).toEqual(clean);
    expect(quiet.pins.get("friend")).toMatchObject({ ...k, nextSignHash: "h1" });

    // Two devices record different commitments for the same keys.
    const first = await Keyring.load(a.api, a);
    const second = await Keyring.load(b.api, b);
    first.noteCommitment("other", k, "h1");
    second.noteCommitment("other", k, "h2");
    await first.save();
    expect(await second.save()).toEqual({ conflicts: ["other"], vaultConflicts: [] });
    expect(second.pins.get("other")).toMatchObject({ nextSignHash: "h1" });
    expect((await Keyring.load(a.api, a)).pins.get("other")).toMatchObject({ ...k, nextSignHash: "h1" });
  });

  it("previous pins survive a merge", async () => {
    const [a, b] = await twoDevices();
    const k0 = someKeys();
    const k1 = someKeys();
    const k2 = someKeys();
    const k3 = someKeys();
    const setup = await Keyring.load(a.api, a);
    setup.pin("friend", k0, "invite");
    setup.advancePin("friend", k1);
    await setup.save();

    // A stale device takes the newer pin with its history.
    const advancing = await Keyring.load(a.api, a);
    const stale = await Keyring.load(b.api, b);
    advancing.advancePin("friend", k2);
    await advancing.save();
    stale.pin("unrelated", someKeys(), "invite");
    expect(await stale.save()).toEqual(clean);
    expect(stale.pins.get("friend")).toMatchObject({ ...k2, previous: [k0, k1] });

    // Two devices reach the same keys by different histories: the union,
    // without duplicates.
    const direct = await Keyring.load(a.api, a);
    const stepwise = await Keyring.load(b.api, b);
    direct.advancePin("friend", k3);
    stepwise.advancePin("friend", someKeys());
    stepwise.advancePin("friend", k3);
    await direct.save();
    expect(await stepwise.save()).toEqual(clean);
    const union = stepwise.pins.get("friend")!;
    expect(union).toMatchObject(k3);
    expect(union.previous).toHaveLength(4);
    expect(union.previous!.slice(0, 3)).toEqual([k0, k1, k2]);
    expect((await Keyring.load(a.api, a)).pins.get("friend")!.previous).toEqual(union.previous);

    // A device that pinned an older key meanwhile neither pulls the pin back
    // nor reports a conflict, whichever device saves first.
    for (const oldFirst of [true, false]) {
      const id = `late-${oldFirst}`;
      const newer = await Keyring.load(a.api, a);
      const older = await Keyring.load(b.api, b);
      newer.pin(id, k0, "chain");
      newer.advancePin(id, k1);
      older.pin(id, k0, "chain");
      const [first, second] = oldFirst ? [older, newer] : [newer, older];
      await first.save();
      expect(await second.save()).toEqual(clean);
      for (const ring of [second, await Keyring.load(a.api, a)]) {
        expect(ring.pins.get(id)).toMatchObject({ ...k1, previous: [k0] });
      }
    }
  });

  it("a keyring blob under a previous key is refused", async () => {
    const [a] = await twoDevices();
    const ring = await Keyring.load(a.api, a);
    ring.pin("friend", someKeys(), "invite");
    await ring.save();
    const keyOf = async (boxPrivate: Uint8Array) =>
      (await import("libsodium-wrappers-sumo")).default.crypto_generichash(32, te.encode("tessera-keyring-v1"), boxPrivate);
    const oldKey = await keyOf(a.keys.boxPrivate);
    await a.replaceKeys("sharing test password", "a new keyring password");
    expect(a.previousKeys).toHaveLength(1);
    const version = (await a.api.getKeyring()).version;

    // The lost device's box key, with the server, makes a newer keyring:
    // only the current keys open one.
    const forged = { invites: {}, pins: {}, vaults: { planted: { ownerId: "thief", ownerSignPublic: b64u(randomBytes(32)) } } };
    await a.api.putKeyring(version, b64u(encrypt(oldKey, te.encode(canonicalJson(forged)), `keyring|${a.userId}|${version + 1}`)));
    await expect(Keyring.load(a.api, a)).rejects.toThrow(DecryptError);
    // Nor does a save merge it in.
    const current = await keyOf(a.keys.boxPrivate);
    await a.api.putKeyring(version + 1, b64u(encrypt(current, te.encode(canonicalJson({ invites: {}, pins: {}, vaults: {} })), `keyring|${a.userId}|${version + 2}`)));
    const loaded = await Keyring.load(a.api, a);
    await a.api.putKeyring(version + 2, b64u(encrypt(oldKey, te.encode(canonicalJson(forged)), `keyring|${a.userId}|${version + 3}`)));
    loaded.pin("other", someKeys(), "invite");
    await expect(loaded.save()).rejects.toThrow(DecryptError);
    expect(loaded.pinFor("planted")).toBeUndefined();
  });

  it("replaceKeys re-encrypts the keyring atomically", async () => {
    const a = await newUser(server, "keyring");
    let writeMeanwhile = 0;
    let keyPosts = 0;
    const f: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/auth/keys")) {
        keyPosts++;
        // Another device writes the keyring after it was read for the
        // replacement, before the replacement reaches the server.
        if (writeMeanwhile > 0) {
          writeMeanwhile--;
          const other = await Keyring.load(b.api, b);
          other.pin(`late-${keyPosts}`, someKeys(), "chain");
          await other.save();
        }
      }
      return fetch(input, init);
    };
    const replacing = await session(a, f);
    const b = await session(a);

    const ring = await Keyring.load(a.api, a);
    const friend = someKeys();
    ring.pin("friend", friend, "invite");
    ring.advancePin("friend", someKeys());
    ring.vaults.set("v1", owner("friend"));
    ring.invites.set("i1", invite("v1"));
    await ring.save();
    const sodium = (await import("libsodium-wrappers-sumo")).default;
    const raw = async (account: SyncAccount) => {
      const key = sodium.crypto_generichash(32, te.encode("tessera-keyring-v1"), account.keys.boxPrivate);
      const blob = await account.api.getKeyring();
      return { version: blob.version, plain: JSON.parse(td.decode(decrypt(key, fromB64u(blob.data!), `keyring|${account.userId}|${blob.version}`))) };
    };
    // A field this client does not know survives too.
    const before = await raw(a);
    before.plain.future = { kept: true };
    const key = sodium.crypto_generichash(32, te.encode("tessera-keyring-v1"), a.keys.boxPrivate);
    await a.api.putKeyring(before.version, b64u(encrypt(key, te.encode(canonicalJson(before.plain)), `keyring|${a.userId}|${before.version + 1}`)));
    const seen = new MemoryKeyringVersionStore();

    // Twice the keyring moves on between read and replace: the replacement
    // reads it again each time and carries the newest.
    writeMeanwhile = 2;
    await replacing.replaceKeys("sharing test password", "a new keyring password", seen);
    expect(keyPosts).toBe(3);
    const after = await raw(replacing);
    expect(after.version).toBe(before.version + 4);
    expect(await seen.get()).toBe(after.version);
    expect(after.plain).toEqual({ ...before.plain, pins: { ...before.plain.pins, ...after.plain.pins } });
    expect(Object.keys(after.plain.pins).sort()).toEqual(["friend", "late-1", "late-2"]);
    expect(after.plain.future).toEqual({ kept: true });

    // The new keys open it at once, here and on a device logging in again.
    for (const account of [
      replacing,
      await SyncAccount.logIn(new SyncApi(server.url), a.email, "a new keyring password", { name: "again", platform: "test" }),
    ]) {
      const loaded = await Keyring.load(account.api, account);
      expect(loaded.pins.get("friend")).toEqual(ring.pins.get("friend"));
      expect(loaded.pinFor("v1")).toEqual(ring.pinFor("v1"));
      expect(loaded.invites.get("i1")).toEqual(ring.invites.get("i1"));
    }
    // The old keys no longer do.
    const withOldKeys = { userId: replacing.userId, api: replacing.api, keys: replacing.previousKeys[0]! } as SyncAccount;
    await expect(Keyring.load(replacing.api, withOldKeys)).rejects.toThrow(DecryptError);
  });

  it("replaceKeys gives up when the keyring keeps moving, and changes nothing", async () => {
    const a = await newUser(server, "keyring");
    const b = await session(a);
    const f: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/auth/keys")) {
        const other = await Keyring.load(b.api, b);
        other.pin(`late-${randomBytes(4).join("")}`, someKeys(), "chain");
        await other.save();
      }
      return fetch(input, init);
    };
    const replacing = await session(a, f);
    await (await Keyring.load(a.api, a)).save();
    const keys = replacing.keys;
    const error = await replacing.replaceKeys("sharing test password", "a new keyring password").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncApiError);
    expect((error as SyncApiError).code).toBe("stale");
    expect(replacing.keys).toBe(keys);
    expect(replacing.previousKeys).toEqual([]);
    expect((await a.api.me()).signPublic).toBe(b64u(keys.signPublic));
    // With no keyring stored, none is sent.
    const fresh = await newUser(server, "keyring");
    await fresh.replaceKeys("sharing test password", "a new keyring password");
    expect((await fresh.api.getKeyring()).version).toBe(0);
  });

  it("safety code is stable and short", () => {
    const box = new Uint8Array(32).fill(1);
    const sign = new Uint8Array(32).fill(2);
    const code = safetyCode(box, sign);
    expect(code).toMatch(/^\d{4} \d{4} \d{4}$/);
    expect(safetyCode(box, sign)).toBe(code);
    expect(safetyCode(sign, box)).not.toBe(code);

    const digest = sha256(new Uint8Array([...box, ...sign]));
    const first40 = BigInt(`0x${Buffer.from(digest.slice(0, 5)).toString("hex")}`);
    expect(code.replaceAll(" ", "")).toBe((first40 % 10n ** 12n).toString().padStart(12, "0"));
  });
});
