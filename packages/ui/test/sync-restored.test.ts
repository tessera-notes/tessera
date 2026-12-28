// A server restored from a backup, in the app's controller against a real
// test server: the vault shows the restored message, Reconnect merges without
// overwriting, and a vault the backup lacks can be uploaded as a new one.

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

vi.mock("../src/sync/idb-sync-state", async () => (await import("./helpers/memory-idb")).memoryIdb());

import type { MemoryAdapter } from "@tessera-notes/core";
import { SERVER_RESTORED_MESSAGE, SyncAccount, SyncApi } from "@tessera-notes/sync";
import { RECONNECT_WARNING, RESTORE_HINT, type SyncController } from "../src/sync/sync-controller.svelte";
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

/** Every file's text in the folder, by path (settings files left out). */
async function snapshot(adapter: MemoryAdapter): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string) => {
    const listed = await adapter.list(dir);
    for (const f of listed.files) out[f] = await adapter.read(f);
    for (const d of listed.folders) if (!d.split("/").pop()!.startsWith(".")) await walk(d);
  };
  await walk("/");
  return out;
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

describe("a server restored from a backup", () => {
  test("the reconnect warning asks for word of a restore and says removed members come back", () => {
    expect(RECONNECT_WARNING).toBe(
      "Only reconnect if you know this server was restored from a backup (its admin will have said so). If not, the server may be replaying old data, and reconnecting would accept it. After reconnecting, check the vault's members: a restore brings back members removed since the backup, and owners must remove them again.",
    );
  });

  test("a failed log-in after a restore hints at the earlier password", { timeout: 120_000 }, async () => {
    const email = nextEmail("hint");
    const password = "hint password long";
    const a = await app("hint", { "note.md": "a note\n" });
    await a.sync.signUp(server.url, email, password, "");
    await a.sync.confirmRecoverySaved();
    await a.sync.connectNew("Notes");
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("idle");
    const file = await server.backup();
    // The password changes after the backup, on another device.
    const other = await SyncAccount.logIn(new SyncApi(server.url), email, password, device);
    await other.changePassword(password, "changed password long");

    await server.restore(file);
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("signed-out");
    // The restored server has the password from before.
    await a.sync.logIn(server.url, email, "changed password long");
    expect(a.sync.error).toBe("Wrong email or password.");
    expect(a.sync.restoreHint).toBe(true);
    expect(RESTORE_HINT).toBe("This server was restored from a backup. If you changed your password since, try your earlier password.");
    await a.sync.logIn(server.url, email, password);
    expect(a.sync.error).toBeNull();
    expect(a.sync.restoreHint).toBe(false);
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("idle");

    // Once synced with the restored server, a wrong password is only that.
    await a.sync.logOut();
    await a.sync.logIn(server.url, email, "not the password");
    expect(a.sync.error).toBe("Wrong email or password.");
    expect(a.sync.restoreHint).toBe(false);
  });

  test("restored vault offers reconnect", { timeout: 120_000 }, async () => {
    const email = nextEmail("restored");
    const password = "restored password";
    const a = await app("desk", { "kept.md": "before the backup\n", "same.md": "the same\n" });
    await a.sync.signUp(server.url, email, password, "");
    a.sync.confirmRecoverySaved();
    await a.sync.connectNew("Notes");
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("idle");
    const file = await server.backup();

    // After the backup: edits on this device, and a vault made in another
    // folder of it, which the backup lacks.
    await a.vault.create("new.md", "added after the backup\n");
    await a.vault.modify(a.vault.getFileByPath("kept.md")!, "edited after the backup\n");
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("idle");
    const g = await app("later", { "later.md": "only in the later vault\n" });
    await g.sync.logIn(server.url, email, password);
    await g.sync.connectNew("Later");
    await g.sync.syncNow();
    expect(g.sync.uiState).toBe("idle");
    const laterId = g.sync.connection!.vaultId;

    await server.restore(file);
    // Every session is gone: logging in again finds the server restored.
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("signed-out");
    await a.sync.logIn(server.url, email, password);
    expect(a.sync.error).toBeNull();
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("restored");
    expect(a.sync.status.errors).toEqual([{ path: "", message: SERVER_RESTORED_MESSAGE }]);
    const files = await snapshot(a.adapter);
    expect(files).toMatchObject({ "kept.md": "edited after the backup\n", "new.md": "added after the backup\n" });

    // The vault made after the backup is not on the server any more (its
    // folder reconnects first: a reconnect that starts the keyring over
    // leaves the other folders of this device without the keyring's sign).
    await g.sync.syncNow();
    await g.sync.logIn(server.url, email, password);
    await g.sync.syncNow();
    expect(g.sync.uiState).toBe("restored");
    await g.sync.reconnect();
    expect(g.sync.error).toBeNull();
    expect(g.sync.uiState).toBe("gone");
    expect(await snapshot(g.adapter)).toEqual({ "later.md": "only in the later vault\n" });

    // Uploaded as a new vault, under its name.
    await g.sync.uploadAsNew();
    expect(g.sync.error).toBeNull();
    await g.sync.syncNow();
    expect(g.sync.uiState).toBe("idle");
    expect(g.sync.connection?.vaultId).not.toBe(laterId);
    expect(g.sync.connection?.vaultName).toBe("Later");
    expect(await snapshot(g.adapter)).toEqual({ "later.md": "only in the later vault\n" });
    const check = await SyncAccount.logIn(new SyncApi(server.url), email, password, device);
    expect((await check.api.vaults()).map((v) => v.id)).toContain(g.sync.connection!.vaultId);

    // Reconnect: nothing local is overwritten, and what the server lacks goes up.
    await a.sync.reconnect();
    expect(a.sync.error).toBeNull();
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("idle");
    const after = await snapshot(a.adapter);
    const all = Object.values(after).join("|");
    for (const [path, content] of Object.entries(files)) expect(all, path).toContain(content);
    expect(Object.keys(after).filter((p) => p.startsWith("same"))).toEqual(["same.md"]);
    const notes = (await check.api.vaults()).find((v) => v.id === a.sync.connection!.vaultId)!;
    expect((await check.api.changes(notes.id, 0)).changes.length).toBeGreaterThanOrEqual(3);
    expect((await check.api.vaults()).map((v) => v.id).sort()).toEqual([notes.id, g.sync.connection!.vaultId].sort());
  });

  test("reconnecting starts the keyring over when it went back too", { timeout: 120_000 }, async () => {
    const email = nextEmail("keyring");
    const password = "keyring password";
    const a = await app("desk", { "kept.md": "before the backup\n" });
    await a.sync.signUp(server.url, email, password, "");
    a.sync.confirmRecoverySaved();
    await a.sync.connectNew("Notes");
    await a.sync.syncNow();
    const file = await server.backup();
    await a.vault.create("new.md", "added after the backup\n");
    await a.sync.syncNow();
    // Another folder of this device makes a vault: the keyring's version
    // this device saw goes past the backup's.
    const g = await app("later", { "later.md": "later\n" });
    await g.sync.logIn(server.url, email, password);
    await g.sync.connectNew("Later");
    await g.sync.syncNow();
    await server.restore(file);

    await a.sync.logIn(server.url, email, password);
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("restored");
    await a.sync.reconnect();
    expect(a.sync.error).toBeNull();
    await a.sync.syncNow();
    expect(a.sync.uiState).toBe("idle");
    expect(await snapshot(a.adapter)).toEqual({ "kept.md": "before the backup\n", "new.md": "added after the backup\n" });
  });
});
