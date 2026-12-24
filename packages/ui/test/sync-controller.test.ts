import { describe, expect, test, vi } from "vitest";

const idb = vi.hoisted(() => ({ loadConnection: vi.fn(), saveConnection: vi.fn() }));
vi.mock("../src/sync/idb-sync-state", async (real) => ({ ...(await real<object>()), ...idb }));

import { DEFAULT_SYNC_OPTIONS } from "@tessera-notes/sync";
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
