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
const lib = vi.hoisted(() => ({ finishKeyChange: vi.fn() }));
vi.mock("@tessera-notes/sync", async (real) => ({ ...(await real<object>()), ...lib }));
const tools = vi.hoisted(() => ({ loadKeyring: vi.fn() }));
vi.mock("../src/sync/keyring-tools", async (real) => ({ ...(await real<object>()), ...tools }));

import { DEFAULT_SYNC_OPTIONS, type KeyNotice, type SyncAccount } from "@tessera-notes/sync";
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
    tools.loadKeyring.mockResolvedValue({ ring: 1 });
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
});
