import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PENDING_RECOVERY_SECRET, SyncAccount } from "../src/account";
import { SyncApi, SyncApiError } from "../src/api";
import {
  b64u,
  deriveAccountKeys,
  fromB64u,
  hashNextKey,
  newAccount,
  newNextKey,
  openSealed,
  randomBytes,
  seal,
  unlockPrivateKeys,
  wrapPreviousKeys,
} from "../src/crypto";
import { Keyring } from "../src/keyring";
import { acceptInvite, createInvite } from "../src/sharing";
import { createRemoteVault, TrustError } from "../src/vault-keys";
import { MemorySecretStore } from "./helpers/memory-secrets";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
let n = 0;
const email = () => `user${++n}@example.com`;
const laptop = { name: "Laptop", platform: "linux" };
const phone = { name: "Phone", platform: "android" };

beforeAll(async () => {
  server = await startServer();
  // Spend the setup code on an admin account so later sign-ups are normal.
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin password", server.setupCode, laptop);
});
afterAll(() => server.stop());

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("SyncAccount", () => {
  it("sign up then restore after restart", async () => {
    const secrets = new MemorySecretStore();
    const { account, recoveryWords } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw one two", undefined, laptop);
    expect(recoveryWords).toHaveLength(24);
    await account.save(secrets);
    const stored = secrets.values.get("tessera-sync-account")!;
    expect(stored).toContain(account.userId);
    expect(stored).not.toContain("pw one two");

    const restored = await SyncAccount.restore(new SyncApi(server.url), secrets);
    expect(restored).not.toBeNull();
    expect(restored!.userId).toBe(account.userId);
    expect(restored!.deviceId).toBe(account.deviceId);
    expect(hex(restored!.keys.signPrivate)).toBe(hex(account.keys.signPrivate));
    expect((await restored!.api.me()).userId).toBe(account.userId);
    expect(await SyncAccount.restore(new SyncApi("http://other.example"), secrets)).toBeNull();
  });

  it("wrong password", async () => {
    const e = email();
    await SyncAccount.signUp(new SyncApi(server.url), e, "right password", undefined, laptop);
    const secrets = new MemorySecretStore();
    const err = await SyncAccount.logIn(new SyncApi(server.url), e, "wrong password", phone).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(SyncApiError);
    expect((err as SyncApiError).code).toBe("bad_credentials");
    expect(secrets.values.size).toBe(0);
  });

  it("stale session after password change", async () => {
    const e = email();
    const { account: a } = await SyncAccount.signUp(new SyncApi(server.url), e, "first password", undefined, laptop);
    const b = await SyncAccount.logIn(new SyncApi(server.url), e, "first password", phone);
    const bSecrets = new MemorySecretStore();
    await b.save(bSecrets);

    await a.changePassword("first password", "second password");
    expect((await a.api.me()).userId).toBe(a.userId);

    const restoredB = await SyncAccount.restore(new SyncApi(server.url), bSecrets);
    expect(restoredB).not.toBeNull();
    const err = await restoredB!.api.me().catch((x: unknown) => x);
    expect((err as SyncApiError).status).toBe(401);
    expect((err as SyncApiError).code).toBe("session_revoked");
    expect(await restoredB!.checkSession()).toBe(false);
    expect(restoredB!.state).toBe("signed-out");
    expect(bSecrets.values.size).toBe(1);

    await expect(a.changePassword("wrong old", "third password")).rejects.toThrow();
    const again = await SyncAccount.logIn(new SyncApi(server.url), e, "second password", phone);
    expect(hex(again.keys.boxPrivate)).toBe(hex(a.keys.boxPrivate));
    expect(again.state).toBe("active");
  });

  it("public keys come from the private keys", async () => {
    const e = email();
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), e, "pw keys", undefined, laptop);
    const lying: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (!String(input).endsWith("/auth/login")) return res;
      const body = (await res.json()) as Record<string, string>;
      body.boxPublic = b64u(randomBytes(32));
      body.signPublic = b64u(randomBytes(32));
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const logged = await SyncAccount.logIn(new SyncApi(server.url, lying), e, "pw keys", phone);
    expect(hex(logged.keys.boxPublic)).toBe(hex(account.keys.boxPublic));
    expect(hex(logged.keys.signPublic)).toBe(hex(account.keys.signPublic));
  });

  it("logs out and forgets the keys", async () => {
    const secrets = new MemorySecretStore();
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw logout", undefined, laptop);
    await account.save(secrets);
    await account.logOut(secrets);
    expect(secrets.values.size).toBe(0);
    expect(account.state).toBe("signed-out");
  });

  it("signUp registers a next key", async () => {
    const secrets = new MemorySecretStore();
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw next", undefined, laptop);
    expect(account.nextSignHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await account.api.me()).nextSignHash).toBe(account.nextSignHash);
    expect(account.previousKeys).toEqual([]);
    await account.save(secrets);
    const restored = await SyncAccount.restore(new SyncApi(server.url), secrets);
    expect(restored!.nextSignHash).toBe(account.nextSignHash);
    expect(restored!.previousKeys).toEqual([]);
  });

  it("restores sessions saved before next keys", async () => {
    const secrets = new MemorySecretStore();
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw old save", undefined, laptop);
    await account.save(secrets);
    const saved = JSON.parse(secrets.values.get("tessera-sync-account")!) as Record<string, unknown>;
    delete saved.nextSignHash;
    delete saved.previousKeys;
    secrets.values.set("tessera-sync-account", JSON.stringify(saved));
    const restored = await SyncAccount.restore(new SyncApi(server.url), secrets);
    expect(restored!.nextSignHash).toBeNull();
    expect(restored!.previousKeys).toEqual([]);
  });

  it("logIn bootstraps a next key once", async () => {
    const e = email();
    await signUpWithoutNextKey(e, "pw bootstrap");
    // Two devices at once: one registers, the other gets 409 and reads it.
    const [a, b] = await Promise.all([
      SyncAccount.logIn(new SyncApi(server.url), e, "pw bootstrap", laptop),
      SyncAccount.logIn(new SyncApi(server.url), e, "pw bootstrap", phone),
    ]);
    expect(a.nextSignHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b.nextSignHash).toBe(a.nextSignHash);
    expect((await a.api.me()).nextSignHash).toBe(a.nextSignHash);
    const c = await SyncAccount.logIn(new SyncApi(server.url), e, "pw bootstrap", phone);
    expect(c.nextSignHash).toBe(a.nextSignHash);
  });

  it("logIn succeeds when the next-key bootstrap fails", async () => {
    const e = email();
    await signUpWithoutNextKey(e, "pw flaky");
    const refusing = (status: number, code: string): typeof fetch => async (input, init) =>
      String(input).endsWith("/auth/next-key")
        ? new Response(JSON.stringify({ error: code }), { status, headers: { "Content-Type": "application/json" } })
        : fetch(input, init);
    const throwing: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/auth/next-key")) throw new TypeError("fetch failed");
      return fetch(input, init);
    };
    for (const f of [refusing(429, "rate_limited"), refusing(500, "internal"), throwing]) {
      const account = await SyncAccount.logIn(new SyncApi(server.url, f), e, "pw flaky", phone);
      expect(account.nextSignHash).toBeNull();
      expect(await account.checkSession()).toBe(true);
    }
    // A broken session still fails the login.
    await expect(SyncAccount.logIn(new SyncApi(server.url, refusing(401, "session_revoked")), e, "pw flaky", phone)).rejects.toThrow();
    // The next password login commits one.
    const later = await SyncAccount.logIn(new SyncApi(server.url), e, "pw flaky", phone);
    expect(later.nextSignHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("commitNextKey commits for a restored session", async () => {
    const e = email();
    await signUpWithoutNextKey(e, "pw commit");
    const api = new SyncApi(server.url);
    const res = await api.login(e, await authKeyFor(e, "pw commit"), laptop);
    const secrets = new MemorySecretStore();
    // A session saved before this milestone: no next key fields.
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw other", undefined, laptop);
    await account.save(secrets);
    const saved = JSON.parse(secrets.values.get("tessera-sync-account")!) as Record<string, unknown>;
    delete saved.nextSignHash;
    delete saved.previousKeys;
    Object.assign(saved, { token: res.token, userId: res.userId, deviceId: res.deviceId, email: e });
    secrets.values.set("tessera-sync-account", JSON.stringify(saved));
    const restored = (await SyncAccount.restore(new SyncApi(server.url), secrets))!;
    expect(restored.nextSignHash).toBeNull();

    await expect(restored.commitNextKey("wrong password")).rejects.toThrow();
    expect(restored.nextSignHash).toBeNull();
    await restored.commitNextKey("pw commit");
    expect(restored.nextSignHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await api.me()).nextSignHash).toBe(restored.nextSignHash);
    // Already set: the registered one is kept.
    const hash = restored.nextSignHash;
    await restored.commitNextKey("pw commit");
    expect(restored.nextSignHash).toBe(hash);
  });

  it("replaceKeys refuses the same password", async () => {
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw same", undefined, laptop);
    const before = account.nextSignHash;
    await expect(account.replaceKeys("pw same", "pw same")).rejects.toThrow("The new password must differ from the current one");
    expect(account.nextSignHash).toBe(before);
    expect((await account.api.me()).nextSignHash).toBe(before);
  });

  it("replaceKeys makes the committed next key current", async () => {
    const secrets = new MemorySecretStore();
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw replace", undefined, laptop);
    const oldHash = account.nextSignHash!;
    const oldKeys = { ...account.keys };

    const { recoveryWords, old } = await account.replaceKeys("pw replace", "pw replaced");
    expect(recoveryWords).toHaveLength(24);
    expect(hex(old.signPrivate)).toBe(hex(oldKeys.signPrivate));
    expect(hex(old.boxPrivate)).toBe(hex(oldKeys.boxPrivate));
    expect(hashNextKey(account.keys.signPublic)).toBe(oldHash);
    expect(hex(account.keys.boxPublic)).not.toBe(hex(oldKeys.boxPublic));
    expect(account.nextSignHash).not.toBe(oldHash);
    expect(account.previousKeys.map((k) => hex(k.signPrivate))).toEqual([hex(oldKeys.signPrivate)]);
    expect(account.previousKeys.map((k) => hex(k.boxPrivate))).toEqual([hex(oldKeys.boxPrivate)]);
    const me = await account.api.me();
    expect(me.nextSignHash).toBe(account.nextSignHash);
    expect(me.signPublic).toBe(b64u(account.keys.signPublic));
    expect(me.boxPublic).toBe(b64u(account.keys.boxPublic));

    // Previous keys are saved; the next key never is.
    await account.save(secrets);
    const stored = JSON.parse(secrets.values.get("tessera-sync-account")!) as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual(
      ["deviceId", "email", "keys", "nextSignHash", "previousKeys", "serverUrl", "token", "userId"],
    );
    const restored = (await SyncAccount.restore(new SyncApi(server.url), secrets))!;
    expect(restored.nextSignHash).toBe(account.nextSignHash);
    expect(restored.previousKeys.map((k) => hex(k.signPublic))).toEqual([hex(oldKeys.signPublic)]);
    expect(hex(restored.keys.signPrivate)).toBe(hex(account.keys.signPrivate));

    // A second replacement: previous keys grow, oldest first.
    const secondHash = account.nextSignHash!;
    await account.replaceKeys("pw replaced", "pw replaced again");
    expect(hashNextKey(account.keys.signPublic)).toBe(secondHash);
    expect(account.previousKeys.map((k) => hex(k.signPublic))).toEqual([hex(oldKeys.signPublic), hex(restored.keys.signPublic)]);
  });

  it("other devices are signed out by replaceKeys", async () => {
    const e = email();
    const { account: a } = await SyncAccount.signUp(new SyncApi(server.url), e, "pw devices", undefined, laptop);
    const b = await SyncAccount.logIn(new SyncApi(server.url), e, "pw devices", phone);
    await a.replaceKeys("pw devices", "pw devices new");
    expect(await b.checkSession()).toBe(false);
    expect(b.state).toBe("signed-out");
    expect(await a.checkSession()).toBe(true);
  });

  it("logIn after replaceKeys gets previous keys", async () => {
    const e = email();
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), e, "pw login", undefined, laptop);
    await account.replaceKeys("pw login", "pw login new");
    await expect(SyncAccount.logIn(new SyncApi(server.url), e, "pw login", phone)).rejects.toThrow();
    const other = await SyncAccount.logIn(new SyncApi(server.url), e, "pw login new", phone);
    expect(hex(other.keys.signPrivate)).toBe(hex(account.keys.signPrivate));
    expect(other.nextSignHash).toBe(account.nextSignHash);
    expect(other.previousKeys.map((k) => hex(k.boxPrivate))).toEqual(account.previousKeys.map((k) => hex(k.boxPrivate)));
    expect(other.previousKeys.map((k) => hex(k.signPublic))).toEqual(account.previousKeys.map((k) => hex(k.signPublic)));
  });

  it("changePassword keeps the next key and previous keys usable", async () => {
    const e = email();
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), e, "pw change 1", undefined, laptop);
    const { old } = await account.replaceKeys("pw change 1", "pw change 2");
    const epochKey = randomBytes(32);
    const sealed = seal(epochKey, old.boxPublic);
    const committed = account.nextSignHash;

    await account.changePassword("pw change 2", "pw change 3");
    const other = await SyncAccount.logIn(new SyncApi(server.url), e, "pw change 3", phone);
    expect(other.previousKeys).toHaveLength(1);
    expect(hex(openSealed(sealed, other.previousKeys[0]!))).toBe(hex(epochKey));

    // The next key still unwraps with the new password.
    await account.replaceKeys("pw change 3", "pw change 4");
    expect(hashNextKey(account.keys.signPublic)).toBe(committed);
    expect(account.previousKeys).toHaveLength(2);
    expect(hex(openSealed(sealed, account.previousKeys[0]!))).toBe(hex(epochKey));
  });

  it("replaceKeys refuses past the size of the previous keys", async () => {
    // Each blob holds 24 + 96n + 16 bytes; the server keeps at most 4096
    // decoded bytes, so 42 previous keys fit and 43 do not.
    const replaceWith = async (earlier: number) => {
      const e = email();
      const { account } = await SyncAccount.signUp(new SyncApi(server.url), e, "pw many", undefined, laptop);
      const pre = await account.api.prelogin(e);
      const { masterKey } = await deriveAccountKeys("pw many", fromB64u(pre.kdfSalt), pre.kdf);
      const many = b64u(wrapPreviousKeys(Array.from({ length: earlier }, () => account.keys), masterKey));
      const log: string[] = [];
      const f: typeof fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        log.push(path);
        const res = await fetch(input, init);
        if (!path.endsWith("/auth/secrets") || !res.ok) return res;
        const body = (await res.json()) as Record<string, string>;
        body.encPreviousKeys = many;
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      };
      const api = new SyncApi(server.url, f);
      api.token = account.api.token;
      const secrets = new MemorySecretStore();
      await account.save(secrets);
      const restored = (await SyncAccount.restore(api, secrets))!;
      const result = await restored.replaceKeys("pw many", "pw many new").catch((x: unknown) => x);
      return { account, restored, result, sent: log.some((p) => p.endsWith("/auth/keys")) };
    };

    const fits = await replaceWith(41);
    expect(fits.result).not.toBeInstanceOf(Error);
    expect(fits.sent).toBe(true);
    expect(fits.restored.previousKeys).toHaveLength(42);
    expect((await fits.account.api.me()).signPublic).toBe(b64u(fits.restored.keys.signPublic));

    const over = await replaceWith(42);
    expect(over.result).toBeInstanceOf(Error);
    expect((over.result as Error).message).toBe("This account has replaced its keys too many times");
    expect(over.sent).toBe(false);
    expect((await over.account.api.me()).nextSignHash).toBe(over.account.nextSignHash);
  });

  it("replaceKeys recovers a replacement whose response was lost", async () => {
    const e = email();
    const { account } = await SyncAccount.signUp(new SyncApi(server.url), e, "pw lost", undefined, laptop);
    const secrets = new MemorySecretStore();
    await account.save(secrets);
    const before = account.nextSignHash!;
    // The server commits the replacement but the answer never arrives.
    const dropping: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (String(input).endsWith("/auth/keys")) throw new TypeError("fetch failed");
      return res;
    };
    const restored = (await SyncAccount.restore(new SyncApi(server.url, dropping), secrets))!;
    const old = { ...restored.keys };
    const { recoveryWords, old: returned } = await restored.replaceKeys("pw lost", "pw lost new");
    expect(recoveryWords).toHaveLength(24);
    expect(hex(returned.signPrivate)).toBe(hex(old.signPrivate));
    expect(hashNextKey(restored.keys.signPublic)).toBe(before);
    const me = await account.api.me();
    expect(me.signPublic).toBe(b64u(restored.keys.signPublic));
    expect(me.nextSignHash).toBe(restored.nextSignHash);
    expect(restored.previousKeys.map((k) => hex(k.signPrivate))).toEqual([hex(old.signPrivate)]);

    // A request that never reached the server is still an error.
    const { account: other } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw unsent", undefined, laptop);
    const otherSecrets = new MemorySecretStore();
    await other.save(otherSecrets);
    const unsent: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/auth/keys")) throw new TypeError("fetch failed");
      return fetch(input, init);
    };
    const offline = (await SyncAccount.restore(new SyncApi(server.url, unsent), otherSecrets))!;
    const sign = hex(offline.keys.signPublic);
    await expect(offline.replaceKeys("pw unsent", "pw unsent new")).rejects.toMatchObject({ status: 0, code: "network" });
    expect(hex(offline.keys.signPublic)).toBe(sign);
    expect(offline.nextSignHash).toBe(other.nextSignHash);
  });

  it("changePassword leaves out the next key and previous keys the account lacks", async () => {
    const e = email();
    await signUpWithoutNextKey(e, "pw bare 1");
    const bodies: Record<string, unknown>[] = [];
    const f: typeof fetch = async (input, init) => {
      const path = String(input);
      // Keep the account without a next key.
      if (path.endsWith("/auth/next-key")) {
        return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Content-Type": "application/json" } });
      }
      if (path.endsWith("/auth/password")) bodies.push(JSON.parse(String(init!.body)) as Record<string, unknown>);
      return fetch(input, init);
    };
    const account = await SyncAccount.logIn(new SyncApi(server.url, f), e, "pw bare 1", laptop);
    expect(account.nextSignHash).toBeNull();
    await account.changePassword("pw bare 1", "pw bare 2");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty("newEncNextKey");
    expect(bodies[0]).not.toHaveProperty("newEncPreviousKeys");
    const again = await SyncAccount.logIn(new SyncApi(server.url, f), e, "pw bare 2", phone);
    expect(hex(again.keys.signPrivate)).toBe(hex(account.keys.signPrivate));
  });

  it("logIn reads back a next key another device registered first", async () => {
    const e = email();
    await signUpWithoutNextKey(e, "pw race");
    let winner: SyncAccount | null = null;
    // Another device registers its next key just before this one: 409.
    const racing: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/auth/next-key")) {
        winner = await SyncAccount.logIn(new SyncApi(server.url), e, "pw race", phone);
        const res = await fetch(input, init);
        expect(res.status).toBe(409);
        return res;
      }
      return fetch(input, init);
    };
    const account = await SyncAccount.logIn(new SyncApi(server.url, racing), e, "pw race", laptop);
    expect(winner).not.toBeNull();
    expect(account.nextSignHash).toBe(winner!.nextSignHash);
    expect(account.nextSignHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("logIn and commitNextKey refuse a next-key hash the server reports but does not store", async () => {
    // A hostile server answers /me with the hash of a key it holds.
    const held = await newNextKey();
    const forged = hashNextKey(held.signPublic);
    const lyingMe: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (!String(input).endsWith("/me") || !res.ok) return res;
      const body = (await res.json()) as Record<string, unknown>;
      body.nextSignHash = forged;
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    // With a next key stored, and without one (which logIn then registers).
    const committed = email();
    await SyncAccount.signUp(new SyncApi(server.url), committed, "pw lying", undefined, laptop);
    await expect(SyncAccount.logIn(new SyncApi(server.url, lyingMe), committed, "pw lying", phone)).rejects.toThrow(TrustError);
    const bare = email();
    await signUpWithoutNextKey(bare, "pw lying bare");
    await expect(SyncAccount.logIn(new SyncApi(server.url, lyingMe), bare, "pw lying bare", phone)).rejects.toThrow(TrustError);

    // A restored session from before next keys refuses it too.
    const other = email();
    await signUpWithoutNextKey(other, "pw lying commit");
    const restored = await restoredWithoutNextKey(other, "pw lying commit", lyingMe);
    await expect(restored.commitNextKey("pw lying commit")).rejects.toThrow(TrustError);
    expect(restored.nextSignHash).toBeNull();

    // The honest answers agree with the stored key.
    const honest = await SyncAccount.logIn(new SyncApi(server.url), committed, "pw lying", phone);
    expect(honest.nextSignHash).not.toBe(forged);
    expect(honest.nextSignHash).toBe((await honest.api.me()).nextSignHash);
  });

  it("a restored session never adopts the server's next-key hash before create or accept", async () => {
    const held = await newNextKey();
    const forged = hashNextKey(held.signPublic);
    const lyingMe: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (!String(input).endsWith("/me") || !res.ok) return res;
      const body = (await res.json()) as Record<string, unknown>;
      body.nextSignHash = forged;
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const e = email();
    await signUpWithoutNextKey(e, "pw restored");
    const restored = await restoredWithoutNextKey(e, "pw restored", lyingMe);
    const sent: string[] = [];
    const watching = new SyncApi(server.url, async (input, init) => {
      if (init?.body) sent.push(String(init.body));
      return lyingMe(input, init);
    });
    watching.token = restored.api.token;
    const { vaultId } = await createRemoteVault(watching, restored, "Mine");
    expect(restored.nextSignHash).toBeNull();
    const [create] = (await restored.api.keys(vaultId)).membership;
    expect(create!.record).not.toHaveProperty("nextSignHash");

    // Accepting an invite carries no commitment either.
    const { account: owner } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw inviter", undefined, laptop);
    const made = await createRemoteVault(owner.api, owner, "Shared");
    const ownerRing = await Keyring.load(owner.api, owner);
    ownerRing.pinOwnVault(made.vaultId, owner);
    await ownerRing.save();
    const link = await createInvite(owner.api, owner, ownerRing, made.keys, "Shared", "editor");
    await acceptInvite(watching, restored, await Keyring.load(watching, restored), link);
    expect(restored.nextSignHash).toBeNull();
    const [invite] = await owner.api.listInvites(made.vaultId);
    expect(invite!.accepted?.nextSignHash ?? "").toBe("");
    expect(sent.join("\n")).not.toContain(forged);
  });
});

/** A session saved before next keys for an account signed up without one,
 * restored with `f`. */
async function restoredWithoutNextKey(e: string, password: string, f: typeof fetch): Promise<SyncAccount> {
  const res = await new SyncApi(server.url).login(e, await authKeyFor(e, password), laptop);
  const secrets = new MemorySecretStore();
  const { account } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw placeholder", undefined, laptop);
  await account.save(secrets);
  const saved = JSON.parse(secrets.values.get("tessera-sync-account")!) as Record<string, unknown>;
  delete saved.nextSignHash;
  delete saved.previousKeys;
  Object.assign(saved, { token: res.token, userId: res.userId, deviceId: res.deviceId, email: e });
  // The keys of the account itself, from its password.
  const pre = await new SyncApi(server.url).prelogin(e);
  const { masterKey } = await deriveAccountKeys(password, fromB64u(pre.kdfSalt), pre.kdf);
  const keys = unlockPrivateKeys(fromB64u(res.encPrivateMaster), masterKey);
  saved.keys = { boxPublic: b64u(keys.boxPublic), boxPrivate: b64u(keys.boxPrivate), signPublic: b64u(keys.signPublic), signPrivate: b64u(keys.signPrivate) };
  secrets.values.set("tessera-sync-account", JSON.stringify(saved));
  const restored = (await SyncAccount.restore(new SyncApi(server.url, f), secrets))!;
  expect(restored.nextSignHash).toBeNull();
  return restored;
}

/** Sign up the way clients before next keys did; returns the words. */
async function signUpWithoutNextKey(e: string, password: string): Promise<string[]> {
  const { signup, recoveryWords } = await newAccount(password);
  await new SyncApi(server.url).signup({
    ...signup,
    nextSignHash: undefined,
    encNextKey: undefined,
    encNextKeyRecovery: undefined,
    email: e,
    device: laptop,
  });
  return recoveryWords;
}

async function authKeyFor(e: string, password: string): Promise<Uint8Array> {
  const pre = await new SyncApi(server.url).prelogin(e);
  return (await deriveAccountKeys(password, fromB64u(pre.kdfSalt), pre.kdf)).authKey;
}

describe("SyncAccount.recover", () => {
  it("recover resets the password and signs out other devices", async () => {
    const e = email();
    const { account: a } = await SyncAccount.signUp(new SyncApi(server.url), e, "pw before reset", undefined, laptop);
    // Previous keys and a next key, both with recovery copies.
    const { recoveryWords, old } = await a.replaceKeys("pw before reset", "pw forgotten");
    const sealed = seal(randomBytes(32), old.boxPublic);
    const b = await SyncAccount.logIn(new SyncApi(server.url), e, "pw forgotten", phone);

    const r = await SyncAccount.recover(new SyncApi(server.url), e.toUpperCase(), recoveryWords, "pw after reset", laptop);
    expect(r.lostNextKeyProtection).toBe(false);
    expect(r.userId).toBe(a.userId);
    expect(await r.checkSession()).toBe(true);
    // Same keys: the keyring and the vaults stay as they are.
    expect(hex(r.keys.signPrivate)).toBe(hex(a.keys.signPrivate));
    expect(hex(r.keys.boxPrivate)).toBe(hex(a.keys.boxPrivate));
    expect(r.nextSignHash).toBe(a.nextSignHash);
    expect((await r.api.me()).nextSignHash).toBe(a.nextSignHash);
    expect(r.previousKeys.map((k) => hex(k.boxPrivate))).toEqual([hex(old.boxPrivate)]);
    expect(() => openSealed(sealed, r.previousKeys[0]!)).not.toThrow();

    // Every other session is gone, and so is the old password.
    expect(await a.checkSession()).toBe(false);
    expect(await b.checkSession()).toBe(false);
    await expect(SyncAccount.logIn(new SyncApi(server.url), e, "pw forgotten", phone)).rejects.toThrow();
    const c = await SyncAccount.logIn(new SyncApi(server.url), e, "pw after reset", phone);
    expect(c.nextSignHash).toBe(a.nextSignHash);
    expect(c.previousKeys).toHaveLength(1);

    // The next key still unwraps under the new password: a key replacement works.
    await c.replaceKeys("pw after reset", "pw after replace");
    expect(hashNextKey(c.keys.signPublic)).toBe(a.nextSignHash);

    // Too short a new password is refused before anything is sent.
    const log: string[] = [];
    const logging: typeof fetch = async (input, init) => (log.push(String(input)), fetch(input, init));
    await expect(SyncAccount.recover(new SyncApi(server.url, logging), e, recoveryWords, "short", laptop)).rejects.toThrow(/at least 8 characters/);
    expect(log).toEqual([]);
  });

  it("recover refuses wrong words", async () => {
    const e = email();
    await SyncAccount.signUp(new SyncApi(server.url), e, "pw words", undefined, laptop);
    const { recoveryWords: others } = await SyncAccount.signUp(new SyncApi(server.url), email(), "pw other", undefined, laptop);
    const message = "These recovery words do not match this account.";
    await expect(SyncAccount.recover(new SyncApi(server.url), e, others, "pw new words", laptop)).rejects.toThrow(message);
    // An unknown email gets the same answer.
    await expect(SyncAccount.recover(new SyncApi(server.url), "nobody@example.com", others, "pw new words", laptop)).rejects.toThrow(message);
    // Nothing changed.
    expect(await SyncAccount.logIn(new SyncApi(server.url), e, "pw words", phone)).toBeInstanceOf(SyncAccount);
  });

  it("recover without a next-key recovery copy sets a fresh one", async () => {
    const e = email();
    const words = await signUpWithoutNextKey(e, "pw no copy");
    // The milestone 2b bootstrap registers a next key the words cannot open.
    const a = await SyncAccount.logIn(new SyncApi(server.url), e, "pw no copy", laptop);
    const oldHash = a.nextSignHash!;
    expect(oldHash).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const r = await SyncAccount.recover(new SyncApi(server.url), e, words, "pw fresh next", laptop);
    expect(r.lostNextKeyProtection).toBe(true);
    expect(r.nextSignHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.nextSignHash).not.toBe(oldHash);
    expect((await r.api.me()).nextSignHash).toBe(r.nextSignHash);
    expect(hex(r.keys.signPrivate)).toBe(hex(a.keys.signPrivate));

    // The fresh key has a recovery copy: the next reset keeps it.
    const again = await SyncAccount.recover(new SyncApi(server.url), e, words, "pw fresh next 2", laptop);
    expect(again.lostNextKeyProtection).toBe(false);
    expect(again.nextSignHash).toBe(r.nextSignHash);
    // And a key replacement makes it current.
    await again.replaceKeys("pw fresh next 2", "pw fresh next 3");
    expect(hashNextKey(again.keys.signPublic)).toBe(r.nextSignHash);
  });

  it("recover gives an account without any next key one with a recovery copy, losing nothing", async () => {
    const e = email();
    // Never logged in since signing up without a next key: it has none.
    const words = await signUpWithoutNextKey(e, "pw no next key");
    const r = await SyncAccount.recover(new SyncApi(server.url), e, words, "pw got next key", laptop);
    expect(r.lostNextKeyProtection).toBe(false);
    expect(r.nextSignHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await r.api.me()).nextSignHash).toBe(r.nextSignHash);
    // Its recovery copy opens with the words.
    const again = await SyncAccount.recover(new SyncApi(server.url), e, words, "pw got next key 2", laptop);
    expect(again.lostNextKeyProtection).toBe(false);
    expect(again.nextSignHash).toBe(r.nextSignHash);
  });

  it("recover finishes the reset when adding the next key afterwards fails", async () => {
    const e = email();
    const words = await signUpWithoutNextKey(e, "pw before flaky");
    // The second finish (the one adding the next key) fails.
    let finishes = 0;
    const flaky: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/auth/recover/finish") && ++finishes === 2) {
        return new Response(JSON.stringify({ error: "internal" }), { status: 500, headers: { "Content-Type": "application/json" } });
      }
      return fetch(input, init);
    };
    const r = await SyncAccount.recover(new SyncApi(server.url, flaky), e, words, "pw after flaky", laptop);
    expect(finishes).toBe(2);
    expect(await r.checkSession()).toBe(true);
    expect(r.lostNextKeyProtection).toBe(false);
    expect(r.nextKeyWithoutRecoveryCopy).toBe(true);
    // The login registered a next key, without a recovery copy.
    expect(r.nextSignHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await r.api.me()).nextSignHash).toBe(r.nextSignHash);
    await expect(SyncAccount.logIn(new SyncApi(server.url), e, "pw before flaky", phone)).rejects.toThrow();
    // Resetting again adds a next key with a recovery copy, replacing the
    // one the login registered.
    const again = await SyncAccount.recover(new SyncApi(server.url), e, words, "pw after flaky 2", laptop);
    expect(again.nextKeyWithoutRecoveryCopy).toBe(false);
    expect(again.lostNextKeyProtection).toBe(true);
    const third = await SyncAccount.recover(new SyncApi(server.url), e, words, "pw after flaky 3", laptop);
    expect(third.lostNextKeyProtection).toBe(false);
    expect(third.nextSignHash).toBe(again.nextSignHash);
  });
});

// Recovery words: on a server of their own, since wrong words count under
// the per-address login limits that the other tests share.
describe("SyncAccount recovery words", () => {
  let own: TestServer;
  beforeAll(async () => {
    own = await startServer();
    await SyncAccount.signUp(new SyncApi(own.url), "admin@example.com", "admin password", own.setupCode, laptop);
  });
  afterAll(() => own.stop());

  it("a pending key replacement survives a lost reply and a failed me", async () => {
    const e = email();
    const { account } = await SyncAccount.signUp(new SyncApi(own.url), e, "pw pending", undefined, laptop);
    const secrets = new MemorySecretStore();
    await account.save(secrets);
    // The server takes the replacement, its answer never arrives, and
    // neither does the answer to the check that follows.
    let meDown = true;
    const dropping: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/me") && meDown) throw new TypeError("fetch failed");
      const res = await fetch(input, init);
      if (url.endsWith("/auth/keys")) throw new TypeError("fetch failed");
      return res;
    };
    const restored = (await SyncAccount.restore(new SyncApi(own.url, dropping), secrets))!;
    const old = hex(restored.keys.signPublic);
    await expect(restored.replaceKeys("pw pending", "pw pending new", undefined, secrets)).rejects.toMatchObject({ code: "network" });
    // The account on this device still has its old keys.
    expect(hex(restored.keys.signPublic)).toBe(old);
    expect(secrets.values.has(PENDING_RECOVERY_SECRET)).toBe(true);

    // Still no answer: nothing is decided, nothing forgotten.
    const early = (await SyncAccount.restore(new SyncApi(own.url, dropping), secrets))!;
    expect(await early.resolvePending(secrets)).toBe("unknown");
    expect(secrets.values.has(PENDING_RECOVERY_SECRET)).toBe(true);

    // The next start: /me answers with the new keys, which this device
    // takes, and the new words are shown until they are confirmed.
    meDown = false;
    const next = (await SyncAccount.restore(new SyncApi(own.url), secrets))!;
    expect(hex(next.keys.signPublic)).toBe(old);
    expect(await next.resolvePending(secrets)).toBe("adopted");
    const me = await next.api.me();
    expect(me.signPublic).toBe(b64u(next.keys.signPublic));
    expect(me.nextSignHash).toBe(next.nextSignHash);
    expect(next.previousKeys.map((k) => hex(k.signPublic))).toEqual([old]);
    const words = next.pendingRecoveryWords!;
    expect(words).toHaveLength(24);
    expect(me.recoveryConfirmed).toBe(false);
    // Shown again on every start until confirmed.
    await next.save(secrets);
    const again = (await SyncAccount.restore(new SyncApi(own.url), secrets))!;
    expect(await again.resolvePending(secrets)).toBe("adopted");
    expect(again.pendingRecoveryWords).toEqual(words);
    // They are the account's words: confirming them works, and ends it.
    await again.recoveryConfirm(words, secrets);
    expect((await again.api.me()).recoveryConfirmed).toBe(true);
    expect(secrets.values.has(PENDING_RECOVERY_SECRET)).toBe(false);
    expect(again.pendingRecoveryWords).toBeNull();
    expect(await again.resolvePending(secrets)).toBe("none");

    // A replacement that never reached the server is forgotten once /me
    // shows the old keys.
    const { account: other } = await SyncAccount.signUp(new SyncApi(own.url), email(), "pw unsent", undefined, laptop);
    const otherSecrets = new MemorySecretStore();
    await other.save(otherSecrets);
    const unsent: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/auth/keys") || url.endsWith("/me")) throw new TypeError("fetch failed");
      return fetch(input, init);
    };
    const offline = (await SyncAccount.restore(new SyncApi(own.url, unsent), otherSecrets))!;
    await expect(offline.replaceKeys("pw unsent", "pw unsent new", undefined, otherSecrets)).rejects.toMatchObject({ code: "network" });
    const later = (await SyncAccount.restore(new SyncApi(own.url), otherSecrets))!;
    expect(await later.resolvePending(otherSecrets)).toBe("dropped");
    expect(later.pendingRecoveryWords).toBeNull();
    expect(otherSecrets.values.has(PENDING_RECOVERY_SECRET)).toBe(false);
    expect(hex(later.keys.signPublic)).toBe(hex(other.keys.signPublic));
  });

  it("new words whose answer was lost stay unverified until confirmed", async () => {
    const e = email();
    const { account } = await SyncAccount.signUp(new SyncApi(own.url), e, "pw unverified", undefined, laptop);
    const secrets = new MemorySecretStore();
    await account.save(secrets);
    // The server takes the new words, but its answer is lost.
    const dropping: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (String(input).endsWith("/auth/recovery/replace")) throw new TypeError("fetch failed");
      return res;
    };
    const lossy = (await SyncAccount.restore(new SyncApi(own.url, dropping), secrets))!;
    await expect(lossy.recoveryReplace("pw unverified", secrets)).rejects.toMatchObject({ code: "network" });
    const next = (await SyncAccount.restore(new SyncApi(own.url), secrets))!;
    expect(await next.resolvePending(secrets)).toBe("unknown");
    // Never shown as the account's words.
    expect(next.pendingRecoveryWords).toBeNull();
    const words = next.unverifiedRecoveryWords!;
    expect(words).toHaveLength(24);
    await next.recoveryConfirm(words, secrets);
    expect(secrets.values.has(PENDING_RECOVERY_SECRET)).toBe(false);
    expect(next.unverifiedRecoveryWords).toBeNull();

    // Words the server never got, while it has the words before as saved:
    // nothing is left to show, since words it took would count as unsaved.
    const unsent: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/auth/recovery/replace")) throw new TypeError("fetch failed");
      return fetch(input, init);
    };
    const offline = (await SyncAccount.restore(new SyncApi(own.url, unsent), secrets))!;
    await expect(offline.recoveryReplace("pw unverified", secrets)).rejects.toMatchObject({ code: "network" });
    expect(offline.unverifiedRecoveryWords).toHaveLength(24);
    const confirmed = (await SyncAccount.restore(new SyncApi(own.url), secrets))!;
    expect(await confirmed.resolvePending(secrets)).toBe("none");
    expect(confirmed.unverifiedRecoveryWords).toBeNull();
    expect(secrets.values.has(PENDING_RECOVERY_SECRET)).toBe(false);

    // Words the server never got, while its words are not saved yet: they
    // are refused when confirmed, and forgotten.
    await confirmed.recoveryReplace("pw unverified");
    await expect(offline.recoveryReplace("pw unverified", secrets)).rejects.toMatchObject({ code: "network" });
    const later = (await SyncAccount.restore(new SyncApi(own.url), secrets))!;
    expect(await later.resolvePending(secrets)).toBe("unknown");
    await expect(later.recoveryConfirm(later.unverifiedRecoveryWords!, secrets)).rejects.toMatchObject({ code: "recovery_changed" });
    expect(secrets.values.has(PENDING_RECOVERY_SECRET)).toBe(false);
    expect(later.unverifiedRecoveryWords).toBeNull();
  });

  it("a refused request for new words keeps the words pending from before", async () => {
    const { account } = await SyncAccount.signUp(new SyncApi(own.url), email(), "pw refused", undefined, laptop);
    const secrets = new MemorySecretStore();
    await account.save(secrets);
    const words = await account.recoveryReplace("pw refused", secrets);
    const refusing: typeof fetch = async (input, init) =>
      String(input).endsWith("/auth/recovery/replace")
        ? new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 })
        : fetch(input, init);
    const refused = (await SyncAccount.restore(new SyncApi(own.url, refusing), secrets))!;
    await expect(refused.recoveryReplace("pw refused", secrets)).rejects.toMatchObject({ code: "rate_limited" });
    expect(refused.unverifiedRecoveryWords).toBeNull();
    const next = (await SyncAccount.restore(new SyncApi(own.url), secrets))!;
    expect(await next.resolvePending(secrets)).toBe("adopted");
    expect(next.pendingRecoveryWords).toEqual(words);
  });

  it("logging out forgets the pending words and keys", async () => {
    const { account } = await SyncAccount.signUp(new SyncApi(own.url), email(), "pw out", undefined, laptop);
    const secrets = new MemorySecretStore();
    await account.save(secrets);
    await account.replaceKeys("pw out", "pw out new", undefined, secrets);
    expect(secrets.values.has(PENDING_RECOVERY_SECRET)).toBe(true);
    await account.logOut(secrets);
    expect(secrets.values.size).toBe(0);
    expect(account.pendingRecoveryWords).toBeNull();
  });

  it("new recovery words void the old ones", async () => {
    const e = email();
    const { account, recoveryWords: first } = await SyncAccount.signUp(new SyncApi(own.url), e, "pw words", undefined, laptop);
    // An account with previous keys too: every recovery copy is replaced.
    await account.replaceKeys("pw words", "pw words 2");
    const secrets = new MemorySecretStore();
    const words = await account.recoveryReplace("pw words 2", secrets);
    expect(words).toHaveLength(24);
    expect(words).not.toEqual(first);
    expect(account.pendingRecoveryWords).toEqual(words);
    expect((await account.api.me()).recoveryConfirmed).toBe(false);
    await expect(account.recoveryReplace("wrong password")).rejects.toMatchObject({ code: "bad_credentials" });
    expect(account.pendingRecoveryWords).toEqual(words);

    // The old words no longer confirm, or reset the password.
    await expect(account.recoveryConfirm(first)).rejects.toMatchObject({ status: 409, code: "recovery_changed" });
    await expect(SyncAccount.recover(new SyncApi(own.url), e, first, "pw from old words")).rejects.toThrow(
      "These recovery words do not match this account.",
    );
    await account.recoveryConfirm(words, secrets);
    expect((await account.api.me()).recoveryConfirmed).toBe(true);
    expect(secrets.values.has(PENDING_RECOVERY_SECRET)).toBe(false);

    // The new ones open every key: the same keys, the previous ones and the
    // next key.
    const reset = await SyncAccount.recover(new SyncApi(own.url), e, words, "pw from new words", phone);
    expect(hex(reset.keys.signPublic)).toBe(hex(account.keys.signPublic));
    expect(reset.previousKeys.map((k) => hex(k.signPublic))).toEqual(account.previousKeys.map((k) => hex(k.signPublic)));
    expect(reset.lostNextKeyProtection).toBe(false);
    expect(reset.nextSignHash).toBe(account.nextSignHash);
  });
});
