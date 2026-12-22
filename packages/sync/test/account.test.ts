import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi, SyncApiError } from "../src/api";
import { b64u, randomBytes } from "../src/crypto";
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
});
