// Recovery words in the app's controller against a real test server: the
// reminder for words not confirmed as saved, confirming them by typing,
// making new ones, and new words whose answer was lost.

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

vi.mock("../src/sync/idb-sync-state", async () => (await import("./helpers/memory-idb")).memoryIdb());

import { PENDING_RECOVERY_SECRET, recoveryAuthKey, recoveryKeyFromWords, SyncAccount, SyncApi } from "@tessera-notes/sync";
import {
  NEW_WORDS_NOT_TAKEN,
  OLD_WORDS_STOP,
  RECOVERY_CHANGED,
  RECOVERY_REMINDER,
  UNVERIFIED_NOT_TAKEN,
  WRONG_WORDS,
  type SyncController,
} from "../src/sync/sync-controller.svelte";
import { startServer, type TestServer } from "../../sync/test/helpers/server";
import { appFor, MemorySecrets, nextEmail } from "./helpers/app";

let server: TestServer;
const controllers: SyncController[] = [];
const device = { name: "Check", platform: "test" };

async function app(name: string, vaultPath?: string, secrets?: MemorySecrets) {
  const a = await appFor(name, undefined, vaultPath, secrets);
  controllers.push(a.sync);
  return a;
}

/** A fetch that loses the answer of new recovery words: the server takes them. */
const losingAnswer: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  if (String(input).endsWith("/auth/recovery/replace")) throw new TypeError("fetch failed");
  return res;
};

/** A fetch that fails before new recovery words reach the server. */
const neverSent: typeof fetch = async (input, init) => {
  if (String(input).endsWith("/auth/recovery/replace")) throw new TypeError("fetch failed");
  return fetch(input, init);
};

beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin password", server.setupCode, device);
}, 120_000);
afterEach(() => {
  for (const c of controllers.splice(0)) c.dispose();
});
afterAll(async () => {
  await server?.stop();
});

describe("recovery words", () => {
  test("recovery reminder and new words", { timeout: 60_000 }, async () => {
    // Shown at sign-up: Continue tells the server they are saved.
    const a = await app("signup");
    await a.sync.signUp(server.url, nextEmail("signup"), "signup password long", "");
    const aWords = a.sync.recoveryWords!;
    expect(aWords).toHaveLength(24);
    expect(a.sync.recoveryUnconfirmed).toBe(true);
    await a.sync.confirmRecoverySaved();
    expect(a.sync.recoveryWords).toBeNull();
    expect(a.sync.recoveryUnconfirmed).toBe(false);
    expect((await a.sync.account!.api.me()).recoveryConfirmed).toBe(true);

    // An account that never confirmed (as every one from before) is reminded.
    const email = nextEmail("reminded");
    const password = "reminded password long";
    const made = await SyncAccount.signUp(new SyncApi(server.url), email, password, undefined, device);
    const b = await app("reminded");
    await b.sync.logIn(server.url, email, password);
    expect(b.sync.recoveryUnconfirmed).toBe(true);
    expect(RECOVERY_REMINDER).toBe(
      "Make sure your recovery words are saved somewhere safe. Without them and your password, the server copy of your notes cannot be recovered.",
    );

    // "I have them saved": typed in, and checked by the server.
    expect(await b.sync.confirmRecoveryWords("one two three")).toBe(false);
    expect(b.sync.recoveryError).toBe("Enter all 24 recovery words.");
    const typo = [...made.recoveryWords];
    typo[3] = "notaword";
    expect(await b.sync.confirmRecoveryWords(typo.join(" "))).toBe(false);
    expect(b.sync.recoveryError).toBe(WRONG_WORDS);
    expect(await b.sync.confirmRecoveryWords(aWords.join(" "))).toBe(false);
    expect(b.sync.recoveryError).toBe(RECOVERY_CHANGED);
    expect(b.sync.recoveryUnconfirmed).toBe(true);
    expect(await b.sync.confirmRecoveryWords(made.recoveryWords.map((w, i) => `${i + 1}. ${w}`).join("\n"))).toBe(true);
    expect(b.sync.recoveryError).toBeNull();
    expect(b.sync.recoveryUnconfirmed).toBe(false);

    // "Make new recovery words" needs the password.
    expect(OLD_WORDS_STOP).toBe("Your old recovery words will stop working.");
    expect(await b.sync.makeNewRecoveryWords("not the password")).toBe(false);
    expect(b.sync.recoveryError).toBe("Wrong password.");
    expect(b.sync.newRecoveryWords).toBeNull();
    expect(b.sync.recoveryUnconfirmed).toBe(false);
    expect(await b.sync.makeNewRecoveryWords(password)).toBe(true);
    const fresh = b.sync.newRecoveryWords!;
    expect(fresh).toHaveLength(24);
    expect(fresh).not.toEqual(made.recoveryWords);
    // Not saved yet, as the server counts it.
    expect(b.sync.recoveryUnconfirmed).toBe(true);
    // The old words stopped working, the new ones work.
    const start = (words: string[]) => new SyncApi(server.url).recoverStart(email, recoveryAuthKey(recoveryKeyFromWords(words)));
    await expect(start(made.recoveryWords)).rejects.toMatchObject({ code: "bad_credentials" });
    await start(fresh);

    // "I saved them".
    expect(await b.sync.confirmNewRecoveryWords()).toBe(true);
    expect(b.sync.newRecoveryWords).toBeNull();
    expect(b.sync.recoveryUnconfirmed).toBe(false);
    expect(await b.app.platform.secrets!.get(PENDING_RECOVERY_SECRET)).toBeNull();
    const c = await app("elsewhere");
    await c.sync.logIn(server.url, email, password);
    expect(c.sync.recoveryUnconfirmed).toBe(false);

    // Logging out forgets it all.
    await b.sync.makeNewRecoveryWords(password);
    await b.sync.logOut();
    expect(b.sync.newRecoveryWords).toBeNull();
    expect(b.sync.recoveryUnconfirmed).toBe(false);
  });

  test("new recovery words whose answer was lost show as unverified until confirmed", { timeout: 60_000 }, async () => {
    const email = nextEmail("lost-answer");
    const password = "lost answer password";
    const secrets = new MemorySecrets();
    const a = await app("lost-answer", undefined, secrets);
    await a.sync.signUp(server.url, email, password, "");
    await a.sync.confirmRecoverySaved();
    const path = a.app.vaultPath;

    // The server took new words, and the answer was lost.
    const lossy = (await SyncAccount.restore(new SyncApi(server.url, losingAnswer), secrets))!;
    await expect(lossy.recoveryReplace(password, secrets)).rejects.toMatchObject({ code: "network" });
    expect(lossy.unverifiedRecoveryWords).toHaveLength(24);
    a.sync.dispose();
    const again = await app("lost-answer", path, secrets);
    expect(again.sync.recoveryWords).toBeNull();
    const unverified = again.sync.unverifiedRecoveryWords!;
    expect(unverified).toHaveLength(24);
    // As `/me` says, asked in the background at start.
    await expect.poll(() => again.sync.recoveryUnconfirmed).toBe(true);
    // Typed in, they turn out to be the account's: confirmed, and no longer
    // shown as unverified in this session.
    expect(await again.sync.confirmRecoveryWords(unverified.join(" "))).toBe(true);
    expect(again.sync.unverifiedRecoveryWords).toBeNull();
    expect(again.sync.recoveryUnconfirmed).toBe(false);
    expect(await secrets.get(PENDING_RECOVERY_SECRET)).toBeNull();

    // New words that never reached the server, while the server has the
    // words before as saved: the next start shows nothing.
    const cut = (await SyncAccount.restore(new SyncApi(server.url, neverSent), secrets))!;
    await expect(cut.recoveryReplace(password, secrets)).rejects.toMatchObject({ code: "network" });
    again.sync.dispose();
    const third = await app("lost-answer", path, secrets);
    expect(third.sync.unverifiedRecoveryWords).toBeNull();
    expect(third.sync.recoveryUnconfirmed).toBe(false);
    expect(await secrets.get(PENDING_RECOVERY_SECRET)).toBeNull();

    // New words not confirmed yet, then more that never reached the server.
    expect(await third.sync.makeNewRecoveryWords(password)).toBe(true);
    const cutAgain = (await SyncAccount.restore(new SyncApi(server.url, neverSent), secrets))!;
    await expect(cutAgain.recoveryReplace(password, secrets)).rejects.toMatchObject({ code: "network" });
    third.sync.dispose();
    const fourth = await app("lost-answer", path, secrets);
    const notTaken = fourth.sync.unverifiedRecoveryWords!;
    expect(notTaken).toHaveLength(24);
    await expect.poll(() => fourth.sync.recoveryUnconfirmed).toBe(true);
    // Typed in, the server says they are not the account's: forgotten.
    expect(await fourth.sync.confirmRecoveryWords(notTaken.join(" "))).toBe(false);
    expect(fourth.sync.recoveryError).toBe(UNVERIFIED_NOT_TAKEN);
    expect(fourth.sync.unverifiedRecoveryWords).toBeNull();
    expect(fourth.sync.recoveryUnconfirmed).toBe(true);
    expect(await secrets.get(PENDING_RECOVERY_SECRET)).toBeNull();
  });

  test("new words replaced elsewhere before I saved them are cleared, with the start options", { timeout: 60_000 }, async () => {
    const email = nextEmail("replaced");
    const password = "replaced password long";
    await SyncAccount.signUp(new SyncApi(server.url), email, password, undefined, device);
    const a = await app("replaced");
    await a.sync.logIn(server.url, email, password);
    expect(await a.sync.makeNewRecoveryWords(password)).toBe(true);
    const shown = a.sync.newRecoveryWords!;
    // Another device makes new words before this one says they are saved.
    const other = await SyncAccount.logIn(new SyncApi(server.url), email, password, device);
    const theirs = await other.recoveryReplace(password);

    expect(await a.sync.confirmNewRecoveryWords()).toBe(false);
    expect(a.sync.newRecoveryWords).toBeNull();
    expect(a.sync.recoveryError).toBe(NEW_WORDS_NOT_TAKEN);
    expect(NEW_WORDS_NOT_TAKEN).toBe(
      "The server did not take these new words: new recovery words were made on another device since, so they were forgotten. Type in your current recovery words, or make new ones.",
    );
    // The reminder shows its start options again.
    expect(a.sync.recoveryUnconfirmed).toBe(true);
    expect(await a.app.platform.secrets!.get(PENDING_RECOVERY_SECRET)).toBeNull();
    // Nothing was changed on the server: the other device's words work.
    const start = (words: string[]) => new SyncApi(server.url).recoverStart(email, recoveryAuthKey(recoveryKeyFromWords(words)));
    await expect(start(shown)).rejects.toMatchObject({ code: "bad_credentials" });
    await start(theirs);
  });

  test("too many wrong tries ask to wait a minute", { timeout: 60_000 }, async () => {
    const other = await SyncAccount.signUp(new SyncApi(server.url), nextEmail("other"), "other password long", undefined, device);
    const a = await app("limited");
    await a.sync.signUp(server.url, nextEmail("limited"), "limited password long", "");
    for (let i = 0; i < 12 && a.sync.recoveryError !== "Too many attempts. Wait a minute and try again."; i++) {
      expect(await a.sync.confirmRecoveryWords(other.recoveryWords.join(" "))).toBe(false);
    }
    expect(a.sync.recoveryError).toBe("Too many attempts. Wait a minute and try again.");
    expect(a.sync.recoveryUnconfirmed).toBe(true);
  });
});
