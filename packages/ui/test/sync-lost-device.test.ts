// The sync controller against a real test server: replacing keys after a
// lost device, and confirming someone's changed keys by safety code.

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

// IndexedDB is not there in tests: the device's stores live in memory.
vi.mock("../src/sync/idb-sync-state", async () => {
  const { MemorySyncState, MemoryKeyringVersionStore } = await import("@tessera-notes/sync");
  const connections = new Map<string, unknown>();
  const seenVersions = new Map<string, InstanceType<typeof MemoryKeyringVersionStore>>();
  const seenNotices = new Set<string>();
  return {
    loadConnection: async (p: string) => connections.get(p) ?? null,
    saveConnection: async (p: string, c: unknown) => void (c === null ? connections.delete(p) : connections.set(p, c)),
    IdbSyncState: class extends MemorySyncState {
      async forget() {}
    },
    IdbKeyringVersionStore: class {
      private readonly store: InstanceType<typeof MemoryKeyringVersionStore>;
      constructor(userId: string) {
        if (!seenVersions.has(userId)) seenVersions.set(userId, new MemoryKeyringVersionStore());
        this.store = seenVersions.get(userId)!;
      }
      get() {
        return this.store.get();
      }
      set(v: number) {
        return this.store.set(v);
      }
    },
    markKeyNoticeSeen: async (key: string) => {
      if (seenNotices.has(key)) return false;
      seenNotices.add(key);
      return true;
    },
    /** Test only: start the store of shown notices afresh, as on another
     * device. */
    forgetKeyNotices: () => seenNotices.clear(),
  };
});

import { MemoryAdapter, Vault } from "@tessera-notes/core";
import {
  acceptInvite,
  activatePending,
  b64u,
  connectNewVault,
  createInvite,
  createRemoteVault,
  DEFAULT_SYNC_OPTIONS,
  Keyring,
  loadVaultKeys,
  MemorySyncState,
  newAccount,
  randomBytes,
  safetyCode,
  SyncAccount,
  SyncApi,
  ACCOUNT_SECRET,
  PENDING_RECOVERY_SECRET,
  KEYS_UNSETTLED,
  recoveryAuthKey,
  recoveryKeyFromWords,
  type SecretStore,
} from "@tessera-notes/sync";
import type { TesseraApp } from "../src/app.svelte";
import { KEYS_REPLACED_ELSEWHERE, KEYS_TAKEN_FROM_WINDOW, KEYS_UNSAVED, SyncController } from "../src/sync/sync-controller.svelte";
import { startServer, type TestServer } from "../../sync/test/helpers/server";
import { acceptKeyChanges, requestKeyChange } from "../../sync/src/keychange";
import * as idb from "../src/sync/idb-sync-state";

/** The mocked store of notices shown, emptied as on another device. */
const forgetKeyNotices = () => (idb as unknown as { forgetKeyNotices: () => void }).forgetKeyNotices();

class MemorySecrets implements SecretStore {
  private readonly values = new Map<string, string>();
  /** How many of the next writes of the saved account fail, as a keystore
   * can. */
  failSets = 0;
  async get(name: string) {
    return this.values.get(name) ?? null;
  }
  async set(name: string, value: string) {
    if (this.failSets > 0 && name === ACCOUNT_SECRET) {
      this.failSets--;
      throw new Error("The keystore is locked");
    }
    this.values.set(name, value);
  }
  async delete(name: string) {
    this.values.delete(name);
  }
}

let server: TestServer;
const controllers: SyncController[] = [];

beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin password", server.setupCode, { name: "x", platform: "test" });
}, 120_000);
afterEach(() => {
  for (const c of controllers.splice(0)) c.dispose();
});
afterAll(async () => {
  await server?.stop();
});

let apps = 0;
const device = { name: "Check", platform: "test" };
const nextEmail = (who: string) => `${who}${++apps}-${Date.now()}@example.com`;

/** A vault open in the app on a device with a keystore (`secrets`, shared
 * by the windows of one device). */
async function appFor(name: string, secrets = new MemorySecrets(), vaultPath = `/${name}-${++apps}`) {
  const vault = new Vault(new MemoryAdapter({ "Note.md": `from ${name}\n` }));
  await vault.load();
  const notices: string[] = [];
  const app = {
    vault,
    vaultPath,
    name,
    platform: { isMobile: false, os: "linux", deviceName: name, secrets },
    notice: (text: string) => void notices.push(text),
    config: { configDir: ".obsidian", changedOnDisk: async () => {} },
  } as unknown as TesseraApp;
  const sync = new SyncController(app);
  controllers.push(sync);
  await sync.init();
  return { app, sync, secrets, notices };
}

/** Signed up, with this folder connected to a new remote vault. */
async function ownerApp(name: string, password: string) {
  const a = await appFor(name);
  const email = nextEmail(name);
  await a.sync.signUp(server.url, email, password, "");
  a.sync.confirmRecoverySaved();
  await a.sync.connectNew("Team notes");
  expect(a.sync.error).toBeNull();
  return { ...a, email };
}

describe("SyncController with a server", () => {
  test("lostDevice replaces keys and finishes", { timeout: 60_000 }, async () => {
    const a = await ownerApp("owner", "first password long");
    // The lost device, which also made a vault this folder does not sync.
    const lost = await SyncAccount.logIn(new SyncApi(server.url), a.email, "first password long", { name: "Lost phone", platform: "test" });
    const elsewhere = new Vault(new MemoryAdapter({ "Other.md": "other\n" }));
    await elsewhere.load();
    const made = await connectNewVault({
      vault: elsewhere,
      api: lost.api,
      account: lost,
      keyring: await Keyring.load(lost.api, lost),
      state: new MemorySyncState(),
      deviceName: "Lost phone",
      options: DEFAULT_SYNC_OPTIONS,
      name: "Elsewhere",
    });
    await made.engine.stop();
    const before = b64u(a.sync.account!.keys.signPublic);

    await a.sync.lostDevice("first password long", "second password long");
    expect(a.sync.error).toBeNull();
    expect(a.sync.recoveryWords).toHaveLength(24);
    const account = a.sync.account!;
    expect(b64u(account.keys.signPublic)).not.toBe(before);
    // Saved for the next start.
    const restored = await SyncAccount.restore(new SyncApi(server.url), a.secrets);
    expect(b64u(restored!.keys.signPublic)).toBe(b64u(account.keys.signPublic));
    // The lost device is signed out.
    await expect(lost.api.vaults()).rejects.toMatchObject({ status: 401 });
    // Every vault moved to the new keys, the unconnected one too.
    const ring = await Keyring.load(account.api, account);
    const vaults = await account.api.vaults();
    expect(vaults).toHaveLength(2);
    for (const v of vaults) {
      const keys = await loadVaultKeys(account.api, account, v.id, ring.pinFor(v.id));
      expect(keys.awaitingRekey).toBeFalsy();
      expect(b64u(keys.members.get(account.userId)!.signPublic)).toBe(b64u(account.keys.signPublic));
    }
    // This folder keeps syncing.
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("idle");
    expect(a.sync.vaultKeys?.awaitingRekey).toBeFalsy();
    // The new password logs in.
    await SyncAccount.logIn(new SyncApi(server.url), a.email, "second password long", device);
  });

  test("logging in with the password commits the next key in every vault of an account from before next keys", { timeout: 60_000 }, async () => {
    // An account from before next keys, with a vault of its own connected
    // nowhere and one it edits, owned by someone else.
    const email = nextEmail("old");
    const password = "old account password";
    const { signup } = await newAccount(password);
    await new SyncApi(server.url).signup({ ...signup, nextSignHash: undefined, encNextKey: undefined, encNextKeyRecovery: undefined, email, device });
    const refusing: typeof fetch = async (input, init) =>
      String(input).endsWith("/auth/next-key")
        ? new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Content-Type": "application/json" } })
        : fetch(input, init);
    const old = await SyncAccount.logIn(new SyncApi(server.url, refusing), email, password, device);
    expect(old.nextSignHash).toBeNull();
    const own = await createRemoteVault(old.api, old, "Own");
    const { account: other } = await SyncAccount.signUp(new SyncApi(server.url), nextEmail("other"), "other password long", undefined, device);
    const theirs = await createRemoteVault(other.api, other, "Theirs");
    const otherRing = await Keyring.load(other.api, other);
    otherRing.pinOwnVault(theirs.vaultId, other);
    await otherRing.save();
    const theirKeys = () => loadVaultKeys(other.api, other, theirs.vaultId, otherRing.pinFor(theirs.vaultId));
    const link = await createInvite(other.api, other, otherRing, theirs.keys, "Theirs", "editor");
    await acceptInvite(old.api, old, await Keyring.load(old.api, old), link);
    expect((await activatePending(other.api, other, otherRing, await theirKeys())).activated).toBe(1);

    const a = await appFor("old");
    await a.sync.logIn(server.url, email, password);
    expect(a.sync.error).toBeNull();
    const hash = a.sync.account!.nextSignHash;
    expect(hash).toBeTruthy();
    // In the background: its own vault gets its commit-next, and the owner
    // of the other is asked for one.
    await vi.waitFor(
      async () => {
        const keys = await loadVaultKeys(old.api, old, own.vaultId);
        expect(keys.members.get(old.userId)!.nextSignHash).toBe(hash);
      },
      { timeout: 15_000, interval: 300 },
    );
    await vi.waitFor(
      async () => expect(await other.api.keyChanges(theirs.vaultId)).toMatchObject([{ userId: old.userId, kind: "commit-next" }]),
      { timeout: 15_000, interval: 300 },
    );
    expect((await acceptKeyChanges(other.api, other, otherRing, await theirKeys(), [])).warnings).toEqual([]);
    expect((await theirKeys()).members.get(old.userId)!.nextSignHash).toBe(hash);
  });

  test("lostDevice with a wrong current password says so and changes nothing", { timeout: 60_000 }, async () => {
    const a = await ownerApp("owner", "first password long");
    const before = b64u(a.sync.account!.keys.signPublic);
    await a.sync.lostDevice("not the password", "second password long");
    expect(a.sync.error).toBe("The current password is wrong.");
    expect(a.sync.recoveryWords).toBeNull();
    expect(b64u(a.sync.account!.keys.signPublic)).toBe(before);
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("idle");
  });

  test("lostDevice pins own vaults the keyring does not name yet, so they move too", { timeout: 60_000 }, async () => {
    const a = await ownerApp("owner", "first password long");
    // An own vault made before keyrings recorded them: no pin anywhere.
    const account = a.sync.account!;
    const { vaultId } = await createRemoteVault(account.api, account, "Unpinned");
    expect((await Keyring.load(account.api, account)).pinFor(vaultId)).toBeUndefined();

    await a.sync.lostDevice("first password long", "second password long");
    expect(a.sync.error).toBeNull();
    expect(a.sync.sharingWarnings).toEqual([]);
    const now = a.sync.account!;
    const ring = await Keyring.load(now.api, now);
    const keys = await loadVaultKeys(now.api, now, vaultId, ring.pinFor(vaultId));
    expect(keys.awaitingRekey).toBeFalsy();
    expect(b64u(keys.ownerSignPublic)).toBe(b64u(now.keys.signPublic));
  });

  test("confirming replaces the pin and the next activation succeeds", { timeout: 60_000 }, async () => {
    const a = await ownerApp("owner", "owner password long");
    const { account: b } = await SyncAccount.signUp(new SyncApi(server.url), nextEmail("member"), "member password long", undefined, device);
    // Another of the owner's devices pinned other keys for B earlier.
    const outside = await SyncAccount.logIn(new SyncApi(server.url), a.email, "owner password long", device);
    const earlier = { boxPublic: randomBytes(32), signPublic: randomBytes(32) };
    const ring = await Keyring.load(outside.api, outside);
    ring.replacePin(b.userId, earlier, "safety-code");
    await ring.save();

    const link = await a.sync.createInviteLink("editor");
    expect(link).toMatch(/^tessera:\/\/invite\?/);
    await acceptInvite(b.api, b, await Keyring.load(b.api, b), link!);
    await a.sync.syncNow();
    await vi.waitFor(() => expect(a.sync.sharingWarnings.some((w) => w.confirm)).toBe(true), { timeout: 10_000 });
    const warning = a.sync.sharingWarnings.find((w) => w.confirm)!;
    expect(warning.message).toContain(b.email);
    expect(warning.oldCode).toBe(safetyCode(earlier.boxPublic, earlier.signPublic));
    expect(warning.newCode).toBe(safetyCode(b.keys.boxPublic, b.keys.signPublic));
    expect(a.sync.vaultKeys!.members.has(b.userId)).toBe(false);

    await a.sync.confirmKeys(warning);
    expect(a.sync.error).toBeNull();
    const pin = (await Keyring.load(outside.api, outside)).pins.get(b.userId)!;
    expect(pin.via).toBe("safety-code");
    expect(b64u(pin.signPublic)).toBe(b64u(b.keys.signPublic));
    expect(a.sync.sharingWarnings).not.toContain(warning);
    // The confirmation syncs again, and that sync adds B.
    await vi.waitFor(
      async () => {
        if (a.sync.vaultKeys?.members.get(b.userId)?.role !== "editor") await a.sync.syncNow();
        expect(a.sync.vaultKeys?.members.get(b.userId)?.role).toBe("editor");
      },
      { timeout: 15_000, interval: 500 },
    );
  });

  test("every device of the account shows a member's key change once", { timeout: 90_000 }, async () => {
    const a = await ownerApp("owner", "owner password long");
    const vaultId = a.sync.connection!.vaultId;
    const { account: b } = await SyncAccount.signUp(new SyncApi(server.url), nextEmail("member"), "member password long", undefined, device);
    await acceptInvite(b.api, b, await Keyring.load(b.api, b), (await a.sync.createInviteLink("editor"))!);
    await vi.waitFor(
      async () => {
        await a.sync.syncNow();
        expect(a.sync.vaultKeys?.members.get(b.userId)?.role).toBe("editor");
      },
      { timeout: 15_000, interval: 500 },
    );
    const old = safetyCode(b.keys.boxPublic, b.keys.signPublic);
    await b.replaceKeys("member password long", "member new password long");
    const now = safetyCode(b.keys.boxPublic, b.keys.signPublic);
    await requestKeyChange(b.api, b, await loadVaultKeys(b.api, b, vaultId, (await Keyring.load(b.api, b)).pinFor(vaultId)));
    const changed = (notices: string[]) => notices.filter((n) => n.includes("changed keys after losing a device"));
    // The laptop accepts the change: its pin moves, and it shows the notice.
    await vi.waitFor(
      async () => {
        await a.sync.syncNow();
        expect(changed(a.notices)).toHaveLength(1);
      },
      { timeout: 15_000, interval: 500 },
    );
    const row = { userId: b.userId, email: b.email, oldCode: old, newCode: now };
    expect(a.sync.keyNotices).toMatchObject([row]);

    // The owner's other devices, each with a store of notices of its own
    // (the mocked one is shared, so it starts afresh for each), find the
    // change in the keyring: a phone that syncs the vault, and a tablet only
    // signed in. (Signed in only now: on a real device a notice the shared
    // store already holds would never be shown.)
    forgetKeyNotices();
    const phone = await appFor("phone");
    await phone.sync.logIn(server.url, a.email, "owner password long");
    await phone.sync.connectExisting((await phone.sync.remoteVaults()).find((v) => v.id === vaultId)!);
    expect(phone.sync.error).toBeNull();
    await phone.sync.syncNow();
    await vi.waitFor(() => expect(changed(phone.notices)).toHaveLength(1), { timeout: 5_000 });
    expect(phone.sync.keyNotices).toMatchObject([row]);
    forgetKeyNotices();
    const tablet = await appFor("tablet");
    await tablet.sync.logIn(server.url, a.email, "owner password long");
    await tablet.sync.remoteVaults();
    await vi.waitFor(() => expect(changed(tablet.notices)).toHaveLength(1), { timeout: 5_000 });
    expect(tablet.sync.keyNotices).toMatchObject([row]);

    // Once on each.
    await phone.sync.syncNow();
    await phone.sync.remoteVaults();
    await tablet.sync.remoteVaults();
    await a.sync.syncNow();
    await new Promise((r) => setTimeout(r, 300));
    for (const d of [a, phone, tablet]) expect(changed(d.notices)).toHaveLength(1);
    expect(phone.sync.keyNotices).toHaveLength(1);
  });

  test("a window adopts keys replaced in another window without raising the alarm", { timeout: 60_000 }, async () => {
    const a = await ownerApp("first", "first password long");
    // A second window on the same device, syncing another vault of the account.
    const b = await appFor("second", a.secrets);
    expect(b.sync.account?.userId).toBe(a.sync.account!.userId);
    await b.sync.connectNew("Other notes");
    expect(b.sync.error).toBeNull();
    const old = b.sync.account!;

    await a.sync.lostDevice("first password long", "second password long");
    expect(a.sync.error).toBeNull();
    const replaced = b64u(a.sync.account!.keys.signPublic);

    // B's next syncs find the change and take the saved account.
    await vi.waitFor(
      async () => {
        await b.sync.syncNow();
        expect(b.sync.account).not.toBe(old);
        expect(b.sync.uiState).toBe("idle");
      },
      { timeout: 20_000, interval: 300 },
    );
    expect(b64u(b.sync.account!.keys.signPublic)).toBe(replaced);
    expect(b.sync.foreignKeys).toBeNull();
    expect(b.sync.status.errors).toEqual([]);
    expect(b.notices.join(" ")).not.toMatch(/compromised/);
    expect(b.sync.vaultKeys?.awaitingRekey).toBeFalsy();
    // And keeps syncing with the new keys.
    await b.app.vault.create("After.md", "after\n");
    await vi.waitFor(async () => {
      await b.sync.syncNow();
      expect(b.sync.status.pending).toBe(0);
    }, { timeout: 10_000, interval: 300 });
    expect(b.sync.uiState).toBe("idle");
  });

  test("new recovery words in a window with stale keys are refused, and the window takes the saved keys", { timeout: 60_000 }, async () => {
    const a = await ownerApp("first", "first password long");
    // A second window on the same device, which keeps the old keys in memory.
    const b = await appFor("second", a.secrets);
    await a.sync.lostDevice("first password long", "second password long");
    expect(a.sync.error).toBeNull();
    const aWords = a.sync.recoveryWords!;
    const replaced = b64u(a.sync.account!.keys.signPublic);
    const works = (words: string[]) =>
      new SyncApi(server.url)
        .recoverStart(a.email, recoveryAuthKey(recoveryKeyFromWords(words)))
        .then(() => true)
        .catch(() => false);

    expect(await b.sync.makeNewRecoveryWords("second password long")).toBe(false);
    expect(b.sync.recoveryError).toBe(KEYS_TAKEN_FROM_WINDOW);
    expect(b.sync.newRecoveryWords).toBeNull();
    expect(b64u(b.sync.account!.keys.signPublic)).toBe(replaced);
    expect(await works(aWords)).toBe(true);

    // Again, now for the keys the server holds.
    expect(await b.sync.makeNewRecoveryWords("second password long")).toBe(true);
    const words = b.sync.newRecoveryWords!;
    expect(await works(aWords)).toBe(false);
    const reset = await SyncAccount.recover(new SyncApi(server.url), a.email, words, "third password long", device);
    expect(b64u(reset.keys.signPublic)).toBe(replaced);
  });

  test("new recovery words after a key replacement whose answer was lost wait for it, then take its keys", { timeout: 60_000 }, async () => {
    const a = await ownerApp("owner", "first password long");
    const before = b64u(a.sync.account!.keys.signPublic);
    // The server takes the replacement, its answer never arrives, and
    // neither does the answer to the check that follows.
    const real = globalThis.fetch;
    let meDown = true;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/me") && meDown) throw new TypeError("fetch failed");
      const res = await real(input, init);
      if (url.endsWith("/auth/keys")) throw new TypeError("fetch failed");
      return res;
    });
    try {
      await a.sync.lostDevice("first password long", "second password long");
      expect(a.sync.error).not.toBeNull();
      expect(b64u(a.sync.account!.keys.signPublic)).toBe(before);
      expect(await a.sync.makeNewRecoveryWords("second password long")).toBe(false);
      expect(a.sync.recoveryError).toBe(KEYS_UNSETTLED);
      expect(a.sync.newRecoveryWords).toBeNull();
      meDown = false;
      expect(await a.sync.makeNewRecoveryWords("second password long")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    // The replacement's keys are this account's now, stored, and the vault
    // moved to them: sync goes on.
    const me = await a.sync.account!.api.me();
    expect(b64u(a.sync.account!.keys.signPublic)).not.toBe(before);
    expect(me.signPublic).toBe(b64u(a.sync.account!.keys.signPublic));
    expect(b64u((await SyncAccount.restore(new SyncApi(server.url), a.secrets))!.keys.signPublic)).toBe(me.signPublic);
    await vi.waitFor(
      async () => {
        await a.sync.syncNow();
        expect(a.sync.uiState).toBe("idle");
      },
      { timeout: 20_000, interval: 300 },
    );
    expect(a.sync.foreignKeys).toBeNull();
    expect(a.sync.vaultKeys?.awaitingRekey).toBeFalsy();
    const reset = await SyncAccount.recover(new SyncApi(server.url), a.email, a.sync.newRecoveryWords!, "third password long", device);
    expect(b64u(reset.keys.signPublic)).toBe(me.signPublic);
  });

  test("a window whose saved session is gone asks to log in instead of raising the alarm", { timeout: 60_000 }, async () => {
    const a = await ownerApp("first", "first password long");
    const b = await appFor("second", a.secrets);
    await b.sync.connectNew("Other notes");
    // The first window replaces the keys, then logs out: nothing is saved.
    await a.sync.lostDevice("first password long", "second password long");
    await a.sync.logOut();
    await vi.waitFor(
      async () => {
        await b.sync.syncNow();
        expect(b.sync.uiState).toBe("log-in");
      },
      { timeout: 20_000, interval: 300 },
    );
    expect(b.sync.account).toBeNull();
    expect(b.sync.foreignKeys).toBeNull();
    expect(b.notices.join(" ")).not.toMatch(/compromised/);
  });

  test("a start with stored keys the server no longer holds asks to log in instead of syncing", { timeout: 60_000 }, async () => {
    const a = await ownerApp("owner", "first password long");
    // The keys were replaced, but this device kept the old ones (its
    // session survives the replacement), and the app starts again.
    a.secrets.failSets = 1;
    await a.sync.lostDevice("first password long", "second password long");
    expect(a.sync.keysUnsaved).toBe(true);
    a.sync.dispose();
    // Without the new keys kept pending (as an app from before kept them).
    await a.secrets.delete(PENDING_RECOVERY_SECRET);
    const again = await appFor("owner", a.secrets, a.app.vaultPath);
    expect(again.sync.connection).not.toBeNull();
    expect(again.sync.account).toBeNull();
    expect(again.sync.uiState).toBe("log-in");
    expect(again.sync.error).toBe(KEYS_REPLACED_ELSEWHERE);
    expect(again.sync.foreignKeys).toBeNull();
    expect(again.notices.join(" ")).not.toMatch(/compromised/);

    // The new password logs in and syncs.
    await again.sync.logIn(server.url, a.email, "second password long");
    expect(again.sync.error).toBeNull();
    await again.sync.syncNow();
    expect(again.sync.uiState).toBe("idle");
  });

  test("a start after the new keys went unstored takes them from the pending keys and shows the words", { timeout: 60_000 }, async () => {
    const a = await ownerApp("owner", "first password long");
    a.secrets.failSets = 1;
    await a.sync.lostDevice("first password long", "second password long");
    expect(a.sync.keysUnsaved).toBe(true);
    const words = a.sync.recoveryWords;
    expect(words).toHaveLength(24);
    const replaced = b64u(a.sync.account!.keys.signPublic);
    a.sync.dispose();
    const again = await appFor("owner", a.secrets, a.app.vaultPath);
    expect(again.sync.error).toBeNull();
    expect(b64u(again.sync.account!.keys.signPublic)).toBe(replaced);
    // Stored now, and the words are shown until confirmed.
    expect(b64u((await SyncAccount.restore(new SyncApi(server.url), a.secrets))!.keys.signPublic)).toBe(replaced);
    expect(again.sync.recoveryWords).toEqual(words);
    again.sync.confirmRecoverySaved();
    await expect.poll(() => a.secrets.get(PENDING_RECOVERY_SECRET)).toBeNull();
    await again.sync.syncNow();
    expect(again.sync.uiState).toBe("idle");
  });

  test("new recovery words whose answer was lost show as unverified, never as the account's", { timeout: 60_000 }, async () => {
    const a = await ownerApp("owner", "first password long");
    const dropping: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (String(input).endsWith("/auth/recovery/replace")) throw new TypeError("fetch failed");
      return res;
    };
    const lossy = (await SyncAccount.restore(new SyncApi(server.url, dropping), a.secrets))!;
    await expect(lossy.recoveryReplace("first password long", a.secrets)).rejects.toMatchObject({ code: "network" });
    a.sync.dispose();
    const again = await appFor("owner", a.secrets, a.app.vaultPath);
    expect(again.sync.recoveryWords).toBeNull();
    expect(again.sync.unverifiedRecoveryWords).toHaveLength(24);
    await again.sync.logOut();
    expect(again.sync.unverifiedRecoveryWords).toBeNull();
    expect(await a.secrets.get(PENDING_RECOVERY_SECRET)).toBeNull();
  });

  test("a failed save of the new keys stops there, and Try again saves them and finishes", { timeout: 60_000 }, async () => {
    const a = await ownerApp("owner", "first password long");
    // An owned vault this folder does not sync, made on the lost device.
    const lost = await SyncAccount.logIn(new SyncApi(server.url), a.email, "first password long", { name: "Lost phone", platform: "test" });
    const elsewhere = new Vault(new MemoryAdapter({ "Other.md": "other\n" }));
    await elsewhere.load();
    const made = await connectNewVault({
      vault: elsewhere,
      api: lost.api,
      account: lost,
      keyring: await Keyring.load(lost.api, lost),
      state: new MemorySyncState(),
      deviceName: "Lost phone",
      options: DEFAULT_SYNC_OPTIONS,
      name: "Elsewhere",
    });
    await made.engine.stop();
    const before = b64u(a.sync.account!.keys.signPublic);

    a.secrets.failSets = 1;
    await a.sync.lostDevice("first password long", "second password long");
    expect(a.sync.error).toBe(KEYS_UNSAVED);
    expect(a.sync.keysUnsaved).toBe(true);
    // The words stay shown until confirmed.
    expect(a.sync.recoveryWords).toHaveLength(24);
    // Nothing moved and nothing syncs while the old keys are the stored ones.
    expect(a.sync.uiState).toBe("off");
    const stored = await SyncAccount.restore(new SyncApi(server.url), a.secrets);
    expect(b64u(stored!.keys.signPublic)).toBe(before);
    const account = a.sync.account!;
    const ring = async () => Keyring.load(account.api, account);
    let pins = await ring();
    for (const v of await account.api.vaults()) {
      expect((await loadVaultKeys(account.api, account, v.id, pins.pinFor(v.id))).awaitingRekey).toBe(true);
    }

    await a.sync.saveNewKeys();
    expect(a.sync.error).toBeNull();
    expect(a.sync.keysUnsaved).toBe(false);
    expect(a.sync.recoveryWords).toHaveLength(24);
    const saved = await SyncAccount.restore(new SyncApi(server.url), a.secrets);
    expect(b64u(saved!.keys.signPublic)).toBe(b64u(account.keys.signPublic));
    pins = await ring();
    for (const v of await account.api.vaults()) {
      expect((await loadVaultKeys(account.api, account, v.id, pins.pinFor(v.id))).awaitingRekey).toBeFalsy();
    }
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("idle");
  });
});
