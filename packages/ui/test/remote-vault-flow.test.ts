// Opening a synced vault from the start page, against a real test server:
// log in, pick one of the account's vaults, pick a folder, and it joins.

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

vi.mock("../src/sync/idb-sync-state", async () => (await import("./helpers/memory-idb")).memoryIdb());

import { MemoryAdapter } from "@tessera-notes/core";
import { SyncAccount, SyncApi } from "@tessera-notes/sync";
import type { TesseraApp } from "../src/app.svelte";
import type { Platform } from "../src/platform";
import { saveConnection } from "../src/sync/idb-sync-state";
import { RemoteVaultFlow } from "../src/sync/remote-vault-flow.svelte";
import type { SyncController } from "../src/sync/sync-controller.svelte";
import { startServer, type TestServer } from "../../sync/test/helpers/server";
import { appFor, MemorySecrets, nextEmail } from "./helpers/app";

let server: TestServer;
const controllers: SyncController[] = [];
const device = { name: "Check", platform: "test" };
let folders = 0;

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

/** An account with one vault holding a note, made on another device. */
async function ownerWithVault(name: string) {
  const email = nextEmail("owner");
  const password = "owner password long";
  const a = await appFor("owner", { "note.md": "from the owner\n" });
  controllers.push(a.sync);
  await a.sync.signUp(server.url, email, password, "");
  await a.sync.confirmRecoverySaved();
  await a.sync.connectNew(name);
  await a.sync.syncNow();
  return { email, password, vaultId: a.sync.connection!.vaultId };
}

/** A device with no vault open: the start page's flow, with folders that
 * open as vaults in a controller of their own. */
function startPageDevice(folder = `/joined-${++folders}`, openGate?: Promise<void>) {
  const secrets = new MemorySecrets();
  const opened: string[] = [];
  const apps: TesseraApp[] = [];
  const platform = {
    isMobile: false,
    os: "linux",
    deviceName: "Start page",
    secrets,
    pickVaultFolder: async () => folder,
    createAdapter: () => new MemoryAdapter(),
  } as unknown as Platform;
  const flow = new RemoteVaultFlow(platform, {
    current: () => apps.at(-1) ?? null,
    open: async (path: string) => {
      opened.push(path);
      if (openGate) {
        await openGate;
        return null; // the folder could not be opened
      }
      const a = await appFor("joined", {}, path, secrets);
      controllers.push(a.sync);
      (a.app as unknown as { sync: SyncController }).sync = a.sync;
      apps.push(a.app);
      return a.app;
    },
  });
  return { flow, secrets, opened, apps, folder };
}

describe("RemoteVaultFlow", () => {
  test("log in, pick a vault and an empty folder, and it joins", { timeout: 120_000 }, async () => {
    const owner = await ownerWithVault("Shared notes");
    const d = startPageDevice();
    d.flow.start();
    expect(d.flow.step).toBe("server");
    await d.flow.setServer(server.url);
    expect(d.flow.step).toBe("signin");
    await d.flow.signIn("login", owner.email, owner.password, "");
    expect(d.flow.error).toBeNull();
    expect(d.flow.step).toBe("vaults");
    const listed = d.flow.vaults.find((v) => v.id === owner.vaultId);
    expect(listed).toMatchObject({ name: "Shared notes", role: "owner", verified: true });
    d.flow.pick(listed!);
    expect(d.flow.step).toBe("choose");
    await d.flow.chooseFolder();
    expect(d.flow.error).toBeNull();
    expect(d.flow.step).toBe("closed");
    expect(d.opened).toEqual([d.folder]);
    const joined = (d.apps[0] as unknown as { sync: SyncController }).sync;
    expect(joined.connection?.vaultId).toBe(owner.vaultId);
  });

  test("closed after sign-in, nothing opens and the account is kept for next time", { timeout: 120_000 }, async () => {
    const owner = await ownerWithVault("Kept notes");
    const d = startPageDevice();
    d.flow.start();
    await d.flow.setServer(server.url);
    await d.flow.signIn("login", owner.email, owner.password, "");
    expect(d.flow.step).toBe("vaults");
    d.flow.close();
    expect(d.flow.step).toBe("closed");
    expect(d.opened).toEqual([]);
    expect(await SyncAccount.savedServer(d.secrets)).toBe(server.url);
    // Next time the saved account is used without a password.
    d.flow.start();
    await d.flow.setServer(server.url);
    expect(d.flow.step).toBe("vaults");
    expect(d.flow.vaults.some((v) => v.id === owner.vaultId)).toBe(true);
  });

  test("a folder that syncs with another vault is refused", { timeout: 120_000 }, async () => {
    const owner = await ownerWithVault("Refused notes");
    const d = startPageDevice("/taken-folder");
    await saveConnection("/taken-folder", { serverUrl: server.url, vaultId: "another-vault", vaultName: "Other", options: {} } as never);
    d.flow.start();
    await d.flow.setServer(server.url);
    await d.flow.signIn("login", owner.email, owner.password, "");
    d.flow.pick(d.flow.vaults.find((v) => v.id === owner.vaultId)!);
    await d.flow.chooseFolder();
    expect(d.flow.step).toBe("choose");
    expect(d.flow.error).toBe("This folder already syncs with another vault. Choose another folder.");
    expect(d.opened).toEqual([]);
  });

  test("an internet address over plain http is refused", () => {
    const d = startPageDevice();
    d.flow.start();
    void d.flow.setServer("http://example.com");
    expect(d.flow.step).toBe("server");
    expect(d.flow.error).toMatch(/https/);
  });

  test("closed while opening, a failure afterwards does not bring the dialog back", { timeout: 120_000 }, async () => {
    const owner = await ownerWithVault("Closed notes");
    let release!: () => void;
    const d = startPageDevice(undefined, new Promise<void>((ok) => (release = ok)));
    d.flow.start();
    await d.flow.setServer(server.url);
    await d.flow.signIn("login", owner.email, owner.password, "");
    d.flow.pick(d.flow.vaults.find((v) => v.id === owner.vaultId)!);
    const choosing = d.flow.chooseFolder();
    await vi.waitFor(() => expect(d.opened).toHaveLength(1));
    expect(d.flow.step).toBe("working");
    d.flow.close();
    release();
    await choosing;
    expect(d.flow.step).toBe("closed");
    expect(d.flow.error).toBeNull();
  });
});
