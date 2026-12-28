// Recovery words against key replacement, across two windows of one device
// and an answer lost on the way: new words are only ever made for the keys
// the server holds, and a reset with words only ever puts back the
// account's current keys.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KEYS_UNSETTLED, KeysReplacedError, PENDING_RECOVERY_SECRET, STALE_WORDS, SyncAccount } from "../src/account";
import { SyncApi } from "../src/api";
import { b64u, deriveAccountKeys, fromB64u, newRecoveryCopies, recoveryAuthKey, recoveryKeyFromWords, unwrapNextKey } from "../src/crypto";
import { MemorySecretStore } from "./helpers/memory-secrets";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
let n = 0;
const email = () => `keys${++n}@example.com`;
const dev = { name: "Laptop", platform: "linux" };
const api = (f?: typeof fetch) => new SyncApi(server.url, f);

beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(api(), "admin@example.com", "admin password", server.setupCode, dev);
});
afterAll(() => server.stop());

/** Whether these words still start a reset of the account. */
const wordsWork = (e: string, words: string[]) =>
  api()
    .recoverStart(e, recoveryAuthKey(recoveryKeyFromWords(words)))
    .then(() => true)
    .catch(() => false);

describe("recovery words and key replacement", () => {
  it("a second window with stale keys cannot make recovery words", async () => {
    const e = email();
    const secrets = new MemorySecretStore();
    const { account } = await SyncAccount.signUp(api(), e, "pw one two", undefined, dev);
    await account.save(secrets);
    // Window B restores the same saved session.
    const windowB = (await SyncAccount.restore(api(), secrets))!;
    // Window A: "I lost a device".
    const { recoveryWords: aWords } = await account.replaceKeys("pw one two", "pw new one", undefined, secrets);
    await account.save(secrets);
    const kept = secrets.values.get(PENDING_RECOVERY_SECRET);

    // Window B, still with the old keys in memory, is refused, and changes
    // nothing: A's words stay the account's, and stay kept on the device.
    await expect(windowB.recoveryReplace("pw new one", secrets)).rejects.toBeInstanceOf(KeysReplacedError);
    expect(secrets.values.get(PENDING_RECOVERY_SECRET)).toBe(kept);
    expect(windowB.pendingRecoveryWords).toBeNull();
    expect(windowB.unverifiedRecoveryWords).toBeNull();
    expect(await wordsWork(e, aWords)).toBe(true);

    // With the saved account, the new words are for the keys the server
    // holds, and a reset with them puts those back.
    const fresh = (await SyncAccount.restore(api(), secrets))!;
    const words = await fresh.recoveryReplace("pw new one", secrets);
    const recovered = await SyncAccount.recover(api(), e, words, "pw after reset", dev);
    const me = await recovered.api.me();
    expect(me.signPublic).toBe(b64u(recovered.keys.signPublic));
    expect(me.signPublic).toBe(b64u(account.keys.signPublic));
  });

  it("new words wait for a key replacement whose answer was lost", async () => {
    const e = email();
    const secrets = new MemorySecretStore();
    const { account } = await SyncAccount.signUp(api(), e, "pw lost answer", undefined, dev);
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
    const device = (await SyncAccount.restore(api(dropping), secrets))!;
    const old = b64u(device.keys.signPublic);
    await expect(device.replaceKeys("pw lost answer", "pw lost new", undefined, secrets)).rejects.toMatchObject({ code: "network" });
    const kept = secrets.values.get(PENDING_RECOVERY_SECRET)!;
    expect(JSON.parse(kept)).toMatchObject({ kind: "keys", adopted: false });
    const theirs = JSON.parse(kept).recoveryWords as string[];

    // Still no answer: refused, and the kept keys and words stay.
    await expect(device.recoveryReplace("pw lost new", secrets)).rejects.toThrow(KEYS_UNSETTLED);
    expect(secrets.values.get(PENDING_RECOVERY_SECRET)).toBe(kept);
    expect(b64u(device.keys.signPublic)).toBe(old);
    expect(await wordsWork(e, theirs)).toBe(true);

    // The server answers: the kept keys are taken, and stored with the
    // account before new words for them replace the kept ones.
    meDown = false;
    const words = await device.recoveryReplace("pw lost new", secrets);
    const me = await device.api.me();
    expect(b64u(device.keys.signPublic)).not.toBe(old);
    expect(me.signPublic).toBe(b64u(device.keys.signPublic));
    expect(me.nextSignHash).toBe(device.nextSignHash);
    const saved = (await SyncAccount.restore(api(), secrets))!;
    expect(b64u(saved.keys.signPublic)).toBe(me.signPublic);
    expect(saved.nextSignHash).toBe(me.nextSignHash);
    expect(JSON.parse(secrets.values.get(PENDING_RECOVERY_SECRET)!)).toMatchObject({ kind: "words", recoveryWords: words, adopted: true });
    const recovered = await SyncAccount.recover(api(), e, words, "pw after reset", dev);
    expect(b64u(recovered.keys.signPublic)).toBe(me.signPublic);
  });

  it("a reset refuses words that open keys the account no longer uses", async () => {
    const e = email();
    const { account } = await SyncAccount.signUp(api(), e, "pw stale words", undefined, dev);
    const oldKeys = account.keys;
    await account.replaceKeys("pw stale words", "pw stale new");
    // Recovery copies of the old keys, as an app without the check above
    // could make: the server cannot tell.
    const pre = await account.api.prelogin(e);
    const { masterKey, authKey } = await deriveAccountKeys("pw stale new", fromB64u(pre.kdfSalt), pre.kdf);
    const stored = await account.api.secrets(authKey);
    const next = unwrapNextKey(fromB64u(stored.encNextKey), masterKey);
    const copies = newRecoveryCopies(oldKeys, next, account.previousKeys);
    await account.api.recoveryReplace({
      authKey: b64u(authKey),
      encPrivateRecovery: copies.encPrivateRecovery,
      recoveryAuth: copies.recoveryAuth,
      ...(copies.encNextKeyRecovery && { encNextKeyRecovery: copies.encNextKeyRecovery }),
      ...(copies.encPreviousKeysRecovery && { encPreviousKeysRecovery: copies.encPreviousKeysRecovery }),
    });

    await expect(SyncAccount.recover(api(), e, copies.recoveryWords, "pw from stale words", dev)).rejects.toThrow(STALE_WORDS);
    // The password still opens the current keys on the server.
    const again = await SyncAccount.logIn(api(), e, "pw stale new", dev);
    expect(b64u(again.keys.signPublic)).toBe(b64u(account.keys.signPublic));
    expect((await again.api.me()).signPublic).toBe(b64u(account.keys.signPublic));
  });
});
