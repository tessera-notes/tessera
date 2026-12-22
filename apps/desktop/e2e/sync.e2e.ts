// End-to-end tests for sync milestone 1.

import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { type ElectronApplication, type Page, _electron as electron } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startServer, type TestServer } from "../../../packages/sync/test/helpers/server";
import { SyncAccount } from "../../../packages/sync/src/account";
import { SyncApi } from "../../../packages/sync/src/api";

const APP_DIR = path.resolve(__dirname, "..");
const ELECTRON = createRequire(import.meta.url)("electron") as string;

let vault: string;
let userData: string;
let app: ElectronApplication;
let win: Page;

async function launch() {
  app = await electron.launch({
    args: [APP_DIR],
    executablePath: ELECTRON,
    env: { ...process.env, TESSERA_OPEN_VAULT: vault, TESSERA_USER_DATA: userData },
  });
  win = await app.firstWindow();
  await win.waitForSelector(".nav-files-container");
}

const invoke = (channel: string, ...args: unknown[]) =>
  win.evaluate(
    ([c, a]) => (window as unknown as { require(m: string): typeof import("electron") }).require("electron").ipcRenderer.invoke(c as string, ...(a as unknown[])),
    [channel, args] as const,
  );

beforeEach(async () => {
  vault = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-sync-vault-"));
  userData = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-sync-userdata-"));
  await fsp.writeFile(path.join(vault, "Note.md"), "hello\n");
});

afterEach(async () => {
  await app?.close();
  await fsp.rm(vault, { recursive: true, force: true });
  await fsp.rm(userData, { recursive: true, force: true });
});

describe("secret storage", () => {
  test("secrets survive a restart", async () => {
    await launch();
    const available = (await invoke("secret:available")) as boolean;
    if (!available) {
      // No system keystore here: the app must not store secrets at all.
      expect(await invoke("secret:set", "tessera-sync-account", "x").catch(() => "refused")).toBe("refused");
      return;
    }
    await invoke("secret:set", "tessera-sync-account", "the secret value");
    await app.close();
    await launch();
    expect(await invoke("secret:get", "tessera-sync-account")).toBe("the secret value");
    const onDisk = await fsp.readFile(path.join(userData, "secrets", "tessera-sync-account"));
    expect(onDisk.toString("latin1")).not.toContain("the secret value");
    await invoke("secret:delete", "tessera-sync-account");
    expect(await invoke("secret:get", "tessera-sync-account")).toBeNull();
    expect(await invoke("secret:get", "../escape").catch(() => "refused")).toBe("refused");
  });
});

// ----- sync in the app -----

interface Instance {
  app: ElectronApplication;
  win: Page;
  vault: string;
  userData: string;
}

const instances: Instance[] = [];
let server: TestServer;

beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server?.stop();
});
afterEach(async () => {
  for (const i of instances.splice(0)) {
    await i.app.close().catch(() => {});
    await fsp.rm(i.vault, { recursive: true, force: true });
    await fsp.rm(i.userData, { recursive: true, force: true });
  }
});

async function instance(files: Record<string, string> = {}): Promise<Instance> {
  const v = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-sync-v-"));
  const u = await fsp.mkdtemp(path.join(os.tmpdir(), "tessera-sync-u-"));
  for (const [rel, text] of Object.entries(files)) await fsp.writeFile(path.join(v, rel), text);
  const a = await electron.launch({
    args: [APP_DIR],
    executablePath: ELECTRON,
    env: { ...process.env, TESSERA_OPEN_VAULT: v, TESSERA_USER_DATA: u },
  });
  const w = await a.firstWindow();
  await w.setViewportSize({ width: 1300, height: 800 });
  await w.waitForSelector(".nav-files-container");
  const inst = { app: a, win: w, vault: v, userData: u };
  instances.push(inst);
  return inst;
}

async function openSyncSettings(w: Page) {
  await w.keyboard.press("Control+,");
  await w.click(".vertical-tab-nav-item:has-text('Sync')");
  await w.waitForSelector(".sync-settings");
}

let emails = 0;
const nextEmail = () => `e2e${++emails}-${Date.now()}@example.com`;

/** Sign up; the first account on the server spends the setup code. */
async function signUp(w: Page, email: string, password = "e2e password long") {
  await openSyncSettings(w);
  await w.fill(".sync-settings input[name=server]", server.url);
  await w.click(".sync-auth-mode button:has-text('Create account')");
  await w.fill(".sync-settings input[name=email]", email);
  await w.fill(".sync-settings input[name=password]", password);
  if (server.setupCode && emails === 1) await w.fill(".sync-settings input[name=setupCode]", server.setupCode);
  await w.click(".sync-settings .sync-submit");
  await w.waitForSelector(".sync-recovery-words");
}

async function confirmRecovery(w: Page) {
  await w.check(".sync-settings input[name=recoverySaved]");
  await w.click(".sync-settings .sync-continue");
  await w.waitForSelector(".sync-connect");
}

async function logIn(w: Page, email: string, password = "e2e password long") {
  await openSyncSettings(w);
  await w.fill(".sync-settings input[name=server]", server.url);
  await w.click(".sync-auth-mode button:has-text('Log in')");
  await w.fill(".sync-settings input[name=email]", email);
  await w.fill(".sync-settings input[name=password]", password);
  await w.click(".sync-settings .sync-submit");
  await w.waitForSelector(".sync-connect");
}

const syncState = (w: Page) => w.getAttribute(".status-bar .sync-status", "data-state");

async function waitFor(fn: () => Promise<boolean>, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
}

const fileExists = (p: string) =>
  fsp.access(p).then(
    () => true,
    () => false,
  );

describe("sync in the app", () => {
  test("sign up shows recovery words and needs the checkbox", async () => {
    const a = await instance({ "Note.md": "hi\n" });
    await signUp(a.win, nextEmail());
    expect(await a.win.locator(".sync-recovery-words li").count()).toBe(24);
    expect(await a.win.isDisabled(".sync-settings .sync-continue")).toBe(true);
    await confirmRecovery(a.win);
    await expect(a.win.isVisible(".sync-recovery-words")).resolves.toBe(false);
  });

  test("the app refuses a plain http server address on the internet", async () => {
    const a = await instance();
    await openSyncSettings(a.win);
    await a.win.fill(".sync-settings input[name=server]", "http://sync.example.com");
    await a.win.click(".sync-auth-mode button:has-text('Log in')");
    await a.win.fill(".sync-settings input[name=email]", "x@example.com");
    await a.win.fill(".sync-settings input[name=password]", "whatever pw");
    await a.win.click(".sync-settings .sync-submit");
    await a.win.waitForSelector(".sync-settings .sync-error:has-text('https')");
  });

  test("two app instances on different folders sync a new note within 5 seconds", async () => {
    const email = nextEmail();
    const a = await instance({ "Start.md": "start\n" });
    await signUp(a.win, email);
    await confirmRecovery(a.win);
    await a.win.fill(".sync-connect input[name=vaultName]", "Shared notes");
    await a.win.click(".sync-connect button:has-text('Create remote vault')");
    await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "A idle");

    const b = await instance();
    await logIn(b.win, email);
    await b.win.click(".sync-remote-vault:has-text('Shared notes') button:has-text('Connect')");
    await waitFor(() => fileExists(path.join(b.vault, "Start.md")), 10_000, "Start.md on B");
    await waitFor(async () => (await syncState(b.win)) === "idle", 10_000, "B idle");

    await fsp.writeFile(path.join(a.vault, "From A.md"), "written on A\n");
    const t0 = Date.now();
    await waitFor(() => fileExists(path.join(b.vault, "From A.md")), 5_000, "From A.md on B");
    console.log(`note reached the other instance in ${Date.now() - t0} ms`);
    expect(await fsp.readFile(path.join(b.vault, "From A.md"), "utf8")).toBe("written on A\n");
  });

  test("the status icon shows offline when the server stops and syncing resumes when it returns", async () => {
    const a = await instance({ "Start.md": "start\n" });
    await signUp(a.win, nextEmail());
    await confirmRecovery(a.win);
    await a.win.click(".sync-connect button:has-text('Create remote vault')");
    await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "idle");
    await a.win.keyboard.press("Escape");
    await server.stop();
    await waitFor(async () => (await syncState(a.win)) === "offline", 15_000, "offline");
    await fsp.writeFile(path.join(a.vault, "Offline.md"), "made offline\n");
    await server.restart();
    await waitFor(async () => (await syncState(a.win)) === "idle", 20_000, "idle again");
    await a.win.click(".status-bar .sync-status");
    await a.win.waitForSelector(".sync-panel");
    await waitFor(async () => (await a.win.locator(".sync-panel .sync-activity:has-text('Offline.md')").count()) > 0, 10_000, "Offline.md uploaded");
  });

  test("opened while the server is down, the app shows offline and syncs once it is back", async () => {
    const a = await instance({ "Start.md": "start\n" });
    await signUp(a.win, nextEmail());
    await confirmRecovery(a.win);
    await a.win.click(".sync-connect button:has-text('Create remote vault')");
    await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "idle");
    await a.app.close();
    await server.stop();
    await fsp.writeFile(path.join(a.vault, "While closed.md"), "made while closed\n");
    a.app = await electron.launch({
      args: [APP_DIR],
      executablePath: ELECTRON,
      env: { ...process.env, TESSERA_OPEN_VAULT: a.vault, TESSERA_USER_DATA: a.userData },
    });
    a.win = await a.app.firstWindow();
    await a.win.waitForSelector(".nav-files-container");
    await waitFor(async () => (await syncState(a.win)) === "offline", 15_000, "offline after start");
    await server.restart();
    await waitFor(async () => (await syncState(a.win)) === "idle", 30_000, "idle once back");
    await a.win.click(".status-bar .sync-status");
    await waitFor(async () => (await a.win.locator(".sync-panel .sync-activity:has-text('While closed.md')").count()) > 0, 10_000, "uploaded");
  });

  test("after the password changes elsewhere, logging in again runs one clean sync", async () => {
    const email = nextEmail();
    const a = await instance({ "Start.md": "start\n" });
    await signUp(a.win, email, "first password long");
    await confirmRecovery(a.win);
    await a.win.click(".sync-connect button:has-text('Create remote vault')");
    await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "idle");
    await a.win.keyboard.press("Escape");
    const other = await SyncAccount.logIn(new SyncApi(server.url), email, "first password long", { name: "Other", platform: "test" });
    await other.changePassword("first password long", "second password long");
    await a.win.click(".status-bar .sync-status");
    await a.win.click(".sync-panel button:has-text('Sync now')");
    await waitFor(async () => (await syncState(a.win)) === "signed-out", 10_000, "signed out");
    await a.win.click(".sync-panel [aria-label=Close]");
    await openSyncSettings(a.win);
    await a.win.waitForSelector(".sync-settings input[name=password]");
    await a.win.fill(".sync-settings input[name=server]", server.url);
    await a.win.fill(".sync-settings input[name=email]", email);
    await a.win.fill(".sync-settings input[name=password]", "second password long");
    await a.win.click(".sync-settings .sync-submit");
    await waitFor(async () => (await syncState(a.win)) === "idle", 10_000, "idle after login");
    await a.win.keyboard.press("Escape");
    await fsp.writeFile(path.join(a.vault, "After login.md"), "after\n");
    const seen = new Set<string>();
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      seen.add(String(await syncState(a.win)));
      await new Promise((r) => setTimeout(r, 100));
    }
    expect([...seen]).not.toContain("signed-out");
  });
});
