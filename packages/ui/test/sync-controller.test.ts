import { describe, expect, test, vi } from "vitest";

const seenNotices = vi.hoisted(() => new Set<string>());
const idb = vi.hoisted(() => ({
  loadConnection: vi.fn(),
  saveConnection: vi.fn(),
  markKeyNoticeSeen: async (key: string) => {
    if (seenNotices.has(key)) return false;
    seenNotices.add(key);
    return true;
  },
}));
vi.mock("../src/sync/idb-sync-state", async (real) => ({ ...(await real<object>()), ...idb }));
const lib = vi.hoisted(() => {
  /** Stands in for the sync engine: the test emits its events. */
  class FakeEngine {
    static made: FakeEngine[] = [];
    readonly vaultId: string;
    status = { state: "idle", role: "owner", pending: 0, lastSync: null, errors: [] as { path: string; message: string }[] };
    activity = [];
    conflicts = [];
    rejected = [];
    alerts = [];
    keyNotices = [];
    keys = null;
    private listeners = new Map<string, Set<(...a: unknown[]) => void>>();
    constructor(opts: { vaultId: string }) {
      this.vaultId = opts.vaultId;
      FakeEngine.made.push(this);
    }
    on(event: string, cb: (...a: unknown[]) => void) {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event)!.add(cb);
      return () => this.listeners.get(event)!.delete(cb);
    }
    emit(event: string, ...args: unknown[]) {
      for (const cb of this.listeners.get(event) ?? []) cb(...args);
    }
    async start() {}
    async stop() {}
    async syncNow() {}
  }
  return { finishKeyChange: vi.fn(), verifyListedVaults: vi.fn(async () => []), SyncEngine: FakeEngine };
});
vi.mock("@tessera-notes/sync", async (real) => ({ ...(await real<object>()), ...lib }));
const tools = vi.hoisted(() => ({ loadKeyring: vi.fn() }));
vi.mock("../src/sync/keyring-tools", async (real) => ({ ...(await real<object>()), ...tools }));

import { ACCOUNT_SECRET, b64u, DEFAULT_SYNC_OPTIONS, ForeignKeysError, randomBytes, type KeyNotice, type SyncAccount } from "@tessera-notes/sync";
import type { TesseraApp } from "../src/app.svelte";
import { SyncController } from "../src/sync/sync-controller.svelte";

const connection = { serverUrl: "http://127.0.0.1:8484", vaultId: "v1", vaultName: "Notes", options: DEFAULT_SYNC_OPTIONS };

/** An app on a device without a system keystore: nothing to restore a
 * session from. */
function app() {
  return { vaultPath: "/vault", platform: { isMobile: false, os: "linux" }, settingsOpen: false, settingsTab: null } as unknown as TesseraApp;
}

describe("SyncController without a keystore", () => {
  test("a connected folder shows Log in to sync at start, and the status icon opens the login form", async () => {
    idb.loadConnection.mockResolvedValue(connection);
    const a = app();
    const sync = new SyncController(a);
    await sync.init();
    expect(sync.account).toBeNull();
    expect(sync.uiState).toBe("log-in");
    sync.openLogIn();
    expect(a.settingsOpen).toBe(true);
    expect(a.settingsTab).toBe("sync");
    expect(sync.serverUrl).toBe(connection.serverUrl);
  });

  test("a folder that does not sync shows nothing", async () => {
    idb.loadConnection.mockResolvedValue(null);
    const sync = new SyncController(app());
    await sync.init();
    expect(sync.uiState).toBe("off");
  });
});

describe("SyncController key notices", () => {
  const keys = (n: number) => ({ boxPublic: new Uint8Array(32).fill(n), signPublic: new Uint8Array(32).fill(n + 1) });
  const notice: KeyNotice = { userId: "alex", old: keys(1), new: keys(3), at: 1 };

  /** A signed-in account whose key replacement and finishing are stubbed. */
  function signedIn() {
    const notices: string[] = [];
    const secrets = { get: async () => null, set: async () => {}, delete: async () => {} };
    const a = {
      ...app(),
      platform: { isMobile: false, os: "linux", secrets },
      notice: (t: string) => void notices.push(t),
    } as unknown as TesseraApp;
    const account = {
      userId: "me",
      nextSignHash: "hash",
      previousKeys: [],
      api: {
        baseUrl: connection.serverUrl,
        vaults: async () => [{ id: "v1" }],
        members: async () => [{ userId: "alex", email: "alex@example.com", status: "active" }],
      },
      replaceKeys: vi.fn(async () => ({ recoveryWords: Array.from({ length: 24 }, (_, i) => `w${i}`), old: keys(1) })),
      save: vi.fn(async () => {}),
    } as unknown as SyncAccount;
    const sync = new SyncController(a);
    sync.account = account;
    return { sync, notices };
  }

  test("notice shown once", async () => {
    idb.loadConnection.mockResolvedValue(null);
    tools.loadKeyring.mockResolvedValue({ ring: 1, pins: new Map() });
    // Every run of the finishing step reports the same change.
    lib.finishKeyChange.mockImplementation(async (_api, _account, list: KeyNotice[]) => {
      list.push({ ...notice });
      return { pending: 0, warnings: [], notices: list };
    });
    const first = signedIn();
    await first.sync.lostDevice("current password", "new password long");
    await first.sync.lostDevice("new password long", "third password long");
    expect(first.sync.error).toBeNull();
    expect(first.sync.account!.save).toHaveBeenCalledTimes(2);
    expect(lib.finishKeyChange).toHaveBeenCalledTimes(2);
    // Own vaults are pinned with the current keys first.
    expect(lib.verifyListedVaults.mock.invocationCallOrder[0]).toBeLessThan(
      (first.sync.account!.replaceKeys as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!,
    );
    expect(first.sync.keyNotices).toHaveLength(1);
    const [row] = first.sync.keyNotices;
    expect(row).toMatchObject({ userId: "alex", email: "alex@example.com" });
    expect(row!.oldCode).not.toBe(row!.newCode);
    expect(first.notices.filter((t) => t.includes("alex@example.com changed keys after losing a device"))).toHaveLength(1);

    // Seen on this device: not shown again after a restart.
    const again = signedIn();
    await again.sync.lostDevice("current password", "new password long");
    expect(again.sync.keyNotices).toHaveLength(0);
    expect(again.notices.filter((t) => t.includes("changed keys"))).toHaveLength(0);
  });

  test("lostDevice refuses a new password equal to the current one", async () => {
    const { sync } = signedIn();
    await sync.lostDevice("same password long", "same password long");
    expect(sync.error).toBe("The new password must differ from the current one.");
    expect(sync.account!.replaceKeys).not.toHaveBeenCalled();
    expect(sync.recoveryWords).toBeNull();
  });
});

describe("SyncController and the account saved on this device", () => {
  const ALARM = new ForeignKeysError().message;

  /** What a window saves: an account with fresh (random) keys. */
  const saved = (token: string, userId = "me") =>
    JSON.stringify({
      serverUrl: connection.serverUrl,
      token,
      userId,
      deviceId: "d1",
      email: "me@example.com",
      keys: { boxPublic: b64u(randomBytes(32)), boxPrivate: b64u(randomBytes(32)), signPublic: b64u(randomBytes(32)), signPrivate: b64u(randomBytes(64)) },
      nextSignHash: "hash",
      previousKeys: [],
    });

  /** A window of a device whose keystore is `store`, syncing the connected folder. */
  async function window(store: Map<string, string>) {
    const secrets = { get: async (n: string) => store.get(n) ?? null, set: async (n: string, v: string) => void store.set(n, v), delete: async (n: string) => void store.delete(n) };
    const notices: string[] = [];
    const a = {
      ...app(),
      platform: { isMobile: false, os: "linux", secrets },
      notice: (t: string) => void notices.push(t),
      config: { configDir: ".obsidian", changedOnDisk: async () => {} },
    } as unknown as TesseraApp;
    const sync = new SyncController(a);
    await sync.init();
    return { sync, notices };
  }

  type Fake = { status: { state: string; errors: { path: string; message: string }[] }; emit(e: string, ...a: unknown[]): void };
  const engines = () => (lib.SyncEngine as unknown as { made: Fake[] }).made;

  /** The engine stops for keys it does not hold, as the real one does. */
  function foreignKeys(engine: Fake) {
    engine.emit("error", new ForeignKeysError());
    engine.status = { ...engine.status, state: "error", errors: [{ path: "", message: ALARM }] };
    engine.emit("status");
  }

  test("an engine stopped for keys replaced in another window adopts the saved account, with no alarm", async () => {
    idb.loadConnection.mockResolvedValue(connection);
    tools.loadKeyring.mockRejectedValue(new Error("offline"));
    const store = new Map([[ACCOUNT_SECRET, saved("t1")]]);
    const { sync, notices } = await window(store);
    const before = sync.account!;
    const engine = engines().at(-1)!;
    // Another window replaced the keys and saved them.
    store.set(ACCOUNT_SECRET, saved("t1"));

    foreignKeys(engine);
    // Held back while the saved account is read.
    expect(sync.foreignKeys).toBeNull();
    expect(sync.status.errors).toEqual([]);
    await vi.waitFor(() => expect(sync.account).not.toBe(before));
    expect(b64u(sync.account!.keys.signPublic)).toBe(JSON.parse(store.get(ACCOUNT_SECRET)!).keys.signPublic);
    expect(engines().at(-1)).not.toBe(engine);
    expect(sync.foreignKeys).toBeNull();
    expect(sync.uiState).toBe("idle");
    expect(notices.join(" ")).not.toContain(ALARM);
  });

  test("the alarm shows when the saved account still holds the same keys", async () => {
    idb.loadConnection.mockResolvedValue(connection);
    tools.loadKeyring.mockRejectedValue(new Error("offline"));
    const store = new Map([[ACCOUNT_SECRET, saved("t1")]]);
    const { sync } = await window(store);
    const before = sync.account!;
    const engine = engines().at(-1)!;

    foreignKeys(engine);
    await vi.waitFor(() => expect(sync.foreignKeys).toBe(ALARM));
    expect(sync.account).toBe(before);
    expect(sync.status.errors).toEqual([{ path: "", message: ALARM }]);
    expect(engines().at(-1)).toBe(engine);
  });

  test("another account saved by another window: a plain error keeps this window, a refusal asks to log in", async () => {
    idb.loadConnection.mockResolvedValue(connection);
    tools.loadKeyring.mockRejectedValue(new Error("offline"));
    const store = new Map([[ACCOUNT_SECRET, saved("t1")]]);
    const { sync } = await window(store);
    const before = sync.account!;
    const engine = engines().at(-1)!;
    // Another window logged in to another account.
    store.set(ACCOUNT_SECRET, saved("t2", "someone-else"));

    engine.emit("error", new Error("Decryption failed"));
    await new Promise((r) => setTimeout(r, 20));
    expect(sync.account).toBe(before);
    expect(engines().at(-1)).toBe(engine);

    // The server refuses this account's keys: no session of it is saved.
    foreignKeys(engine);
    await vi.waitFor(() => expect(sync.account).toBeNull());
    expect(sync.uiState).toBe("log-in");
    expect(sync.foreignKeys).toBeNull();
  });
});
