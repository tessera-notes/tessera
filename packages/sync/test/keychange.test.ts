import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join as joinPath } from "node:path";
import { SyncAccount } from "../src/account";
import { SyncApi } from "../src/api";
import { b64u, fromB64u, newAccount, newNextKey, openSealed, sign, verify, type UserKeys } from "../src/crypto";
import { acceptKeyChanges, requestKeyChange, selfRekey, signedKeyChange } from "../src/keychange";
import { Keyring, type KeyNotice } from "../src/keyring";
import { EPOCH_DOMAIN, KEYCHANGE_DOMAIN, MEMBERSHIP_DOMAIN, type KeyChangeRecord } from "../src/records";
import { acceptInvite, activatePending, createInvite } from "../src/sharing";
import { canWrite, createRemoteVault, loadVaultKeys, TrustError, type VaultKeys } from "../src/vault-keys";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
const PW = "key change test password";

beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin pw", server.setupCode, {
    name: "setup",
    platform: "test",
  });
});
afterAll(() => server.stop());

let users = 0;
const email = (name: string) => `${name}${++users}-${Date.now()}@example.com`;

async function signUp(name: string): Promise<SyncAccount> {
  const { account } = await SyncAccount.signUp(new SyncApi(server.url), email(name), PW, undefined, { name, platform: "test" });
  return account;
}

/** An account signed up and logged in the way clients before next keys
 * did: no next key until `allowNextKey()` and `commitNextKey`. */
async function preMilestoneUser(name: string): Promise<{ account: SyncAccount; allowNextKey: () => void }> {
  const e = email(name);
  const { signup } = await newAccount(PW);
  const device = { name, platform: "test" };
  await new SyncApi(server.url).signup({
    ...signup,
    nextSignHash: undefined,
    encNextKey: undefined,
    encNextKeyRecovery: undefined,
    email: e,
    device,
  });
  let allowed = false;
  const f: typeof fetch = async (input, init) =>
    !allowed && String(input).endsWith("/auth/next-key")
      ? new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Content-Type": "application/json" } })
      : fetch(input, init);
  const account = await SyncAccount.logIn(new SyncApi(server.url, f), e, PW, device);
  expect(account.nextSignHash).toBeNull();
  return { account, allowNextKey: () => (allowed = true) };
}

interface Member {
  account: SyncAccount;
  ring: Keyring;
}

/** A vault owned by `owner` (a new user without one), pinned as its own. */
async function ownerVault(owner?: SyncAccount) {
  const account = owner ?? (await signUp("owner"));
  const { vaultId } = await createRemoteVault(account.api, account, "Team notes");
  const ring = await Keyring.load(account.api, account);
  ring.pinOwnVault(vaultId, account);
  await ring.save();
  const o: Member = { account, ring };
  return { owner: o, vaultId, ownerKeys: () => keysOf(o, vaultId) };
}

const keysOf = (m: Member, vaultId: string): Promise<VaultKeys> => loadVaultKeys(m.account.api, m.account, vaultId, m.ring.pinFor(vaultId));

/** Add `account` through the real flows: invite, accept, activate. */
async function join(owner: Member, vaultId: string, account: SyncAccount, role: "editor" | "reader"): Promise<Member> {
  const link = await createInvite(owner.account.api, owner.account, owner.ring, await keysOf(owner, vaultId), "Team notes", role);
  const ring = await Keyring.load(account.api, account);
  await acceptInvite(account.api, account, ring, link);
  const activated = await activatePending(owner.account.api, owner.account, owner.ring, await keysOf(owner, vaultId));
  expect(activated).toEqual({ activated: 1, warnings: [], keyChanges: [] });
  return { account, ring };
}

/** An owner with an editor (Alice) and a reader (Bob). */
async function team() {
  const o = await ownerVault();
  const alice = await join(o.owner, o.vaultId, await signUp("alice"), "editor");
  const bob = await join(o.owner, o.vaultId, await signUp("bob"), "reader");
  return { ...o, alice, bob };
}

/** The same session, with requests logged as "METHOD /path" and optionally
 * answered by `intercept` instead of the server. */
function watched(api: SyncApi, log: string[], intercept?: (method: string, path: string) => Promise<Response | undefined>): SyncApi {
  const f: typeof fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
    log.push(`${method} ${path}`);
    return (await intercept?.(method, path)) ?? fetch(input, init);
  };
  const out = new SyncApi(api.baseUrl, f);
  out.token = api.token;
  return out;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const notGets = (log: string[]) => log.filter((l) => !l.startsWith("GET"));
const pub = (k: { boxPublic: Uint8Array; signPublic: Uint8Array }) => ({ boxPublic: k.boxPublic, signPublic: k.signPublic });
const chainOf = async (api: SyncApi, vaultId: string) => [...(await api.keys(vaultId)).membership].sort((a, b) => a.version - b.version);
const epochsOf = async (api: SyncApi, vaultId: string) => [...(await api.keys(vaultId)).epochs].sort((a, b) => a.epoch - b.epoch);

/** Every envelope the server stores for an epoch, read from its database. */
function storedEnvelopes(vaultId: string, epoch: number): string[] {
  const db = new DatabaseSync(joinPath(server.dataDir, "tessera.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT sealed FROM envelopes WHERE vault_id = ? AND epoch = ?").all(vaultId, epoch) as { sealed: string }[];
    return rows.map((r) => r.sealed);
  } finally {
    db.close();
  }
}

const opens = (sealed: string, keys: UserKeys) => {
  try {
    openSealed(fromB64u(sealed), keys);
    return true;
  } catch {
    return false;
  }
};

describe("key changes in shared vaults", () => {
  it("owner device accepts a member's key change", async () => {
    const t = await team();
    const owner = t.owner.account;
    const alice = t.alice.account;
    const old = alice.keys;
    await alice.replaceKeys(PW, "alice's new password");
    const waiting = await keysOf(t.alice, t.vaultId);
    expect(waiting.awaitingRekey).toBe(true);
    expect(canWrite(waiting)).toBe(false);

    expect(await requestKeyChange(alice.api, alice, waiting)).toBe("requested");
    const [request] = await owner.api.keyChanges(t.vaultId);
    expect(request).toMatchObject({ userId: alice.userId, kind: "rekey" });
    expect(request!.record).toMatchObject({
      oldSignPublic: b64u(old.signPublic),
      nextSignPublic: b64u(alice.keys.signPublic),
      newBoxPublic: b64u(alice.keys.boxPublic),
      newSignPublic: b64u(alice.keys.signPublic),
      newNextSignHash: alice.nextSignHash,
    });

    const before = await t.ownerKeys();
    const notices: KeyNotice[] = [];
    const result = await acceptKeyChanges(owner.api, owner, t.owner.ring, before, notices);
    const expected = [{ userId: alice.userId, old: pub(old), new: pub(alice.keys), at: expect.any(Number) }];
    expect(result).toEqual({ changed: true, notices: expected, warnings: [] });
    expect(notices).toEqual(expected);
    expect(await owner.api.keyChanges(t.vaultId)).toEqual([]);

    const rekey = (await chainOf(owner.api, t.vaultId)).at(-1)!;
    expect(rekey.version).toBe(before.membershipVersion + 1);
    expect(rekey.record).toMatchObject({ op: "rekey", userId: alice.userId, role: "editor", request: { record: request!.record } });

    // The member's next load names the new keys, with every epoch, and writes.
    const after = await keysOf(t.alice, t.vaultId);
    expect(after.awaitingRekey).toBe(false);
    expect(canWrite(after)).toBe(true);
    const ownerAfter = await t.ownerKeys();
    expect(after.currentEpoch).toBe(2);
    expect(ownerAfter.currentEpoch).toBe(2);
    expect(after.epochs).toEqual(ownerAfter.epochs);
    // The new epoch is sealed to everyone's current keys, never to the old box key.
    const sealed = storedEnvelopes(t.vaultId, 2);
    expect(sealed).toHaveLength(3);
    expect(sealed.filter((s) => opens(s, old))).toEqual([]);
    expect(sealed.filter((s) => opens(s, alice.keys))).toHaveLength(1);
    expect((await keysOf(t.bob, t.vaultId)).currentEpoch).toBe(2);

    // Nothing left to ask for.
    expect(await requestKeyChange(alice.api, alice, after)).toBe("none");
    expect(await acceptKeyChanges(owner.api, owner, t.owner.ring, ownerAfter, [])).toEqual({ changed: false, notices: [], warnings: [] });
  });

  it("a forged request is deleted with a warning", async () => {
    const t = await team();
    const owner = t.owner.account;
    const bob = t.bob.account;
    const old = bob.keys;
    await bob.replaceKeys(PW, "bob's new password");
    // The lost device's key signs a request naming the registered keys: the
    // server stores it, since it verifies no signature.
    const record: KeyChangeRecord = {
      vaultId: t.vaultId,
      userId: bob.userId,
      kind: "rekey",
      oldSignPublic: b64u(old.signPublic),
      nextSignPublic: b64u(old.signPublic),
      newBoxPublic: b64u(bob.keys.boxPublic),
      newSignPublic: b64u(bob.keys.signPublic),
      newNextSignHash: bob.nextSignHash!,
      reason: "lost-device",
      at: Date.now(),
    };
    await bob.api.postKeyChange(t.vaultId, { kind: "rekey", record, signature: b64u(sign(KEYCHANGE_DOMAIN, record, old.signPrivate)) });

    const before = await t.ownerKeys();
    const epochs = (await epochsOf(owner.api, t.vaultId)).length;
    const log: string[] = [];
    const result = await acceptKeyChanges(watched(owner.api, log), owner, t.owner.ring, before, []);
    expect(result.changed).toBe(false);
    expect(result.notices).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(bob.email);
    expect(notGets(log)).toEqual([`DELETE /vaults/${t.vaultId}/key-changes/${bob.userId}`]);
    expect(await owner.api.keyChanges(t.vaultId)).toEqual([]);
    expect((await chainOf(owner.api, t.vaultId)).length).toBe(before.membershipVersion);
    expect((await epochsOf(owner.api, t.vaultId)).length).toBe(epochs);

    // A server's own forgery naming a thief's keys is deleted too (its 404
    // counts as deleted), and so is one for the owner or for another vault.
    const thief = await newNextKey();
    const forgeries: KeyChangeRecord[] = [
      { ...record, nextSignPublic: b64u(thief.signPublic), newSignPublic: b64u(thief.signPublic) },
      { ...record, userId: owner.userId, oldSignPublic: b64u(owner.keys.signPublic), nextSignPublic: b64u(thief.signPublic) },
      { ...record, vaultId: "another-vault" },
    ];
    for (const forged of forgeries) {
      const served = [{ userId: forged.userId, kind: "rekey", record: forged, signature: b64u(sign(KEYCHANGE_DOMAIN, forged, thief.signPrivate)), created: 1 }];
      const forgedLog: string[] = [];
      const hostile = watched(owner.api, forgedLog, async (method, path) =>
        method === "GET" && path.endsWith("/key-changes") ? json(served) : undefined,
      );
      const r = await acceptKeyChanges(hostile, owner, t.owner.ring, before, []);
      expect(r.changed).toBe(false);
      expect(r.warnings).toHaveLength(1);
      expect(notGets(forgedLog)).toEqual([`DELETE /vaults/${t.vaultId}/key-changes/${forged.userId}`]);
    }
    expect((await chainOf(owner.api, t.vaultId)).length).toBe(before.membershipVersion);

    // The real request is then accepted.
    expect(await requestKeyChange(bob.api, bob, await keysOf(t.bob, t.vaultId))).toBe("requested");
    expect(await acceptKeyChanges(owner.api, owner, t.owner.ring, before, [])).toMatchObject({ changed: true, warnings: [] });
    expect((await keysOf(t.bob, t.vaultId)).awaitingRekey).toBe(false);
  });

  it("self-rekey revokes open invites and rotates", async () => {
    const t = await team();
    const owner = t.owner.account;
    // An open invite, and one accepted but not activated yet.
    await createInvite(owner.api, owner, t.owner.ring, await t.ownerKeys(), "Team notes", "reader");
    const acceptedLink = await createInvite(owner.api, owner, t.owner.ring, await t.ownerKeys(), "Team notes", "editor");
    const carol = await signUp("carol");
    await acceptInvite(carol.api, carol, await Keyring.load(carol.api, carol), acceptedLink);
    expect((await owner.api.listInvites(t.vaultId)).map((i) => i.status).sort()).toEqual(["accepted", "open"]);

    const old = owner.keys;
    const oldPin = t.owner.ring.pinFor(t.vaultId);
    await owner.replaceKeys(PW, "the owner's new password");
    const ring = await Keyring.load(owner.api, owner);
    expect(ring.pinFor(t.vaultId)).toEqual(oldPin);
    const keys = await loadVaultKeys(owner.api, owner, t.vaultId, oldPin);
    expect(keys).toMatchObject({ role: "owner", awaitingRekey: true });
    const head = keys.membershipVersion;

    // Every invite is marked as being revoked before the rekey is appended,
    // and the pin moves only once the new key's epoch anchors the chain.
    let marks: boolean[] | null = null;
    const log: string[] = [];
    const api = watched(owner.api, log, async (method, path) => {
      if (method === "POST" && path.endsWith("/membership") && marks === null) {
        const stored = await Keyring.load(owner.api, owner);
        marks = [...stored.invites.values()].filter((i) => i.vaultId === t.vaultId).map((i) => !!i.revoking);
        expect(stored.pinFor(t.vaultId)).toEqual(oldPin);
      }
      if (method === "POST" && path.endsWith("/epochs")) {
        expect((await Keyring.load(owner.api, owner)).pinFor(t.vaultId)).toEqual(oldPin);
      }
      return undefined;
    });
    const notices: KeyNotice[] = [];
    const after = await selfRekey(api, owner, ring, keys, notices);
    expect(marks).toEqual([true, true]);
    expect(notices).toEqual([]);
    expect(after).toMatchObject({ role: "owner", awaitingRekey: false, needsRotation: false, membershipVersion: head + 1 });
    expect(canWrite(after)).toBe(true);
    expect(after.ownerSignPublic).toEqual(owner.keys.signPublic);
    expect(notGets(log).filter((l) => !l.startsWith("PUT /me/keyring"))).toEqual([
      `POST /vaults/${t.vaultId}/membership`,
      ...[0, 1].map(() => expect.stringMatching(new RegExp(`^DELETE /vaults/${t.vaultId}/invites/`))),
      `POST /vaults/${t.vaultId}/epochs`,
    ]);

    // The invites are gone, on the server and in the keyring, and the pin follows.
    expect(await owner.api.listInvites(t.vaultId)).toEqual([]);
    const stored = await Keyring.load(owner.api, owner);
    for (const r of [ring, stored]) {
      expect([...r.invites.values()].filter((i) => i.vaultId === t.vaultId)).toEqual([]);
      expect(r.pinFor(t.vaultId)).toEqual({ ownerId: owner.userId, ownerSignPublic: owner.keys.signPublic });
    }
    expect(await activatePending(owner.api, owner, stored, after)).toEqual({ activated: 0, warnings: [], keyChanges: [] });

    // The old key signs only the rekey's outer signature; its request is the
    // committed key's, now the owner's sign key, which signs the new epoch.
    const rekey = (await chainOf(owner.api, t.vaultId)).at(-1)!;
    expect(rekey.record).toMatchObject({
      op: "rekey",
      userId: owner.userId,
      role: "owner",
      boxPublic: b64u(owner.keys.boxPublic),
      signPublic: b64u(owner.keys.signPublic),
      nextSignHash: owner.nextSignHash,
      request: { record: { kind: "rekey", nextSignPublic: b64u(owner.keys.signPublic), oldSignPublic: b64u(old.signPublic) } },
    });
    expect(verify(MEMBERSHIP_DOMAIN, rekey.record, fromB64u(rekey.signature), old.signPublic)).toBe(true);
    const epoch = (await epochsOf(owner.api, t.vaultId)).at(-1)!;
    expect(epoch.record).toMatchObject({ epoch: 2, membershipVersion: head + 1 });
    expect(verify(EPOCH_DOMAIN, epoch.record, fromB64u(epoch.signature), owner.keys.signPublic)).toBe(true);
    const sealed = storedEnvelopes(t.vaultId, 2);
    expect(sealed).toHaveLength(3);
    expect(sealed.filter((s) => opens(s, old))).toEqual([]);

    // Members pinned to the old owner key follow, and write.
    const asAlice = await keysOf(t.alice, t.vaultId);
    expect(asAlice.ownerSignPublic).toEqual(owner.keys.signPublic);
    expect(canWrite(asAlice)).toBe(true);

    // Done: a second call changes nothing.
    log.length = 0;
    expect((await selfRekey(api, owner, ring, after, [])).membershipVersion).toBe(head + 1);
    expect(notGets(log)).toEqual([]);
  });

  it("self-rekey finishes a rekey whose rotation did not happen", async () => {
    const t = await team();
    const owner = t.owner.account;
    await createInvite(owner.api, owner, t.owner.ring, await t.ownerKeys(), "Team notes", "reader");
    const oldPin = t.owner.ring.pinFor(t.vaultId);
    await owner.replaceKeys(PW, "the owner's new password");
    const ring = await Keyring.load(owner.api, owner);
    const keys = await loadVaultKeys(owner.api, owner, t.vaultId, oldPin);
    const failing = watched(owner.api, [], async (method, path) =>
      method === "POST" && path.endsWith("/epochs") ? json({ error: "internal" }, 500) : undefined,
    );
    await expect(selfRekey(failing, owner, ring, keys, [])).rejects.toThrow();
    const stopped = await loadVaultKeys(owner.api, owner, t.vaultId, oldPin);
    expect(stopped).toMatchObject({ awaitingRekey: false, needsRotation: true });
    expect(await owner.api.listInvites(t.vaultId)).toEqual([]);
    const marked = await Keyring.load(owner.api, owner);
    expect([...marked.invites.values()].map((i) => i.revoking)).toEqual([true]);
    expect(marked.pinFor(t.vaultId)).toEqual(oldPin);

    const after = await selfRekey(owner.api, owner, marked, stopped, []);
    expect(canWrite(after)).toBe(true);
    const stored = await Keyring.load(owner.api, owner);
    expect([...stored.invites.values()]).toEqual([]);
    expect(stored.pinFor(t.vaultId)).toEqual({ ownerId: owner.userId, ownerSignPublic: owner.keys.signPublic });
  });

  it("accepts a request after two replacements in a row", async () => {
    const t = await team();
    const owner = t.owner.account;
    const alice = t.alice.account;
    const first = alice.keys;
    await alice.replaceKeys(PW, "alice's second password");
    await alice.replaceKeys("alice's second password", "alice's third password");
    expect(alice.previousKeys).toHaveLength(2);
    const waiting = await keysOf(t.alice, t.vaultId);
    expect(waiting.awaitingRekey).toBe(true);

    expect(await requestKeyChange(alice.api, alice, waiting)).toBe("requested");
    const [request] = await owner.api.keyChanges(t.vaultId);
    // Signed with the committed key, now among the previous keys; the new
    // sign key is the one committed since.
    const committed = alice.previousKeys[1]!;
    expect(request!.record).toMatchObject({
      oldSignPublic: b64u(first.signPublic),
      nextSignPublic: b64u(committed.signPublic),
      newSignPublic: b64u(alice.keys.signPublic),
    });
    expect(verify(KEYCHANGE_DOMAIN, request!.record, fromB64u(request!.signature), committed.signPublic)).toBe(true);

    const notices: KeyNotice[] = [];
    expect(await acceptKeyChanges(owner.api, owner, t.owner.ring, await t.ownerKeys(), notices)).toMatchObject({
      changed: true,
      warnings: [],
    });
    expect(notices).toEqual([{ userId: alice.userId, old: pub(first), new: pub(alice.keys), at: expect.any(Number) }]);
    const after = await keysOf(t.alice, t.vaultId);
    expect(after.awaitingRekey).toBe(false);
    expect(canWrite(after)).toBe(true);
  });

  it("commit-next requests are accepted for members joined before this milestone", async () => {
    const t = await ownerVault();
    const owner = t.owner.account;
    const { account: dave, allowNextKey } = await preMilestoneUser("dave");
    const member = await join(t.owner, t.vaultId, dave, "editor");
    const joined = await keysOf(member, t.vaultId);
    expect(joined.members.get(dave.userId)!.nextSignHash).toBeUndefined();
    // Nothing to commit before the account has a next key.
    expect(await requestKeyChange(dave.api, dave, joined)).toBe("none");

    allowNextKey();
    await dave.commitNextKey(PW);
    expect(dave.nextSignHash).toBeTruthy();
    expect(await requestKeyChange(dave.api, dave, joined)).toBe("requested");
    const [request] = await owner.api.keyChanges(t.vaultId);
    expect(request).toMatchObject({ userId: dave.userId, kind: "commit-next", record: { nextSignHash: dave.nextSignHash } });

    const epochs = (await epochsOf(owner.api, t.vaultId)).length;
    const notices: KeyNotice[] = [];
    expect(await acceptKeyChanges(owner.api, owner, t.owner.ring, await t.ownerKeys(), notices)).toEqual({
      changed: true,
      notices: [],
      warnings: [],
    });
    const commit = (await chainOf(owner.api, t.vaultId)).at(-1)!;
    expect(commit.record).toMatchObject({ op: "commit-next", userId: dave.userId, nextSignHash: dave.nextSignHash, request: { record: request!.record } });
    // A commitment changes no keys: no new epoch.
    expect((await epochsOf(owner.api, t.vaultId)).length).toBe(epochs);
    expect(await owner.api.keyChanges(t.vaultId)).toEqual([]);
    const after = await keysOf(member, t.vaultId);
    expect(after.members.get(dave.userId)!.nextSignHash).toBe(dave.nextSignHash);
    expect(canWrite(after)).toBe(true);
    expect(await requestKeyChange(dave.api, dave, after)).toBe("none");

    // The committed key then rekeys the member.
    await dave.replaceKeys(PW, "dave's new password");
    expect(await requestKeyChange(dave.api, dave, await keysOf(member, t.vaultId))).toBe("requested");
    expect(await acceptKeyChanges(owner.api, owner, t.owner.ring, await t.ownerKeys(), [])).toMatchObject({ changed: true, warnings: [] });
    expect(canWrite(await keysOf(member, t.vaultId))).toBe(true);
  });

  it("self-rekey commits the next key of an owner from before this milestone", async () => {
    const { account: owner, allowNextKey } = await preMilestoneUser("owner");
    const t = await ownerVault(owner);
    const keys = await t.ownerKeys();
    expect(keys.members.get(owner.userId)!.nextSignHash).toBeUndefined();
    // Without a next key there is nothing to commit.
    const log: string[] = [];
    await selfRekey(watched(owner.api, log), owner, t.owner.ring, keys, []);
    expect(notGets(log)).toEqual([]);

    allowNextKey();
    await owner.commitNextKey(PW);
    const committed = await selfRekey(owner.api, owner, t.owner.ring, keys, []);
    expect(committed.members.get(owner.userId)!.nextSignHash).toBe(owner.nextSignHash);
    const commit = (await chainOf(owner.api, t.vaultId)).at(-1)!;
    expect(commit.record).toMatchObject({ op: "commit-next", userId: owner.userId, role: "owner", nextSignHash: owner.nextSignHash });
    expect(verify(MEMBERSHIP_DOMAIN, commit.record, fromB64u(commit.signature), owner.keys.signPublic)).toBe(true);

    // The commitment then lets the owner rekey itself.
    await owner.replaceKeys(PW, "the owner's new password");
    const ring = await Keyring.load(owner.api, owner);
    const waiting = await loadVaultKeys(owner.api, owner, t.vaultId, ring.pinFor(t.vaultId));
    expect(waiting.awaitingRekey).toBe(true);
    expect(canWrite(await selfRekey(owner.api, owner, ring, waiting, []))).toBe(true);
  });

  it("signs only with a held key that fits the chain", async () => {
    const t = await team();
    const alice = t.alice.account;
    const keys = await keysOf(t.alice, t.vaultId);
    const me = keys.members.get(alice.userId)!;
    // A commitment to a key this account does not hold (its next key is
    // never on the device): nothing signs.
    expect(() => signedKeyChange(alice, t.vaultId, "rekey", me.nextSignHash, me)).toThrow(TrustError);
    const stranger = await newNextKey();
    expect(() => signedKeyChange(alice, t.vaultId, "rekey", undefined, { ...me, signPublic: stranger.signPublic })).toThrow(TrustError);
    expect(() => signedKeyChange(alice, t.vaultId, "commit-next", undefined, { ...me, signPublic: stranger.signPublic })).toThrow(TrustError);

    // A commit-next is signed by the current key only, never a previous one.
    const old = alice.keys;
    await alice.replaceKeys(PW, "alice's new password");
    expect(() => signedKeyChange(alice, t.vaultId, "commit-next", undefined, { ...me, signPublic: old.signPublic })).toThrow(TrustError);
    const signed = signedKeyChange(alice, t.vaultId, "rekey", me.nextSignHash, me);
    expect(verify(KEYCHANGE_DOMAIN, signed.record, fromB64u(signed.signature), alice.keys.signPublic)).toBe(true);

    // The owner asks nobody: its own device records its changes.
    const owner = t.owner.account;
    await owner.replaceKeys(PW, "the owner's new password");
    const ring = await Keyring.load(owner.api, owner);
    const ownerKeys = await loadVaultKeys(owner.api, owner, t.vaultId, ring.pinFor(t.vaultId));
    expect(ownerKeys.awaitingRekey).toBe(true);
    const log: string[] = [];
    expect(await requestKeyChange(watched(owner.api, log), owner, ownerKeys)).toBe("none");
    expect(notGets(log)).toEqual([]);
  });
});
