// "Forgot password?" in the app against a real test server: a reset with the
// recovery words, its errors, and the lost-device flow offered after it.

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

vi.mock("../src/sync/idb-sync-state", async () => (await import("./helpers/memory-idb")).memoryIdb());

import { b64u, newAccount, SyncAccount, SyncApi, SyncApiError } from "@tessera-notes/sync";
import { describeError, resetNotes, WRONG_WORDS, type SyncController } from "../src/sync/sync-controller.svelte";
import { startServer, type TestServer } from "../../sync/test/helpers/server";
import { appFor, nextEmail } from "./helpers/app";

let server: TestServer;
const controllers: SyncController[] = [];
const device = { name: "Check", platform: "test" };

async function app(name: string, files?: Record<string, string>) {
  const a = await appFor(name, files);
  controllers.push(a.sync);
  return a;
}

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

describe("forgot password", () => {
  test("forgot password resets and offers the lost-device flow", { timeout: 90_000 }, async () => {
    // The account's first device, with a vault.
    const a = await app("first", { "Note.md": "kept text\n" });
    const email = nextEmail("forgot");
    await a.sync.signUp(server.url, email, "forgotten password", "");
    const words = a.sync.recoveryWords!;
    a.sync.confirmRecoverySaved();
    await a.sync.connectNew("Notes");
    expect(a.sync.error).toBeNull();
    const keys = b64u(a.sync.account!.keys.signPublic);

    // A second device, where the password is forgotten.
    const b = await app("second", {});
    // Wrong or mistyped words all get the same answer, and change nothing.
    const other = (await newAccount("whatever password")).recoveryWords;
    expect(await b.sync.recover(server.url, email, other.join(" "), "new password long")).toBeNull();
    expect(b.sync.error).toBe(WRONG_WORDS);
    const typo = [...words];
    typo[3] = "notaword";
    expect(await b.sync.recover(server.url, email, typo.join(" "), "new password long")).toBeNull();
    expect(b.sync.error).toBe(WRONG_WORDS);
    const swapped = [...words];
    [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
    if (swapped[0] !== swapped[1]) {
      expect(await b.sync.recover(server.url, email, swapped.join(" "), "new password long")).toBeNull();
      expect(b.sync.error).toBe(WRONG_WORDS);
    }
    expect(await b.sync.recover(server.url, email, words.slice(1).join(" "), "new password long")).toBeNull();
    expect(b.sync.error).toBe("Enter all 24 recovery words.");
    expect(await b.sync.recover(server.url, email, words.join(" "), "short")).toBeNull();
    expect(b.sync.error).toBe("Use a new password of at least 8 characters.");
    expect(b.sync.account).toBeNull();
    await SyncAccount.logIn(new SyncApi(server.url), email, "forgotten password", device);

    // Pasted as the list shows them, numbered, on several lines.
    const pasted = words.map((w, i) => `${i + 1}. ${w}`).join("\n");
    const result = await b.sync.recover(server.url, ` ${email} `, pasted, "new password long");
    expect(b.sync.error).toBeNull();
    expect(result).toEqual({ lostNextKeyProtection: false, nextKeyWithoutRecoveryCopy: false });
    expect(resetNotes(result!)).toEqual([]);
    // Signed in here with the same keys; the old password is gone and the
    // other device signed out.
    expect(b.sync.account?.email).toBe(email);
    expect(b.sync.accountState).toBe("active");
    expect(b64u(b.sync.account!.keys.signPublic)).toBe(keys);
    await expect(SyncAccount.logIn(new SyncApi(server.url), email, "forgotten password", device)).rejects.toMatchObject({ code: "bad_credentials" });
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("signed-out");

    // The vault is still there to connect.
    const remote = await b.sync.remoteVaults();
    expect(remote.map((v) => v.name)).toEqual(["Notes"]);

    // "Did you also lose a device?" Yes: the key replacement runs with the
    // new password as the current one.
    await b.sync.lostDevice("new password long", "third password long");
    expect(b.sync.error).toBeNull();
    expect(b.sync.recoveryWords).toHaveLength(24);
    expect(b64u(b.sync.account!.keys.signPublic)).not.toBe(keys);
    await SyncAccount.logIn(new SyncApi(server.url), email, "third password long", device);
  });

  test("a reset token that ran out says to start again", () => {
    expect(describeError(new SyncApiError(401, "bad_reset_token"))).toBe("The reset took too long. Start again.");
  });

  test("the notes after a reset", () => {
    expect(resetNotes({ lostNextKeyProtection: true, nextKeyWithoutRecoveryCopy: false })).toEqual([
      "Your password is reset. Lost-device protection for your existing vaults is gone; members can confirm your keys by safety code if you ever lose a device.",
    ]);
    expect(resetNotes({ lostNextKeyProtection: false, nextKeyWithoutRecoveryCopy: true })).toEqual([
      "Your password is reset. Protection for a lost device was set up without a recovery copy; reset again with your words later to add one.",
    ]);
  });

  test("an account whose next key has no recovery copy is told its protection is gone", { timeout: 60_000 }, async () => {
    const email = nextEmail("nocopy");
    const { signup, recoveryWords } = await newAccount("first password long");
    await new SyncApi(server.url).signup({ ...signup, nextSignHash: undefined, encNextKey: undefined, encNextKeyRecovery: undefined, email, device });
    // The milestone 2b bootstrap registers a next key the words cannot open.
    await SyncAccount.logIn(new SyncApi(server.url), email, "first password long", device);
    const b = await app("nocopy", {});
    const result = await b.sync.recover(server.url, email, recoveryWords.join(" "), "new password long");
    expect(b.sync.error).toBeNull();
    expect(result?.lostNextKeyProtection).toBe(true);
    expect(resetNotes(result!)).toHaveLength(1);
  });
});
